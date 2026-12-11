// v1.0.53 test harness — run with:  npx tsx scripts/test_v1053.ts
// Boots a local test server (PORT=3100, NODE_ENV=production) with the
// REAL store files backed up first, runs the v1.0.53 checks, kills the
// server, and restores the store files byte-identical (verified by md5).
// Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER pkill -f tsx.
//
// BUG UNDER TEST (live 2026-12-02 ~05:07): in the ProfileSetupGate the
// email step showed a green "Verified" badge, but the wizard stayed
// stuck on step 1 and no password field ever appeared. Root cause,
// confirmed in code before fixing:
//   1. POST /api/auth/session never returned emailVerified/hasPassword,
//      and refreshSessionFlags merged only needsSetup/profileIncomplete
//      — so userProfile.emailVerified (which the gate's step-1
//      condition reads) stayed false forever after a verify.
//   2. studentNeedsSetup/teacherNeedsSetup returned true
//      unconditionally for authMethod 'migration', and that authMethod
//      is sticky across refreshes — needsSetup could never clear.
//   3. applyTeacherSession never copied emailVerified into the
//      teacher's userProfile view, so a teacher could NEVER pass step 1.
//   4. Teachers have no /api/auth/session refresh at all (403) —
//      their flags now ride on GET /api/auth/me.
// The harness drives the exact gate sequence at the API level and
// asserts the flags the gate depends on clear at each step.
//
// The server boots with RESEND_API_KEY explicitly empty, so no real
// email is ever sent: verification codes are seeded directly into the
// store file BEFORE each boot (the running server only reads the file
// at boot), with code hashes computed the same way the server does
// (SHA-256 hex). Migration accounts are seeded the same way, with
// PBKDF2 v2 (100,000-iteration) PIN hashes.
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes, pbkdf2Sync } from 'node:crypto';

const BASE = 'http://127.0.0.1:3100';
const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const COLLEGE = 'Barishal Polytechnic Institute';
const DEPT = 'Computer Science and Technology (CST)';

const EMAIL_M = 'v1053-m@test.com';
const EMAIL_U = 'v1053-u@test.com';
const EMAIL_V = 'v1053-v@test.com';
const EMAIL_T = 'v1053-t@test.com';
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

const PASS_M = randomTestPassword();
const PASS_T = randomTestPassword();
const PIN = '4321';
const ROLL_M = '920200';
const ROLL_U = '920201';
const ROLL_V = '920202';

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
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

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
  return { status: res.status, data };
}

// The gate's step-1 condition, exactly as ProfileSetupGate computes it:
//   needsEmail = needsSetup === true && emailVerified !== true
// A step-1 condition of false means the gate shows the password step.
function gateStepIsEmail(flags: { needsSetup?: boolean; emailVerified?: boolean }) {
  return flags.needsSetup === true && flags.emailVerified !== true;
}

function seedCodes(verify: { email: string; code: string; expiresInMs?: number }[]) {
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const vMap = (raw.emailVerifications && typeof raw.emailVerifications === 'object'
    ? raw.emailVerifications
    : {}) as Record<string, unknown>;
  for (const e of verify) {
    vMap[e.email] = {
      email: e.email,
      codeHash: sha256(e.code),
      expiresAt: Date.now() + (e.expiresInMs ?? 10 * 60 * 1000),
      attempts: 0,
      verifiedAt: null,
      verifiedUntil: null
    };
  }
  raw.emailVerifications = vMap;
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
}

function pinHash(pin: string) {
  const salt = randomBytes(16).toString('hex');
  return { pinHash: pbkdf2Sync(pin, salt, 100000, 32, 'sha256').toString('hex'), pinSalt: salt, pinHashVersion: 2 };
}

