// v1.0.78 harness — account-deletion erase must also delete the
// teacher's directory contacts from Postgres (eraseAccountFromSupabase).
//
// The Sakibur Rahman case (2026-12-07): his account was hard-erased on
// approval, but his Teacher Contacts entry came back after the next
// server restart. Root cause: hardEraseAccountData only deletes the
// contact from the in-memory Map; eraseAccountFromSupabase never
// deleted the `teacher_contacts` row, and the boot loader reloads the
// directory from Postgres into the Map on every start.
//
// Run: npx tsx scripts/test_v1078.ts (exit 0 = all green).
//
// Covers (local test server PORT=3100 + in-process stub PostgREST 3211
// + stub CareerJet 3212, same pattern as scripts/test_v1076.ts):
//  A. Teacher deletion: approve -> stub records DELETE
//     /rest/v1/teacher_contacts?teacher_id=eq.<teacherId>, the approve
//     response reports extraTablesErased['teacher_contacts.teacher_id']
//     = 1, and GET /api/teacher-contacts no longer lists the contact.
//  B. Student deletion: approve -> NO delete touches teacher_contacts
//     (the eraseSteps accountTypes guard) and the other teacher's
//     contact is still listed.
//  C. No resurrection: after a server reboot the deleted teacher's
//     contact stays gone (the Postgres row is really gone) while the
//     other teacher's contact is still loaded by the boot loader.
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
const ADMIN_EMAIL = 'v1078-admin@test.com';
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
const ADMIN_PASSWORD = randomTestPassword();
const TEACHER1_ID = 'tch_v1078_one';
const TEACHER1_EMAIL = 'v1078-one@test.com';
const TEACHER2_ID = 'tch_v1078_two';
const TEACHER2_EMAIL = 'v1078-two@test.com';
const STUDENT_ID = 'std_v1078_one';
const STUDENT_EMAIL = 'v1078-student@test.com';
const PASSWORD = randomTestPassword();
const CONTACT1_ID = 'tct_v1078_one';
const CONTACT2_ID = 'tct_v1078_two';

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

function md5(path: string): string {
  return createHash('md5').update(readFileSync(path)).digest('hex');
}

