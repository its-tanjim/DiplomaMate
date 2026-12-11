// v1.0.75 harness — assignment publish FAILS LOUD: a Postgres write
// failure must return 500 (never a fake 201) and roll back the JSON
// write, so a captain/teacher publish can never again silently vanish
// at the next deploy (the 2026-12-05 fk_assignments_teacher loss).
// Run: npx tsx scripts/test_v1075.ts (exit 0 = all green).
//
// Covers (local test server PORT=3100 + in-process stub PostgREST 3211
// + stub CareerJet 3212, same pattern as scripts/test_v1072.ts — the
// stub also answers the `teacher_accounts` and `assignments` tables,
// and a flag flips the assignments insert between success and a
// 23503-style FK failure):
//  A. Guards unchanged: no token -> 401; plain student -> 403;
//     missing title / dueDate -> 400.
//  B. Happy path (teacher publish, stub insert succeeds) -> 201;
//     stub Postgres row exists with teacher_id = the teacher id;
//     GET /api/assignments lists it.
//  C. Fail-loud (stub insert fails with an FK-style error) -> 500,
//     NOT 201; the error body names the FK failure; the assignment is
//     NOT in the JSON store (rollback verified via GET /api/assignments
//     and the store file on disk). Flag off again -> publish works.
//  D. Captain publish happy path -> 201 and the stub Postgres row
//     carries teacher_id = the captain's student id (the exact case
//     that used to fail with fk_assignments_teacher).
//  E. Supabase-unconfigured boot (no SUPABASE_URL / SERVICE_ROLE_KEY)
//     -> publish still 201, JSON-only (stub gains no row).
// Publish WITHOUT an attachment (skips the Storage upload step).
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
const TEACHER_ID = 'tch_v1075';
const TEACHER_EMAIL = 'v1075-teacher@test.com';
const STUDENT_ID = 'std_v1075_student';
const STUDENT_EMAIL = 'v1075-student@test.com';
const CAPTAIN_ID = 'std_v1075_captain';
const CAPTAIN_EMAIL = 'v1075-captain@test.com';
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
const PASSWORD = randomTestPassword();
const FK_MESSAGE = 'insert or update on table "assignments" violates foreign key constraint "fk_assignments_teacher"';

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
// Tables the harness needs: students + system_admins (as in v1072),
// teacher_accounts (teacher login lookup + auth-state PATCH) and
// assignments (the dual-write target under test).
type Row = Record<string, unknown>;
const stub = {
  students: new Map<string, Row>(),
  system_admins: new Map<string, Row>(),
  teacher_accounts: new Map<string, Row>(),
  assignments: new Map<string, Row>()
};
// Flipped by phase C so the assignments insert fails like the real
// fk_assignments_teacher violation (Postgres 23503).
const stubFlags = { assignmentsInsertFails: false };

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
      : table === 'assignments' ? stub.assignments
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
      // Phase C: the assignments insert fails exactly like the real
      // fk_assignments_teacher violation (Postgres 23503).
      if (table === 'assignments' && stubFlags.assignmentsInsertFails) {
        await readBody(req);
        return sendJson(res, 409, {
          code: '23503',
          message: FK_MESSAGE,
          details: 'Key (teacher_id) is not present in table "teachers".',
          hint: null
        });
      }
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
function passwordPair() {
  const salt = randomBytes(16).toString('hex');
  const hash = pbkdf2Sync(PASSWORD, salt, 600000, 32, 'sha256').toString('hex');
  return { salt, hash };
}