// Seed PIN-only (pre-v1.0.52) students: no password, empty academic
// fields. M is unverified (the live bug), U stays unverified (the
// regression control), V is already verified in the file (mount case).
function seedMigrationStudents() {
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const students = (raw.students as Record<string, unknown>[]) || [];
  const mk = (id: string, email: string, roll: string, verified: boolean) => ({
    id,
    name: 'Migration User',
    email,
    emailVerified: verified,
    classRoll: '',
    boardRoll: roll,
    regNumber: '',
    college: '',
    department: '',
    semester: 1,
    shift: 'Morning',
    section: 'A1',
    phone: '',
    accountType: 'student',
    captainVerificationStatus: 'NotApplied',
    attendanceRate: '',
    createdAt: new Date().toISOString(),
    isRegisteredAccount: true,
    ...pinHash(PIN)
  });
  students.push(mk('std_v1053_migration', EMAIL_M, ROLL_M, false));
  students.push(mk('std_v1053_unverified', EMAIL_U, ROLL_U, false));
  students.push(mk('std_v1053_preverified', EMAIL_V, ROLL_V, true));
  raw.students = students;
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
}

// Seed a PIN-only teacher: no password, unverified email, already
// admin-Verified so the migration login is not 403. Boot loads
// teacherAccounts rows into serverTeachers only when they carry a PIN
// hash, which this seed has.
function seedMigrationTeacher() {
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const teachers = (raw.teacherAccounts as Record<string, unknown>[]) || [];
  teachers.push({
    id: 'tch_v1053_migration',
    name: 'Migration Teacher',
    email: EMAIL_T,
    phone: '01800000003',
    college: '',
    department: '',
    designation: '',
    teachingSubjects: [],
    semestersTaught: [],
    shift: 'Day',
    sectionsTaught: [],
    verificationStatus: 'Verified',
    emailVerified: false,
    failedPinAttempts: 0,
    lockoutUntil: null,
    createdAt: new Date().toISOString(),
    isRegisteredAccount: true,
    ...pinHash(PIN)
  });
  raw.teacherAccounts = teachers;
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
}

