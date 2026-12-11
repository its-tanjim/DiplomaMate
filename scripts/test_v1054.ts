// v1.0.54 test harness — run with:  npx tsx scripts/test_v1054.ts
// Boots a local test server (PORT=3100, NODE_ENV=production) with the
// REAL store files backed up first, runs the v1.0.54 checks, kills the
// server, and restores the store files byte-identical (verified by md5).
// Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER pkill -f tsx.
//
// BUG UNDER TEST (live 2026-12-02 ~05:41, web app v1.0.53): entering
// Board Roll + PIN on the migration ("old account") login ends back on
// the sign-in page. Root cause, confirmed in code before fixing:
// after a migration login, TWO session refreshes fire in the same
// commit — the ProfileSetupGate's mount-time refreshSessionFlags()
// (ProfileSetupGate.tsx:86-90, child effect) and the session effect's
// ensureSession() (AppContext.tsx:606-680, parent effect). Both present
// the login token T0 (stale closures: `authToken ||` short-circuits
// the localStorage read). React flushes passive effects children-first,
// so the gate's refresh wins: it rotates T0 -> T1 and the old token
// dies instantly (server.ts:2194). The session effect's refresh then
// presents the dead T0 -> 401 -> invalidateStudentSession() ->
// setActiveScreen('welcome'). Back to sign-in, every time.
// Email+password login for a complete account never mounts the gate,
// so it never double-refreshes — which is why only roll+PIN bounces.
//
// FIX: (server) a 30s grace window for the just-rotated token on the
// refresh path only — a duplicate refresh returns the already-minted
// token instead of 401, and mints nothing new; (client) concurrent
// session refreshes share one in-flight request, so the duplicate
// request never fires at all.
//
// The server boots with RESEND_API_KEY explicitly empty, so no real
// email is ever sent: verification codes are seeded directly into the
// store file BEFORE the boot (the running server only reads the file
// at boot), with code hashes computed the same way the server does
// (SHA-256 hex). Migration accounts are seeded the same way, with
// PBKDF2 v2 (100,000-iteration) PIN hashes and one PBKDF2-SHA256
// 600,000-iteration password hash for the password-having account.
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes, pbkdf2Sync } from 'node:crypto';

const BASE = 'http://127.0.0.1:3100';
const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const COLLEGE = 'Barishal Polytechnic Institute';
const DEPT = 'Computer Science and Technology (CST)';

const EMAIL_M = 'v1054-m@test.com'; // esha-like: verified, complete profile, NO password
const EMAIL_P = 'v1054-p@test.com'; // password-having account (H1 control)
const EMAIL_N = 'v1054-n@test.com'; // migration, unverified, incomplete (gate-flow regression)
const EMAIL_M2 = 'v1054-m2@test.com'; // second esha-like account (boot 2: change-password eviction)
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

const PASS_M = randomTestPassword();
const PASS_P = randomTestPassword();
const CHANGED_PASS = randomTestPassword();
const NEW_PASS_N = randomTestPassword();
const PIN = '4321';
const ROLL_M = '920300';
const ROLL_P = '920301';
const ROLL_N = '920302';
const ROLL_M2 = '920303';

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

// M: the live case — verified email, COMPLETE academic profile, no
// password (needsSetup true, profileIncomplete false). P: same profile
// but with a password (roll+PIN must refuse it). N: unverified,
// incomplete profile (gate-flow regression control).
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
  students.push({ ...base('std_v1054_m', EMAIL_M, ROLL_M, true, true), ...pinHash(PIN) });
  students.push({ ...base('std_v1054_p', EMAIL_P, ROLL_P, true, true), ...passwordHash(PASS_P) });
  students.push({ ...base('std_v1054_n', EMAIL_N, ROLL_N, false, false), ...pinHash(PIN) });
  students.push({ ...base('std_v1054_m2', EMAIL_M2, ROLL_M2, true, true), ...pinHash(PIN) });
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

