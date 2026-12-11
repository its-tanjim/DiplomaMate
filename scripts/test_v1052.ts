// v1.0.52 test harness — run with:  npx tsx scripts/test_v1052.ts
// Boots a local test server (PORT=3100, NODE_ENV=production) with the
// REAL store files backed up first, runs the v1.0.52 checks, kills the
// server, and restores the store files byte-identical (verified by md5).
// Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER pkill -f tsx.
//
// The server boots with RESEND_API_KEY explicitly empty, so no real
// email is ever sent: verification + password-reset codes are seeded
// directly into the store file BEFORE each boot (the running server
// only reads the file at boot), with code hashes computed the same way
// the server does (SHA-256 hex). The migration student is seeded the
// same way, with a PBKDF2 v2 (100,000-iteration) PIN hash.
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes, pbkdf2Sync } from 'node:crypto';

const BASE = 'http://127.0.0.1:3100';
const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const COLLEGE = 'Barishal Polytechnic Institute';
const DEPT = 'Computer Science and Technology (CST)';

const EMAIL_A = 'v1052-a@test.com';
const EMAIL_T = 'v1052-t@test.com';
const EMAIL_M = 'v1052-m@test.com';
const EMAIL_Z = 'v1052-z@test.com';
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

const PASS_A = randomTestPassword();
const PASS_A_NEW = randomTestPassword();
const PASS_M = randomTestPassword();
const PASS_T = randomTestPassword();
const PIN_M = '4321';
const ROLL_M = '920200';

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

// Seed verification + reset codes into the store FILE (server reads it
// at boot only). `expiresInMs` may be negative for an expired code.
function seedCodes(verify: { email: string; code: string; expiresInMs?: number }[], reset: { email: string; code: string; expiresInMs?: number }[]) {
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
  const rMap = (raw.passwordResetCodes && typeof raw.passwordResetCodes === 'object'
    ? raw.passwordResetCodes
    : {}) as Record<string, unknown>;
  for (const e of reset) {
    rMap[e.email] = {
      email: e.email,
      codeHash: sha256(e.code),
      expiresAt: Date.now() + (e.expiresInMs ?? 10 * 60 * 1000),
      attempts: 0
    };
  }
  raw.passwordResetCodes = rMap;
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
}

// Seed a PIN-only (pre-v1.0.52) student: no password, unverified email,
// empty academic fields — the migration path must pick this account up.
function seedMigrationStudent() {
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const students = (raw.students as Record<string, unknown>[]) || [];
  const pinSalt = randomBytes(16).toString('hex');
  students.push({
    id: 'std_v1052_migration',
    name: 'Migration User',
    email: EMAIL_M,
    emailVerified: false,
    classRoll: '',
    boardRoll: ROLL_M,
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
    pinHash: pbkdf2Sync(PIN_M, pinSalt, 100000, 32, 'sha256').toString('hex'),
    pinSalt,
    pinHashVersion: 2
  });
  raw.students = students;
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
}

async function bootServer(): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    // No Resend key on purpose — no real email is sent in tests.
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
  // Wait until the port is actually closed before returning — tsx
  // wraps node, so the listener can outlive the wrapper, and the next
  // boot would otherwise hit the OLD server's in-memory store.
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