async function req(path: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const res = await fetch(`${BASE}${path}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data: data as Record<string, unknown> };
}

// ---------- Stub PostgREST ----------
// teacher_contacts is a real map (not the empty fallback): the boot
// loader reads it, and the erase DELETE must return the deleted rows
// so deleteRecordsByColumnToSupabase reports a count > 0.
type Row = Record<string, unknown>;
const stub = {
  students: new Map<string, Row>(),
  system_admins: new Map<string, Row>(),
  teacher_accounts: new Map<string, Row>(),
  teacher_contacts: new Map<string, Row>()
};
// Every DELETE the erase sends to teacher_contacts, as the raw filter.
const contactDeletes: string[] = [];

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
    const table = url.pathname.replace('/rest/v1/', '').split('/')[0];
    const accept = String(req.headers.accept || '');
    const single = accept.includes('vnd.pgrst.object+json');
    const select = url.searchParams.get('select');
    const map =
      table === 'students' ? stub.students
      : table === 'system_admins' ? stub.system_admins
      : table === 'teacher_accounts' ? stub.teacher_accounts
      : table === 'teacher_contacts' ? stub.teacher_contacts
      : null;
    if (!map) {
      if (req.method === 'GET') return sendJson(res, 200, single ? null : []);
      if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE') return sendJson(res, 200, single ? {} : []);
      return sendJson(res, 200, []);
    }
    const filters = parseFilters(url.searchParams);
    if (req.method === 'GET') {
      const rows = [...map.values()].filter((r) => rowMatches(r, filters)).map((r) => project(r, select));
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
      const targets = [...map.values()].filter((r) => rowMatches(r, filters));
      if (table === 'teacher_contacts') {
        contactDeletes.push(`${table}?${filters.map((f) => `${f.col}=${f.op}.${f.val}`).join('&')}`);
      }
      for (const target of targets) map.delete(String(target.id));
      // Return the deleted rows so the helper reports a real count.
      return sendJson(res, 200, targets.map((r) => project(r, select)));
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
const cjServer = createServer((_req, res) => {
  sendJson(res, 200, { jobs: [] });
});

async function startCareerjetStub(): Promise<void> {
  await new Promise<void>((resolve) => cjServer.listen(CJ_PORT, '127.0.0.1', () => resolve()));
}

// ---------- Seeds ----------
function passwordPair(pw: string) {
  const salt = randomBytes(16).toString('hex');
  const hash = pbkdf2Sync(pw, salt, 600000, 32, 'sha256').toString('hex');
  return { salt, hash };
}

function pinPair() {
  const salt = randomBytes(16).toString('hex');
  const hash = pbkdf2Sync('1234', salt, 1000, 32, 'sha256').toString('hex');
  return { salt, hash };
}

function readStore(): Record<string, unknown> {
  return JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
}

function seedAdmin() {
  const { salt, hash } = passwordPair(ADMIN_PASSWORD);
  const id = 'sysadmin_v1078';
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

function seedTeacher(id: string, email: string) {
  const pin = pinPair();
  const pw = passwordPair(PASSWORD);
  const raw = readStore();
  const teachers = (raw.teacherAccounts as Array<Record<string, unknown>>) || [];
  teachers.push({
    id, name: `Test Teacher ${id}`, email, emailVerified: true,
    phone: '01900000001', college: COLLEGE, department: DEPT,
    designation: 'Instructor', teachingSubjects: ['Java Programming'],
    semestersTaught: [4], shift: 'Day', sectionsTaught: ['A2'],
    verificationStatus: 'Verified',
    pinHash: pin.hash, pinSalt: pin.salt, pinHashVersion: 1,
    passwordHash: pw.hash, passwordSalt: pw.salt, passwordHashVersion: 2,
    failedPinAttempts: 0, lockoutUntil: null,
    createdAt: new Date().toISOString(), isRegisteredAccount: true
  });
  raw.teacherAccounts = teachers;
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
  stub.teacher_accounts.set(id, {
    id, name: `Test Teacher ${id}`, email, phone: '01900000001',
    college: COLLEGE, department: DEPT, designation: 'Instructor',
    teaching_subjects: ['Java Programming'], semesters_taught: [4],
    shift: 'Day', sections_taught: ['A2'], verification_status: 'Verified',
    pin_hash: pin.hash, pin_salt: pin.salt, pin_hash_version: 1,
    password_hash: pw.hash, password_salt: pw.salt, password_hash_version: 2,
    failed_pin_attempts: 0, lockout_until: null,
    created_at: new Date().toISOString(), admin_notes: null,
    is_guide_teacher: false, guide_teacher_cohort: null,
    consent_accepted: null, consent_version: null, consent_at: null
  });
}

function seedStudent() {
  const { salt, hash } = passwordPair(PASSWORD);
  const raw = readStore();
  const students = raw.students as Array<Record<string, unknown>>;
  students.push({
    id: STUDENT_ID, name: `Test ${STUDENT_ID}`, email: STUDENT_EMAIL,
    classRoll: '03', boardRoll: '921078', regNumber: '', college: COLLEGE,
    department: DEPT, semester: 4, shift: 'Day', section: 'A2',
    phone: '01800000000', accountType: 'student',
    captainVerificationStatus: 'NotApplied', attendanceRate: '',
    createdAt: new Date().toISOString(), isRegisteredAccount: true,
    emailVerified: true, passwordHash: hash, passwordSalt: salt, passwordHashVersion: 2
  });
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
  stub.students.set(STUDENT_ID, {
    id: STUDENT_ID, name: `Test ${STUDENT_ID}`, email: STUDENT_EMAIL,
    class_roll: '03', board_roll: '921078', reg_number: '', college: COLLEGE,
    department: DEPT, semester: 4, shift: 'Day', section: 'A2',
    phone: '01800000000', account_type: 'student',
    captain_verification_status: 'NotApplied', attendance_rate: null,
    pin_hash: null, pin_salt: null, pin_hash_version: null,
    password_hash: hash, password_salt: salt, password_hash_version: 2,
    consent_accepted: null, consent_version: null, consent_at: null,
    enrolled_subjects: null, academic_session: null, regulation: null,
    identity_edit_count: null, email_verified: true, photo_url: null,
    notification_preferences: null, failed_pin_attempts: 0,
    lockout_until: null, is_registered_account: true, auth_user_id: null,
    created_at: new Date().toISOString(), updated_at: null
  });
}

// The Sakibur-shaped fixture: a contact row as toTeacherContactRow writes
// it — indexed columns plus the full contact document in `data`.
function seedContact(contactId: string, teacherId: string) {
  const contact = {
    id: contactId, teacherId, name: `Contact ${teacherId}`,
    designation: 'Instructor', college: COLLEGE, department: DEPT,
    courses: [{ name: 'Java Programming', code: '28541' }],
    semesters: [4], room: 'Academic Bldg 2', phone: '01900000001',
    email: `${teacherId}@test.com`, consultingHours: 'Mon & Wed 11:00 AM - 01:00 PM',
    isArchived: false, createdAt: new Date().toISOString()
  };
  stub.teacher_contacts.set(contactId, {
    id: contactId, teacher_id: teacherId, name: contact.name,
    college: COLLEGE, department: DEPT, is_archived: false,
    data: contact, created_at: new Date().toISOString(), updated_at: null
  });
}

async function bootServer(): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    PORT: '3100',
    NODE_ENV: 'production',
    RESEND_API_KEY: 'test-resend-key',
    CAREERJET_API_KEY: 'test-careerjet-key',
    CAREERJET_API_BASE_URL: `http://127.0.0.1:${CJ_PORT}/v4/query`,
    SUPABASE_URL: `http://127.0.0.1:${STUB_PORT}`,
    SUPABASE_SERVICE_ROLE_KEY: 'test-key-1078'
  };
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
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
      return;
    }
  }
  const { execSync } = await import('node:child_process');
  try { execSync('fuser -k 3100/tcp', { stdio: 'ignore' }); } catch { /* nothing held it */ }
  await new Promise((r) => setTimeout(r, 1000));
  try { server.kill('SIGKILL'); } catch { /* already dead */ }
  try {
    await fetch(`${BASE}/api/admin/pin-status`, { signal: AbortSignal.timeout(1000) });
    throw new Error('killServer: port 3100 still answering after SIGTERM + fuser — refusing to boot the next phase against a stale server');
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('killServer:')) throw err;
    return;
  }
}

