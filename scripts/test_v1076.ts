// v1.0.76 harness — admin teacher-password-reset: POST
// /api/admin/teachers/:id/reset-password mirrors the student reset
// (v1.0.52), so a password-less teacher with no email access can get
// a temporary password from the admin and sign in again (the Sakibur
// Rahman case: no password set, no inbox for forgot-password, and the
// v1.0.55 client no longer sends a PIN).
// Run: npx tsx scripts/test_v1076.ts (exit 0 = all green).
//
// Covers (local test server PORT=3100 + in-process stub PostgREST 3211
// + stub CareerJet 3212, same pattern as scripts/test_v1075.ts):
//  A. Guards: no token -> 401 (an upstream auth middleware rejects
//     a missing token before requireSystemAdmin); plain student token
//     -> 403; teacher token -> 403 (requireSystemAdmin).
//  B. Unknown teacher id -> 404; short password (<8) -> 400.
//  C. Password-less, UNVERIFIED teacher (PIN only — the Sakibur
//     case): PIN login works BEFORE the reset and reports
//     needsSetup=true; reset -> 200, message names the teacher,
//     response hasPassword true / hasPin false, stub Postgres row
//     gains a password_hash and pin_hash is null, the JSON record
//     gains emailVerified=true; PIN login AFTER -> 401 (old PIN
//     refused); temp-password login -> 200 with needsSetup=false
//     (no ProfileSetupGate email step — the reset verifies the email).
//  D. Password-having teacher, locked out (5 failures, lockout in
//     future): login BEFORE -> 429; reset -> 200; old password ->
//     401; new password -> 200; stub row lockout cleared.
//  E. Session eviction: teacher session live -> status probe 200;
//     reset again -> old session token -> 401 on the probe; new
//     password login -> 200.
//  F. Postgres-first: teacher in stub ONLY (not JSON) -> 200 and the
//     JSON store gains the mirrored record; teacher seeded in JSON
//     ONLY is backfilled into Postgres by the AuthCutover boot sync,
//     so its reset -> 200 as well (a JSON-only row cannot survive a
//     configured boot — the backfill upserts it).
//  G. Deleted teacher (id in deletedAccountIds) -> 403.
//  H. Supabase-unconfigured boot -> JSON-only teacher reset -> 200
//     and temp-password login -> 200. Uses a dedicated teacher
//     seeded in JSON only and never reset in phase 1. H3 covers the
//     v1.0.76 loader fix: a reset clears the PIN, so the teacher is
//     password-only — the old PIN-only loader gate dropped such
//     teachers at the next boot (and the next save erased them from
//     the store); the loader now also accepts passwordHash+
//     passwordSalt, so the teacher signs in after a third boot.
//
// Store files are backed up first, restored byte-identical (md5) at the
// end. Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER pkill -f tsx.
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

const BASE = 'http://127.0.0.1:3100';
const STUB_PORT = 3211;
const CJ_PORT = 3212;
const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const COLLEGE = 'Barishal Polytechnic Institute';
const DEPT = 'Computer Science and Technology (CST)';
const ADMIN_EMAIL = 'v1076-admin@test.com';
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
const ADMIN_PASSWORD = randomTestPassword();
const STUDENT_ID = 'std_v1076_student';
const STUDENT_EMAIL = 'v1076-student@test.com';
const PASSWORD = randomTestPassword();
const NOPASS_ID = 'tch_v1076_nopass';
const NOPASS_EMAIL = 'v1076-nopass@test.com';
const WITHPASS_ID = 'tch_v1076_withpass';
const WITHPASS_EMAIL = 'v1076-withpass@test.com';
const OLD_PASSWORD = randomTestPassword();
// Reset-flow passwords (each pair: reset with X, then log in with X).
const TEMP_PASS = randomTestPassword();
const NEW_PASS_W = randomTestPassword();
const TEMP_PASS_2 = randomTestPassword();
const STUBONLY_PASS = randomTestPassword();
const JSONONLY_PASS = randomTestPassword();
const DELETED_PASS = randomTestPassword();
const STUBONLY_ID = 'tch_v1076_stubonly';
const STUBONLY_EMAIL = 'v1076-stubonly@test.com';
const JSONONLY_ID = 'tch_v1076_jsononly';
const JSONONLY_EMAIL = 'v1076-jsononly@test.com';
const JSONONLY2_ID = 'tch_v1076_jsononly2';
const JSONONLY2_EMAIL = 'v1076-jsononly2@test.com';
const DELETED_ID = 'tch_v1076_deleted';
const DELETED_EMAIL = 'v1076-deleted@test.com';
const PIN = '1234';

