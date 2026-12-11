// v1.0.77 harness — captain-application display enrichment: GET
// /api/captains shows the LIVE student identity fields (session,
// boardRoll, regNumber, phone, semester, shift, section, college,
// department) instead of the frozen apply-time snapshot stored on the
// captain record (submitCaptainApplication copies them at apply time
// and nothing ever syncs the record). The live Tanjim case: profile
// session 2023-2024, admin captain card session 2021-2022.
// Run: npx tsx scripts/test_v1077.ts (exit 0 = all green).
//
// Covers (local test server PORT=3100 + in-process stub PostgREST 3211
// + stub CareerJet 3212, same pattern as scripts/test_v1076.ts):
//  A. Admin list: the stale application snapshot is enriched from the
//     live student record — session/phone/section come from the live
//     record; status/appliedAt stay the stored values.
//  B. Live record missing a field (no session): the application copy
//     is shown for that field, never blank; other live fields still win.
//  C. No student record anywhere (ghost application): the whole
//     application copy is shown.
//  D. Profile change: PATCH /api/me/profile session -> the NEXT list
//     read shows the new session, without re-applying.
//  E. Teacher dashboard view: the teacher sees only their cohort's
//     applications (stored-cohort scoping is untouched) and the live
//     session/section on them.
//  F. Supabase-unconfigured boot -> JSON-only enrichment: the live
//     session comes from the JSON store.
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
const ADMIN_EMAIL = 'v1077-admin@test.com';
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
const ADMIN_PASSWORD = randomTestPassword();
const TANJIM_ID = 'std_v1077_tanjim';
const TANJIM_EMAIL = 'v1077-tanjim@test.com';
const TANJIM_PASSWORD = randomTestPassword();
const NOSESSION_ID = 'std_v1077_nosession';
const NOSESSION_EMAIL = 'v1077-nosession@test.com';
const GUIDE_ID = 'tch_v1077_guide';
const GUIDE_EMAIL = 'v1077-guide@test.com';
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
// Tables the harness needs: students + system_admins + teacher_accounts
// (as in v1076) and captain_records (GET /api/captains reads
// listAllCaptainRecords() from Postgres when configured).
type Row = Record<string, unknown>;
const stub = {
  students: new Map<string, Row>(),
  system_admins: new Map<string, Row>(),
  teacher_accounts: new Map<string, Row>(),
  captain_records: new Map<string, Row>()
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
      : table === 'captain_records' ? stub.captain_records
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

function writeStore(raw: Record<string, unknown>) {
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
}

function seedAdmin() {
  const { salt, hash } = passwordPair(ADMIN_PASSWORD);
  const id = 'sysadmin_v1077';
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

interface StudentSeedOpts {
  session?: string | null;
  phone: string;
  section: string;
  boardRoll: string;
  regNumber: string;
  accountType: 'student' | 'class_captain';
  captainStatus: string;
}

// Live student record — identical in the JSON store and the stub, so
// either source enriches the same way.
function seedStudent(id: string, email: string, name: string, opts: StudentSeedOpts) {
  const { salt, hash } = passwordPair(TANJIM_PASSWORD);
  const raw = readStore();
  const students = raw.students as Array<Record<string, unknown>>;
  const jsonStudent: Record<string, unknown> = {
    id,
    name,
    email,
    classRoll: '03',
    boardRoll: opts.boardRoll,
    regNumber: opts.regNumber,
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    shift: 'Day',
    section: opts.section,
    phone: opts.phone,
    accountType: opts.accountType,
    captainVerificationStatus: opts.captainStatus,
    attendanceRate: '',
    createdAt: new Date().toISOString(),
    isRegisteredAccount: true,
    emailVerified: true,
    passwordHash: hash,
    passwordSalt: salt,
    passwordHashVersion: 2
  };
  if (opts.session !== undefined && opts.session !== null) jsonStudent.session = opts.session;
  students.push(jsonStudent);
  writeStore(raw);
  stub.students.set(id, {
    id,
    name,
    email,
    class_roll: '03',
    board_roll: opts.boardRoll,
    reg_number: opts.regNumber,
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    shift: 'Day',
    section: opts.section,
    phone: opts.phone,
    account_type: opts.accountType,
    captain_verification_status: opts.captainStatus,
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
    academic_session: opts.session ?? null,
    regulation: '2022',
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

interface CaptainSeedOpts {
  studentId: string;
  studentName: string;
  // Stored (frozen apply-time) snapshot values.
  session: string;
  phone: string;
  section: string;
  status: string;
  appliedAt: string;
}

// Captain application record — identical stale snapshot in the JSON
// store and the stub, so either source serves the same frozen copy.
function seedCaptainRecord(id: string, opts: CaptainSeedOpts) {
  const raw = readStore();
  const records = (raw.captainRecords as Array<Record<string, unknown>> | undefined) || [];
  records.push({
    id,
    studentId: opts.studentId,
    studentName: opts.studentName,
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    shift: 'Day',
    section: opts.section,
    boardRoll: '843906',
    regNumber: '1502342950',
    phone: opts.phone,
    session: opts.session,
    status: opts.status,
    appliedAt: opts.appliedAt,
    verificationFormUrl: '',
    verificationFormName: ''
  });
  raw.captainRecords = records;
  writeStore(raw);
  stub.captain_records.set(id, {
    id,
    student_id: opts.studentId,
    student_name: opts.studentName,
    college: COLLEGE,
    department: DEPT,
    college_id: null,
    department_id: null,
    semester: 4,
    shift: 'Day',
    section: opts.section,
    board_roll: '843906',
    reg_number: '1502342950',
    phone: opts.phone,
    session: opts.session,
    status: opts.status,
    applied_at: opts.appliedAt,
    verification_form_url: null,
    verification_form_name: null,
    teacher_endorsement: null,
    admin_decision: null,
    rejection_reason: null,
    created_at: new Date().toISOString(),
    updated_at: null
  });
}

// Guide teacher for the cohort (Day, semester 4, section A2) —
// password-less (PIN only), Verified. The stored application section
// is A2, so the teacher filter (stored-cohort scoping) lets it through.
function seedGuideTeacher() {
  const pin = pinPair();
  const raw = readStore();
  const teachers = (raw.teacherAccounts as Array<Record<string, unknown>>) || [];
  teachers.push({
    id: GUIDE_ID,
    name: `Test Teacher ${GUIDE_ID}`,
    email: GUIDE_EMAIL,
    emailVerified: true,
    phone: '01900000001',
    college: COLLEGE,
    department: DEPT,
    designation: 'Instructor',
    teachingSubjects: ['Java Programming'],
    semestersTaught: [4],
    shift: 'Day',
    sectionsTaught: ['A2'],
    verificationStatus: 'Verified',
    pinHash: pin.hash,
    pinSalt: pin.salt,
    pinHashVersion: 1,
    failedPinAttempts: 0,
    lockoutUntil: null,
    createdAt: new Date().toISOString(),
    isRegisteredAccount: true
  });
  raw.teacherAccounts = teachers;
  writeStore(raw);
  stub.teacher_accounts.set(GUIDE_ID, {
    id: GUIDE_ID,
    name: `Test Teacher ${GUIDE_ID}`,
    email: GUIDE_EMAIL,
    phone: '01900000001',
    college: COLLEGE,
    department: DEPT,
    designation: 'Instructor',
    teaching_subjects: ['Java Programming'],
    semesters_taught: [4],
    shift: 'Day',
    sections_taught: ['A2'],
    verification_status: 'Verified',
    pin_hash: pin.hash,
    pin_salt: pin.salt,
    pin_hash_version: 1,
    password_hash: null,
    password_salt: null,
    password_hash_version: null,
    failed_pin_attempts: 0,
    lockout_until: null,
    created_at: new Date().toISOString(),
    admin_notes: null,
    is_guide_teacher: false,
    guide_teacher_cohort: null,
    consent_accepted: null,
    consent_version: null,
    consent_at: null
  });
}

async function bootServer(useSupabase: boolean): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    PORT: '3100',
    NODE_ENV: 'production',
    RESEND_API_KEY: 'test-dummy-resend-key-1077',
    CAREERJET_API_KEY: 'test-key-1077',
    CAREERJET_API_BASE_URL: `http://127.0.0.1:${CJ_PORT}/v4/query`
  };
  if (useSupabase) {
    env.SUPABASE_URL = `http://127.0.0.1:${STUB_PORT}`;
    env.SUPABASE_SERVICE_ROLE_KEY = 'test-key-1077';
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

async function loginTanjim(): Promise<string> {
  const res = await req('/api/students/login', { method: 'POST', body: { email: TANJIM_EMAIL, password: TANJIM_PASSWORD } });
  check('tanjim login -> 200 + sessionToken', res.status === 200 && typeof res.data.sessionToken === 'string', `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  return String(res.data.sessionToken || '');
}

async function loginGuideTeacherPin() {
  return req('/api/teachers/login', { method: 'POST', body: { email: GUIDE_EMAIL, pin: PIN } });
}

async function listCaptains(token: string) {
  const res = await req('/api/captains', { token });
  return res;
}

function findApp(data: Record<string, unknown>, id: string): Record<string, unknown> | undefined {
  const apps = (data.applications as Array<Record<string, unknown>> | undefined) || [];
  return apps.find((a) => a.id === id);
}

async function main() {
  const storeBackup = `/tmp/v1077-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1077-admins-${Date.now()}.json`;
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
    seedAdmin();
    // Tanjim-like: LIVE session 2023-2024, section B2, phone
    // 01846699054 — the application snapshot below is stale.
    seedStudent(TANJIM_ID, TANJIM_EMAIL, 'Test Tanjim v1077', {
      session: '2023-2024', phone: '01846699054', section: 'B2',
      boardRoll: '843906', regNumber: '1502342950',
      accountType: 'class_captain', captainStatus: 'Approved'
    });
    // No-session student: live record has NO session anywhere.
    seedStudent(NOSESSION_ID, NOSESSION_EMAIL, 'Test Nosession v1077', {
      session: null, phone: '01811111111', section: 'B1',
      boardRoll: '843907', regNumber: '1502342951',
      accountType: 'student', captainStatus: 'NotApplied'
    });
    // Stale snapshot for Tanjim: session 2021-2022, phone
    // 01000000000, section A2 — all differ from the live record.
    seedCaptainRecord('app_v1077_tanjim', {
      studentId: TANJIM_ID, studentName: 'Test Tanjim v1077',
      session: '2021-2022', phone: '01000000000', section: 'A2',
      status: 'Approved', appliedAt: '22 Nov 2026, 10:00 AM'
    });
    // Stale snapshot for the no-session student: session 2020-2021
    // is the only session anywhere for this student.
    seedCaptainRecord('app_v1077_nosession', {
      studentId: NOSESSION_ID, studentName: 'Test Nosession v1077',
      session: '2020-2021', phone: '01000000001', section: 'A1',
      status: 'Pending', appliedAt: '23 Nov 2026, 10:00 AM'
    });
    // Ghost: no student record in either store.
    seedCaptainRecord('app_v1077_ghost', {
      studentId: 'std_v1077_ghost', studentName: 'Ghost Student',
      session: '2019-2020', phone: '01000000002', section: 'A1',
      status: 'Pending', appliedAt: '24 Nov 2026, 10:00 AM'
    });
    seedGuideTeacher();

    const boot = await bootServer(true);
    check('test server booted (Supabase configured)', boot.ready, boot.log().slice(-500));
    if (!boot.ready) {
      console.log(boot.log().slice(-2000));
      return;
    }

    const adminToken = await loginAdmin();
    const tanjimToken = await loginTanjim();

    // ---------- A. Admin list: live values win ----------
    const listA = await listCaptains(adminToken);
    check('A0 admin list -> 200 and contains the 3 seeded applications', listA.status === 200 && Array.isArray(listA.data.applications) && ['app_v1077_tanjim', 'app_v1077_nosession', 'app_v1077_ghost'].every((id) => findApp(listA.data, id) !== undefined), `got ${listA.status} ${JSON.stringify((listA.data.applications as Array<Record<string, unknown>> | undefined)?.map((a) => a.id))}`);
    const appTanjim = findApp(listA.data, 'app_v1077_tanjim');
    check('A1 tanjim session is LIVE 2023-2024 (not stored 2021-2022)', appTanjim !== undefined && appTanjim.session === '2023-2024', `got ${JSON.stringify(appTanjim?.session)}`);
    check('A2 tanjim phone is LIVE 01846699054 (not stored 01000000000)', appTanjim !== undefined && appTanjim.phone === '01846699054', `got ${JSON.stringify(appTanjim?.phone)}`);
    check('A3 tanjim section is LIVE B2 (not stored A2)', appTanjim !== undefined && appTanjim.section === 'B2', `got ${JSON.stringify(appTanjim?.section)}`);
    check('A4 tanjim boardRoll/regNumber still match', appTanjim !== undefined && appTanjim.boardRoll === '843906' && appTanjim.regNumber === '1502342950', `got ${JSON.stringify(appTanjim?.boardRoll)} / ${JSON.stringify(appTanjim?.regNumber)}`);
    check('A5 application fields untouched: status Approved, appliedAt kept', appTanjim !== undefined && appTanjim.status === 'Approved' && appTanjim.appliedAt === '22 Nov 2026, 10:00 AM', `got ${JSON.stringify(appTanjim?.status)} / ${JSON.stringify(appTanjim?.appliedAt)}`);
    // The seed's real Tanjim record (app_1795724917869) is backfilled
    // into the stub at boot; its live student has no session in this
    // harness, so it must fall back to its stored 2021-2022.
    const appReal = findApp(listA.data, 'app_1795724917869');
    check('A6 real seed record: session falls back to stored 2021-2022 (live student has none here)', appReal !== undefined && appReal.session === '2021-2022', `got ${JSON.stringify(appReal?.session)}`);

    // ---------- B. Live record missing a field: stored copy fills it ----------
    const appNoSession = findApp(listA.data, 'app_v1077_nosession');
    check('B1 no-session student: session falls back to stored 2020-2021 (never blank)', appNoSession !== undefined && appNoSession.session === '2020-2021', `got ${JSON.stringify(appNoSession?.session)}`);
    check('B2 no-session student: phone is still LIVE 01811111111', appNoSession !== undefined && appNoSession.phone === '01811111111', `got ${JSON.stringify(appNoSession?.phone)}`);
    check('B3 no-session student: section is still LIVE B1', appNoSession !== undefined && appNoSession.section === 'B1', `got ${JSON.stringify(appNoSession?.section)}`);

    // ---------- C. Ghost: no student anywhere -> whole stored copy ----------
    const appGhost = findApp(listA.data, 'app_v1077_ghost');
    check('C1 ghost: session is stored 2019-2020', appGhost !== undefined && appGhost.session === '2019-2020', `got ${JSON.stringify(appGhost?.session)}`);
    check('C2 ghost: phone/section are stored copies', appGhost !== undefined && appGhost.phone === '01000000002' && appGhost.section === 'A1', `got ${JSON.stringify(appGhost?.phone)} / ${JSON.stringify(appGhost?.section)}`);

    // ---------- D. Profile change is reflected without re-applying ----------
    const patch = await req('/api/me/profile', { method: 'PATCH', token: tanjimToken, body: { session: '2024-2025' } });
    check('D1 PATCH session -> 200', patch.status === 200, `got ${patch.status} ${JSON.stringify(patch.data).slice(0, 300)}`);
    const listD = await listCaptains(adminToken);
    const appTanjimD = findApp(listD.data, 'app_v1077_tanjim');
    check('D2 next list read shows NEW session 2024-2025 (no re-apply)', appTanjimD !== undefined && appTanjimD.session === '2024-2025', `got ${JSON.stringify(appTanjimD?.session)}`);

    // ---------- E. Teacher view: stored scoping, live display ----------
    const guideLogin = await loginGuideTeacherPin();
    check('E0 guide teacher PIN login -> 200 + sessionToken', guideLogin.status === 200 && typeof guideLogin.data.sessionToken === 'string', `got ${guideLogin.status} ${JSON.stringify(guideLogin.data).slice(0, 200)}`);
    const guideToken = String(guideLogin.data.sessionToken || '');
    const listE = await listCaptains(guideToken);
    const teacherApps = (listE.data.applications as Array<Record<string, unknown>> | undefined) || [];
    check('E1 teacher sees exactly 1 application (stored A2 cohort only)', listE.status === 200 && teacherApps.length === 1 && teacherApps[0].id === 'app_v1077_tanjim', `got ${listE.status} ${JSON.stringify(teacherApps.map((a) => a.id))}`);
    check('E2 teacher view shows LIVE session 2024-2025', teacherApps[0] !== undefined && teacherApps[0].session === '2024-2025', `got ${JSON.stringify(teacherApps[0]?.session)}`);
    check('E3 teacher view shows LIVE section B2', teacherApps[0] !== undefined && teacherApps[0].section === 'B2', `got ${JSON.stringify(teacherApps[0]?.section)}`);

    await killServer(boot.server);

    // ---------- F. Supabase-unconfigured boot -> JSON-only enrichment ----------
    const boot2 = await bootServer(false);
    check('F0 test server booted (Supabase unconfigured)', boot2.ready, boot2.log().slice(-500));
    if (boot2.ready) {
      const adminToken2 = await loginAdmin();
      const listF = await listCaptains(adminToken2);
      const appTanjimF = findApp(listF.data, 'app_v1077_tanjim');
      check('F1 JSON-only: session is LIVE 2024-2025 from the JSON store', appTanjimF !== undefined && appTanjimF.session === '2024-2025', `got ${JSON.stringify(appTanjimF?.session)}`);
      check('F2 JSON-only: section is LIVE B2 from the JSON store', appTanjimF !== undefined && appTanjimF.section === 'B2', `got ${JSON.stringify(appTanjimF?.section)}`);
      const appGhostF = findApp(listF.data, 'app_v1077_ghost');
      check('F3 JSON-only: ghost still shows stored 2019-2020', appGhostF !== undefined && appGhostF.session === '2019-2020', `got ${JSON.stringify(appGhostF?.session)}`);
      await killServer(boot2.server);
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