// ---------- Phase 1: reproduce the bounce + the grace fix ----------
async function phase1() {
  console.log('Phase 1 — double refresh race (the live bounce) + H1 control');
  // (a) Migration login for the esha-like account succeeds server-side.
  const mLogin = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_M, pin: PIN } });
  check('(a) migration roll+PIN login → 200 + needsSetup + no password', mLogin.status === 200 && !!mLogin.data.sessionToken && mLogin.data.needsSetup === true && mLogin.data.profileIncomplete === false, `got ${mLogin.status} ${JSON.stringify(mLogin.data).slice(0, 160)}`);
  const tokenM = mLogin.data.sessionToken as string;
  const userIdM = mLogin.data.account?.id as string;

  // (b) THE RACE: the gate's mount refresh and the session effect's
  // refresh fire together, both presenting the login token T0.
  // Pre-fix: one 200 (rotates T0->T1) and one 401 (dead T0) — the 401
  // is what logs the client out to the sign-in page.
  // Post-fix: BOTH 200, and both return the SAME (already-minted)
  // token — the grace returns the current token, it mints nothing new.
  const [r1, r2] = await Promise.all([
    req('/api/auth/session', { method: 'POST', token: tokenM, body: sessionRefreshBody(userIdM, EMAIL_M, ROLL_M, true) }),
    req('/api/auth/session', { method: 'POST', token: tokenM, body: sessionRefreshBody(userIdM, EMAIL_M, ROLL_M, true) })
  ]);
  check('(b) concurrent double refresh with login token → both 200', r1.status === 200 && r2.status === 200, `got ${r1.status} + ${r2.status}`);
  check('(b) duplicate refresh returns the SAME token (no second mint)', r1.status === 200 && r2.status === 200 && r1.data.sessionToken === r2.data.sessionToken, `t1=${String(r1.data.sessionToken).slice(0, 8)} t2=${String(r2.data.sessionToken).slice(0, 8)}`);
  const tokenT1 = (r1.status === 200 ? r1.data.sessionToken : r2.data.sessionToken) as string;

  // (c) SEQUENTIAL stale-token refresh: a refresh that arrives after
  // the rotation, still presenting the superseded token.
  // Post-fix: 200 carrying the CURRENT token. Pre-fix: 401.
  const stale = await req('/api/auth/session', { method: 'POST', token: tokenM, body: sessionRefreshBody(userIdM, EMAIL_M, ROLL_M, true) });
  check('(c) sequential refresh with superseded token → 200 + current token', stale.status === 200 && stale.data.sessionToken === tokenT1, `got ${stale.status} token=${String(stale.data.sessionToken).slice(0, 8)} expected=${String(tokenT1).slice(0, 8)}`);

  // (d) Concurrent double refresh with the CURRENT token: one rotates
  // T1->T2, the other must get T2 via grace — both 200, same token.
  const [r3, r4] = await Promise.all([
    req('/api/auth/session', { method: 'POST', token: tokenT1, body: sessionRefreshBody(userIdM, EMAIL_M, ROLL_M, true) }),
    req('/api/auth/session', { method: 'POST', token: tokenT1, body: sessionRefreshBody(userIdM, EMAIL_M, ROLL_M, true) })
  ]);
  check('(d) concurrent double refresh with current token → both 200 + same token', r3.status === 200 && r4.status === 200 && r3.data.sessionToken === r4.data.sessionToken, `got ${r3.status} + ${r4.status}`);
  const tokenT2 = (r3.status === 200 ? r3.data.sessionToken : r4.data.sessionToken) as string;

  // (e) A random dead token is NOT rescued by the grace window.
  // (Uses N's boardRoll in the body so this probe does not consume
  // M's 10/15min auth bucket — the harness fires many auth requests.)
  const dead = await req('/api/auth/session', { method: 'POST', token: 'deadbeef'.repeat(8), body: sessionRefreshBody('std_v1054_n', EMAIL_N, ROLL_N, false) });
  check('(e) refresh with an unknown dead token → 401', dead.status === 401, `got ${dead.status}`);

  // (f) H1 control: the password-having account refuses roll+PIN with
  // the same generic message as any wrong credential (AU3 — no oracle).
  const pLogin = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_P, pin: PIN } });
  check('(f) password-having account + roll+PIN → 401 generic', pLogin.status === 401 && pLogin.data.error === 'Invalid email or password.', `got ${pLogin.status} ${JSON.stringify(pLogin.data).slice(0, 120)}`);
  // ...and its email+password login still works.
  const pLogin2 = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_P, password: PASS_P } });
  check('(f) password-having account + email+password → 200', pLogin2.status === 200 && !!pLogin2.data.sessionToken, `got ${pLogin2.status}`);

  // Keep T2 alive for phase 2 (eviction beats grace).
  (globalThis as any).__tokenT2 = tokenT2;
  (globalThis as any).__tokenT0 = tokenM;
}