let pass = 0;
let fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) {
    pass++;
    console.log(`  PASS ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  FAIL ${name} ${detail}`);
  }
}
const md5 = (p: string) => createHash('md5').update(readFileSync(p)).digest('hex');

async function req(path: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: opts.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {})
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data: data as Record<string, unknown> };
}

// ---------- Stub PostgREST ----------
// Tables the harness needs: students + system_admins (as in v1075)
// and teacher_accounts (Postgres-first lookup + auth-state PATCH).
type Row = Record<string, unknown>;
const stub = {
  students: new Map<string, Row>(),
  system_admins: new Map<string, Row>(),
  teacher_accounts: new Map<string, Row>()
};

function parseFilters(search: URLSearchParams): Array<{ col: string; op: 'eq' | 'ilike' | 'in'; val: string }> {
  const out: Array<{ col: string; op: 'eq' | 'ilike' | 'in'; val: string }> = [];
  for (const [key, val] of search.entries()) {
    if (key === 'select' || key === 'order' || key === 'limit' || key === 'offset') continue;
    if (val.startsWith('eq.')) out.push({ col: key, op: 'eq', val: decodeURIComponent(val.slice(3)) });
    else if (val.startsWith('ilike.')) out.push({ col: key, op: 'ilike', val: decodeURIComponent(val.slice(6)).replace(/\\%/g, '%').replace(/\\_/g, '_') });
    else if (val.startsWith('in.(') && val.endsWith(')')) out.push({ col: key, op: 'in', val: decodeURIComponent(val.slice(4, -1)) });
  }
  return out;
}

function rowMatches(row: Row, filters: Array<{ col: string; op: 'eq' | 'ilike' | 'in'; val: string }>): boolean {
  return filters.every(({ col, op, val }) => {
    const v = row[col];
    if (op === 'in') return val.split(',').map((s) => s.trim()).includes(String(v ?? ''));
    if (op === 'ilike') return String(v ?? '').toLowerCase() === val.toLowerCase();
    if (val === 'true') return v === true;
    if (val === 'false') return v === false || v === null || v === undefined;
    if (val === 'null') return v === null || v === undefined;
    return String(v ?? '') === val;
  });
}

function project(row: Row, select: string | null): Row {
  if (!select || select === '*') return { ...row };
  const cols = select.split(',').map((s) => s.trim());
  const out: Row = {};
  for (const c of cols) out[c] = row[c] ?? null;
  return out;
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let buf = '';
    req.on('data', (d) => { buf += String(d); });
    req.on('end', () => {
      try { resolve(buf ? JSON.parse(buf) : {}); } catch { resolve({}); }
    });
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const stubServer = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://127.0.0.1:${STUB_PORT}`);
    // ---- PostgREST ----
    const table = url.pathname.replace('/rest/v1/', '').split('/')[0];
    const accept = String(req.headers.accept || '');
    const single = accept.includes('vnd.pgrst.object+json');
    const select = url.searchParams.get('select');
    const map =
      table === 'students' ? stub.students
      : table === 'system_admins' ? stub.system_admins
      : table === 'teacher_accounts' ? stub.teacher_accounts
      : null;
    if (!map) {
      // Every other table: empty. Reads fall back to the JSON store.
      if (req.method === 'GET') return sendJson(res, 200, single ? null : []);
      if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE') return sendJson(res, 200, single ? {} : []);
      return sendJson(res, 200, []);
    }
    const filters = parseFilters(url.searchParams);
    if (req.method === 'GET') {
      let rows = [...map.values()].filter((r) => rowMatches(r, filters)).map((r) => project(r, select));
      const order = url.searchParams.get('order');
      if (order) {
        const [col, dir] = order.split('.');
        rows = [...rows].sort((a, b) => {
          const av = String(a[col] ?? '');
          const bv = String(b[col] ?? '');
          return dir === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv);
        });
      }
      const offset = Number(url.searchParams.get('offset') || 0);
      const limit = url.searchParams.get('limit');
      if (limit !== null) rows = rows.slice(offset, offset + Number(limit));
      else if (offset) rows = rows.slice(offset);
      return sendJson(res, 200, single ? (rows[0] ?? null) : rows);
    }
    if (req.method === 'POST') {
      const body = (await readBody(req)) as Row | Row[];
      const rows = Array.isArray(body) ? body : [body];
      const saved: Row[] = [];
      for (const row of rows) {
        const next = { ...(map.get(String(row.id)) ?? {}), ...row };
        map.set(String(row.id), next);
        saved.push(project(next, select));
      }
      return sendJson(res, 201, single ? (saved[0] ?? {}) : saved);
    }
    if (req.method === 'PATCH') {
      const body = (await readBody(req)) as Row;
      const targets = [...map.values()].filter((r) => rowMatches(r, filters));
      const saved: Row[] = [];
      for (const target of targets) {
        const next = { ...target, ...body };
        map.set(String(target.id), next);
        saved.push(project(next, select));
      }
      return sendJson(res, 200, single ? (saved[0] ?? null) : saved);
    }
    if (req.method === 'DELETE') {
      for (const target of [...map.values()].filter((r) => rowMatches(r, filters))) {
        map.delete(String(target.id));
      }
      return sendJson(res, 200, []);
    }
    return sendJson(res, 200, []);
  } catch (err) {
    return sendJson(res, 500, { code: 'STUB_ERROR', message: String(err) });
  }
});