async function bootServer(): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: '3100', NODE_ENV: 'production', RESEND_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout?.on('data', d => { serverLog += String(d); });
  server.stderr?.on('data', d => { serverLog += String(d); });
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/admin/pin-status`);
      if (r.status === 200) { ready = true; break; }
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 1000));
  }
  return { server, ready, log: () => serverLog };
}

async function killServer(server: ChildProcess) {
  try { server.kill('SIGTERM'); } catch { /* already dead */ }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await fetch(`${BASE}/api/admin/pin-status`, { signal: AbortSignal.timeout(500) });
      await new Promise(r => setTimeout(r, 300));
    } catch {
      return; // port closed — safe to boot the next phase
    }
  }
  const { execSync } = await import('node:child_process');
  try { execSync('fuser -k 3100/tcp', { stdio: 'ignore' }); } catch { /* nothing held it */ }
  await new Promise(r => setTimeout(r, 1000));
  try { server.kill('SIGKILL'); } catch { /* already dead */ }
}

// The exact body refreshSessionFlags sends for the student refresh.
function sessionRefreshBody(userId: string, email: string, boardRoll: string) {
  return {
    userId,
    role: 'student',
    name: 'Migration User',
    email,
    college: '',
    department: '',
    boardRoll,
    classRoll: boardRoll.slice(-2) || '01',
    regNumber: '',
    semester: 1,
    shift: 'Morning',
    section: 'A1'
  };
}

function completeProfileBody(boardRoll: string) {
  return {
    boardRoll,
    regNumber: '',
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    shift: 'Day',
    section: 'A2',
    phone: '01800000001',
    session: '2023-2024'
  };
}

// ---------- Boot 1: the live bug, reproduced at the API level ----------
// Migration login → verify email → PATCH /api/me/email → session
// refresh. Before the fix the refresh never carried emailVerified, so
// the gate's step-1 condition stayed true forever.
async function phase1() {
  console.log('Phase 1 — student gate: reproduce + advance + full flow');
  let res;
  // Migration login: needsSetup, unverified, no password.
  const mLogin = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_M, pin: PIN } });
  check('migration roll+PIN login → 200 + needsSetup', mLogin.status === 200 && !!mLogin.data.sessionToken && mLogin.data.needsSetup === true, `got ${mLogin.status} ${JSON.stringify(mLogin.data).slice(0, 160)}`);
  const tokenM = mLogin.data.sessionToken as string;
  const userIdM = mLogin.data.account?.id as string;
  // (a) ROOT CAUSE: the refresh response now carries the flags the
  // gate reads. Before the fix these fields were absent entirely.
  // NOTE: a refresh ROTATES the token — the old token stops working,
  // so every refresh below updates the token (as refreshSessionFlags
  // does in the client via setAuthToken).
  let token = tokenM;
  res = await req('/api/auth/session', { method: 'POST', token, body: sessionRefreshBody(userIdM, EMAIL_M, ROLL_M) });
  if (res.data.sessionToken) token = res.data.sessionToken as string;
  check('(a) refresh BEFORE verify carries emailVerified=false + hasPassword=false', res.status === 200 && res.data.emailVerified === false && res.data.hasPassword === false && res.data.needsSetup === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  check('(a) gate step-1 condition true before verify (stuck, as reported)', gateStepIsEmail({ needsSetup: res.data.needsSetup, emailVerified: res.data.emailVerified }) === true);
  // (b) Fresh verify in the same session: code → PATCH → refresh.
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: EMAIL_M, code: '333333' } });
  check('(b) verify migration email code → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/me/email', { method: 'PATCH', token, body: { email: EMAIL_M } });
  check('(b) PATCH /api/me/email → 200 + emailVerified true', res.status === 200 && res.data.emailVerified === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  res = await req('/api/auth/session', { method: 'POST', token, body: sessionRefreshBody(userIdM, EMAIL_M, ROLL_M) });
  if (res.data.sessionToken) token = res.data.sessionToken as string;
  check('(b) refresh AFTER verify: emailVerified=true, needsSetup still true (password pending), hasPassword=false', res.status === 200 && res.data.emailVerified === true && res.data.needsSetup === true && res.data.hasPassword === false, `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  check('(b) gate step-1 condition FALSE after verify → password step (the fix)', gateStepIsEmail({ needsSetup: res.data.needsSetup, emailVerified: res.data.emailVerified }) === false);
  // (d) Full flow: set password → flags clear → complete profile.
  res = await req('/api/auth/password/set', { method: 'POST', token, body: { password: PASS_M, confirmPassword: PASS_M } });
  check('(d) set password → 200', res.status === 200, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  res = await req('/api/auth/session', { method: 'POST', token, body: sessionRefreshBody(userIdM, EMAIL_M, ROLL_M) });
  if (res.data.sessionToken) token = res.data.sessionToken as string;
  check('(d) refresh after password: needsSetup=false, emailVerified=true, hasPassword=true', res.status === 200 && res.data.needsSetup === false && res.data.emailVerified === true && res.data.hasPassword === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  res = await req('/api/me/profile', { method: 'PATCH', token, body: completeProfileBody(ROLL_M) });
  check('(d) complete profile → 200 + profileIncomplete false', res.status === 200 && res.data.profileIncomplete === false && res.data.needsSetup === false, `got ${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
  res = await req('/api/routines', { token });
  check('(d) completed session GET /api/routines → 200', res.status === 200, `got ${res.status}`);
  const login = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_M, password: PASS_M } });
  check('(d) fresh password login → 200 + clean flags', login.status === 200 && login.data.needsSetup === false && login.data.profileIncomplete === false, `got ${login.status} ${JSON.stringify(login.data).slice(0, 160)}`);
  res = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_M, pin: PIN } });
  check('(f) PIN login after password set → 401', res.status === 401, `got ${res.status}`);
}

// ---------- Boot 2: teacher gate + unverified regression ----------
// The teacher's flags ride on GET /api/auth/me (teachers have no
// /api/auth/session refresh — it 403s the teacher role).
async function phase2() {
  console.log('Phase 2 — teacher gate + unverified-email regression');
  let res;
  const tLogin = await req('/api/teachers/login', { method: 'POST', body: { phoneOrEmail: EMAIL_T, pin: PIN } });
  check('teacher migration login → 200 + needsSetup', tLogin.status === 200 && !!tLogin.data.sessionToken && tLogin.data.needsSetup === true, `got ${tLogin.status} ${JSON.stringify(tLogin.data).slice(0, 200)}`);
  const tokenT = tLogin.data.sessionToken as string;
  // /api/auth/me now returns the gate flags for the live teacher record.
  res = await req('/api/auth/me', { token: tokenT });
  check('teacher /api/auth/me BEFORE verify: emailVerified=false, needsSetup=true, hasPassword=false', res.status === 200 && res.data.emailVerified === false && res.data.needsSetup === true && res.data.hasPassword === false, `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  check('teacher gate step-1 condition true before verify', gateStepIsEmail({ needsSetup: res.data.needsSetup, emailVerified: res.data.emailVerified }) === true);
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: EMAIL_T, code: '222222' } });
  check('verify teacher email code → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/me/email', { method: 'PATCH', token: tokenT, body: { email: EMAIL_T } });
  check('teacher PATCH /api/me/email → 200 + emailVerified true', res.status === 200 && res.data.emailVerified === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  res = await req('/api/auth/me', { token: tokenT });
  check('teacher /api/auth/me AFTER verify: emailVerified=true, needsSetup still true, hasPassword=false', res.status === 200 && res.data.emailVerified === true && res.data.needsSetup === true && res.data.hasPassword === false, `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  check('teacher gate step-1 condition FALSE after verify → password step', gateStepIsEmail({ needsSetup: res.data.needsSetup, emailVerified: res.data.emailVerified }) === false);
  res = await req('/api/auth/password/set', { method: 'POST', token: tokenT, body: { password: PASS_T, confirmPassword: PASS_T } });
  check('teacher set password → 200', res.status === 200, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  res = await req('/api/auth/me', { token: tokenT });
  check('teacher /api/auth/me after password: needsSetup=false, hasPassword=true', res.status === 200 && res.data.needsSetup === false && res.data.hasPassword === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  res = await req('/api/teachers/profile', { method: 'PUT', token: tokenT, body: { phone: '01800000002', college: COLLEGE, department: DEPT, designation: 'Instructor (Tech)', teachingSubjects: ['28541 — Java Programming'], semestersTaught: [4], shift: 'Day', sectionsTaught: ['A2'] } });
  check('teacher complete profile → 200 + profileIncomplete false', res.status === 200 && res.data.profileIncomplete === false, `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  const login = await req('/api/teachers/login', { method: 'POST', body: { email: EMAIL_T, password: PASS_T } });
  check('teacher password login → 200 + clean flags', login.status === 200 && login.data.needsSetup === false && login.data.profileIncomplete === false, `got ${login.status} ${JSON.stringify(login.data).slice(0, 160)}`);

  // (e) REGRESSION: an unverified email must still block at step 1.
  const uLogin = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_U, pin: PIN } });
  check('(e) unverified migration login → 200 + needsSetup', uLogin.status === 200 && !!uLogin.data.sessionToken && uLogin.data.needsSetup === true, `got ${uLogin.status} ${JSON.stringify(uLogin.data).slice(0, 160)}`);
  const tokenU = uLogin.data.sessionToken as string;
  const userIdU = uLogin.data.account?.id as string;
  res = await req('/api/auth/session', { method: 'POST', token: tokenU, body: sessionRefreshBody(userIdU, EMAIL_U, ROLL_U) });
  let tokenU2 = tokenU;
  if (res.data.sessionToken) tokenU2 = res.data.sessionToken as string;
  check('(e) refresh for unverified account: emailVerified=false, needsSetup=true', res.status === 200 && res.data.emailVerified === false && res.data.needsSetup === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  check('(e) gate step-1 condition TRUE for unverified email (still blocks)', gateStepIsEmail({ needsSetup: res.data.needsSetup, emailVerified: res.data.emailVerified }) === true);
  // The unchanged-email case is a no-op success by design (it must NOT
  // set emailVerified) — the gate must not advance on a bare 200, only
  // on emailVerified:true in the response.
  res = await req('/api/me/email', { method: 'PATCH', token: tokenU2, body: { email: EMAIL_U } });
  check('(e) PATCH unchanged unverified email → 200 but NO emailVerified field', res.status === 200 && res.data.emailVerified !== true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  res = await req('/api/auth/session', { method: 'POST', token: tokenU2, body: sessionRefreshBody(userIdU, EMAIL_U, ROLL_U) });
  if (res.data.sessionToken) tokenU2 = res.data.sessionToken as string;
  check('(e) refresh after no-op PATCH: still emailVerified=false, needsSetup=true (gate still blocks)', res.status === 200 && res.data.emailVerified === false && res.data.needsSetup === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  res = await req('/api/me/email', { method: 'PATCH', token: tokenU2, body: { email: 'v1053-u2@test.com' } });
  check('(e) PATCH to a CHANGED email without verification → 400', res.status === 400, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: EMAIL_U, code: '000000' } });
  check('(e) wrong verification code → 400', res.status === 400, `got ${res.status}`);
}

