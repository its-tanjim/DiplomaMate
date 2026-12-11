// v1.0.55 test harness — run with:  npx tsx scripts/test_v1055.ts
// Boots a local test server (PORT=3100, NODE_ENV=production) with the
// REAL store files backed up first, runs the v1.0.55 checks, kills the
// server, and restores the store files byte-identical (verified by md5).
// Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER pkill -f tsx.
//
// BUG UNDER TEST (live 2026-12-02 ~07:58, web app v1.0.54): the
// ProfileSetupGate shows step 1 "Email verified" (done) and step 2
// "Set a password" — but the user says he did NOT verify the email:
// "email verivi korar agei email verified dekhai". Two live
// possibilities: (A) the email genuinely WAS verified earlier by code
// (at signup, or in the 05:07 gate visit — that screenshot already
// showed the green Verified badge, which can only appear after a
// successful verify-code call) and the gate correctly skips a
// completed step; (B) a real hole — the gate can show "Email verified"
// and reach the password step WITHOUT any code verification, which
// would defeat mandatory email verification (v1.0.50).
//
// The DECISIVE test (Phase A): a seeded password-less migration
// account whose email is UNVERIFIED, with NO verify-code call made
// anywhere, driven through the exact gate sequence (migration login
// -> gate mount-time session refresh -> PATCH /api/me/email unchanged
// -> session refresh again). If needsEmail clears / the gate would
// show step 1 done with no code ever entered, (B) is proven. If
// step 1 stays active through every step, (A) is proven and the
// verification logic must NOT be changed.
//
// ALSO IN THIS RELEASE (user request 2026-12-02 ~08:00): the "Use
// Board Roll + PIN (old account)" migration toggle is REMOVED from
// the login screen (WelcomeScreen) — "jehito purono kono account nai
// ti eita ekhon dorkar nai". The server migration endpoints stay
// untouched as a safety net; "Forgot password?" stays. Phase F checks
// the built web bundle no longer offers roll+PIN migration.
//
// The server boots with RESEND_API_KEY explicitly empty, so no real
// email is ever sent: verification codes are seeded directly into the
// store file BEFORE each boot (the running server only reads the file
// at boot), with code hashes computed the same way the server does
// (SHA-256 hex). Migration accounts are seeded the same way, with
// PBKDF2 v2 (100,000-iteration) PIN hashes and one PBKDF2-SHA256
// 600,000-iteration password hash for the password-having account.
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createHash, randomBytes, pbkdf2Sync } from 'node:crypto';

const BASE = 'http://127.0.0.1:3100';
const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const COLLEGE = 'Barishal Polytechnic Institute';
const DEPT = 'Computer Science and Technology (CST)';

const EMAIL_U = 'v1055-u@test.com'; // migration, UNVERIFIED, incomplete (decisive case)
const EMAIL_V = 'v1055-v@test.com'; // migration, verified at signup, incomplete (legit skip)
const EMAIL_W = 'v1055-w@test.com'; // fresh signup (code at signup)
const EMAIL_X = 'v1055-x@test.com'; // password-having account (H1 control)
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

const PASS_X = randomTestPassword();
const PASS_U = randomTestPassword();
const PASS_W = randomTestPassword();
const PIN = '4321';
const ROLL_U = '920400';
const ROLL_V = '920401';
const ROLL_X = '920402';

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

function passwordHash(password: string) {
  const salt = randomBytes(16).toString('hex');
  return {
    passwordHash: pbkdf2Sync(password, salt, 600000, 32, 'sha256').toString('hex'),
    passwordSalt: salt,
    passwordHashVersion: 2
  };
}