async function startStub(): Promise<void> {
  await new Promise<void>((resolve) => stubServer.listen(STUB_PORT, '127.0.0.1', () => resolve()));
}

// ---------- Stub CareerJet ----------
// Boot sync only — always empty so nothing is inserted at boot.
const cjServer = createServer((_req, res) => {
  sendJson(res, 200, { jobs: [] });
});

async function startCareerjetStub(): Promise<void> {
  await new Promise<void>((resolve) => cjServer.listen(CJ_PORT, '127.0.0.1', () => resolve()));
}

// ---------- Seeds ----------
// v2 password (PBKDF2-SHA256, 600k) for every seeded account.
function passwordPair(pw: string) {
  const salt = randomBytes(16).toString('hex');
  const hash = pbkdf2Sync(pw, salt, 600000, 32, 'sha256').toString('hex');
  return { salt, hash };
}

// Legacy v1 PIN (PBKDF2-SHA256, 1000 iterations) — the migration
// credential a password-less teacher still carries.
function pinPair() {
  const salt = randomBytes(16).toString('hex');
  const hash = pbkdf2Sync(PIN, salt, 1000, 32, 'sha256').toString('hex');
  return { salt, hash };
}

function readStore(): Record<string, unknown> {
  return JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
}

function seedAdmin() {
  const { salt, hash } = passwordPair(ADMIN_PASSWORD);
  const id = 'sysadmin_v1076';
  const now = new Date().toISOString();
  const disk = { admins: [{ id, name: 'Test Admin', email: ADMIN_EMAIL, passwordHash: hash, passwordSalt: salt, passwordHashVersion: 2, role: 'system_admin', failedAttempts: 0, lockoutUntil: null, createdAt: now, lastLoginAt: '' }] };
  writeFileSync(ADMINS, JSON.stringify(disk, null, 2));
  stub.system_admins.set(id, {
    id, name: 'Test Admin', email: ADMIN_EMAIL,
    password_hash: hash, password_salt: salt, password_hash_version: 2,
    role: 'system_admin', failed_attempts: 0, lockout_until: null,
    created_at: now, last_login_at: null
  });
}

