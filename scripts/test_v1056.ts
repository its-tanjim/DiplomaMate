// v1.0.56 test harness — run with:  npx tsx scripts/test_v1056.ts
// Boots a local test server (PORT=3100, NODE_ENV=production) with the
// REAL store files backed up first, runs the v1.0.56 checks, kills the
// server, and restores the store files byte-identical (verified by md5).
// Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER pkill -f tsx.
//
// Items under test (user-confirmed 2026-12-02 ~08:33, plus the teacher
// password bug reported ~08:39):
//   (1) Login screen: the "Your password is salt-hashed on the server
//       with 5-attempt rate-limiting lockout." line is deleted.
//   (2) Home page: 5 cards deleted (Class Routine, BTEB & Campus
//       Notices, Academic Community, Reminders, Teachers' Contacts);
//       Job Circulars, Notes & Assignments, My Semester, BTEB Exam
//       Results, Book List stay; the top notice-board strip stays.
//   (3) Pull-to-refresh: new PullToRefresh component + context
//       refreshForPullToRefresh + per-screen re-fetch listeners.
//       The touch gesture cannot be tested headlessly — the harness
//       proves the refresh path (the same endpoints the gesture calls)
//       returns fresh server data, and checks the gesture wiring in
//       source + bundle.
//   (4) Teacher login/signup password fields were cross-wired
//       (value showed one state, onChange wrote another) so nothing
//       could be typed — both fields fixed; all 15 input pairs audited.
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { execSync } from 'node:child_process';

const BASE = 'http://127.0.0.1:3100';
const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const COLLEGE = 'Barishal Polytechnic Institute';
const DEPT = 'Computer Science and Technology (CST)';

const EMAIL_A = 'v1056-a@test.com';
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
const PASS_A = randomTestPassword();
const ROLL_A = '920101';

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

// Seed one announcement + one routine period for the test student's
// cohort (Day / A2 / Sem 4 / Barishal CST) so the pull-to-refresh
// re-fetch path can prove it returns fresh server data.
function seedFreshData() {
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const anns = (raw.announcements as Record<string, unknown>[]) || [];
  anns.push({
    id: 'ann_v1056_ptr',
    title: 'PTR Test Notice',
    content: 'Seeded for the v1.0.56 pull-to-refresh check.',
    authorName: 'Test Admin',
    postedAt: '2026-12-02',
    createdAt: '2026-12-02T00:00:00.000Z',
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    shift: 'Day',
    section: 'A2'
  });
  raw.announcements = anns;
  const routines = (raw.routines as Record<string, unknown>[]) || [];
  routines.push({
    id: 'rt_v1056_ptr',
    day: 'Saturday',
    periodNumber: 1,
    startTime: '08:00',
    endTime: '08:45',
    subjectCode: '28541',
    subjectName: 'Java Programming',
    teacherName: 'Test Teacher',
    room: '101',
    type: 'Theory',
    shift: 'Day',
    section: 'A2',
    college: COLLEGE,
    department: DEPT,
    college_id: 'clg_barishal',
    department_id: 'tech_cst',
    semester: 4,
    publication_status: 'published'
  });
  raw.routines = routines;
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
      return;
    }
  }
  try { execSync('fuser -k 3100/tcp', { stdio: 'ignore' }); } catch { /* nothing held it */ }
  await new Promise(r => setTimeout(r, 1000));
  try { server.kill('SIGKILL'); } catch { /* already dead */ }
}

function builtBundle(): string {
  const dir = 'dist/assets';
  const files = readdirSync(dir).filter(f => /^index-.*\.js$/.test(f));
  if (files.length === 0) throw new Error('no built bundle in dist/assets');
  return readFileSync(`${dir}/${files[0]}`, 'utf-8');
}