function seedStudents() {
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const students = (raw.students as Record<string, unknown>[]) || [];
  const base = (id: string, email: string, roll: string, verified: boolean, complete: boolean) => ({
    id,
    name: 'Test User',
    email,
    emailVerified: verified,
    classRoll: '',
    boardRoll: roll,
    regNumber: '',
    college: complete ? COLLEGE : '',
    department: complete ? DEPT : '',
    semester: complete ? 4 : 1,
    shift: complete ? 'Day' : 'Morning',
    section: complete ? 'A2' : 'A1',
    phone: complete ? '01800000001' : '',
    accountType: 'student',
    captainVerificationStatus: 'NotApplied',
    attendanceRate: '',
    createdAt: new Date().toISOString(),
    isRegisteredAccount: true
  });
  students.push({ ...base('std_v1055_u', EMAIL_U, ROLL_U, false, false), ...pinHash(PIN) });
  students.push({ ...base('std_v1055_v', EMAIL_V, ROLL_V, true, false), ...pinHash(PIN) });
  students.push({ ...base('std_v1055_x', EMAIL_X, ROLL_X, true, true), ...passwordHash(PASS_X) });
  raw.students = students;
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

// The exact body refreshSessionFlags / ensureSession send.
function sessionRefreshBody(userId: string, email: string, boardRoll: string, complete: boolean) {
  return {
    userId,
    role: 'student',
    name: 'Test User',
    email,
    college: complete ? COLLEGE : '',
    department: complete ? DEPT : '',
    boardRoll,
    classRoll: boardRoll.slice(-2) || '01',
    regNumber: '',
    semester: complete ? 4 : 1,
    shift: complete ? 'Day' : 'Morning',
    section: complete ? 'A2' : 'A1'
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

// Gate step-1 condition, exactly as ProfileSetupGate.tsx computes it.
function needsEmail(data: Record<string, unknown>): boolean {
  return data.needsSetup === true && data.emailVerified !== true;
}

// ---------- Phase A: THE DECISIVE PROOF (no code anywhere) ----------
async function phaseA(): Promise<{ tokenU: string; userIdU: string }> {
  console.log('Phase A — decisive: unverified migration account, ZERO code calls');
  // (a1) Migration login succeeds server-side, but the account is
  // unverified: the login response itself must say so.
  const login = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_U, pin: PIN } });
  check('(a1) migration roll+PIN login → 200 + needsSetup + account unverified',
    login.status === 200 && !!login.data.sessionToken && login.data.needsSetup === true
    && login.data.account?.emailVerified === false,
    `got ${login.status} ${JSON.stringify(login.data).slice(0, 200)}`);
  const tokenU = login.data.sessionToken as string;
  const userIdU = login.data.account?.id as string;

  // (a2) Gate mount-time session refresh: the flags must still say
  // unverified, so the gate's step-1 condition stays TRUE.
  const refresh = await req('/api/auth/session', { method: 'POST', token: tokenU, body: sessionRefreshBody(userIdU, EMAIL_U, ROLL_U, false) });
  check('(a2) gate mount-time refresh → 200 + emailVerified false + needsSetup true',
    refresh.status === 200 && refresh.data.emailVerified === false && refresh.data.needsSetup === true,
    `got ${refresh.status} ${JSON.stringify(refresh.data).slice(0, 160)}`);
  check('(a2) gate step-1 condition stays TRUE after mount refresh', needsEmail(refresh.data as Record<string, unknown>));
  const tokenU2 = refresh.data.sessionToken as string;

  // (a3) GET /api/auth/me agrees: live record unverified.
  const me = await req('/api/auth/me', { token: tokenU2 });
  check('(a3) GET /api/auth/me → emailVerified false',
    me.status === 200 && me.data.emailVerified === false && me.data.needsSetup === true,
    `got ${me.status} ${JSON.stringify(me.data).slice(0, 160)}`);

  // (a4) The gate's applyVerifiedEmail call — PATCH /api/me/email with
  // the UNCHANGED email and no fresh verification record anywhere:
  // must answer 200 with NO emailVerified field (it must not flip).
  const patch = await req('/api/me/email', { method: 'PATCH', token: tokenU2, body: { email: EMAIL_U } });
  check('(a4) PATCH unchanged email, no code → 200 with NO emailVerified field',
    patch.status === 200 && !('emailVerified' in patch.data),
    `got ${patch.status} ${JSON.stringify(patch.data).slice(0, 160)}`);

  // (a5) A second session refresh after the PATCH: the flag must
  // STILL be false — the PATCH must not have flipped anything.
  const refresh2 = await req('/api/auth/session', { method: 'POST', token: tokenU2, body: sessionRefreshBody(userIdU, EMAIL_U, ROLL_U, false) });
  check('(a5) refresh after PATCH → emailVerified still false',
    refresh2.status === 200 && refresh2.data.emailVerified === false,
    `got ${refresh2.status} ${JSON.stringify(refresh2.data).slice(0, 160)}`);
  check('(a5) gate step-1 condition STILL true after the whole sequence', needsEmail(refresh2.data as Record<string, unknown>));

  // (a6) Server-side gate still enforced: a gated mutation 403s.
  const mut = await req('/api/routines', { method: 'POST', token: refresh2.data.sessionToken as string, body: {} });
  check('(a6) gated session POST /api/routines → 403 setup',
    mut.status === 403 && String(mut.data.error || '').includes('complete your account setup'),
    `got ${mut.status} ${JSON.stringify(mut.data).slice(0, 120)}`);

  return { tokenU: refresh2.data.sessionToken as string, userIdU };
}