function seedStudent() {
  const { salt, hash } = passwordPair(PASSWORD);
  const raw = readStore();
  const students = raw.students as Array<Record<string, unknown>>;
  students.push({
    id: STUDENT_ID,
    name: `Test ${STUDENT_ID}`,
    email: STUDENT_EMAIL,
    classRoll: '03',
    boardRoll: '921076',
    regNumber: '',
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    shift: 'Day',
    section: 'A2',
    phone: '01800000000',
    accountType: 'student',
    captainVerificationStatus: 'NotApplied',
    attendanceRate: '',
    createdAt: new Date().toISOString(),
    isRegisteredAccount: true,
    emailVerified: true,
    passwordHash: hash,
    passwordSalt: salt,
    passwordHashVersion: 2
  });
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
  stub.students.set(STUDENT_ID, {
    id: STUDENT_ID,
    name: `Test ${STUDENT_ID}`,
    email: STUDENT_EMAIL,
    class_roll: '03',
    board_roll: '921076',
    reg_number: '',
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    shift: 'Day',
    section: 'A2',
    phone: '01800000000',
    account_type: 'student',
    captain_verification_status: 'NotApplied',
    attendance_rate: null,
    pin_hash: null,
    pin_salt: null,
    pin_hash_version: null,
    password_hash: hash,
    password_salt: salt,
    password_hash_version: 2,
    consent_accepted: null,
    consent_version: null,
    consent_at: null,
    enrolled_subjects: null,
    academic_session: null,
    regulation: null,
    identity_edit_count: null,
    email_verified: true,
    photo_url: null,
    notification_preferences: null,
    failed_pin_attempts: 0,
    lockout_until: null,
    is_registered_account: true,
    auth_user_id: null,
    created_at: new Date().toISOString(),
    updated_at: null
  });
}

interface TeacherSeedOpts {
  withPassword?: string;
  locked?: boolean;
  where: 'both' | 'json' | 'stub';
  deleted?: boolean;
  // Unverified email — the Sakibur case: no password, no inbox.
  unverified?: boolean;
}

// Verified teacher, Day shift, semester 4, section A2. `withPassword`
// unset means password-less (PIN only) — the Sakibur case.
function seedTeacher(id: string, email: string, opts: TeacherSeedOpts) {
  const pin = pinPair();
  const pw = opts.withPassword ? passwordPair(opts.withPassword) : null;
  const lockoutUntil = opts.locked ? Date.now() + 15 * 60 * 1000 : null;
  if (opts.where === 'both' || opts.where === 'json') {
    const raw = readStore();
    const teachers = (raw.teacherAccounts as Array<Record<string, unknown>>) || [];
    teachers.push({
      id,
      name: `Test Teacher ${id}`,
      email,
      emailVerified: opts.unverified ? false : true,
      phone: '01900000001',
      college: COLLEGE,
      department: DEPT,
      designation: 'Instructor',
      teachingSubjects: ['Database Management System'],
      semestersTaught: [4],
      shift: 'Day',
      sectionsTaught: ['A2'],
      verificationStatus: 'Verified',
      pinHash: pin.hash,
      pinSalt: pin.salt,
      pinHashVersion: 1,
      ...(pw ? { passwordHash: pw.hash, passwordSalt: pw.salt, passwordHashVersion: 2 } : {}),
      failedPinAttempts: opts.locked ? 5 : 0,
      lockoutUntil,
      createdAt: new Date().toISOString(),
      isRegisteredAccount: true
    });
    raw.teacherAccounts = teachers;
    if (opts.deleted) {
      const deleted = (raw.deletedAccountIds as string[] | undefined) || [];
      deleted.push(id);
      raw.deletedAccountIds = deleted;
    }
    writeFileSync(STORE, JSON.stringify(raw, null, 2));
  }
  if (opts.where === 'both' || opts.where === 'stub') {
    stub.teacher_accounts.set(id, {
      id,
      name: `Test Teacher ${id}`,
      email,
      phone: '01900000001',
      college: COLLEGE,
      department: DEPT,
      designation: 'Instructor',
      teaching_subjects: ['Database Management System'],
      semesters_taught: [4],
      shift: 'Day',
      sections_taught: ['A2'],
      verification_status: 'Verified',
      pin_hash: pin.hash,
      pin_salt: pin.salt,
      pin_hash_version: 1,
      password_hash: pw ? pw.hash : null,
      password_salt: pw ? pw.salt : null,
      password_hash_version: pw ? 2 : null,
      failed_pin_attempts: opts.locked ? 5 : 0,
      lockout_until: lockoutUntil ? new Date(lockoutUntil).toISOString() : null,
      created_at: new Date().toISOString(),
      admin_notes: null,
      is_guide_teacher: false,
      guide_teacher_cohort: null,
      consent_accepted: null,
      consent_version: null,
      consent_at: null
    });
  }
}

