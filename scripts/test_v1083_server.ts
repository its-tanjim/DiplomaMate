// v1.0.83 server harness — security-fix release (server.ts only).
//
// Boots the real server (NODE_ENV=production, PORT=3100, no Supabase —
// the JSON fallback path) in two phases and checks the audit items
// live, plus static source checks and an M3 boot-refusal check.
//
// Phase A — PIN gate UNCONFIGURED and not explicitly disabled:
//   H3 fail-closed, L6, L7, L8, M1, M6, M7, M10, M11, L2 headers.
// Phase B — ADMIN_PANEL_PIN set + seeded test accounts:
//   H2 cookie mint/accept/revoke, H5/M4 v1->v2 upgrades (student
//   password, teacher PIN), L4 PIN-token invalidation, Bearer kept.
//
// Store files are backed up first and restored byte-identical (md5)
// at the end, even on failure. Kill with `fuser -k 3100/tcp` if it
// ever hangs — NEVER pkill -f tsx.
//
// Run: npx tsx scripts/test_v1083_server.ts (exit 0 = all green).
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1:3100';
const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const TEST_PIN = 'test-pin-1083';
const ADMIN_EMAIL = 'test-admin-1083@example.com';
const ADMIN_PASSWORD = 'TestAdminPass123!';
const STUDENT_EMAIL = 'test-student-1083@example.com';
const STUDENT_PASSWORD = 'TestStudentPass123!';
const TEACHER_EMAIL = 'test-teacher-1083@example.com';
const TEACHER_PIN = '1234';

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

interface ReqOpts {
  method?: string;
  token?: string;
  cookie?: string;
  pinToken?: string;
  body?: unknown;
  rawHeaders?: boolean;
}
async function req(path: string, opts: ReqOpts = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.pinToken) headers['x-admin-pin-token'] = opts.pinToken;
  const res = await fetch(`${BASE}${path}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try { data = JSON.parse(text) as Record<string, unknown>; } catch { /* non-JSON */ }
  return { status: res.status, data, headers: res.headers, text };
}

const storeOrig = readFileSync(STORE);
const adminsOrig = readFileSync(ADMINS);
const storeOrigMd5 = md5(STORE);
const adminsOrigMd5 = md5(ADMINS);

function seedTestAccounts() {
  const store = JSON.parse(storeOrig.toString('utf-8')) as Record<string, unknown>;
  const students = store.students as Array<Record<string, unknown>>;
  const saltS = randomBytes(16).toString('hex');
  students.push({
    id: 'std_test1083',
    name: 'Test Student 1083',
    email: STUDENT_EMAIL,
    emailVerified: true,
    classRoll: '1',
    boardRoll: '123456',
    regNumber: '',
    college: 'Barishal Polytechnic Institute',
    department: 'Computer Science and Technology (CST)',
    semester: 4,
    shift: 'Morning',
    section: 'A1',
    phone: '',
    accountType: 'student',
    captainVerificationStatus: 'NotApplied',
    attendanceRate: '',
    createdAt: new Date().toISOString(),
    isRegisteredAccount: true,
    passwordHash: pbkdf2Sync(STUDENT_PASSWORD, saltS, 10000, 32, 'sha256').toString('hex'),
    passwordSalt: saltS,
    passwordHashVersion: 1
  });
  const teachers = (store.teacherAccounts as Array<Record<string, unknown>>) || [];
  const saltT = randomBytes(16).toString('hex');
  teachers.push({
    id: 'tch_test1083',
    name: 'Test Teacher 1083',
    email: TEACHER_EMAIL,
    phone: '01700000000',
    college: 'Barishal Polytechnic Institute',
    department: 'Computer Science and Technology (CST)',
    designation: 'Instructor',
    teachingSubjects: ['Test Subject'],
    semestersTaught: [4],
    shift: 'Morning',
    sectionsTaught: ['A1', 'B1'],
    verificationStatus: 'Verified',
    pinHash: pbkdf2Sync(TEACHER_PIN, saltT, 1000, 32, 'sha256').toString('hex'),
    pinSalt: saltT,
    pinHashVersion: 1,
    failedPinAttempts: 0,
    lockoutUntil: null,
    createdAt: new Date().toISOString(),
    isRegisteredAccount: true
  });
  store.teacherAccounts = teachers;
  writeFileSync(STORE, JSON.stringify(store, null, 2));
  const admins = JSON.parse(adminsOrig.toString('utf-8')) as Record<string, unknown>;
  const list = admins.admins as Array<Record<string, unknown>>;
  const saltA = randomBytes(16).toString('hex');
  list.push({
    id: 'sysadmin_test1083',
    name: 'Test Admin 1083',
    email: ADMIN_EMAIL,
    passwordHash: pbkdf2Sync(ADMIN_PASSWORD, saltA, 600000, 32, 'sha256').toString('hex'),
    passwordSalt: saltA,
    passwordHashVersion: 2,
    role: 'system_admin',
    failedAttempts: 0,
    lockoutUntil: null,
    createdAt: new Date().toISOString()
  });
  writeFileSync(ADMINS, JSON.stringify(admins, null, 2));
}

function readStore() {
  return JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
}

async function bootServer(extraEnv: Record<string, string>): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: '3100',
      NODE_ENV: 'production',
      TURNSTILE_SECRET_KEY: 'test-key-1083',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout?.on('data', (d) => { serverLog += String(d); });
  server.stderr?.on('data', (d) => { serverLog += String(d); });
  const deadline = Date.now() + 90_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/admin/pin-status`, { signal: AbortSignal.timeout(2000) });
      if (r.status === 200) { ready = true; break; }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { server, ready, log: () => serverLog };
}