// ---------- Phase B: legitimate already-verified email skips step 1 ----------
async function phaseB() {
  console.log('Phase B — legitimate already-verified email (code at signup)');
  const login = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_V, pin: PIN } });
  check('(b1) migration login (verified) → 200 + account verified + needsSetup',
    login.status === 200 && !!login.data.sessionToken && login.data.account?.emailVerified === true && login.data.needsSetup === true,
    `got ${login.status} ${JSON.stringify(login.data).slice(0, 200)}`);
  const refresh = await req('/api/auth/session', { method: 'POST', token: login.data.sessionToken as string, body: sessionRefreshBody(login.data.account?.id as string, EMAIL_V, ROLL_V, false) });
  check('(b2) refresh → emailVerified true, gate step-1 condition FALSE (starts at password step)',
    refresh.status === 200 && refresh.data.emailVerified === true && !needsEmail(refresh.data as Record<string, unknown>),
    `got ${refresh.status} ${JSON.stringify(refresh.data).slice(0, 160)}`);
}

// ---------- Phase D: changed email without verification → 400 ----------
async function phaseD(tokenU: string) {
  console.log('Phase D — changed email without a code is refused');
  const patch = await req('/api/me/email', { method: 'PATCH', token: tokenU, body: { email: 'v1055-u2@test.com' } });
  check('(d1) PATCH changed email, no code → 400', patch.status === 400, `got ${patch.status} ${JSON.stringify(patch.data).slice(0, 120)}`);
  const me = await req('/api/auth/me', { token: tokenU });
  check('(d2) flag still false after refused change', me.status === 200 && me.data.emailVerified === false, `got ${me.status} ${JSON.stringify(me.data).slice(0, 120)}`);
}

// ---------- Phase R: v1.0.54 double-refresh race still fixed ----------
async function phaseR(tokenU: string, userIdU: string) {
  console.log('Phase R — v1.0.54 concurrent double refresh still both 200');
  const [r1, r2] = await Promise.all([
    req('/api/auth/session', { method: 'POST', token: tokenU, body: sessionRefreshBody(userIdU, EMAIL_U, ROLL_U, false) }),
    req('/api/auth/session', { method: 'POST', token: tokenU, body: sessionRefreshBody(userIdU, EMAIL_U, ROLL_U, false) })
  ]);
  check('(r1) concurrent double refresh → both 200 + same token',
    r1.status === 200 && r2.status === 200 && r1.data.sessionToken === r2.data.sessionToken,
    `got ${r1.status} + ${r2.status}`);
}