async function bootServer(useSupabase: boolean): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    PORT: '3100',
    NODE_ENV: 'production',
    RESEND_API_KEY: 'test-dummy-resend-key-1076',
    CAREERJET_API_KEY: 'test-key-1076',
    CAREERJET_API_BASE_URL: `http://127.0.0.1:${CJ_PORT}/v4/query`
  };
  if (useSupabase) {
    env.SUPABASE_URL = `http://127.0.0.1:${STUB_PORT}`;
    env.SUPABASE_SERVICE_ROLE_KEY = 'test-key-1076';
  } else {
    // Unconfigured: JSON-only mode (local dev without Supabase).
    env.SUPABASE_URL = '';
    env.SUPABASE_SERVICE_ROLE_KEY = '';
  }
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    // Detached so killServer can signal the whole process group: plain
    // SIGTERM to npx orphans tsx + node, which keep holding port 3100.
    detached: true,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout?.on('data', (d) => { serverLog += String(d); });
  server.stderr?.on('data', (d) => { serverLog += String(d); });
  const deadline = Date.now() + 90_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/admin/pin-status`);
      if (r.status === 200) { ready = true; break; }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { server, ready, log: () => serverLog };
}

async function killServer(server: ChildProcess) {
  // Kill the whole process group: `npx tsx` spawns tsx + node as
  // children, and SIGTERM to npx alone orphans them — they keep holding
  // port 3100, so a reboot would silently test the OLD server.
  try {
    if (server.pid) process.kill(-server.pid, 'SIGTERM');
    else server.kill('SIGTERM');
  } catch {
    try { server.kill('SIGTERM'); } catch { /* already dead */ }
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await fetch(`${BASE}/api/admin/pin-status`, { signal: AbortSignal.timeout(500) });
      await new Promise((r) => setTimeout(r, 300));
    } catch {
      return; // port closed — safe to boot the next phase
    }
  }
  const { execSync } = await import('node:child_process');
  try { execSync('fuser -k 3100/tcp', { stdio: 'ignore' }); } catch { /* nothing held it */ }
  await new Promise((r) => setTimeout(r, 1000));
  try { server.kill('SIGKILL'); } catch { /* already dead */ }
  // Verify the port is really free — never boot the next phase against
  // a stale server.
  try {
    await fetch(`${BASE}/api/admin/pin-status`, { signal: AbortSignal.timeout(1000) });
    throw new Error('killServer: port 3100 still answering after SIGTERM + fuser — refusing to boot the next phase against a stale server');
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('killServer:')) throw err;
    return; // port closed — safe to boot the next phase
  }
}

async function loginAdmin(): Promise<string> {
  const res = await req('/api/admin/login', { method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  check('admin login -> 200 + sessionToken', res.status === 200 && typeof res.data.sessionToken === 'string', `got ${res.status} ${JSON.stringify(res.data).slice(0, 300)}`);
  return String(res.data.sessionToken || '');
}

async function loginStudent(): Promise<string> {
  const res = await req('/api/students/login', { method: 'POST', body: { email: STUDENT_EMAIL, password: PASSWORD } });
  check('student login -> 200 + sessionToken', res.status === 200 && typeof res.data.sessionToken === 'string', `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  return String(res.data.sessionToken || '');
}

async function loginTeacherPassword(email: string, password: string) {
  return req('/api/teachers/login', { method: 'POST', body: { email, password } });
}

async function loginTeacherPin(email: string) {
  return req('/api/teachers/login', { method: 'POST', body: { email, pin: PIN } });
}

async function resetTeacher(token: string, teacherId: string, password: string) {
  return req(`/api/admin/teachers/${encodeURIComponent(teacherId)}/reset-password`, { method: 'POST', token, body: { password } });
}

function storeTeacher(id: string): Record<string, unknown> | undefined {
  const raw = readStore();
  const teachers = (raw.teacherAccounts as Array<Record<string, unknown>> | undefined) || [];
  return teachers.find((t) => t.id === id);
}