// ---------- Phase 0: static checks (build + source + bundle) ----------
function phase0() {
  console.log('Phase 0 — build + static checks (items 1, 2, 3 wiring, 4)');
  // Build the web bundle the release ships (same env as the release).
  // The Google OAuth client ID is a public identifier, not a secret —
  // but it must NOT be hard-coded here: read it from the environment
  // (same value the release build bakes in) and fail loudly if unset.
  const googleClientId = (process.env.VITE_GOOGLE_CLIENT_ID || '').trim();
  if (!googleClientId) {
    throw new Error('VITE_GOOGLE_CLIENT_ID is not set — export it before running this harness (e.g. VITE_GOOGLE_CLIENT_ID=<id> npx tsx scripts/test_v1056.ts).');
  }
  execSync('npm run build', {
    stdio: 'ignore',
    timeout: 300_000,
    env: {
      ...process.env,
      VITE_API_BASE_URL: 'https://api.diplomamate.online',
      VITE_GOOGLE_CLIENT_ID: googleClientId
    }
  });
  const bundle = builtBundle();
  const homeSrc = readFileSync('src/components/screens/HomeScreen.tsx', 'utf-8');
  const welcomeSrc = readFileSync('src/components/screens/WelcomeScreen.tsx', 'utf-8');
  const bottomNavSrc = readFileSync('src/components/layout/BottomNav.tsx', 'utf-8');
  const appSrc = readFileSync('src/App.tsx', 'utf-8');
  const notesSrc = readFileSync('src/components/screens/NotesAssignmentsScreen.tsx', 'utf-8');
  const ptrSrc = readFileSync('src/components/common/PullToRefresh.tsx', 'utf-8');

  // (a) Item 1 — the login note is gone everywhere.
  check('(a) bundle has no salt-hashed text', !bundle.includes('salt-hashed') && !bundle.includes('5-attempt rate-limiting'));
  check('(a) bundle has no Bangla salt-hash text', !bundle.includes('সল্ট-হ্যাশ'));
  check('(a) source has no teacherPinNote', !welcomeSrc.includes('teacherPinNote') && !readFileSync('src/i18n/strings.ts', 'utf-8').includes('teacherPinNote'));

  // (h)/(i) Item 5 — teacher signup notice shortened, register hint gone.
  check('(h) bundle has no Institutional Verification Notice', !bundle.includes('Institutional Verification Notice') && !bundle.includes('প্রাতিষ্ঠানিক যাচাইয়ের বিজ্ঞপ্তি'));
  check('(h) bundle has no verify-email hint', !bundle.includes('Verify your email to enable registration.') && !bundle.includes('রেজিস্ট্রেশন চালু করতে আপনার ইমেইল যাচাই করুন'));
  check('(i) bundle has new short notice sentence', bundle.includes('You can sign in now — an admin must verify your account before you can approve captain applications.'));
  check('(i) bundle has new short notice sentence (BN)', bundle.includes('আপনি এখনই সাইন ইন করতে পারবেন — ক্যাপ্টেনের আবেদন অনুমোদন করার আগে একজন অ্যাডমিনকে আপনার অ্যাকাউন্ট যাচাই করতে হবে।'));
  check('(5) dead keys gone from source', !welcomeSrc.includes('verificationNoticeTitle') && !welcomeSrc.includes('verificationNoticeBodyPrefix') && !welcomeSrc.includes('verifyEmailToRegister'));
  check('(5) register button still disabled until verified', welcomeSrc.includes("disabled={isSubmitting || !(selectedRole === 'teacher' ? teacherEmailVerified : signupEmailVerified)}"));
  // strings; bare titles like 'Class Routine'/'Reminders' also occur in
  // other screens/services, so the descs are the discriminating check).
  const removedDescs = [
    'Periods, timings, labs & teacher assignments',
    'Official BTEB Notices + Teacher & Class Captain Notices',
    'Study groups, lecture PDFs, lab videos & announcements',
    'Midterms, class tests & BTEB form fill-up alerts',
    'Department instructors, phone numbers & consulting hours'
  ];
  for (const d of removedDescs) {
    check(`(b) bundle lacks removed card desc "${d.slice(0, 28)}…"`, !bundle.includes(d));
  }
  check('(b) bundle lacks removed Notices title', !bundle.includes('Notices (নোটিশ বোর্ড)'));
  // NOTE: the bare titles 'Academic Community' and "Teachers' Contacts"
  // still legitimately occur in the bundle from OTHER screens
  // (community.hubTitle, teacher.communityCardTag, teachers.title) —
  // the discriminating check is the home-card i18n keys, which are gone.
  check('(b) bundle lacks removed home.academicCommunity key', !bundle.includes('home.academicCommunity'));
  check('(b) bundle lacks removed home.teachersContacts key', !bundle.includes('home.teachersContacts'));
  check('(b) bundle lacks removed home.classRoutine key', !bundle.includes('home.classRoutine'));
  check('(b) bundle lacks removed home.noticesTitle key', !bundle.includes('home.noticesTitle'));
  check('(b) bundle lacks removed home.remindersDesc key', !bundle.includes('home.remindersDesc'));
  for (const marker of [
    'Card 1: Class Routine', 'Card 2: BTEB & Campus Notices',
    'Card: Academic Community', 'Card 3: Reminders', "Card 6: Teachers' Contacts"
  ]) {
    check(`(b) HomeScreen lacks "${marker}"`, !homeSrc.includes(marker));
  }
  // Kept cards + notice-board strip still present.
  for (const kept of [
    'Job Circulars (চাকরির বিজ্ঞপ্তি)', 'Notes & Assignments', 'My Semester',
    'BTEB Exam Results', 'Book List & Central Subject Catalog (বইয়ের তালিকা)',
    'Class & BTEB Notice Board'
  ]) {
    check(`(b) bundle keeps "${kept.slice(0, 28)}…"`, bundle.includes(kept));
  }
  for (const marker of [
    'Card 3: Diploma Job Circulars', 'Card 4: Assignments & Lecture Notes',
    'Card 4: My Semester', 'Card 5: BTEB Exam Results', 'Card 7: Book List',
    'home.noticeBoard'
  ]) {
    check(`(b) HomeScreen keeps "${marker}"`, homeSrc.includes(marker));
  }
  check('(b) BTEB-notices fetch kept for the strip', homeSrc.includes('fetchLatestBtebNotices'));

  // (d) Bottom-nav destinations still reachable.
  for (const screen of ['routine', 'community', 'notes', 'reminders', 'teachers']) {
    check(`(d) BottomNav lists "${screen}"`, bottomNavSrc.includes(`screen: '${screen}'`));
  }
  for (const screen of ['ClassRoutineScreen', 'CommunityScreen', 'NotesAssignmentsScreen', 'RemindersScreen', 'TeachersContactsScreen']) {
    check(`(d) App mounts ${screen}`, appSrc.includes(`<${screen} />`));
  }
  check("(d) Notes screen has notices tab (Notices reachable)", notesSrc.includes("'notices' | 'jobs' | 'assignments' | 'notes'"));

  // (3) Pull-to-refresh wiring.
  check('(3) PullToRefresh component exists + threshold 75', ptrSrc.includes('PULL_THRESHOLD_PX = 75'));
  check('(3) gesture only at scroll top', ptrSrc.includes('window.scrollY <= 0') && ptrSrc.includes('window.scrollY > 0'));
  check('(3) native PTR disabled while mounted', ptrSrc.includes('dm-ptr-active'));
  check('(3) App mounts PullToRefresh around main', appSrc.includes('<PullToRefresh onRefresh={refreshForPullToRefresh}>'));
  check('(3) bundle contains PTR strings + event', bundle.includes('Pull to refresh') && bundle.includes('Release to refresh') && bundle.includes('diplomamate:pull-refresh'));
  check('(3) Home BTEB listens for pull-refresh', homeSrc.includes("addEventListener('diplomamate:pull-refresh'"));
  check('(3) Community listens for pull-refresh', readFileSync('src/components/screens/CommunityScreen.tsx', 'utf-8').includes("addEventListener('diplomamate:pull-refresh'"));
  check('(3) Notes listens for pull-refresh', notesSrc.includes("addEventListener('diplomamate:pull-refresh'"));
  check('(3) context exposes refreshForPullToRefresh', readFileSync('src/context/AppContext.tsx', 'utf-8').includes('refreshForPullToRefresh: () => Promise<void>'));

  // (f) Item 4 — every value/onChange pair in WelcomeScreen matches,
  // and the two fixed fields are wired right.
  const pairs = [...welcomeSrc.matchAll(/value=\{(\w+)\}\s*\n\s*onChange=\{\(e\) => (set\w+)\(e\.target\.value\)\}/g)];
  const crossed = pairs.filter(([, val, setter]) => setter !== 'set' + val[0].toUpperCase() + val.slice(1));
  check('(f) no crossed value/onChange pair in WelcomeScreen', crossed.length === 0, JSON.stringify(crossed));
  check('(f) teacher sign-in value is teacherPassword', welcomeSrc.includes('value={teacherPassword}'));
  check('(f) teacher signup onChange is setTeacherSignUpPassword', welcomeSrc.includes('onChange={(e) => setTeacherSignUpPassword(e.target.value)}'));

  // (g) Behaviour simulation of React controlled inputs: applying each
  // setter with a typed value must make the bound value read it back.
  // (On the pre-fix code this FAILS for both teacher fields: typing
  // wrote teacherPassword while the field displayed teacherSignUpPassword.)
  const state: Record<string, string> = {};
  let simOk = pairs.length >= 15;
  for (const [, val, setter] of pairs) {
    state[val] = '';
    state[setter] = ''; // setter name is not a state; the state it writes is the value minus 'set'
    const writtenState = setter.slice(3);
    const targetState = writtenState[0].toLowerCase() + writtenState.slice(1);
    state[targetState] = PASS_A;
    if (state[val] !== PASS_A) simOk = false;
  }
  check('(g) simulated typing shows in every password field', simOk, `pairs=${pairs.length}`);
}