// ---------- Boot 3: already-verified email at gate mount ----------
// V was verified before this boot (seeded emailVerified:true in the
// file, no password). A migration login must hand the gate an
// emailVerified=true profile, so it starts at the password step.
async function phase3() {
  console.log('Phase 3 — already-verified email at gate mount');
  const vLogin = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_V, pin: PIN } });
  check('(c) pre-verified migration login → 200 + account.emailVerified=true', vLogin.status === 200 && !!vLogin.data.sessionToken && vLogin.data.account?.emailVerified === true, `got ${vLogin.status} ${JSON.stringify(vLogin.data).slice(0, 200)}`);
  check('(c) pre-verified login: needsSetup=true (password pending), hasPassword=false', vLogin.data.needsSetup === true && vLogin.data.account?.hasPassword === false, `got needsSetup=${vLogin.data.needsSetup} hasPassword=${vLogin.data.account?.hasPassword}`);
  check('(c) gate step-1 condition FALSE at mount → password step', gateStepIsEmail({ needsSetup: vLogin.data.needsSetup, emailVerified: vLogin.data.account?.emailVerified }) === false);
  const tokenV = vLogin.data.sessionToken as string;
  const userIdV = vLogin.data.account?.id as string;
  const res = await req('/api/auth/session', { method: 'POST', token: tokenV, body: sessionRefreshBody(userIdV, EMAIL_V, ROLL_V) });
  check('(c) refresh for pre-verified account: emailVerified=true, needsSetup=true', res.status === 200 && res.data.emailVerified === true && res.data.needsSetup === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
}