function seedStudent(id: string, email: string, boardRoll: string, accountType: string, captainStatus: string) {
  const { salt, hash } = passwordPair();
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const students = raw.students as Array<Record<string, unknown>>;
  students.push({
    id,
    name: `Test ${id}`,
    email,
    classRoll: '03',
    boardRoll,
    regNumber: '',
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    shift: 'Day',
    section: 'A2',
    phone: '01800000000',
    accountType,
    captainVerificationStatus: captainStatus,
    attendanceRate: '',
    createdAt: new Date().toISOString(),
    isRegisteredAccount: true,
    emailVerified: true,
    passwordHash: hash,
    passwordSalt: salt,
    passwordHashVersion: 2
  });
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
  stub.students.set(id, {
    id,
    name: `Test ${id}`,
    email,
    class_roll: '03',
    board_roll: boardRoll,
    reg_number: '',
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    shift: 'Day',
    section: 'A2',
    phone: '01800000000',
    account_type: accountType,
    captain_verification_status: captainStatus,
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

// Verified teacher, Day shift, semester 4, section A2 — matches the
// publish target exactly, so the cohort authorization passes.
function seedTeacher() {
  const { salt, hash } = passwordPair();
  // pinHash/pinSalt only satisfy the boot load's presence check
  // (teachers without them never enter serverTeachers); the password
  // is the real credential and the Postgres row is authoritative.
  const pinSalt = randomBytes(16).toString('hex');
  const pinHash = pbkdf2Sync('0000', pinSalt, 1000, 32, 'sha256').toString('hex');
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const teachers = (raw.teacherAccounts as Array<Record<string, unknown>>) || [];
  teachers.push({
    id: TEACHER_ID,
    name: 'Test Teacher 1075',
    email: TEACHER_EMAIL,
    emailVerified: true,
    phone: '01900000001',
    college: COLLEGE,
    department: DEPT,
    designation: 'Instructor',
    teachingSubjects: ['Database Management System'],
    semestersTaught: [4],
    shift: 'Day',
    sectionsTaught: ['A2'],
    verificationStatus: 'Verified',
    pinHash,
    pinSalt,
    pinHashVersion: 1,
    passwordHash: hash,
    passwordSalt: salt,
    passwordHashVersion: 2,
    failedPinAttempts: 0,
    lockoutUntil: null,
    createdAt: new Date().toISOString(),
    isRegisteredAccount: true
  });
  raw.teacherAccounts = teachers;
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
  stub.teacher_accounts.set(TEACHER_ID, {
    id: TEACHER_ID,
    name: 'Test Teacher 1075',
    email: TEACHER_EMAIL,
    phone: '01900000001',
    college: COLLEGE,
    department: DEPT,
    designation: 'Instructor',
    teaching_subjects: ['Database Management System'],
    semesters_taught: [4],
    shift: 'Day',
    sections_taught: ['A2'],
    verification_status: 'Verified',
    pin_hash: pinHash,
    pin_salt: pinSalt,
    pin_hash_version: 1,
    password_hash: hash,
    password_salt: salt,
    password_hash_version: 2,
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
    RESEND_API_KEY: 'test-dummy-resend-key-1075',
    CAREERJET_API_KEY: 'test-key-1075',
    CAREERJET_API_BASE_URL: `http://127.0.0.1:${CJ_PORT}/v4/query`
  };
  if (useSupabase) {
    env.SUPABASE_URL = `http://127.0.0.1:${STUB_PORT}`;
    env.SUPABASE_SERVICE_ROLE_KEY = 'test-key-1075';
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

async function loginStudent(email: string): Promise<string> {
  const res = await req('/api/students/login', { method: 'POST', body: { email, password: PASSWORD } });
  check(`login ${email} -> 200 + sessionToken`, res.status === 200 && typeof res.data.sessionToken === 'string', `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  return String(res.data.sessionToken || '');
}

async function loginTeacher(): Promise<string> {
  const res = await req('/api/teachers/login', { method: 'POST', body: { email: TEACHER_EMAIL, password: PASSWORD } });
  check('teacher login -> 200 + sessionToken', res.status === 200 && typeof res.data.sessionToken === 'string', `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  return String(res.data.sessionToken || '');
}

function publishBody(title: string) {
  return {
    title,
    subjectCode: '66664',
    subjectName: 'Database Management System',
    dueDate: '2026-12-31',
    description: 'v1075 harness probe',
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    shift: 'Day',
    section: 'A2'
  };
}

async function listAssignmentTitles(token: string): Promise<string[]> {
  const res = await req('/api/assignments', { token });
  const list = (res.data.assignments as Array<Record<string, unknown>> | undefined) || [];
  return list.map((a) => String(a.title || ''));
}

function storeAssignmentTitles(): string[] {
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const list = (raw.assignments as Array<Record<string, unknown>> | undefined) || [];
  return list.map((a) => String(a.title || ''));
}

async function main() {
  const storeBackup = `/tmp/v1075-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1075-admins-${Date.now()}.json`;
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
    seedStudent(STUDENT_ID, STUDENT_EMAIL, '921075', 'student', 'NotApplied');
    seedStudent(CAPTAIN_ID, CAPTAIN_EMAIL, '921076', 'class_captain', 'Approved');
    seedTeacher();
    const boot = await bootServer(true);
    check('test server booted (Supabase configured)', boot.ready, boot.log().slice(-500));
    if (!boot.ready) {
      console.log(boot.log().slice(-2000));
      return;
    }

    const teacherToken = await loginTeacher();
    const studentToken = await loginStudent(STUDENT_EMAIL);
    const captainToken = await loginStudent(CAPTAIN_EMAIL);

    // ---------- A. Guards unchanged ----------
    const noAuth = await req('/api/assignments', { method: 'POST', body: publishBody('v1075 no-auth probe') });
    check('A1 POST assignment without token -> 401', noAuth.status === 401, `got ${noAuth.status}`);
    const asStudent = await req('/api/assignments', { method: 'POST', token: studentToken, body: publishBody('v1075 student probe') });
    check('A2 POST assignment as plain student -> 403', asStudent.status === 403, `got ${asStudent.status} ${JSON.stringify(asStudent.data).slice(0, 200)}`);
    const noTitle = await req('/api/assignments', { method: 'POST', token: teacherToken, body: { ...publishBody(''), dueDate: '2026-12-31' } });
    check('A3 POST assignment without title -> 400', noTitle.status === 400, `got ${noTitle.status}`);
    const noDue = await req('/api/assignments', { method: 'POST', token: teacherToken, body: { ...publishBody('v1075 no-due probe'), dueDate: '' } });
    check('A4 POST assignment without dueDate -> 400', noDue.status === 400, `got ${noDue.status}`);

    // ---------- B. Happy path (teacher) ----------
    check('B0 stub assignments empty before any publish', stub.assignments.size === 0, `size ${stub.assignments.size}`);
    const happy = await req('/api/assignments', { method: 'POST', token: teacherToken, body: publishBody('v1075 teacher happy path') });
    const happyId = String((happy.data.assignment as Record<string, unknown> | undefined)?.id || '');
    check('B1 teacher publish -> 201', happy.status === 201 && happyId.length > 0, `got ${happy.status} ${JSON.stringify(happy.data).slice(0, 300)}`);
    const happyRow = happyId ? stub.assignments.get(happyId) : undefined;
    check('B2 stub Postgres row exists, teacher_id = teacher id', happyRow !== undefined && happyRow.teacher_id === TEACHER_ID, `got ${JSON.stringify(happyRow)}`);
    check('B3 GET /api/assignments lists it', (await listAssignmentTitles(teacherToken)).includes('v1075 teacher happy path'));

    // ---------- C. Fail-loud ----------
    stubFlags.assignmentsInsertFails = true;
    const failed = await req('/api/assignments', { method: 'POST', token: teacherToken, body: publishBody('v1075 FAIL-LOUD probe') });
    check('C1 Postgres failure -> 500, NOT 201', failed.status === 500, `got ${failed.status} ${JSON.stringify(failed.data).slice(0, 300)}`);
    check('C2 error body names the FK failure', String(failed.data.error || '').includes('fk_assignments_teacher'), `got ${JSON.stringify(failed.data).slice(0, 300)}`);
    check('C3 rollback: GET /api/assignments has no trace of it', !(await listAssignmentTitles(teacherToken)).includes('v1075 FAIL-LOUD probe'));
    check('C4 rollback: JSON store file has no trace of it', !storeAssignmentTitles().includes('v1075 FAIL-LOUD probe'));
    check('C5 rollback: stub Postgres has no row for it', ![...stub.assignments.values()].some((r) => r.title === 'v1075 FAIL-LOUD probe'));
    stubFlags.assignmentsInsertFails = false;
    const retry = await req('/api/assignments', { method: 'POST', token: teacherToken, body: publishBody('v1075 teacher retry after failure') });
    check('C6 publish works again once Postgres recovers -> 201', retry.status === 201, `got ${retry.status}`);

    // ---------- D. Captain happy path ----------
    const captain = await req('/api/assignments', { method: 'POST', token: captainToken, body: publishBody('v1075 captain happy path') });
    const captainId = String((captain.data.assignment as Record<string, unknown> | undefined)?.id || '');
    check('D1 captain publish -> 201', captain.status === 201 && captainId.length > 0, `got ${captain.status} ${JSON.stringify(captain.data).slice(0, 300)}`);
    const captainRow = captainId ? stub.assignments.get(captainId) : undefined;
    check('D2 stub Postgres row teacher_id = captain student id', captainRow !== undefined && captainRow.teacher_id === CAPTAIN_ID, `got ${JSON.stringify(captainRow)}`);
    check('D3 GET /api/assignments (captain) lists it', (await listAssignmentTitles(captainToken)).includes('v1075 captain happy path'));
    check('D4 stub holds exactly 3 rows (B1 + C6 + D1)', stub.assignments.size === 3, `size ${stub.assignments.size}`);

    await killServer(boot.server);

    // ---------- E. Supabase-unconfigured boot -> 201, JSON-only ----------
    const boot2 = await bootServer(false);
    check('E0 test server booted (Supabase unconfigured)', boot2.ready, boot2.log().slice(-500));
    if (boot2.ready) {
      const teacherToken2 = await loginTeacher();
      const jsonOnly = await req('/api/assignments', { method: 'POST', token: teacherToken2, body: publishBody('v1075 JSON-only probe') });
      check('E1 publish without Supabase -> 201', jsonOnly.status === 201, `got ${jsonOnly.status} ${JSON.stringify(jsonOnly.data).slice(0, 300)}`);
      check('E2 GET lists it (JSON store)', (await listAssignmentTitles(teacherToken2)).includes('v1075 JSON-only probe'));
      check('E3 stub Postgres gained no row (JSON-only path)', stub.assignments.size === 3, `size ${stub.assignments.size} titles: ${[...stub.assignments.values()].map((r) => String(r.title)).join(' | ')} | boot2 log tail: ${boot2.log().slice(-800)}`);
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