async function main() {
  const storeBackup = `/tmp/v1076-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1076-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  await startStub();
  await startCareerjetStub();
  try {
    seedStudent();
    seedAdmin();
    // NOPASS is the Sakibur case: password-less AND email-unverified.
    seedTeacher(NOPASS_ID, NOPASS_EMAIL, { where: 'both', unverified: true });
    seedTeacher(WITHPASS_ID, WITHPASS_EMAIL, { where: 'both', withPassword: OLD_PASSWORD, locked: true });
    seedTeacher(STUBONLY_ID, STUBONLY_EMAIL, { where: 'stub' });
    seedTeacher(JSONONLY_ID, JSONONLY_EMAIL, { where: 'json' });
    // JSONONLY2 is the phase-H fixture: JSON-only, never reset in
    // phase 1, so it still carries its PIN at the unconfigured boot.
    seedTeacher(JSONONLY2_ID, JSONONLY2_EMAIL, { where: 'json' });
    seedTeacher(DELETED_ID, DELETED_EMAIL, { where: 'both', deleted: true });
    const boot = await bootServer(true);
    check('test server booted (Supabase configured)', boot.ready, boot.log().slice(-500));
    if (!boot.ready) {
      console.log(boot.log().slice(-2000));
      return;
    }

    const adminToken = await loginAdmin();
    const studentToken = await loginStudent();

    // ---------- A. Guards (requireSystemAdmin -> 403) ----------
    // No token at all -> 401: an upstream auth middleware rejects a
    // missing token before requireSystemAdmin ever runs.
    const noAuth = await resetTeacher('', 'tch_nope', TEMP_PASS);
    check('A1 reset without token -> 401', noAuth.status === 401, `got ${noAuth.status}`);
    const asStudent = await resetTeacher(studentToken, NOPASS_ID, TEMP_PASS);
    check('A2 reset as plain student -> 403', asStudent.status === 403, `got ${asStudent.status}`);
    const pinLogin = await loginTeacherPin(NOPASS_EMAIL);
    const nopassToken = String(pinLogin.data.sessionToken || '');
    check('A3 password-less teacher PIN login -> 200 + sessionToken (fixture check)', pinLogin.status === 200 && nopassToken.length > 0, `got ${pinLogin.status} ${JSON.stringify(pinLogin.data).slice(0, 200)}`);
    check('A3b PIN login reports needsSetup=true (unverified, no password)', pinLogin.data.needsSetup === true, `got ${JSON.stringify(pinLogin.data.needsSetup)}`);
    const asTeacher = await resetTeacher(nopassToken, NOPASS_ID, TEMP_PASS);
    check('A4 reset as teacher (non-admin) -> 403', asTeacher.status === 403, `got ${asTeacher.status}`);

    // ---------- B. Unknown id / short password ----------
    const unknown = await resetTeacher(adminToken, 'tch_does_not_exist', TEMP_PASS);
    check('B1 unknown teacher -> 404', unknown.status === 404, `got ${unknown.status} ${JSON.stringify(unknown.data).slice(0, 200)}`);
    const short = await resetTeacher(adminToken, NOPASS_ID, 'short');
    check('B2 short password (<8) -> 400', short.status === 400, `got ${short.status} ${JSON.stringify(short.data).slice(0, 200)}`);

    // ---------- C. Password-less teacher happy path ----------
    const resetNoPass = await resetTeacher(adminToken, NOPASS_ID, TEMP_PASS);
    const resetNoPassTeacher = resetNoPass.data.teacher as Record<string, unknown> | undefined;
    check('C1 reset password-less teacher -> 200', resetNoPass.status === 200, `got ${resetNoPass.status} ${JSON.stringify(resetNoPass.data).slice(0, 300)}`);
    check('C2 message names the teacher', String(resetNoPass.data.message || '').includes('Test Teacher tch_v1076_nopass'), `got ${JSON.stringify(resetNoPass.data.message)}`);
    check('C3 response teacher hasPassword true, hasPin false', resetNoPassTeacher !== undefined && resetNoPassTeacher.hasPassword === true && resetNoPassTeacher.hasPin === false, `got ${JSON.stringify(resetNoPassTeacher)}`);
    const stubNoPass = stub.teacher_accounts.get(NOPASS_ID);
    check('C4 stub Postgres row: password_hash set, pin_hash null', stubNoPass !== undefined && typeof stubNoPass.password_hash === 'string' && (stubNoPass.password_hash as string).length > 0 && stubNoPass.pin_hash === null, `got ${JSON.stringify(stubNoPass)}`);
    const pinAfter = await loginTeacherPin(NOPASS_EMAIL);
    check('C5 old PIN refused after reset -> 401', pinAfter.status === 401, `got ${pinAfter.status} ${JSON.stringify(pinAfter.data).slice(0, 200)}`);
    const pwAfter = await loginTeacherPassword(NOPASS_EMAIL, TEMP_PASS);
    check('C6 temp-password login -> 200 + sessionToken', pwAfter.status === 200 && typeof pwAfter.data.sessionToken === 'string', `got ${pwAfter.status} ${JSON.stringify(pwAfter.data).slice(0, 200)}`);
    check('C7 temp-password login reports needsSetup=false (reset verified the email — no setup gate)', pwAfter.data.needsSetup === false, `got ${JSON.stringify(pwAfter.data.needsSetup)}`);
    const storeNoPass = storeTeacher(NOPASS_ID);
    check('C8 JSON store record has emailVerified=true after reset', storeNoPass !== undefined && storeNoPass.emailVerified === true, `got ${JSON.stringify(storeNoPass?.emailVerified)}`);

    // ---------- D. Password-having locked teacher ----------
    const lockedLogin = await loginTeacherPassword(WITHPASS_EMAIL, OLD_PASSWORD);
    check('D1 locked teacher login BEFORE reset -> 429', lockedLogin.status === 429, `got ${lockedLogin.status} ${JSON.stringify(lockedLogin.data).slice(0, 200)}`);
    const resetWithPass = await resetTeacher(adminToken, WITHPASS_ID, NEW_PASS_W);
    check('D2 reset locked teacher -> 200', resetWithPass.status === 200, `got ${resetWithPass.status} ${JSON.stringify(resetWithPass.data).slice(0, 300)}`);
    const oldPw = await loginTeacherPassword(WITHPASS_EMAIL, OLD_PASSWORD);
    check('D3 old password refused after reset -> 401', oldPw.status === 401, `got ${oldPw.status}`);
    const newPw = await loginTeacherPassword(WITHPASS_EMAIL, NEW_PASS_W);
    check('D4 new password login -> 200 + sessionToken', newPw.status === 200 && typeof newPw.data.sessionToken === 'string', `got ${newPw.status} ${JSON.stringify(newPw.data).slice(0, 200)}`);
    const stubWithPass = stub.teacher_accounts.get(WITHPASS_ID);
    check('D5 stub row lockout cleared (failed 0, lockout null)', stubWithPass !== undefined && stubWithPass.failed_pin_attempts === 0 && stubWithPass.lockout_until === null, `got ${JSON.stringify(stubWithPass)}`);

    // ---------- E. Session eviction ----------
    const liveToken = String(newPw.data.sessionToken || '');
    const probeLive = await req('/api/me/deletion-request/status', { token: liveToken });
    check('E1 live session probe -> 200', probeLive.status === 200, `got ${probeLive.status} ${JSON.stringify(probeLive.data).slice(0, 200)}`);
    const resetAgain = await resetTeacher(adminToken, WITHPASS_ID, TEMP_PASS_2);
    check('E2 second reset -> 200', resetAgain.status === 200, `got ${resetAgain.status}`);
    const probeEvicted = await req('/api/me/deletion-request/status', { token: liveToken });
    check('E3 old session evicted -> 401 on probe', probeEvicted.status === 401, `got ${probeEvicted.status} ${JSON.stringify(probeEvicted.data).slice(0, 200)}`);
    const pwAfterEvict = await loginTeacherPassword(WITHPASS_EMAIL, TEMP_PASS_2);
    check('E4 newest temp password login -> 200', pwAfterEvict.status === 200 && typeof pwAfterEvict.data.sessionToken === 'string', `got ${pwAfterEvict.status}`);

    // ---------- F. Postgres-first ----------
    const resetStubOnly = await resetTeacher(adminToken, STUBONLY_ID, STUBONLY_PASS);
    check('F1 stub-only teacher reset -> 200 (Postgres-first mirror)', resetStubOnly.status === 200, `got ${resetStubOnly.status} ${JSON.stringify(resetStubOnly.data).slice(0, 300)}`);
    const mirrored = storeTeacher(STUBONLY_ID);
    check('F2 JSON store gained the mirrored teacher with a password', mirrored !== undefined && typeof mirrored.passwordHash === 'string' && (mirrored.passwordHash as string).length > 0, `got ${JSON.stringify(mirrored)}`);
    const resetJsonOnly = await resetTeacher(adminToken, JSONONLY_ID, JSONONLY_PASS);
    // The AuthCutover boot sync backfills JSON-seeded teachers into
    // Postgres (teachers inserted=1 in the boot log), so by F3 the
    // row IS in the stub and the reset finds it via Postgres.
    check('F3a stub holds the JSON-seeded teacher (boot backfill)', stub.teacher_accounts.has(JSONONLY_ID), 'missing from stub');
    check('F3 JSON-seeded teacher reset -> 200 (backfilled to Postgres at boot)', resetJsonOnly.status === 200, `got ${resetJsonOnly.status} ${JSON.stringify(resetJsonOnly.data).slice(0, 200)}`);

    // ---------- G. Deleted teacher ----------
    const resetDeleted = await resetTeacher(adminToken, DELETED_ID, DELETED_PASS);
    check('G1 deleted teacher reset -> 403', resetDeleted.status === 403, `got ${resetDeleted.status} ${JSON.stringify(resetDeleted.data).slice(0, 200)}`);

    await killServer(boot.server);

    // ---------- H. Supabase-unconfigured boot -> JSON fallback ----------
    const boot2 = await bootServer(false);
    check('H0 test server booted (Supabase unconfigured)', boot2.ready, boot2.log().slice(-500));
    if (boot2.ready) {
      const adminToken2 = await loginAdmin();
      const resetJsonOnly2 = await resetTeacher(adminToken2, JSONONLY2_ID, JSONONLY_PASS);
      check('H1 JSON-only teacher reset -> 200 without Supabase', resetJsonOnly2.status === 200, `got ${resetJsonOnly2.status} ${JSON.stringify(resetJsonOnly2.data).slice(0, 300)}`);
      const jsonOnlyLogin = await loginTeacherPassword(JSONONLY2_EMAIL, JSONONLY_PASS);
      check('H2 temp-password login -> 200 without Supabase', jsonOnlyLogin.status === 200 && typeof jsonOnlyLogin.data.sessionToken === 'string', `got ${jsonOnlyLogin.status} ${JSON.stringify(jsonOnlyLogin.data).slice(0, 200)}`);
      await killServer(boot2.server);
      // H3: loader fix — JSONONLY2 was reset in H1, so its PIN is
      // cleared and it is password-only now. A third boot must still
      // load it (the old PIN-only gate dropped it) and it must sign in.
      const boot3 = await bootServer(false);
      check('H3a third boot ready (Supabase unconfigured)', boot3.ready, boot3.log().slice(-500));
      if (boot3.ready) {
        const jsonOnlyLogin3 = await loginTeacherPassword(JSONONLY2_EMAIL, JSONONLY_PASS);
        check('H3 password-only teacher signs in after a reboot (loader fix)', jsonOnlyLogin3.status === 200 && typeof jsonOnlyLogin3.data.sessionToken === 'string', `got ${jsonOnlyLogin3.status} ${JSON.stringify(jsonOnlyLogin3.data).slice(0, 200)}`);
        await killServer(boot3.server);
      }
    }
  } finally {
    stubServer.close();
    cjServer.close();
    if (storeExisted) copyFileSync(storeBackup, STORE);
    if (adminsExisted) copyFileSync(adminsBackup, ADMINS);
    const storeMd5After = storeExisted ? md5(STORE) : '';
    const adminsMd5After = adminsExisted ? md5(ADMINS) : '';
    check('store file byte-identical after tests', storeMd5After === storeMd5Before, `${storeMd5Before} vs ${storeMd5After}`);
    check('admins file byte-identical after tests', adminsMd5After === adminsMd5Before, `${adminsMd5Before} vs ${adminsMd5After}`);
    try {
      const { execSync } = await import('node:child_process');
      execSync('git checkout -- data/bteb-notices-cache.json', { stdio: 'ignore' });
    } catch { /* already clean */ }
  }
  console.log(`\nTOTAL: ${pass} passed, ${fail} failed${failures.length ? ` — failed: ${failures.join('; ')}` : ''}`);
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error('Harness crashed:', err);
  process.exit(2);
});