// ---------- Boot / run / restore ----------
async function main() {
  try {
    const { execSync } = await import('node:child_process');
    execSync('fuser -k 3100/tcp', { stdio: 'ignore' });
    await new Promise(r => setTimeout(r, 1000));
  } catch { /* port was free */ }
  const storeBackup = `/tmp/v1053-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1053-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  try {
    // Boot 1 — student gate (M). The migration accounts are seeded now;
    // the store file persists across boots, so later boots reuse them.
    seedCodes([{ email: EMAIL_M, code: '333333' }]);
    seedMigrationStudents();
    seedMigrationTeacher();
    let boot = await bootServer();
    check('test server booted (phase 1)', boot.ready, boot.log().slice(-500));
    if (boot.ready) await phase1();
    await killServer(boot.server);

    // Boot 2 — teacher gate (T) + unverified regression (U).
    seedCodes([{ email: EMAIL_T, code: '222222' }]);
    boot = await bootServer();
    check('test server booted (phase 2)', boot.ready, boot.log().slice(-500));
    if (boot.ready) await phase2();
    await killServer(boot.server);

    // Boot 3 — already-verified mount case (V, seeded verified).
    boot = await bootServer();
    check('test server booted (phase 3)', boot.ready, boot.log().slice(-500));
    if (boot.ready) await phase3();
    await killServer(boot.server);
  } finally {
    if (storeExisted) copyFileSync(storeBackup, STORE);
    if (adminsExisted) copyFileSync(adminsBackup, ADMINS);
    const storeMd5After = storeExisted ? md5(STORE) : '';
    const adminsMd5After = adminsExisted ? md5(ADMINS) : '';
    check('store file byte-identical after tests', storeMd5After === storeMd5Before, `${storeMd5Before} vs ${storeMd5After}`);
    check('admins file byte-identical after tests', adminsMd5After === adminsMd5Before, `${adminsMd5Before} vs ${adminsMd5After}`);
  }
  console.log(`\nTOTAL: ${pass} passed, ${fail} failed${failures.length ? ` — failed: ${failures.join('; ')}` : ''}`);
  process.exit(fail ? 1 : 0);
}

main().catch(err => {
  console.error('Harness crashed:', err);
  process.exit(2);
});