// ---------- Phase 1: server (gate + refresh path + regressions) ----------
async function phase1() {
  console.log('Phase 1 — server: gate flow, PTR re-fetch, regressions');
  // (e) Fresh signup -> verify -> register -> login.
  let res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: EMAIL_A, code: '111111' } });
  check('(e) verify signup code → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/students/register', {
    method: 'POST',
    body: { name: 'Test Student', email: EMAIL_A, password: PASS_A, confirmPassword: PASS_A, consentAccepted: true, consentVersion: '2026-11-26' }
  });
  check('(e) register → 201 + session + profileIncomplete', res.status === 201 && !!res.data.sessionToken && res.data.profileIncomplete === true, `got ${res.status}`);
  let login = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_A, password: PASS_A } });
  check('(e) email+password login → 200', login.status === 200 && !!login.data.sessionToken, `got ${login.status}`);
  const token = login.data.sessionToken as string;
  // Complete the profile (first completion free).
  res = await req('/api/me/profile', {
    method: 'PATCH', token,
    body: { boardRoll: ROLL_A, regNumber: '', college: COLLEGE, department: DEPT, semester: 4, shift: 'Day', section: 'A2', phone: '01800000001', session: '2023-2024' }
  });
  check('(e) complete profile → 200 + flags clear', res.status === 200 && res.data.profileIncomplete === false && res.data.needsSetup === false, `got ${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
  login = await req('/api/students/login', { method: 'POST', body: { email: EMAIL_A, password: PASS_A } });
  check('(e) fresh login after completion → clean flags', login.status === 200 && login.data.profileIncomplete === false && login.data.needsSetup === false, `got ${login.status}`);
  // Use the fresh login's token: it carries the completed cohort, so
  // the cohort-scoped GETs below resolve the right group.
  const freshToken = login.data.sessionToken as string;

  // (c) PTR re-fetch path: the same endpoints refreshForPullToRefresh
  // calls must return the records seeded before boot.
  res = await req('/api/announcements', { token: freshToken });
  check('(c) GET /api/announcements returns seeded notice', res.status === 200 && Array.isArray(res.data.announcements) && res.data.announcements.some((a: { id: string }) => a.id === 'ann_v1056_ptr'), `got ${res.status} n=${(res.data.announcements || []).length}`);
  res = await req('/api/routines?shift=Day&section=A2&includeDrafts=false', { token: freshToken });
  check('(c) GET /api/routines returns seeded period', res.status === 200 && Array.isArray(res.data.routines) && res.data.routines.some((r: { id: string }) => r.id === 'rt_v1056_ptr'), `got ${res.status} n=${(res.data.routines || []).length}`);
  res = await req('/api/reminders', { token: freshToken });
  check('(c) GET /api/reminders → 200 (reminders refresh path)', res.status === 200, `got ${res.status}`);
  res = await req('/api/notes', { token: freshToken });
  check('(c) GET /api/notes → 200 (academic feed path)', res.status === 200, `got ${res.status}`);

  // (e) Regressions.
  res = await req('/api/auth/password/forgot', { method: 'POST', body: { email: EMAIL_A } });
  check('(e) forgot password → 200 generic', res.status === 200 && res.data.success === true, `got ${res.status}`);
  res = await req('/api/students/login', { method: 'POST', body: { boardRoll: ROLL_A, pin: '1234' } });
  check('(e) PIN login for password-having account → 401', res.status === 401, `got ${res.status}`);
  res = await req('/api/students/setup-pin', { method: 'POST', body: { boardRoll: ROLL_A, pin: '1234' } });
  check('(e) setup-pin still → 410', res.status === 410, `got ${res.status}`);
}

async function main() {
  try {
    const { execSync: ex } = await import('node:child_process');
    ex('fuser -k 3100/tcp', { stdio: 'ignore' });
    await new Promise(r => setTimeout(r, 1000));
  } catch { /* port was free */ }
  const storeBackup = `/tmp/v1056-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1056-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  try {
    phase0();
    // tsc must stay clean with the new component + wiring.
    execSync('npx tsc --noEmit', { stdio: 'ignore', timeout: 180_000 });
    check('tsc --noEmit clean', true);

    seedCodes([{ email: EMAIL_A, code: '111111' }]);
    seedFreshData();
    const boot = await bootServer();
    check('test server booted', boot.ready, boot.log().slice(-500));
    if (boot.ready) await phase1();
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