// ---------- Phase 2a (boot 1): set keeps the current session ----------
// Setting a password keeps the CURRENT session by design (the gate
// must not log the user out mid-setup) but evicts the others. The
// grace entry for a rotated-away token must NOT resurrect it.
async function phase2a() {
  console.log('Phase 2a — set keeps the current session, grace stays dead');
  const tokenT2 = (globalThis as any).__tokenT2 as string;
  const tokenT0 = (globalThis as any).__tokenT0 as string;
  // Sanity: the current token still works before the password is set.
  let res = await req('/api/auth/me', { token: tokenT2 });
  check('(g) current token works before password set → 200', res.status === 200, `got ${res.status}`);
  // Set the password (keeps this session, evicts the others).
  res = await req('/api/auth/password/set', { method: 'POST', token: tokenT2, body: { password: PASS_M, confirmPassword: PASS_M } });
  check('(g) set password → 200', res.status === 200, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // The current session survives a set by design.
  res = await req('/api/auth/session', { method: 'POST', token: tokenT2, body: sessionRefreshBody('std_v1054_m', EMAIL_M, ROLL_M, true) });
  check('(g) refresh with current token after set → 200', res.status === 200, `got ${res.status}`);
  // But the graced old token points at a session that was rotated away
  // — the grace must NOT resurrect it.
  res = await req('/api/auth/session', { method: 'POST', token: tokenT0, body: sessionRefreshBody('std_v1054_m', EMAIL_M, ROLL_M, true) });
  check('(g) refresh with graced old token after set → 401', res.status === 401, `got ${res.status}`);
  // Migration is over for this account: PIN login is refused.
  res = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_M, pin: PIN } });
  check('(g) PIN login after password set → 401', res.status === 401, `got ${res.status}`);
}

// ---------- Phase 2b (boot 2): change evicts EVERYTHING ----------
// Changing a password evicts every session for the account, including
// the one that changed it — the grace entries die with them.
async function phase2b() {
  console.log('Phase 2b — change evicts every session, grace included');
  const login = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_M2, pin: PIN } });
  check('(g) migration login M2 → 200 + needsSetup', login.status === 200 && !!login.data.sessionToken && login.data.needsSetup === true, `got ${login.status}`);
  const token0 = login.data.sessionToken as string;
  const userId = login.data.account?.id as string;
  let res = await req('/api/auth/session', { method: 'POST', token: token0, body: sessionRefreshBody(userId, EMAIL_M2, ROLL_M2, true) });
  check('(g) refresh M2 → 200', res.status === 200, `got ${res.status}`);
  const token1 = res.data.sessionToken as string;
  res = await req('/api/auth/password/set', { method: 'POST', token: token1, body: { password: PASS_M, confirmPassword: PASS_M } });
  check('(g) set password M2 → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/auth/password/change', { method: 'POST', token: token1, body: { currentPassword: PASS_M, password: CHANGED_PASS, confirmPassword: CHANGED_PASS } });
  check('(g) change password → 200', res.status === 200, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  res = await req('/api/auth/session', { method: 'POST', token: token1, body: sessionRefreshBody(userId, EMAIL_M2, ROLL_M2, true) });
  check('(g) refresh with evicted current token after change → 401', res.status === 401, `got ${res.status}`);
  res = await req('/api/auth/session', { method: 'POST', token: token0, body: sessionRefreshBody(userId, EMAIL_M2, ROLL_M2, true) });
  check('(g) refresh with graced token after change → 401', res.status === 401, `got ${res.status}`);
  const login2 = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_M2, password: CHANGED_PASS } });
  check('(g) password login with new password → 200 + clean flags', login2.status === 200 && login2.data.needsSetup === false && login2.data.profileIncomplete === false, `got ${login2.status} ${JSON.stringify(login2.data).slice(0, 160)}`);
}