async function killServer(server: ChildProcess) {
  try { server.kill('SIGTERM'); } catch { /* already dead */ }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await fetch(`${BASE}/api/admin/pin-status`, { signal: AbortSignal.timeout(500) });
      await new Promise((r) => setTimeout(r, 300));
    } catch { return; }
  }
  try {
    const { execSync } = await import('node:child_process');
    execSync('fuser -k 3100/tcp', { stdio: 'ignore' });
  } catch { /* nothing held it */ }
  await new Promise((r) => setTimeout(r, 1000));
  try { server.kill('SIGKILL'); } catch { /* already dead */ }
}

function seedStudentId(): string {
  const store = JSON.parse(storeOrig.toString('utf-8')) as Record<string, unknown>;
  const students = store.students as Array<Record<string, unknown>>;
  const s = students.find((x) => x.isRegisteredAccount === true && (x.passwordHash || x.pinHash));
  return String(s?.id || '');
}

async function main() {
  const serverSrc = readFileSync('server.ts', 'utf-8');

  // ---------- Static checks ----------
  console.log('== Static source checks ==');
  check('S1 backup defaults OFF (=== true)', serverSrc.includes("(process.env.STORE_BACKUP_ENABLED || '').trim().toLowerCase() === 'true'"));
  const backupStart = serverSrc.indexOf('async function pushAcademicStoreBackup');
  const backupFn = serverSrc.slice(backupStart, serverSrc.indexOf('\n}\n', backupStart));
  check('S2 backup push is a no-op stub (no fetch/GitHub in it)', backupFn.includes('return;') && !backupFn.includes('fetch(') && !/github/i.test(backupFn) && !serverSrc.includes('GITHUB_BACKUP_PATH'));
  check('S3 x-powered-by disabled', serverSrc.includes("app.disable('x-powered-by')"));
  check('S4 global body limit is 2mb, no 50mb', serverSrc.includes("limit: '2mb'") && !serverSrc.includes("limit: '50mb'"));
  check('S5 COOP + CORP + HSTS preload present', serverSrc.includes("Cross-Origin-Opener-Policy', 'same-origin") && serverSrc.includes("Cross-Origin-Resource-Policy', 'same-origin") && serverSrc.includes('preload'));
  check('S6 bootstrap token uses timingSafeEqual', serverSrc.includes('crypto.timingSafeEqual(providedDigest, expectedDigest)'));
  check('S7 bootstrap-status has no adminCount', !/bootstrap-status[\s\S]{0,1200}adminCount/.test(serverSrc));
  check('S8 M3 boot guard present', serverSrc.includes("TURNSTILE_SECRET_KEY must be set when NODE_ENV=production"));
  check('S9 health endpoint present', serverSrc.includes("app.get('/api/health'"));
  check('S10 robots disallows /api', serverSrc.includes("Disallow: /api/"));

  seedTestAccounts();
  const captainId = seedStudentId();
  check('S11 seed captain id found for M11 test', captainId.length > 0, captainId);

  try {
    // ---------- Phase A: PIN gate unconfigured, not disabled ----------
    console.log('== Phase A: PIN gate fail-closed (no PIN env) ==');
    const a = await bootServer({});
    check('A0 server boots without backup', a.ready, a.log().slice(-500));
    check('A1 log says backup disabled by default', a.log().includes('DISABLED by default'));
    if (a.ready) {
      const health = await req('/api/health');
      check('A2 L7 health returns {ok:true}', health.status === 200 && health.data.ok === true, `status=${health.status} ${health.text.slice(0, 120)}`);
      const pinStatus = await req('/api/admin/pin-status');
      check('A3 H3 pin-status gateMisconfigured=true, gate off', pinStatus.data.pinGateEnabled === false && pinStatus.data.gateMisconfigured === true, JSON.stringify(pinStatus.data));
      const pinVerify = await req('/api/admin/pin-verify', { method: 'POST', body: { pin: 'whatever' } });
      check('A4 H3 pin-verify refuses when gate unconfigured', pinVerify.status === 403 && pinVerify.data.gateMisconfigured === true, `status=${pinVerify.status}`);
      const adminLogin = await req('/api/admin/login', { method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
      check('A5 H3 admin login refused without PIN (no credential check)', adminLogin.status === 403 && adminLogin.data.pinRequired === true, `status=${adminLogin.status}`);
      const unknown = await req('/api/definitely-not-a-route');
      check('A6 M6 unknown /api/* returns 404 JSON', unknown.status === 404 && unknown.data.success === false, `status=${unknown.status} ${unknown.text.slice(0, 120)}`);
      const robots = await req('/robots.txt');
      check('A7 L10 robots.txt disallows /api/', robots.status === 200 && robots.text.includes('Disallow: /api/'), `status=${robots.status} ${robots.text.slice(0, 80)}`);
      const sitemap = await req('/api/sitemap.xml');
      check('A8 L10 /api/sitemap.xml is 404 JSON, not HTML', sitemap.status === 404 && sitemap.data.success === false, `status=${sitemap.status}`);
      const boot = await req('/api/admin/bootstrap-status');
      check('A9 L6 bootstrap-status has isBootstrapped, no adminCount', boot.status === 200 && typeof boot.data.isBootstrapped === 'boolean' && !('adminCount' in boot.data), JSON.stringify(boot.data));
      const cfg = await req('/api/app-config');
      const vc = cfg.data.appVersionControl as Record<string, unknown>;
      check('A10 L8 app-config latestVersionCode 82 / 1.0.82', vc?.latestVersionCode === 82 && vc?.latestVersionName === '1.0.82', JSON.stringify(vc));
      const teachers = await req('/api/teachers');
      check('A11 M7 GET /api/teachers requires auth', teachers.status === 401, `status=${teachers.status}`);
      const contacts = await req('/api/teacher-contacts');
      check('A12 M7 GET /api/teacher-contacts requires auth', contacts.status === 401, `status=${contacts.status}`);
      const sess = await req('/api/auth/session', { method: 'POST', body: { userId: captainId } });
      check('A13 M11 session mint with userId only fails', sess.status === 401, `status=${sess.status}`);
      // Security headers on a plain API response.
      const hdr = await req('/api/health');
      check('A14 L9 no x-powered-by header', hdr.headers.get('x-powered-by') === null, String(hdr.headers.get('x-powered-by')));
      check('A15 L2 COOP/CORP/HSTS-preload headers', hdr.headers.get('cross-origin-opener-policy') === 'same-origin' && hdr.headers.get('cross-origin-resource-policy') === 'same-origin' && String(hdr.headers.get('strict-transport-security') || '').includes('preload'), `hsts=${hdr.headers.get('strict-transport-security')}`);
      const csp = String(hdr.headers.get('content-security-policy') || '');
      check('A16 M8 public CSP drops admin/internal origins', !csp.includes('admin.diplomamate.online') && !csp.includes('diplomamate-jfwm.onrender.com') && !csp.includes('diplomamate.its-tanjim-06.workers.dev'), csp.slice(0, 200));
      // M1: 61 result lookups from one IP — the 61st must 429.
      let lastStatus = 0;
      let saw429 = false;
      for (let i = 0; i < 61; i++) {
        const r = await req('/api/results/individual?roll=843902');
        lastStatus = r.status;
        if (r.status === 429) saw429 = true;
      }
      check('A17 M1 result lookups rate-limited (61st is 429)', saw429 && lastStatus === 429, `last=${lastStatus}`);
    }
    await killServer(a.server);

    // ---------- Phase B: PIN gate configured ----------
    console.log('== Phase B: PIN configured + cookie + hash upgrades ==');
    const b = await bootServer({ ADMIN_PANEL_PIN: TEST_PIN });
    check('B0 server boots with PIN configured', b.ready, b.log().slice(-500));
    if (b.ready) {
      const pinStatus = await req('/api/admin/pin-status');
      check('B1 pin-status gate on', pinStatus.data.pinGateEnabled === true && pinStatus.data.gateMisconfigured === false, JSON.stringify(pinStatus.data));
      const pv = await req('/api/admin/pin-verify', { method: 'POST', body: { pin: TEST_PIN } });
      const pinToken = String(pv.data.pinToken || '');
      check('B2 pin-verify issues a token', pv.status === 200 && pinToken.length > 20, `status=${pv.status}`);
      // L4: three failed password attempts invalidate the PIN token.
      for (let i = 0; i < 3; i++) {
        const bad = await req('/api/admin/login', { method: 'POST', pinToken, body: { email: ADMIN_EMAIL, password: 'WrongPass123!' } });
        check(`B3.${i + 1} L4 failed password attempt is 401`, bad.status === 401, `status=${bad.status}`);
      }
      const dead = await req('/api/admin/login', { method: 'POST', pinToken, body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
      check('B4 L4 token dead after 3 failed passwords (403 pinRequired)', dead.status === 403 && dead.data.pinRequired === true, `status=${dead.status}`);
      // Fresh token -> successful admin login, cookie minted.
      const pv2 = await req('/api/admin/pin-verify', { method: 'POST', body: { pin: TEST_PIN } });
      const pinToken2 = String(pv2.data.pinToken || '');
      const login = await req('/api/admin/login', { method: 'POST', pinToken: pinToken2, body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
      check('B5 admin login succeeds with fresh PIN token', login.status === 200 && typeof login.data.sessionToken === 'string', `status=${login.status} ${login.text.slice(0, 160)}`);
      const setCookie = login.headers.get('set-cookie') || '';
      check('B6 H2 session cookie is HttpOnly/Secure/SameSite=Lax/Path=/, 24h', setCookie.includes('dm_session=') && setCookie.includes('HttpOnly') && setCookie.includes('Secure') && setCookie.includes('SameSite=Lax') && setCookie.includes('Path=/') && setCookie.includes('Max-Age=86400'), setCookie.slice(0, 200));
      const cookie = setCookie.split(';')[0];
      const adminToken = String(login.data.sessionToken || '');
      const viaCookie = await req('/api/teachers', { cookie });
      check('B7 H2 cookie authenticates (GET /api/teachers 200)', viaCookie.status === 200, `status=${viaCookie.status}`);
      const viaBearer = await req('/api/teachers', { token: adminToken });
      check('B8 H2 Bearer path still works for native clients', viaBearer.status === 200, `status=${viaBearer.status}`);
      const authed = await req('/api/teachers', { token: adminToken });
      check('B9 L2 authenticated JSON has Cache-Control: no-store', String(authed.headers.get('cache-control') || '') === 'no-store', String(authed.headers.get('cache-control')));
      const logout = await req('/api/auth/logout', { method: 'POST', cookie });
      const clearCookie = logout.headers.get('set-cookie') || '';
      check('B10 H2 logout clears the cookie', logout.status === 200 && clearCookie.includes('dm_session=') && (clearCookie.includes('Expires=Thu, 01 Jan 1970') || clearCookie.includes('Max-Age=0')), clearCookie.slice(0, 160));
      const afterLogout = await req('/api/teachers', { cookie });
      check('B11 revoked cookie no longer authenticates', afterLogout.status === 401, `status=${afterLogout.status}`);
      // H5/M4: student v1 password -> v2 on login.
      const sLogin = await req('/api/students/login', { method: 'POST', body: { email: STUDENT_EMAIL, password: STUDENT_PASSWORD } });
      check('B12 student login with v1 password succeeds', sLogin.status === 200 && typeof sLogin.data.sessionToken === 'string', `status=${sLogin.status} ${sLogin.text.slice(0, 160)}`);
      const sCookie = sLogin.headers.get('set-cookie') || '';
      check('B13 H2 student login also sets the session cookie', sCookie.includes('dm_session=') && sCookie.includes('HttpOnly'), sCookie.slice(0, 120));
      const afterStudent = readStore().students as Array<Record<string, unknown>>;
      const upgradedStudent = afterStudent.find((x) => x.email === STUDENT_EMAIL);
      check('B14 H5 student password upgraded v1 -> v2 in store', upgradedStudent?.passwordHashVersion === 2, `version=${String(upgradedStudent?.passwordHashVersion)}`);
      const sLogin2 = await req('/api/students/login', { method: 'POST', body: { email: STUDENT_EMAIL, password: STUDENT_PASSWORD } });
      check('B15 upgraded v2 password still logs in', sLogin2.status === 200, `status=${sLogin2.status}`);
      // H5/M4: teacher v1 PIN -> v2 on login.
      const tLogin = await req('/api/teachers/login', { method: 'POST', body: { email: TEACHER_EMAIL, pin: TEACHER_PIN } });
      check('B16 teacher login with v1 PIN succeeds', tLogin.status === 200 && typeof tLogin.data.sessionToken === 'string', `status=${tLogin.status} ${tLogin.text.slice(0, 160)}`);
      const afterTeacher = (readStore().teacherAccounts as Array<Record<string, unknown>>).find((x) => x.email === TEACHER_EMAIL);
      check('B17 H5 teacher PIN upgraded v1 -> v2 in store', afterTeacher?.pinHashVersion === 2, `version=${String(afterTeacher?.pinHashVersion)}`);
      const tLogin2 = await req('/api/teachers/login', { method: 'POST', body: { email: TEACHER_EMAIL, pin: TEACHER_PIN } });
      check('B18 upgraded v2 teacher PIN still logs in', tLogin2.status === 200, `status=${tLogin2.status}`);
    }
    await killServer(b.server);

    // ---------- M3: boot refusal without TURNSTILE_SECRET_KEY ----------
    console.log('== M3: production boot without TURNSTILE_SECRET_KEY ==');
    const m3 = spawn('npx', ['tsx', 'server.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, PORT: '3100', NODE_ENV: 'production', TURNSTILE_SECRET_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let m3Log = '';
    m3.stdout?.on('data', (d) => { m3Log += String(d); });
    m3.stderr?.on('data', (d) => { m3Log += String(d); });
    const m3Exit = await new Promise<number | null>((resolve) => {
      const to = setTimeout(() => { try { m3.kill('SIGKILL'); } catch { /* noop */ } resolve(null); }, 30000);
      m3.on('exit', (code) => { clearTimeout(to); resolve(code); });
    });
    check('M3a server refuses to start without TURNSTILE_SECRET_KEY in production', m3Exit !== null && m3Exit !== 0, `exit=${String(m3Exit)}`);
    check('M3b refusal names TURNSTILE_SECRET_KEY', m3Log.includes('TURNSTILE_SECRET_KEY must be set'), m3Log.slice(-400));
  } finally {
    writeFileSync(STORE, storeOrig);
    writeFileSync(ADMINS, adminsOrig);
  }

  console.log(`\n${pass} passed, ${fail} failed${fail ? ` — ${failures.join(', ')}` : ''}`);
  check('Z1 store files restored byte-identical', md5(STORE) === storeOrigMd5 && md5(ADMINS) === adminsOrigMd5, `store=${md5(STORE)} admins=${md5(ADMINS)}`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Harness crashed:', err);
  try { writeFileSync(STORE, storeOrig); writeFileSync(ADMINS, adminsOrig); } catch { /* noop */ }
  process.exit(1);
});