function studentRegisterBody(email: string, password: string, confirmPassword: string) {
  return {
    name: 'Test Student',
    email,
    password,
    confirmPassword,
    consentAccepted: true,
    consentVersion: '2026-11-26'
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

// ---------- Phase A: new student signup → gate → complete ----------
// ---------- Phase C: password validation ----------
async function phase1a() {
  console.log('Phase 1 — signup, gate, validation, forgot/reset, migration, teacher, setup-pin');

  // (a) Register before verifying → 400.
  let res = await req('/api/students/register', { method: 'POST', body: studentRegisterBody(EMAIL_A, PASS_A, PASS_A) });
  check('(a) register without verified email → 400', res.status === 400, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // (a) Verify, then register → 201 + session minted + profileIncomplete.
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: EMAIL_A, code: '111111' } });
  check('(a) verify signup code → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/students/register', { method: 'POST', body: studentRegisterBody(EMAIL_A, PASS_A, PASS_A) });
  check('(a) register with verified email → 201 + session + profileIncomplete', res.status === 201 && !!res.data.sessionToken && res.data.profileIncomplete === true && res.data.needsSetup === false && res.data.account?.boardRoll === '', `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  // (a) Login with email+password → 200, still profileIncomplete.
  let login = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_A, password: PASS_A } });
  check('(a) email+password login → 200 + profileIncomplete', login.status === 200 && !!login.data.sessionToken && login.data.profileIncomplete === true && login.data.needsSetup === false, `got ${login.status} ${JSON.stringify(login.data).slice(0, 160)}`);
  const tokenA = login.data.sessionToken as string;
  // (a) Server-side gate: a MUTATION rejects the gated session with
  // the setup error (academic GETs are cohort-scoped by design and
  // return an empty list instead — the client gate is what locks the UI).
  res = await req('/api/routines', { method: 'POST', token: tokenA, body: {} });
  check('(a) gated session POST /api/routines → 403 setup', res.status === 403 && String(res.data.error || '').includes('complete your account setup'), `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // (a) Complete the profile → 200, gate clears, first completion free.
  res = await req('/api/me/profile', { method: 'PATCH', token: tokenA, body: completeProfileBody('920101') });
  check('(a) complete profile → 200 + profileIncomplete false + 0 edits used', res.status === 200 && res.data.profileIncomplete === false && res.data.needsSetup === false && (res.data.profile?.identityEditCount ?? 0) === 0, `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  // (a) Full access now: routines 200, fresh login clean, and the
  // same mutation no longer hits the setup gate.
  res = await req('/api/routines', { token: tokenA });
  check('(a) completed session GET /api/routines → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/routines', { method: 'POST', token: tokenA, body: {} });
  check('(a) completed session POST /api/routines → not the setup gate', !String(res.data.error || '').includes('complete your account setup'), `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  login = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_A, password: PASS_A } });
  check('(a) fresh login after completion → profileIncomplete false', login.status === 200 && login.data.profileIncomplete === false && login.data.needsSetup === false, `got ${login.status} ${JSON.stringify(login.data).slice(0, 160)}`);

  // (c) Wrong password → 401.
  res = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_A, password: 'WrongPass1' } });
  check('(c) wrong password → 401', res.status === 401, `got ${res.status}`);
  // (c) Short password at signup → 400 (checked before email verification).
  res = await req('/api/students/register', { method: 'POST', body: studentRegisterBody(EMAIL_Z, 'short', 'short') });
  check('(c) short password at signup → 400', res.status === 400, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // (c) Mismatched confirm at signup → 400.
  res = await req('/api/students/register', { method: 'POST', body: studentRegisterBody(EMAIL_Z, PASS_A, 'Different1') });
  check('(c) mismatched confirm at signup → 400', res.status === 400, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // (c) Valid password but unverified email → 400.
  res = await req('/api/students/register', { method: 'POST', body: studentRegisterBody(EMAIL_Z, PASS_A, PASS_A) });
  check('(c) unverified email at signup → 400', res.status === 400, `got ${res.status}`);
}

// ---------- Phase D: forgot → reset + code separation ----------
// ---------- Phase E: migration ----------
// ---------- Phase F: teacher ----------
// ---------- Phase G: setup-pin gone + PIN refused ----------
async function phase1b() {
  let res;
  let login;
  // (d) Forgot → generic 200 (no key locally, no code created — the
  // reset code below was seeded directly into the store file).
  res = await req('/api/auth/password/forgot', { method: 'POST', body: { email: EMAIL_A } });
  check('(d) forgot password → 200 generic', res.status === 200 && res.data.success === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // (d) A SIGNUP code cannot reset a password.
  res = await req('/api/auth/password/reset', { method: 'POST', body: { email: EMAIL_A, code: '666666', password: PASS_A_NEW, confirmPassword: PASS_A_NEW } });
  check('(d) reset with a signup code → 400', res.status === 400, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // (d) A RESET code cannot verify a signup email.
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: EMAIL_A, code: '444444' } });
  check('(d) verify-code with a reset code → 400', res.status === 400, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // (d) Reset with the real reset code → 200.
  res = await req('/api/auth/password/reset', { method: 'POST', body: { email: EMAIL_A, code: '444444', password: PASS_A_NEW, confirmPassword: PASS_A_NEW } });
  check('(d) reset with reset code → 200', res.status === 200, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // (d) Old password fails, new password works.
  res = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_A, password: PASS_A } });
  check('(d) old password after reset → 401', res.status === 401, `got ${res.status}`);
  login = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_A, password: PASS_A_NEW } });
  check('(d) new password after reset → 200', login.status === 200 && !!login.data.sessionToken, `got ${login.status}`);

  // (e) Migration: roll+PIN login works for the password-less account.
  let mLogin = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_M, pin: PIN_M } });
  check('(e) migration roll+PIN login → 200 + needsSetup', mLogin.status === 200 && !!mLogin.data.sessionToken && mLogin.data.needsSetup === true && mLogin.data.profileIncomplete === true, `got ${mLogin.status} ${JSON.stringify(mLogin.data).slice(0, 160)}`);
  const tokenM = mLogin.data.sessionToken as string;
  // (e) The migration session is gated too.
  res = await req('/api/routines', { method: 'POST', token: tokenM, body: {} });
  check('(e) migration session POST /api/routines → 403 setup', res.status === 403 && String(res.data.error || '').includes('complete your account setup'), `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // (e) Forced setup: verify email, apply it, set a password, complete.
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: EMAIL_M, code: '333333' } });
  check('(e) verify migration email → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/me/email', { method: 'PATCH', token: tokenM, body: { email: EMAIL_M } });
  check('(e) apply verified migration email → 200 + verified', res.status === 200 && res.data.emailVerified === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  res = await req('/api/auth/password/set', { method: 'POST', token: tokenM, body: { password: PASS_M, confirmPassword: PASS_M } });
  check('(e) set password → 200', res.status === 200, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  res = await req('/api/me/profile', { method: 'PATCH', token: tokenM, body: completeProfileBody(ROLL_M) });
  check('(e) migration complete profile → 200 + profileIncomplete false', res.status === 200 && res.data.profileIncomplete === false, `got ${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
  // (e) After setup: password login works, PIN login is refused.
  mLogin = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_M, password: PASS_M } });
  check('(e) migrated account password login → 200 + clean flags', mLogin.status === 200 && mLogin.data.needsSetup === false && mLogin.data.profileIncomplete === false, `got ${mLogin.status} ${JSON.stringify(mLogin.data).slice(0, 160)}`);
  res = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_M, pin: PIN_M } });
  check('(e) PIN login after password set → 401', res.status === 401, `got ${res.status}`);

  // (f) Teacher signup → profile complete → login 403 until verified.
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: EMAIL_T, code: '222222' } });
  check('(f) verify teacher email → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/teachers/register', { method: 'POST', body: { name: 'Test Teacher', email: EMAIL_T, password: PASS_T, confirmPassword: PASS_T, consentAccepted: true, consentVersion: '2026-11-26' } });
  check('(f) teacher register → 201 + session + profileIncomplete', res.status === 201 && !!res.data.sessionToken && res.data.profileIncomplete === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  const tokenT = res.data.sessionToken as string;
  res = await req('/api/teachers/profile', { method: 'PUT', token: tokenT, body: { phone: '01800000002', college: COLLEGE, department: DEPT, designation: 'Instructor (Tech)', teachingSubjects: ['28541 — Java Programming'], semestersTaught: [4], shift: 'Day', sectionsTaught: ['A2'] } });
  check('(f) teacher complete profile → 200 + profileIncomplete false', res.status === 200 && res.data.profileIncomplete === false, `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  res = await req('/api/teachers/login', { method: 'POST', body: { email: EMAIL_T, password: PASS_T } });
  check('(f) teacher login before admin verification → 403', res.status === 403, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  res = await req('/api/teachers/login', { method: 'POST', body: { email: EMAIL_T, password: 'WrongPass1' } });
  check('(f) teacher wrong password → 401', res.status === 401, `got ${res.status}`);

  // (g) setup-pin is gone (410 stub), PIN login refused for a
  // password-having account.
  res = await req('/api/students/setup-pin', { method: 'POST', body: { boardRoll: '920101', pin: '1234' } });
  check('(g) setup-pin endpoint → 410', res.status === 410, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  res = await req('/api/students/login', { method: 'POST', body: { boardRoll: '920101', pin: '1234' } });
  check('(g) PIN login for password-having account → 401', res.status === 401, `got ${res.status}`);
}

// ---------- Phase B: duplicate email ----------
// ---------- Phase H: identity-edit budget ----------
async function phase2() {
  console.log('Phase 2 — duplicate email + identity-edit budget');
  // (b) A's email is verified fresh, but it already belongs to an
  // account → 409.
  let res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: EMAIL_A, code: '555555' } });
  check('(b) verify A email again → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/students/register', { method: 'POST', body: studentRegisterBody(EMAIL_A, PASS_A_NEW, PASS_A_NEW) });
  check('(b) register with duplicate email → 409', res.status === 409, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);

  // (h) A completed their profile in phase 1 with 0 edits used.
  // Roll changes 1–3 succeed, the 4th is locked.
  const login = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_A, password: PASS_A_NEW } });
  check('(h) login for budget test → 200', login.status === 200 && !!login.data.sessionToken, `got ${login.status}`);
  const token = login.data.sessionToken as string;
  const rolls = ['920102', '920103', '920104'];
  for (let i = 0; i < rolls.length; i++) {
    res = await req('/api/me/profile', { method: 'PATCH', token, body: { boardRoll: rolls[i] } });
    check(`(h) roll change #${i + 1} → 200 + count ${i + 1}`, res.status === 200 && res.data.profile?.identityEditCount === i + 1, `got ${res.status} count=${res.data.profile?.identityEditCount}`);
  }
  res = await req('/api/me/profile', { method: 'PATCH', token, body: { boardRoll: '920105' } });
  check('(h) roll change #4 → 409 locked', res.status === 409, `got ${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
}

// ---------- Boot / run / restore ----------
async function main() {
  // A previous crashed run can leave a test server squatting on the
  // port (the crash skips killServer) — the next boot would then talk
  // to the STALE server's in-memory store. Clear the port first.
  try {
    const { execSync } = await import('node:child_process');
    execSync('fuser -k 3100/tcp', { stdio: 'ignore' });
    await new Promise(r => setTimeout(r, 1000));
  } catch { /* port was free */ }
  const storeBackup = `/tmp/v1052-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1052-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  try {
    // Boot 1 — phases A + C (A's identifier stays under the 10/15min
    // auth limiter this way).
    seedCodes([{ email: EMAIL_A, code: '111111' }], []);
    let boot = await bootServer();
    check('test server booted (phase 1a)', boot.ready, boot.log().slice(-500));
    if (boot.ready) await phase1a();
    await killServer(boot.server);

    // Boot 2 — phases D + E + F + G. A's account (created in boot 1)
    // persists in the store file; the migration student is seeded now.
    seedCodes(
      [
        { email: EMAIL_T, code: '222222' },
        { email: EMAIL_M, code: '333333' },
        { email: EMAIL_Z, code: '666666' }
      ],
      [{ email: EMAIL_A, code: '444444' }]
    );
    seedMigrationStudent();
    boot = await bootServer();
    check('test server booted (phase 1b)', boot.ready, boot.log().slice(-500));
    if (boot.ready) await phase1b();
    await killServer(boot.server);

    // Boot 3 — fresh verification for A's email (consumed in phase 1a).
    seedCodes([{ email: EMAIL_A, code: '555555' }], []);
    boot = await bootServer();
    check('test server booted (phase 2)', boot.ready, boot.log().slice(-500));
    if (boot.ready) await phase2();
    await killServer(boot.server);
  } finally {
    // Restore the store files byte-identical.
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
