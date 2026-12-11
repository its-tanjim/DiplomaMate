// v1.0.84 harness — second-opinion audit fixes (M1–M3, L1–L6).
//
// Boots the real server (NODE_ENV=production, PORT=3100, no Supabase —
// the JSON fallback path) in two phases and checks the audit items
// live, plus static source checks.
//
// Phase A — PIN gate UNCONFIGURED: L1 fake-token bucket, M2/M3
// anonymous rejection.
// Phase B — ADMIN_PANEL_PIN set + seeded test accounts: M1 manual
// import gate + URL allow-list + id handling, M2 cohort locking,
// M3 directory allow-list, L2 CSV formula escaping, L3 admin login
// still works, L4 cookie-only auth + refresh + logout, L6 analyst
// export blocked / super_admin allowed, L1 real-token bucket.
//
// Store files (academic-store, system-admins, bteb-notices-cache) are
// backed up first and restored byte-identical (md5) at the end, even
// on failure. Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER
// pkill -f tsx.
//
// Run: npx tsx scripts/test_v1084.ts (exit 0 = all green).
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { normalizeCollege, normalizeTechnology } from '../src/data/directoryData';

const BASE = 'http://127.0.0.1:3100';
const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const CACHE = 'data/bteb-notices-cache.json';
const TEST_PIN = 'test-pin-1084';
const ADMIN_EMAIL = 'test-admin-1084@example.com';
const ADMIN_PASSWORD = 'Admin-1084!';
const ANALYST_EMAIL = 'test-analyst-1084@example.com';
const ANALYST_PASSWORD = 'Analyst-1084!';
const SUPER_EMAIL = 'test-super-1084@example.com';
const SUPER_PASSWORD = 'Super-1084!';
const STUDENT_A_EMAIL = 'test-student-a-1084@example.com';
const STUDENT_A_PASSWORD = 'StudentA-1084!';
const STUDENT_B_EMAIL = 'test-student-b-1084@example.com';
const STUDENT_B_PASSWORD = 'StudentB-1084!';
const STUDENT_C_EMAIL = 'test-student-c-1084@example.com';
const STUDENT_C_PASSWORD = 'StudentC-1084!';
const TEACHER_EMAIL = 'test-teacher-1084@example.com';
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
const cacheOrig = existsSync(CACHE) ? readFileSync(CACHE) : null;
const storeOrigMd5 = md5(STORE);
const adminsOrigMd5 = md5(ADMINS);
const cacheOrigMd5 = cacheOrig ? md5(CACHE) : '';