// ---------- Phase 3: v1.0.53 gate flow still works ----------
// Unverified migration account: verify -> PATCH email -> refresh ->
// set password -> complete profile -> flags clear -> full access.
async function phase3() {
  console.log('Phase 3 — v1.0.53 gate flow regression');
  const nLogin = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_N, pin: PIN } });
  check('(h) migration login (unverified) → 200 + needsSetup', nLogin.status === 200 && !!nLogin.data.sessionToken && nLogin.data.needsSetup === true, `got ${nLogin.status}`);
  const tokenN = nLogin.data.sessionToken as string;
  const userIdN = nLogin.data.account?.id as string;
  // Unverified email still blocks at gate step 1.
  let res = await req('/api/auth/session', { method: 'POST', token: tokenN, body: sessionRefreshBody(userIdN, EMAIL_N, ROLL_N, false) });
  check('(h) refresh before verify → emailVerified false, needsSetup true', res.status === 200 && res.data.emailVerified === false && res.data.needsSetup === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 140)}`);
  const tokenN1 = res.data.sessionToken as string;
  // Verify + apply + refresh: the gate advances to the password step.
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: EMAIL_N, code: '333333' } });
  check('(h) verify email code → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/me/email', { method: 'PATCH', token: tokenN1, body: { email: EMAIL_N } });
  check('(h) apply verified email → 200 + verified', res.status === 200 && res.data.emailVerified === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  res = await req('/api/auth/session', { method: 'POST', token: tokenN1, body: sessionRefreshBody(userIdN, EMAIL_N, ROLL_N, false) });
  check('(h) refresh after verify → emailVerified true, needsSetup still true', res.status === 200 && res.data.emailVerified === true && res.data.needsSetup === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 140)}`);
  const tokenN2 = res.data.sessionToken as string;
  // Set password + complete profile: flags clear, full access.
  res = await req('/api/auth/password/set', { method: 'POST', token: tokenN2, body: { password: NEW_PASS_N, confirmPassword: NEW_PASS_N } });
  check('(h) set password → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/me/profile', { method: 'PATCH', token: tokenN2, body: completeProfileBody(ROLL_N) });
  check('(h) complete profile → 200 + flags clear', res.status === 200 && res.data.profileIncomplete === false && res.data.needsSetup === false, `got ${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
  res = await req('/api/routines', { token: tokenN2 });
  check('(h) completed session GET /api/routines → 200', res.status === 200, `got ${res.status}`);
  const login = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_N, password: NEW_PASS_N } });
  check('(h) fresh password login → 200 + clean flags', login.status === 200 && login.data.needsSetup === false && login.data.profileIncomplete === false, `got ${login.status}`);
}

// ---------- Boot / run / restore ----------
async function main() {
  try {
    const { execSync } = await import('node:child_process');
    execSync('fuser -k 3100/tcp', { stdio: 'ignore' });
    await new Promise(r => setTimeout(r, 1000));
  } catch { /* port was free */ }
  const storeBackup = `/tmp/v1054-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1054-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  try {
    seedCodes([{ email: EMAIL_N, code: '333333' }]);
    seedStudents();
    // Boot 1 — phases 1 + 2a (M's auth bucket: 9/10 used, so the
    // change-password eviction checks get their own boot + account).
    let boot = await bootServer();
    check('test server booted (phase 1 + 2a)', boot.ready, boot.log().slice(-500));
    if (boot.ready) {
      await phase1();
      await phase2a();
    }
    await killServer(boot.server);

    // Boot 2 — phase 2b (fresh M2 account) + phase 3 (gate flow, N).
    // No re-seed: the rows from boot 1 persist in the store file.
    boot = await bootServer();
    check('test server booted (phase 2b + 3)', boot.ready, boot.log().slice(-500));
    if (boot.ready) {
      await phase2b();
      await phase3();
    }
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