// ---------- Phase C: fresh signup (code at signup) starts at password step ----------
async function phaseC() {
  console.log('Phase C — fresh signup with code verification');
  const verify = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: EMAIL_W, code: '111111' } });
  check('(c1) verify signup code → 200', verify.status === 200, `got ${verify.status}`);
  const reg = await req('/api/students/register', { method: 'POST', body: { name: 'Test Student', email: EMAIL_W, password: PASS_W, confirmPassword: PASS_W, consentAccepted: true, consentVersion: '2026-11-26' } });
  check('(c2) register → 201 + verified + profileIncomplete',
    reg.status === 201 && !!reg.data.sessionToken && reg.data.account?.emailVerified === true && reg.data.profileIncomplete === true,
    `got ${reg.status} ${JSON.stringify(reg.data).slice(0, 200)}`);
  const login = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_W, password: PASS_W } });
  check('(c3) email+password login → 200 + needsSetup false (gate at profile step)',
    login.status === 200 && !!login.data.sessionToken && login.data.needsSetup === false && login.data.profileIncomplete === true,
    `got ${login.status} ${JSON.stringify(login.data).slice(0, 160)}`);
}

// ---------- Phase E: v1.0.53 gate flow intact for U (verify → password → profile) ----------
async function phaseE() {
  console.log('Phase E — v1.0.53 gate flow intact (U verifies by code, then completes)');
  const login = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_U, pin: PIN } });
  check('(e1) migration login U (boot 2) → 200 + needsSetup', login.status === 200 && !!login.data.sessionToken && login.data.needsSetup === true, `got ${login.status}`);
  let token = login.data.sessionToken as string;
  const userId = login.data.account?.id as string;
  const verify = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: EMAIL_U, code: '222222' } });
  check('(e2) verify U email by code → 200', verify.status === 200, `got ${verify.status}`);
  const patch = await req('/api/me/email', { method: 'PATCH', token, body: { email: EMAIL_U } });
  check('(e3) PATCH unchanged email after code → 200 + emailVerified true',
    patch.status === 200 && patch.data.emailVerified === true,
    `got ${patch.status} ${JSON.stringify(patch.data).slice(0, 120)}`);
  const refresh = await req('/api/auth/session', { method: 'POST', token, body: sessionRefreshBody(userId, EMAIL_U, ROLL_U, false) });
  check('(e4) refresh after verify → emailVerified true, step-1 condition FALSE',
    refresh.status === 200 && refresh.data.emailVerified === true && !needsEmail(refresh.data as Record<string, unknown>),
    `got ${refresh.status} ${JSON.stringify(refresh.data).slice(0, 160)}`);
  token = refresh.data.sessionToken as string;
  const setPw = await req('/api/auth/password/set', { method: 'POST', token, body: { password: PASS_U, confirmPassword: PASS_U } });
  check('(e5) set password → 200', setPw.status === 200, `got ${setPw.status} ${JSON.stringify(setPw.data).slice(0, 120)}`);
  // set-password evicts other sessions but keeps the current one; the
  // returned token stays valid. Re-login to be safe, then complete.
  const login2 = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_U, password: PASS_U } });
  check('(e6) password login after set → 200 + flags clear-ish',
    login2.status === 200 && !!login2.data.sessionToken && login2.data.needsSetup === false,
    `got ${login2.status} ${JSON.stringify(login2.data).slice(0, 160)}`);
  const prof = await req('/api/me/profile', { method: 'PATCH', token: login2.data.sessionToken as string, body: completeProfileBody(ROLL_U) });
  check('(e7) complete profile → 200 + profileIncomplete false',
    prof.status === 200 && prof.data.profileIncomplete === false,
    `got ${prof.status} ${JSON.stringify(prof.data).slice(0, 160)}`);
  const routines = await req('/api/routines', { token: login2.data.sessionToken as string });
  check('(e8) completed session GET /api/routines → 200', routines.status === 200, `got ${routines.status}`);
}