async function loginAdmin(): Promise<string> {
  const res = await req('/api/admin/login', { method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  check('admin login -> 200 + sessionToken', res.status === 200 && typeof res.data.sessionToken === 'string', `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  return String(res.data.sessionToken || '');
}

async function loginTeacher(email: string): Promise<string> {
  const res = await req('/api/teachers/login', { method: 'POST', body: { email, password: PASSWORD } });
  check(`teacher login ${email} -> 200 + sessionToken`, res.status === 200 && typeof res.data.sessionToken === 'string', `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  return String(res.data.sessionToken || '');
}

async function loginStudent(): Promise<string> {
  const res = await req('/api/students/login', { method: 'POST', body: { email: STUDENT_EMAIL, password: PASSWORD } });
  check('student login -> 200 + sessionToken', res.status === 200 && typeof res.data.sessionToken === 'string', `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  return String(res.data.sessionToken || '');
}

async function listContacts(token: string): Promise<Array<Record<string, unknown>>> {
  const res = await req('/api/teacher-contacts', { token });
  if (res.status !== 200) return [];
  return (res.data.contacts as Array<Record<string, unknown>>) || [];
}

async function waitForContacts(token: string, want: string[], timeoutMs = 15000): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + timeoutMs;
  let list: Array<Record<string, unknown>> = [];
  while (Date.now() < deadline) {
    list = await listContacts(token);
    const ids = list.map((c) => String(c.id));
    if (want.every((w) => ids.includes(w))) return list;
    await new Promise((r) => setTimeout(r, 500));
  }
  return list;
}

async function fileAndApprove(token: string, adminToken: string): Promise<Record<string, unknown>> {
  const filed = await req('/api/me/deletion-request', { method: 'POST', token, body: { reason: 'v1078 test deletion' } });
  check('file deletion request -> 201 + requestId', (filed.status === 201 || filed.status === 200) && typeof filed.data.requestId === 'string', `got ${filed.status} ${JSON.stringify(filed.data).slice(0, 300)}`);
  const requestId = String(filed.data.requestId);
  const approved = await req(`/api/admin/deletion-requests/${encodeURIComponent(requestId)}/approve`, { method: 'POST', token: adminToken, body: {} });
  check(`approve request ${requestId} -> 200`, approved.status === 200, `got ${approved.status} ${JSON.stringify(approved.data).slice(0, 300)}`);
  return approved.data;
}

async function main() {
  const storeBackup = `/tmp/v1078-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1078-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  await startStub();
  await startCareerjetStub();
  let boot: { server: ChildProcess; ready: boolean; log: () => string } | null = null;
  try {
    seedStudent();
    seedAdmin();
    seedTeacher(TEACHER1_ID, TEACHER1_EMAIL);
    seedTeacher(TEACHER2_ID, TEACHER2_EMAIL);
    seedContact(CONTACT1_ID, TEACHER1_ID);
    seedContact(CONTACT2_ID, TEACHER2_ID);

    boot = await bootServer();
    check('test server booted (Supabase configured)', boot.ready, boot.log().slice(-500));
    if (!boot.ready) {
      console.log(boot.log().slice(-2000));
      return;
    }

    let adminToken = await loginAdmin();
    const t1Token = await loginTeacher(TEACHER1_EMAIL);

    // Boot loader must have pulled both contacts from the stub.
    const loaded = await waitForContacts(adminToken, [CONTACT1_ID, CONTACT2_ID]);
    check('boot loader loaded both contacts from Postgres', loaded.some((c) => c.id === CONTACT1_ID) && loaded.some((c) => c.id === CONTACT2_ID), `got ${JSON.stringify(loaded.map((c) => c.id))}`);

    // ---------- A. Teacher deletion erases the contact row ----------
    const deletesBefore = contactDeletes.length;
    const approvedA = await fileAndApprove(t1Token, adminToken);
    const supabaseA = approvedA.supabase as Record<string, unknown> | undefined;
    const erasedA = (supabaseA?.extraTablesErased as Record<string, number> | undefined) || {};
    check('A1 approve response reports teacher_contacts.teacher_id erased = 1', erasedA['teacher_contacts.teacher_id'] === 1, `got ${JSON.stringify(erasedA)}`);
    const newDeletes = contactDeletes.slice(deletesBefore);
    check('A2 stub saw DELETE on teacher_contacts with teacher_id=eq.<teacher1>', newDeletes.length === 1 && newDeletes[0].includes(`teacher_id=eq.${TEACHER1_ID}`), `got ${JSON.stringify(newDeletes)}`);
    check('A3 stub Postgres row for teacher 1 is gone, teacher 2 remains', !stub.teacher_contacts.has(CONTACT1_ID) && stub.teacher_contacts.has(CONTACT2_ID), `got ${JSON.stringify([...stub.teacher_contacts.keys()])}`);
    const afterA = await listContacts(adminToken);
    check('A4 GET /api/teacher-contacts: teacher 1 gone, teacher 2 listed', !afterA.some((c) => c.id === CONTACT1_ID) && afterA.some((c) => c.id === CONTACT2_ID), `got ${JSON.stringify(afterA.map((c) => c.id))}`);

    // ---------- B. Student deletion must NOT touch teacher_contacts ----------
    const studentToken = await loginStudent();
    const deletesBeforeB = contactDeletes.length;
    await fileAndApprove(studentToken, adminToken);
    check('B1 student deletion sent NO delete to teacher_contacts', contactDeletes.length === deletesBeforeB, `got ${JSON.stringify(contactDeletes.slice(deletesBeforeB))}`);
    const afterB = await listContacts(adminToken);
    check('B2 teacher 2 contact still listed after student deletion', afterB.some((c) => c.id === CONTACT2_ID), `got ${JSON.stringify(afterB.map((c) => c.id))}`);

    // ---------- C. No resurrection after a reboot ----------
    await killServer(boot.server);
    boot = await bootServer();
    check('C0 server rebooted', boot.ready, boot.log().slice(-500));
    if (!boot.ready) {
      console.log(boot.log().slice(-2000));
      return;
    }
    adminToken = await loginAdmin();
    const afterReboot = await waitForContacts(adminToken, [CONTACT2_ID]);
    check('C1 after reboot: teacher 1 contact stays gone', !afterReboot.some((c) => c.id === CONTACT1_ID), `got ${JSON.stringify(afterReboot.map((c) => c.id))}`);
    check('C2 after reboot: teacher 2 contact still loaded by boot loader', afterReboot.some((c) => c.id === CONTACT2_ID), `got ${JSON.stringify(afterReboot.map((c) => c.id))}`);
  } finally {
    if (boot) await killServer(boot.server).catch(() => undefined);
    stubServer.close();
    cjServer.close();
    if (storeExisted) copyFileSync(storeBackup, STORE);
    if (adminsExisted) copyFileSync(adminsBackup, ADMINS);
  }

  console.log(`\n${pass} passed, ${fail} failed${fail ? ` — ${failures.join(', ')}` : ''}`);
  const storeOk = !storeExisted || md5(STORE) === storeMd5Before;
  const adminsOk = !adminsExisted || md5(ADMINS) === adminsMd5Before;
  check('store restored byte-identical', storeOk);
  check('admins restored byte-identical', adminsOk);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