function seedTestAccounts() {
  const store = JSON.parse(storeOrig.toString('utf-8')) as Record<string, unknown>;
  const students = store.students as Array<Record<string, unknown>>;
  const mkStudent = (
    id: string, name: string, email: string, password: string, college: string
  ) => {
    const salt = randomBytes(16).toString('hex');
    students.push({
      id,
      name,
      email,
      emailVerified: true,
      classRoll: '1',
      boardRoll: id === 'std_test1084_a' ? '111111' : id === 'std_test1084_b' ? '222222' : '333333',
      regNumber: '',
      college,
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
      passwordHash: pbkdf2Sync(password, salt, 600000, 32, 'sha256').toString('hex'),
      passwordSalt: salt,
      passwordHashVersion: 2
    });
  };
  mkStudent('std_test1084_a', 'Test Student A 1084', STUDENT_A_EMAIL, STUDENT_A_PASSWORD, 'Barishal Polytechnic Institute');
  mkStudent('std_test1084_b', 'Test Student B 1084', STUDENT_B_EMAIL, STUDENT_B_PASSWORD, 'Dhaka Polytechnic Institute');
  // L2: a name that is a spreadsheet formula — the CSV export must neutralise it.
  mkStudent('std_test1084_c', '=HYPERLINK("http://evil.example","click")', STUDENT_C_EMAIL, STUDENT_C_PASSWORD, 'Barishal Polytechnic Institute');

  const teachers = (store.teacherAccounts as Array<Record<string, unknown>>) || [];
  const saltT = randomBytes(16).toString('hex');
  teachers.push({
    id: 'tch_test1084',
    name: 'Test Teacher 1084',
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
    pinHash: pbkdf2Sync(TEACHER_PIN, saltT, 100000, 32, 'sha256').toString('hex'),
    pinSalt: saltT,
    pinHashVersion: 2,
    failedPinAttempts: 0,
    lockoutUntil: null,
    createdAt: new Date().toISOString(),
    isRegisteredAccount: true,
    // M3: an admin note must never reach students through the directory.
    adminNotes: 'Test admin note 1084'
  });
  store.teacherAccounts = teachers;

  // M2: one college-scoped notice per college, distinct titles.
  const barishal = normalizeCollege('Barishal Polytechnic Institute');
  const dhaka = normalizeCollege('Dhaka Polytechnic Institute');
  const cst = normalizeTechnology('Computer Science and Technology (CST)');
  const nowIso = new Date().toISOString();
  const mkNotice = (id: string, title: string, college: { id: string; name: string }) => ({
    id,
    title,
    description: `${title} body`,
    publisherId: 'tch_test1084',
    publisherName: 'Test Teacher 1084',
    publisherRole: 'teacher',
    college_id: college.id,
    college: college.name,
    department_id: cst.id,
    department: cst.name,
    semester: 4,
    shift: 'Morning',
    section: 'A1',
    targetScope: 'college',
    priority: 'Normal',
    publishedAt: nowIso
  });
  (store.campusNotices as Array<Record<string, unknown>>).push(
    mkNotice('cn_test1084_barishal', 'M2 Barishal Notice 1084', barishal) as unknown as Record<string, unknown>,
    mkNotice('cn_test1084_dhaka', 'M2 Dhaka Notice 1084', dhaka) as unknown as Record<string, unknown>
  );

  // L6: one analyst (must NOT export) and one super_admin (must export).
  const mkSubAdmin = (id: string, email: string, password: string, role: string) => {
    const salt = randomBytes(16).toString('hex');
    return {
      id,
      email,
      name: `Test ${role} 1084`,
      role,
      status: 'active',
      passwordHash: pbkdf2Sync(password, salt, 600000, 32, 'sha256').toString('hex'),
      passwordSalt: salt,
      passwordHashVersion: 2,
      createdAt: new Date().toISOString(),
      failedAttempts: 0,
      lockoutUntil: null
    };
  };
  (store.adminAccounts as Array<Record<string, unknown>>).push(
    mkSubAdmin('subadmin_analyst_1084', ANALYST_EMAIL, ANALYST_PASSWORD, 'analyst') as unknown as Record<string, unknown>,
    mkSubAdmin('subadmin_super_1084', SUPER_EMAIL, SUPER_PASSWORD, 'super_admin') as unknown as Record<string, unknown>
  );
  writeFileSync(STORE, JSON.stringify(store, null, 2));

  const admins = JSON.parse(adminsOrig.toString('utf-8')) as Record<string, unknown>;
  const list = admins.admins as Array<Record<string, unknown>>;
  const saltA = randomBytes(16).toString('hex');
  list.push({
    id: 'sysadmin_test1084',
    name: 'Test Admin 1084',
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

function readCacheNotices(): Array<Record<string, unknown>> {
  const raw = JSON.parse(readFileSync(CACHE, 'utf-8')) as Record<string, unknown>;
  return (raw.notices as Array<Record<string, unknown>>) || [];
}

async function bootServer(extraEnv: Record<string, string>): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: '3100',
      NODE_ENV: 'production',
      TURNSTILE_SECRET_KEY: 'test-key-1084',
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

function restoreFiles() {
  writeFileSync(STORE, storeOrig);
  writeFileSync(ADMINS, adminsOrig);
  if (cacheOrig) writeFileSync(CACHE, cacheOrig);
}

async function pinVerify() {
  const pv = await req('/api/admin/pin-verify', { method: 'POST', body: { pin: TEST_PIN } });
  return String(pv.data.pinToken || '');
}

async function adminLogin(email: string, password: string) {
  const pinToken = await pinVerify();
  return req('/api/admin/login', { method: 'POST', pinToken, body: { email, password } });
}

async function studentLogin(email: string, password: string) {
  return req('/api/students/login', { method: 'POST', body: { email, password } });
}

async function main() {
  const serverSrc = readFileSync('server.ts', 'utf-8');
  const appCtxSrc = readFileSync('src/context/AppContext.tsx', 'utf-8');
  const apiClientSrc = readFileSync('src/services/apiClient.ts', 'utf-8');
  const siteSrc = readFileSync('website/index.html', 'utf-8');
  const manifestMain = readFileSync('android/app/src/main/AndroidManifest.xml', 'utf-8');
  const manifestAdmin = readFileSync('android-admin/app/src/main/AndroidManifest.xml', 'utf-8');

  // ---------- Static checks ----------
  console.log('== Static source checks ==');
  check('S1 L1 session bucket only for live sessions', serverSrc.includes('token && serverSessions.has(token)'));
  check('S2 L3 founder password uses constantTimeHexEqual', serverSrc.includes('constantTimeHexEqual(hashAdminPassword(password, admin.passwordSalt, iterations), admin.passwordHash)'));
  check('S3 L3 sub-admin password uses constantTimeHexEqual', serverSrc.includes('constantTimeHexEqual(hashAdminPassword(password, account.passwordSalt, iterations), account.passwordHash)'));
  check('S4 L3 sub-admin login branch uses verifySubAdminPassword', serverSrc.includes('if (!verifySubAdminPassword(cleanPassword, subAdmin))'));
  check('S5 L3 no === hash comparison left for admins', !serverSrc.includes('=== admin.passwordHash') && !serverSrc.includes('=== account.passwordHash') && !serverSrc.includes('!== subAdmin.passwordHash'));
  check('S6 L2 toCsvCell prefixes formula cells with a quote', serverSrc.includes('? "\'" + text : text'));
  check('S7 L6 user export restricted to super_admin', serverSrc.includes("app.get('/api/admin/reports/users', requireAdminRole(['super_admin'])"));
  check('S8 M1 manual import is system-admin only', serverSrc.includes('Only System Administrators can import manual BTEB notice entries.'));
  check('S9 M1 client-supplied id is ignored (no raw.id)', !serverSrc.includes('const id = raw.id'));
  check('S10 M1 official-link helper exists and gates imports', serverSrc.includes('function isBtebOfficialLink') && serverSrc.includes('isBtebOfficialLink(noticeUrl)') && serverSrc.includes('isBtebOfficialLink(rawPdfUrl)'));
  check('S11 M1 website drops non-https notice links', siteSrc.includes("if (!/^https:\\/\\//i.test(href)) href = 'https://bteb.gov.bd/pages/notices'"));
  check('S12 M2 campus endpoint 401s without a session', serverSrc.includes('Authentication required to view campus notices.'));
  check('S13 M2 students/captains ignore query cohort', serverSrc.includes('(isAdmin || isTeacher ? req.query.semester : undefined)'));
  check('S14 M3 directory allow-list helper exists', serverSrc.includes('function sanitizeTeacherForDirectory'));
  check('S15 M3 non-admin directory uses the allow-list', serverSrc.includes('return sanitizeTeacherForDirectory(teacher, session);'));
  check('S16 L4 apiFetch sends credentials (cookie)', apiClientSrc.includes("credentials: 'include'"));
  check('S17 L4 token is read from localStorage only on native', appCtxSrc.includes('if (!Capacitor.isNativePlatform()) return null;'));
  check('S18 L4 web boot removes a legacy stored token', appCtxSrc.includes("localStorage.removeItem(`${STORAGE_KEY_PREFIX}auth_token`);") && appCtxSrc.includes('one-time migration for web builds'));
  check('S19 L4 student refresh has a cookie-only path', appCtxSrc.includes('Present the cookie alone'));
  check('S20 L4 logout always terminates server-side', appCtxSrc.includes("apiFetch('/api/auth/logout'") && appCtxSrc.includes('the cookie authenticates the call'));
  check('S21 L5 main manifest disables backups', manifestMain.includes('android:allowBackup="false"'));
  check('S22 L5 admin manifest disables backups', manifestAdmin.includes('android:allowBackup="false"'));
  check('S23 job create rejects a non-http(s) sourceUrl', serverSrc.includes('Job source link must be a valid http:// or https:// web address.'));
  check('S24 job import falls back to the verified applyUrl', serverSrc.includes('const cleanImportSourceUrl'));
  check('S25 note sourceUrl was already scheme-checked (audit claim did not reproduce)', serverSrc.includes('Note source link must be a valid http:// or https:// web address.'));

  seedTestAccounts();
  const cacheBefore = readCacheNotices();
  const realNotice = cacheBefore[0];

  try {
    // ---------- Phase A: PIN gate unconfigured ----------
    console.log('== Phase A: PIN gate unconfigured ==');
    const a = await bootServer({});
    check('A0 server boots', a.ready, a.log().slice(-500));
    if (a.ready) {
      // L1: 101 requests with ONE fake Bearer token must NOT 429 — a fake
      // token no longer earns the 100/15min session bucket. (Under the
      // old code the 101st request 429s.)
      let saw429 = false;
      let lastStatus = 0;
      for (let i = 0; i < 101; i++) {
        const r = await req('/api/health', { token: 'fake-token-1084-aaaaaaaaaaaaaaaa' });
        lastStatus = r.status;
        if (r.status === 429) saw429 = true;
      }
      check('A1 L1 fake token does not get a session bucket (101 requests, no 429)', !saw429 && lastStatus === 200, `last=${lastStatus} saw429=${saw429}`);
      const anonCampus = await req('/api/notices/campus');
      check('A2 M2 anonymous campus notices are 401', anonCampus.status === 401, `status=${anonCampus.status}`);
      const anonTeachers = await req('/api/teachers');
      check('A3 M3 anonymous teacher directory is 401', anonTeachers.status === 401, `status=${anonTeachers.status}`);
    }
    await killServer(a.server);

    // ---------- Phase B: PIN configured ----------
    console.log('== Phase B: PIN configured ==');
    const b = await bootServer({ ADMIN_PANEL_PIN: TEST_PIN });
    check('B0 server boots with PIN configured', b.ready, b.log().slice(-500));
    if (b.ready) {
      // Logins.
      const adminLoginRes = await adminLogin(ADMIN_EMAIL, ADMIN_PASSWORD);
      check('B1 L3 founder admin login succeeds (constant-time check works)', adminLoginRes.status === 200 && typeof adminLoginRes.data.sessionToken === 'string', `status=${adminLoginRes.status} ${adminLoginRes.text.slice(0, 120)}`);
      const adminToken = String(adminLoginRes.data.sessionToken || '');
      const adminCookie = (adminLoginRes.headers.get('set-cookie') || '').split(';')[0];
      const badAdmin = await adminLogin(ADMIN_EMAIL, 'WrongPass-1084!');
      check('B2 L3 wrong founder password is 401', badAdmin.status === 401, `status=${badAdmin.status}`);
      const sA = await studentLogin(STUDENT_A_EMAIL, STUDENT_A_PASSWORD);
      check('B3 student A (Barishal) login succeeds', sA.status === 200 && typeof sA.data.sessionToken === 'string', `status=${sA.status}`);
      const tokenA = String(sA.data.sessionToken || '');
      const cookieA = (sA.headers.get('set-cookie') || '').split(';')[0];
      const sB = await studentLogin(STUDENT_B_EMAIL, STUDENT_B_PASSWORD);
      check('B4 student B (Dhaka) login succeeds', sB.status === 200 && typeof sB.data.sessionToken === 'string', `status=${sB.status}`);
      const tokenB = String(sB.data.sessionToken || '');
      const tLogin = await req('/api/teachers/login', { method: 'POST', body: { email: TEACHER_EMAIL, pin: TEACHER_PIN } });
      check('B5 teacher login succeeds', tLogin.status === 200 && typeof tLogin.data.sessionToken === 'string', `status=${tLogin.status} ${tLogin.text.slice(0, 120)}`);
      const teacherToken = String(tLogin.data.sessionToken || '');
      const analystLoginRes = await adminLogin(ANALYST_EMAIL, ANALYST_PASSWORD);
      check('B6 analyst sub-admin login succeeds', analystLoginRes.status === 200 && typeof analystLoginRes.data.sessionToken === 'string', `status=${analystLoginRes.status} ${analystLoginRes.text.slice(0, 120)}`);
      const analystToken = String(analystLoginRes.data.sessionToken || '');
      const superLoginRes = await adminLogin(SUPER_EMAIL, SUPER_PASSWORD);
      check('B7 super_admin sub-admin login succeeds', superLoginRes.status === 200 && typeof superLoginRes.data.sessionToken === 'string', `status=${superLoginRes.status}`);
      const superToken = String(superLoginRes.data.sessionToken || '');

      // ----- M1: manual BTEB import -----
      const teacherSync = await req('/api/notices/bteb/sync', { method: 'POST', token: teacherToken, body: { manualNotices: [{ title: 'M1 Teacher Import 1084', noticeUrl: 'https://bteb.gov.bd/pages/notices' }] } });
      check('M1.1 M1 teacher manual import is 403', teacherSync.status === 403, `status=${teacherSync.status}`);
      const jsSync = await req('/api/notices/bteb/sync', { method: 'POST', token: adminToken, body: { manualNotices: [{ title: 'M1 Javascript Notice 1084', noticeUrl: 'https://bteb.gov.bd/pages/notices', pdfUrl: 'javascript:alert(1)' }] } });
      check('M1.2 M1 javascript: link is skipped (skippedCount >= 1)', jsSync.status === 200 && Number(jsSync.data.skippedCount) >= 1, `status=${jsSync.status} ${jsSync.text.slice(0, 160)}`);
      check('M1.3 M1 skipped notice is not stored', !readCacheNotices().some((n) => n.title === 'M1 Javascript Notice 1084'));
      const evilSync = await req('/api/notices/bteb/sync', { method: 'POST', token: adminToken, body: { manualNotices: [{ title: 'M1 Evil Domain 1084', noticeUrl: 'https://evil.example/notices', pdfUrl: 'https://evil.example/x.pdf' }] } });
      check('M1.4 M1 off-domain https link is skipped', evilSync.status === 200 && Number(evilSync.data.skippedCount) >= 1, `status=${evilSync.status}`);
      check('M1.5 M1 off-domain notice is not stored', !readCacheNotices().some((n) => n.title === 'M1 Evil Domain 1084'));
      const validSync = await req('/api/notices/bteb/sync', { method: 'POST', token: adminToken, body: { manualNotices: [{ id: 'bteb_client_supplied_1084', title: 'M1 Valid Notice 1084', noticeUrl: 'https://bteb.gov.bd/pages/notices', pdfUrl: 'https://bteb.gov.bd/some.pdf' }] } });
      check('M1.6 M1 valid official notice is inserted', validSync.status === 200 && Number(validSync.data.insertedCount) === 1, `status=${validSync.status} ${validSync.text.slice(0, 160)}`);
      const storedValid = readCacheNotices().find((n) => n.title === 'M1 Valid Notice 1084');
      check('M1.7 M1 stored id is derived, not the client-supplied id', String(storedValid?.id || '').startsWith('bteb_') && storedValid?.id !== 'bteb_client_supplied_1084', `id=${String(storedValid?.id || '')}`);
      if (realNotice) {
        const forgeSync = await req('/api/notices/bteb/sync', { method: 'POST', token: adminToken, body: { manualNotices: [{ id: String(realNotice.id), title: 'M1 Forged Title 1084', noticeUrl: 'https://bteb.gov.bd/pages/notices' }] } });
        check('M1.8 M1 forged import does not 500', forgeSync.status === 200, `status=${forgeSync.status}`);
        const realAfter = readCacheNotices().find((n) => n.id === realNotice.id);
        check('M1.9 M1 real notice keeps its title (no overwrite by id)', realAfter?.title === realNotice.title, `title=${String(realAfter?.title || '')}`);
      } else {
        check('M1.8 M1 forged import skipped (no real notice in cache)', false, 'cache was empty');
        check('M1.9 M1 real notice keeps its title', false, 'cache was empty');
      }

      // ----- M2: campus cohort locking -----
      const campusA = await req('/api/notices/campus?college=Dhaka Polytechnic Institute&department=Computer Science and Technology (CST)&semester=4&shift=Morning&section=A1', { token: tokenA });
      const titlesA = ((campusA.data.notices as Array<Record<string, unknown>>) || []).map((n) => String(n.title));
      check('M2.1 M2 Barishal student sees the Barishal notice', campusA.status === 200 && titlesA.includes('M2 Barishal Notice 1084'), `status=${campusA.status} titles=${titlesA.join('|')}`);
      check('M2.2 M2 Barishal student cannot pull the Dhaka notice via query', !titlesA.includes('M2 Dhaka Notice 1084'), `titles=${titlesA.join('|')}`);
      const campusB = await req('/api/notices/campus', { token: tokenB });
      const titlesB = ((campusB.data.notices as Array<Record<string, unknown>>) || []).map((n) => String(n.title));
      check('M2.3 M2 Dhaka student sees the Dhaka notice', campusB.status === 200 && titlesB.includes('M2 Dhaka Notice 1084'), `status=${campusB.status}`);
      check('M2.4 M2 Dhaka student does not see the Barishal notice', !titlesB.includes('M2 Barishal Notice 1084'), `titles=${titlesB.join('|')}`);
      const campusT = await req('/api/notices/campus?college=Dhaka Polytechnic Institute&semester=4&shift=Morning&section=A1', { token: teacherToken });
      const titlesT = ((campusT.data.notices as Array<Record<string, unknown>>) || []).map((n) => String(n.title));
      check('M2.5 M2 teacher cannot cross colleges via query', campusT.status === 200 && !titlesT.includes('M2 Dhaka Notice 1084'), `status=${campusT.status} titles=${titlesT.join('|')}`);
      const campusAdmin = await req('/api/notices/campus?college=Dhaka Polytechnic Institute&semester=4&shift=Morning&section=A1', { token: adminToken });
      const titlesAdmin = ((campusAdmin.data.notices as Array<Record<string, unknown>>) || []).map((n) => String(n.title));
      check('M2.6 M2 system_admin CAN override via query', campusAdmin.status === 200 && titlesAdmin.includes('M2 Dhaka Notice 1084'), `status=${campusAdmin.status}`);

      // ----- M3: teacher directory allow-list -----
      const dirA = await req('/api/teachers', { token: tokenA });
      const teacherA = ((dirA.data.teachers as Array<Record<string, unknown>>) || []).find((t) => t.id === 'tch_test1084');
      check('M3.1 M3 student sees the directory entry', dirA.status === 200 && Boolean(teacherA), `status=${dirA.status}`);
      check('M3.2 M3 student gets no adminNotes', teacherA !== undefined && !('adminNotes' in teacherA), JSON.stringify(Object.keys(teacherA || {})));
      check('M3.3 M3 student gets no lockout state', teacherA !== undefined && !('failedPinAttempts' in teacherA) && !('lockoutUntil' in teacherA) && !('isLockedOut' in teacherA), JSON.stringify(Object.keys(teacherA || {})));
      check('M3.4 M3 student gets no consent fields', teacherA !== undefined && !('consentAccepted' in teacherA) && !('consentAt' in teacherA), JSON.stringify(Object.keys(teacherA || {})));
      check('M3.5 M3 student gets the allow-list fields', teacherA?.name === 'Test Teacher 1084' && teacherA?.designation === 'Instructor' && Array.isArray(teacherA?.teachingSubjects) && teacherA?.shift === 'Morning', JSON.stringify(teacherA));
      check('M3.6 M3 same-college student sees phone/email', teacherA?.phone === '01700000000' && teacherA?.email === TEACHER_EMAIL, `phone=${String(teacherA?.phone || '')} email=${String(teacherA?.email || '')}`);
      const dirB = await req('/api/teachers', { token: tokenB });
      const teacherB = ((dirB.data.teachers as Array<Record<string, unknown>>) || []).find((t) => t.id === 'tch_test1084');
      check('M3.7 M3 cross-college student gets blank phone/email', teacherB?.phone === '' && teacherB?.email === '', `phone=${String(teacherB?.phone || '')} email=${String(teacherB?.email || '')}`);
      const dirAdmin = await req('/api/teachers', { token: adminToken });
      const teacherAdmin = ((dirAdmin.data.teachers as Array<Record<string, unknown>>) || []).find((t) => t.id === 'tch_test1084');
      check('M3.8 M3 admin keeps verificationStatus + phone/email', teacherAdmin?.verificationStatus === 'Verified' && teacherAdmin?.phone === '01700000000' && teacherAdmin?.email === TEACHER_EMAIL, JSON.stringify(teacherAdmin));
      check('M3.9 M3 admin keeps adminNotes + lockout state', teacherAdmin?.adminNotes === 'Test admin note 1084' && teacherAdmin !== undefined && 'isLockedOut' in teacherAdmin, JSON.stringify(teacherAdmin));

      // ----- L2: CSV formula escaping -----
      const csv = await req('/api/admin/reports/users?format=csv', { token: superToken });
      check('L2.1 L2 CSV export is 200 text/csv', csv.status === 200 && String(csv.headers.get('content-type') || '').includes('text/csv'), `status=${csv.status} ct=${csv.headers.get('content-type')}`);
      check("L2.2 L2 formula name is neutralised with a leading quote", csv.text.includes("'=HYPERLINK"), csv.text.split('\n').find((l) => l.includes('HYPERLINK')) || csv.text.slice(0, 200));

      // ----- L6: export role gate -----
      const analystExport = await req('/api/admin/reports/users', { token: analystToken });
      check('L6.1 L6 analyst cannot export student records (403)', analystExport.status === 403, `status=${analystExport.status}`);
      const superExport = await req('/api/admin/reports/users', { token: superToken });
      check('L6.2 L6 super_admin can export student records', superExport.status === 200 && superExport.data.success === true, `status=${superExport.status}`);
      const founderExport = await req('/api/admin/reports/users', { token: adminToken });
      check('L6.3 L6 founder keeps export access', founderExport.status === 200 && founderExport.data.success === true, `status=${founderExport.status}`);

      // ----- L4: cookie-only auth -----
      check('L4.1 L4 student login sets the HttpOnly session cookie', cookieA.includes('dm_session=') && (sA.headers.get('set-cookie') || '').includes('HttpOnly'), String(sA.headers.get('set-cookie') || '').slice(0, 160));
      const viaCookie = await req('/api/teachers', { cookie: cookieA });
      check('L4.2 L4 cookie alone authenticates (no Bearer)', viaCookie.status === 200, `status=${viaCookie.status}`);
      const cookieRefresh = await req('/api/auth/session', {
        method: 'POST',
        cookie: cookieA,
        body: {
          userId: 'std_test1084_a', role: 'student', name: 'Test Student A 1084',
          email: STUDENT_A_EMAIL, college: 'Barishal Polytechnic Institute',
          department: 'Computer Science and Technology (CST)', boardRoll: '111111',
          classRoll: '11', regNumber: '', semester: 4, shift: 'Morning', section: 'A1'
        }
      });
      check('L4.3 L4 cookie-only session refresh mints a new token', cookieRefresh.status === 200 && typeof cookieRefresh.data.sessionToken === 'string', `status=${cookieRefresh.status} ${cookieRefresh.text.slice(0, 160)}`);
      const refreshedCookie = (cookieRefresh.headers.get('set-cookie') || '').split(';')[0] || cookieA;
      const logoutRes = await req('/api/auth/logout', { method: 'POST', cookie: refreshedCookie });
      check('L4.4 L4 cookie-only logout succeeds and clears the cookie', logoutRes.status === 200 && String(logoutRes.headers.get('set-cookie') || '').includes('dm_session='), `status=${logoutRes.status} ${String(logoutRes.headers.get('set-cookie') || '').slice(0, 120)}`);
      const afterLogout = await req('/api/teachers', { cookie: refreshedCookie });
      check('L4.5 L4 logged-out cookie no longer authenticates', afterLogout.status === 401, `status=${afterLogout.status}`);

      // ----- L1 (real token, LAST): the session bucket still bites -----
      const sA2 = await studentLogin(STUDENT_A_EMAIL, STUDENT_A_PASSWORD);
      const freshToken = String(sA2.data.sessionToken || '');
      check('L1.0 L1 fresh student login for the real-token test', sA2.status === 200 && freshToken.length > 10, `status=${sA2.status}`);
      let saw429Real = false;
      let lastReal = 0;
      for (let i = 0; i < 101; i++) {
        const r = await req('/api/health', { token: freshToken });
        lastReal = r.status;
        if (r.status === 429) saw429Real = true;
      }
      check('L1.1 L1 a real session still hits its 100/15min bucket (101st is 429)', saw429Real && lastReal === 429, `last=${lastReal} saw429=${saw429Real}`);
    }
    await killServer(b.server);
  } finally {
    restoreFiles();
  }

  console.log(`\n${pass} passed, ${fail} failed${fail ? ` — ${failures.join(', ')}` : ''}`);
  check('Z1 store files restored byte-identical', md5(STORE) === storeOrigMd5 && md5(ADMINS) === adminsOrigMd5 && (!cacheOrig || md5(CACHE) === cacheOrigMd5), `store=${md5(STORE)} admins=${md5(ADMINS)} cache=${cacheOrig ? md5(CACHE) : 'n/a'}`);
  if (fail > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Harness crashed:', err);
  try { restoreFiles(); } catch { /* noop */ }
  process.exit(1);
});