// ---------- Phase H: H1 control + forgot-password still work ----------
async function phaseH() {
  console.log('Phase H — password-having account + forgot password');
  const pinLogin = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_X, pin: PIN } });
  check('(h1) PIN login for password-having account → 401', pinLogin.status === 401, `got ${pinLogin.status}`);
  const pwLogin = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_X, password: PASS_X } });
  check('(h2) email+password login → 200', pwLogin.status === 200 && !!pwLogin.data.sessionToken, `got ${pwLogin.status}`);
  const forgot = await req('/api/auth/password/forgot', { method: 'POST', body: { email: EMAIL_X } });
  check('(h3) forgot password → 200 generic', forgot.status === 200 && forgot.data.success === true, `got ${forgot.status} ${JSON.stringify(forgot.data).slice(0, 120)}`);
}

// ---------- Phase F: login screen no longer offers roll+PIN migration ----------
// (f2) is a SOURCE check: the login screen must not reference the
// migration toggle, its helpers, or its labels at all. (f3/f4) are
// bundle checks: the migration-note strings must be gone from the
// shipped JS. The toggle label itself ('Use Board Roll + PIN (old
// account)') is checked in the bundle too (f2b) — nothing else in the
// app uses that exact string (DeleteAccountScreen carries its own
// differently-worded deletion-flow toggle, a separate surface).
function phaseF() {
  console.log('Phase F — login screen: migration toggle gone, forgot kept');
  const ws = readFileSync('src/components/screens/WelcomeScreen.tsx', 'utf-8');
  check('(f2) WelcomeScreen source has no migration toggle/helpers/labels',
    !ws.includes('migrationMode') && !ws.includes('authenticateStudentMigration')
    && !ws.includes('teacherLoginMigration') && !ws.includes('useOldLogin')
    && !ws.includes('migrationNote'));
  const assets = readdirSync('dist/assets').filter(f => /^index-[A-Za-z0-9_-]+\.js$/.test(f));
  check('(f1) exactly one built web bundle exists', assets.length === 1, `found: ${assets.join(', ')}`);
  if (assets.length !== 1) return;
  const bundle = readFileSync(`dist/assets/${assets[0]}`, 'utf-8');
  check('(f2b) bundle does NOT offer "Use Board Roll + PIN (old account)"',
    !bundle.includes('Use Board Roll + PIN (old account)'));
  check('(f3) bundle does NOT contain the migration note',
    !bundle.includes('Your old account has no password yet'));
  check('(f4) bundle does NOT contain the teacher migration note',
    !bundle.includes('Your old teacher account has no password yet'));
  check('(f5) bundle still offers "Forgot password?"',
    bundle.includes('Forgot password?'));
  check('(f6) bundle still carries the v1.0.55 build marker',
    (bundle.match(/build 55/g) || []).length >= 1, `matches: ${(bundle.match(/build 55/g) || []).length}`);
}

// ---------- Boot / run / restore ----------
async function main() {
  try {
    const { execSync } = await import('node:child_process');
    execSync('fuser -k 3100/tcp', { stdio: 'ignore' });
    await new Promise(r => setTimeout(r, 1000));
  } catch { /* port was free */ }
  const storeBackup = `/tmp/v1055-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1055-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  try {
    // Boot 1 — decisive proof + legitimate skip + changed-email + race.
    // NO verify codes are seeded for U or V in this boot: Phase A must
    // run with zero code calls anywhere for U's email.
    seedStudents();
    let boot = await bootServer();
    check('test server booted (boot 1)', boot.ready, boot.log().slice(-500));
    if (boot.ready) {
      const { tokenU, userIdU } = await phaseA();
      await phaseB();
      await phaseD(tokenU);
      await phaseR(tokenU, userIdU);
    }
    await killServer(boot.server);

    // Boot 2 — fresh signup + U gate flow + H1/forgot. Codes seeded
    // for W and U only (U verifies here, in Phase E, by code).
    seedCodes([
      { email: EMAIL_W, code: '111111' },
      { email: EMAIL_U, code: '222222' }
    ]);
    boot = await bootServer();
    check('test server booted (boot 2)', boot.ready, boot.log().slice(-500));
    if (boot.ready) {
      await phaseC();
      await phaseE();
      await phaseH();
    }
    await killServer(boot.server);

    // Phase F needs no server — it reads the built bundle.
    phaseF();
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
