// v1.0.61 test harness — run with:  npx tsx scripts/test_v1061.ts
// Boots local test servers (PORT=3100, NODE_ENV=production) with the
// REAL store files backed up first, runs the v1.0.61 session-refresh
// checks, kills the servers, and restores the store files byte-identical
// (verified by md5). Kill with `fuser -k 3100/tcp` if it ever hangs —
// NEVER pkill -f tsx.
//
// Item under test (live failure, user report Dec 3 ~01:58 +06):
// POST /api/auth/session (the app-start session refresh) resolved the
// student JSON-ONLY. Every Render deploy resets the JSON store to the
// repo seed — whose record for Tanjim Khan (roll 843906) has NO
// emailVerified and NO passwordHash — so mintSession computed
// needsSetup=true on every refresh even though login (Postgres-first)
// found his password + verified email. The ProfileSetupGate came back
// after every update; he verified + set a password again; the next
// deploy wiped JSON again -> loop. v1.0.61 resolves the refresh
// Postgres-first via getStudentById (same shape as the login), syncs
// the auth-truth fields back into the JSON mirror, and does the same
// Postgres-first read in GET /api/auth/me's student branch.
//
// The "Postgres" in these tests is a local PostgREST stub (node:http)
// implementing exactly the queries supabase-js issues for the students
// table: per-id SELECT (select=*&id=eq.<id>), per-email SELECT,
// per-board-roll SELECT, PATCH updates, POST inserts (insert-if-absent
// — the boot backfill must never overwrite a seeded row). The stub
// records every request so the harness can prove the server read
// Postgres first for the refresh.
//
// Test accounts:
//   A = the REAL seed record (Tanjim Khan, roll 843906, id from the
//     repo seed, email its.mahafuj.07@gmail.com, class_captain
//     Approved). JSON: unverified, no password, real (unknown) PIN
//     hash. Stub Postgres: verified=true + password TEST_PASSWORD
//     (generated fresh per run — see the const below).
//   B = synthetic JSON record with a KNOWN PIN ('123456', v2 hash),
//     no password, unverified. No stub row at first; the harness adds
//     one mid-test (verified + TEST_PASSWORD) to prove the flip.
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { execSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
const TEST_PASSWORD = randomTestPassword();
const PIN_B = '123456';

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

async function req(base: string, path: string, opts: { method?: string; body?: unknown; token?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const res = await fetch(`${base}${path}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try { data = JSON.parse(text); } catch { /* HTML shell */ }
  return { status: res.status, data, isJson: text.trim().startsWith('{'), raw: text };
}

function pbkdf(password: string, salt: string, iterations: number): string {
  return pbkdf2Sync(password, salt, iterations, 32, 'sha256').toString('hex');
}

// ---------------------------------------------------------------------------
// PostgREST stub — stands in for Supabase Postgres in these tests.
// ---------------------------------------------------------------------------
type Row = Record<string, unknown>;
interface StubState {
  students: Map<string, Row>;
  requests: string[];
}
interface StubHandle {
  port: number;
  state: StubState;
  close: () => Promise<void>;
}

function startPostgrestStub(seed: Map<string, Row>): Promise<StubHandle> {
  const state: StubState = { students: new Map(seed), requests: [] };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    state.requests.push(`${req.method} ${url.pathname}${url.search}`);
    const readBody = () => new Promise<string>((resolve) => {
      let b = '';
      req.on('data', (c) => { b += String(c); });
      req.on('end', () => resolve(b));
    });
    const sendJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}) => {
      const payload = typeof body === 'string' ? body : JSON.stringify(body);
      res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(payload);
    };
    const eqVal = (param: string | null) => (param && param.startsWith('eq.') ? decodeURIComponent(param.slice(3)) : null);
    // getStudentByEmail uses .ilike('email', ...) — PostgREST sends
    // email=ilike.<pattern>. Match it case-insensitively (LIKE %/_ wildcards).
    const likeMatch = (param: string | null, value: string): boolean => {
      if (!param || !param.startsWith('ilike.')) return true;
      const pattern = decodeURIComponent(param.slice(6)).replace(/\\%/g, '%').replace(/\\_/g, '_').replace(/\\\\/g, '\\');
      const re = new RegExp('^' + pattern.split('').map(c => c === '%' ? '.*' : c === '_' ? '.' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('') + '$', 'i');
      return re.test(value);
    };
    if (url.pathname === '/rest/v1/students') {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-range': `*/${state.students.size}` });
        res.end();
        return;
      }
      if (req.method === 'GET') {
        const idEq = eqVal(url.searchParams.get('id'));
        const emailIlike = url.searchParams.get('email');
        const rollEq = eqVal(url.searchParams.get('board_roll'));
        let rows = [...state.students.values()];
        if (idEq !== null) rows = rows.filter(r => String(r.id) === idEq);
        if (emailIlike !== null) rows = rows.filter(r => likeMatch(emailIlike, String(r.email ?? '')));
        if (rollEq !== null) rows = rows.filter(r => String(r.board_roll) === rollEq);
        sendJson(200, rows, { 'content-range': `*/${rows.length}` });
        return;
      }
      if (req.method === 'PATCH') {
        const idEq = eqVal(url.searchParams.get('id'));
        const body = await readBody();
        let patch: Row = {};
        try { patch = JSON.parse(body); } catch { /* ignore */ }
        const row = idEq !== null ? state.students.get(idEq) : undefined;
        if (row) {
          Object.assign(row, patch);
          sendJson(200, [row]);
        } else {
          sendJson(200, []);
        }
        return;
      }
      if (req.method === 'POST') {
        // Insert-if-absent: the boot backfill must never overwrite a
        // seeded row (it would clobber the verified+password row with
        // the unverified JSON seed copy).
        const body = await readBody();
        try {
          const arr = JSON.parse(body);
          const list = Array.isArray(arr) ? arr : [arr];
          const inserted: Row[] = [];
          for (const r of list) {
            if (r && typeof r.id === 'string' && !state.students.has(r.id)) {
              state.students.set(r.id, r as Row);
              inserted.push(r as Row);
            }
          }
          sendJson(201, inserted);
        } catch { sendJson(201, []); }
        return;
      }
      sendJson(200, []);
      return;
    }
    if (url.pathname === '/rest/v1/gazette_results') {
      // Belt-and-braces: even if the gazette boot check runs, the table
      // looks populated so no Drive rebuild starts.
      if (req.method === 'HEAD') { res.writeHead(200, { 'content-range': '*/159111' }); res.end(); return; }
      if (req.method === 'GET') { sendJson(200, [], { 'content-range': '*/159111' }); return; }
      sendJson(200, []);
      return;
    }
    // Any other PostgREST table (boot backfill of the 28 tables, liveness
    // checks): an empty result set — the server degrades gracefully.
    if (url.pathname.startsWith('/rest/v1/')) {
      if (req.method === 'HEAD') { res.writeHead(200, { 'content-range': '*/0' }); res.end(); return; }
      if (req.method === 'GET') { sendJson(200, [], { 'content-range': '*/0' }); return; }
      sendJson(200, []);
      return;
    }
    sendJson(404, { message: 'not found' });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, state, close: () => new Promise<void>((r) => server.close(() => r())) });
    });
  });
}

async function bootServer(port: number, extraEnv: Record<string, string> = {}): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), NODE_ENV: 'production', RESEND_API_KEY: '', GAZETTE_INDEX_ENABLED: 'false', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout?.on('data', d => { serverLog += String(d); });
  server.stderr?.on('data', d => { serverLog += String(d); });
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/admin/pin-status`);
      if (r.status === 200) { ready = true; break; }
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 1000));
  }
  return { server, ready, log: () => serverLog };
}

async function killServer(server: ChildProcess, port: number) {
  try { server.kill('SIGTERM'); } catch { /* already dead */ }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/admin/pin-status`, { signal: AbortSignal.timeout(500) });
      await new Promise(r => setTimeout(r, 300));
    } catch {
      return;
    }
  }
  try { execSync(`fuser -k ${port}/tcp`, { stdio: 'ignore' }); } catch { /* nothing held it */ }
  await new Promise(r => setTimeout(r, 1000));
  try { server.kill('SIGKILL'); } catch { /* already dead */ }
}

// ---------------------------------------------------------------------------
// Seed builders
// ---------------------------------------------------------------------------
/** Build the snake_case Postgres row for a JSON student + auth overrides. */
function pgRowFromJson(s: Row, auth: {
  emailVerified: boolean;
  passwordHash: string | null; passwordSalt: string | null; passwordHashVersion: number | null;
  pinHash: string | null; pinSalt: string | null; pinHashVersion: number | null;
}): Row {
  return {
    id: s.id, name: s.name, email: s.email ?? null,
    class_roll: s.classRoll ?? '', board_roll: s.boardRoll ?? '', reg_number: s.regNumber ?? '',
    college: s.college ?? '', department: s.department ?? '', semester: s.semester ?? 1,
    shift: s.shift ?? 'Morning', section: s.section ?? 'A1', phone: s.phone ?? '',
    account_type: s.accountType ?? 'student',
    captain_verification_status: s.captainVerificationStatus ?? 'NotApplied',
    attendance_rate: null, created_at: s.createdAt ?? null,
    is_registered_account: s.isRegisteredAccount ?? true,
    pin_hash: auth.pinHash, pin_salt: auth.pinSalt, pin_hash_version: auth.pinHashVersion,
    password_hash: auth.passwordHash, password_salt: auth.passwordSalt,
    password_hash_version: auth.passwordHashVersion,
    email_verified: auth.emailVerified,
    enrolled_subjects: null, identity_edit_count: 0,
    failed_pin_attempts: 0, lockout_until: null,
    academic_session: null, regulation: null, notification_preferences: null,
    updated_at: null
  };
}

function refreshBody(s: Row, role: string) {
  return {
    userId: s.id, role, name: s.name, email: s.email,
    college: s.college, department: s.department,
    boardRoll: s.boardRoll, classRoll: s.classRoll, regNumber: s.regNumber,
    semester: s.semester, shift: s.shift, section: s.section
  };
}

function readStoreStudent(id: string): Row | null {
  try {
    const store = JSON.parse(readFileSync(STORE, 'utf-8')) as { students?: Row[] };
    return (store.students || []).find(s => s.id === id) ?? null;
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------
async function phase0() {
  console.log('\n[phase 0] static checks — refresh reads Postgres first');
  const src = readFileSync('server.ts', 'utf-8');
  check('session handler resolves via getStudentById', src.includes('pgStudent = await getStudentById(sessionUserId)'));
  check('session handler falls back to the JSON store', src.includes('const jsonStudent = academicStore.students.find(student => student.id === sessionUserId)'));
  check('session handler syncs the JSON mirror when Postgres wins', src.includes('syncStudentAuthTruthToJson(pgStudent, jsonStudent)'));
  check('sync helper exists (reverse heal)', src.includes('function syncStudentAuthTruthToJson(pgStudent: EnrolledStudent, jsonRecord: EnrolledStudent)'));
  check('old JSON-only session line is gone', !src.includes('const persistedStudent = academicStore.students.find(student => student.id === sessionUserId);'));
  check('/api/auth/me student branch reads Postgres first', src.includes('student = await getStudentById(session.userId)'));
  check('v1.0.51 heal intact (JSON -> Postgres still there)', src.includes('async function healEmailVerifiedFromJson') && src.includes('await healEmailVerifiedFromJson(student)'));
  check('teacher PUT profile handler untouched (out of scope)', src.includes('session.needsSetup = teacherNeedsSetup(teacher, session.authMethod'));
  check('rotated-token grace intact (v1.0.54)', src.includes('rotatedSessionTokens.set(existingSession.token'));
}

async function phase2BootA(base: string, stub: StubHandle, studentA: Row, studentB: Row, rowB: Row) {
  console.log('\n[phase 2] boot A — stub Postgres seeded for A; B is JSON-only (migration)');
  // --- Student A: the reported case (seed JSON unverified/no-password,
  // Postgres verified+password). ---
  const loginA = await req(base, '/api/students/login', { method: 'POST', body: { email: studentA.email, password: TEST_PASSWORD } });
  check('A email+password login -> 200 + token (Postgres-first login baseline)', loginA.status === 200 && typeof loginA.data.sessionToken === 'string' && loginA.data.needsSetup === false, `status ${loginA.status} ${JSON.stringify(loginA.data).slice(0, 160)}`);
  if (typeof loginA.data.sessionToken !== 'string') return;
  let tokenA = loginA.data.sessionToken as string;

  const refA = await req(base, '/api/auth/session', { method: 'POST', body: refreshBody(studentA, 'class_captain'), token: tokenA });
  check('A refresh -> needsSetup:false (Postgres wins over the seed)', refA.status === 200 && refA.data.needsSetup === false, `status ${refA.status} ${JSON.stringify(refA.data).slice(0, 200)}`);
  check('A refresh -> emailVerified:true', refA.data.emailVerified === true, JSON.stringify(refA.data).slice(0, 160));
  check('A refresh -> hasPassword:true', refA.data.hasPassword === true, JSON.stringify(refA.data).slice(0, 160));
  if (typeof refA.data.sessionToken === 'string') tokenA = refA.data.sessionToken as string;

  const meA = await req(base, '/api/auth/me', { token: tokenA });
  check('A /api/auth/me -> needsSetup:false', meA.status === 200 && meA.data.needsSetup === false, `status ${meA.status} ${JSON.stringify(meA.data).slice(0, 160)}`);
  check('A /api/auth/me -> emailVerified:true + hasPassword:true', meA.data.emailVerified === true && meA.data.hasPassword === true, JSON.stringify(meA.data).slice(0, 160));

  const jsonA = readStoreStudent(String(studentA.id));
  check('JSON mirror synced: A emailVerified:true on disk', jsonA?.emailVerified === true, JSON.stringify(jsonA ? { emailVerified: jsonA.emailVerified, hasPw: Boolean(jsonA.passwordHash) } : null));
  check('JSON mirror synced: A passwordHash on disk, PIN cleared', Boolean(jsonA?.passwordHash) && jsonA?.pinHash === undefined, JSON.stringify(jsonA ? { hasPw: Boolean(jsonA.passwordHash), pinHash: jsonA.pinHash } : null));

  check('stub saw a per-id SELECT for A (Postgres-first read)', stub.state.requests.some(r => r.includes('/rest/v1/students') && r.includes(`id=eq.${studentA.id}`)), stub.state.requests.filter(r => r.includes('/rest/v1/students')).slice(0, 6).join(' | ') || 'no students requests');

  // --- Student B: migration login while Postgres has no row. ---
  const loginB = await req(base, '/api/students/login', { method: 'POST', body: { boardRoll: studentB.boardRoll, pin: PIN_B } });
  check('B roll+PIN migration login -> 200 + needsSetup:true (JSON fallback)', loginB.status === 200 && typeof loginB.data.sessionToken === 'string' && loginB.data.needsSetup === true, `status ${loginB.status} ${JSON.stringify(loginB.data).slice(0, 160)}`);
  if (typeof loginB.data.sessionToken !== 'string') return;
  let tokenB = loginB.data.sessionToken as string;

  const refB1 = await req(base, '/api/auth/session', { method: 'POST', body: refreshBody(studentB, 'student'), token: tokenB });
  check('B refresh (no PG row) -> needsSetup:true', refB1.status === 200 && refB1.data.needsSetup === true, `status ${refB1.status} ${JSON.stringify(refB1.data).slice(0, 160)}`);
  if (typeof refB1.data.sessionToken === 'string') tokenB = refB1.data.sessionToken as string;

  // --- The flip: the Postgres row for B appears; same JSON, same token chain. ---
  stub.state.students.set(String(rowB.id), rowB);
  const refB2 = await req(base, '/api/auth/session', { method: 'POST', body: refreshBody(studentB, 'student'), token: tokenB });
  check('B refresh (PG row now exists) -> needsSetup:false', refB2.status === 200 && refB2.data.needsSetup === false, `status ${refB2.status} ${JSON.stringify(refB2.data).slice(0, 200)}`);
  check('B refresh (PG row now exists) -> emailVerified:true + hasPassword:true', refB2.data.emailVerified === true && refB2.data.hasPassword === true, JSON.stringify(refB2.data).slice(0, 160));

  const loginB2 = await req(base, '/api/students/login', { method: 'POST', body: { email: studentB.email, password: TEST_PASSWORD } });
  check('B email+password login now works -> 200 + needsSetup:false', loginB2.status === 200 && loginB2.data.needsSetup === false, `status ${loginB2.status} ${JSON.stringify(loginB2.data).slice(0, 160)}`);
}

async function phase3DeploySim(base: string, stub: StubHandle, studentA: Row) {
  console.log('\n[phase 3] DEPLOY SIMULATION — JSON reset to the seed, same Postgres, fresh boot');
  const loginA = await req(base, '/api/students/login', { method: 'POST', body: { email: studentA.email, password: TEST_PASSWORD } });
  check('deploy-sim: A email+password login -> 200', loginA.status === 200 && typeof loginA.data.sessionToken === 'string', `status ${loginA.status} ${JSON.stringify(loginA.data).slice(0, 160)}`);
  if (typeof loginA.data.sessionToken !== 'string') return;
  const tokenA = loginA.data.sessionToken as string;

  const refA = await req(base, '/api/auth/session', { method: 'POST', body: refreshBody(studentA, 'class_captain'), token: tokenA });
  check('deploy-sim: A refresh -> needsSetup:false (Postgres wins after the reset)', refA.status === 200 && refA.data.needsSetup === false, `status ${refA.status} ${JSON.stringify(refA.data).slice(0, 200)}`);
  check('deploy-sim: A refresh -> emailVerified:true + hasPassword:true', refA.data.emailVerified === true && refA.data.hasPassword === true, JSON.stringify(refA.data).slice(0, 160));

  const meA = await req(base, '/api/auth/me', { token: typeof refA.data.sessionToken === 'string' ? (refA.data.sessionToken as string) : tokenA });
  check('deploy-sim: A /api/auth/me -> needsSetup:false', meA.status === 200 && meA.data.needsSetup === false, `status ${meA.status} ${JSON.stringify(meA.data).slice(0, 160)}`);

  const jsonA = readStoreStudent(String(studentA.id));
  check('deploy-sim: JSON mirror re-healed on disk', jsonA?.emailVerified === true && Boolean(jsonA?.passwordHash), JSON.stringify(jsonA ? { emailVerified: jsonA.emailVerified, hasPw: Boolean(jsonA.passwordHash) } : null));
}

async function phase4NoPostgres(base: string, studentB: Row) {
  console.log('\n[phase 4] NO Postgres configured — JSON fallback must still work');
  const loginB = await req(base, '/api/students/login', { method: 'POST', body: { boardRoll: studentB.boardRoll, pin: PIN_B } });
  check('no-PG: B roll+PIN migration login -> 200 + needsSetup:true', loginB.status === 200 && typeof loginB.data.sessionToken === 'string' && loginB.data.needsSetup === true, `status ${loginB.status} ${JSON.stringify(loginB.data).slice(0, 160)}`);
  if (typeof loginB.data.sessionToken !== 'string') return;
  const tokenB = loginB.data.sessionToken as string;

  const refB = await req(base, '/api/auth/session', { method: 'POST', body: refreshBody(studentB, 'student'), token: tokenB });
  check('no-PG: B refresh -> needsSetup:true (JSON fallback, gate shows)', refB.status === 200 && refB.data.needsSetup === true, `status ${refB.status} ${JSON.stringify(refB.data).slice(0, 160)}`);

  const meB = await req(base, '/api/auth/me', { token: typeof refB.data.sessionToken === 'string' ? (refB.data.sessionToken as string) : tokenB });
  check('no-PG: B /api/auth/me -> needsSetup:true', meB.status === 200 && meB.data.needsSetup === true, `status ${meB.status} ${JSON.stringify(meB.data).slice(0, 160)}`);
}

async function phase5Bundle() {
  console.log('\n[phase 5] built bundle markers');
  execSync('npm run build', { stdio: 'ignore', timeout: 180_000 });
  const dir = 'dist/assets';
  const files = readdirSync(dir).filter(f => /^index-.*\.js$/.test(f));
  check('built bundle exists', files.length > 0);
  if (files.length === 0) return;
  const bundle = readFileSync(`${dir}/${files[0]}`, 'utf-8');
  check('bundle has gazette endpoint', bundle.includes('/api/results/gazette'));
  check('bundle has BTEB Official Gazette credit', bundle.includes('BTEB Official Gazette'));
  check('bundle has offline cache key', bundle.includes('diplomamate_last_gazette_result'));
  check('bundle is build 61', bundle.includes('build 61'), 'no "build 61" marker found');
  check('bundle has NO result-zone markers', !bundle.includes('result-zone') && !bundle.includes('btebresultszone'));
  check('bundle has NO bteb-official markers', !bundle.includes('bteb-official') && !bundle.includes('result.bteb.gov.bd'));
}

async function main() {
  try { execSync('fuser -k 3100/tcp', { stdio: 'ignore' }); } catch { /* port was free */ }
  await new Promise(r => setTimeout(r, 1000));
  const storeBackup = `/tmp/v1061-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1061-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  // --- Build the seed store: original file + synthetic student B. ---
  const originalStore = JSON.parse(readFileSync(STORE, 'utf-8')) as { students: Row[] };
  const studentA = originalStore.students.find(s => String(s.boardRoll) === '843906');
  if (!studentA) throw new Error('seed student A (roll 843906) not found in data/academic-store.json');
  console.log(`student A: ${studentA.name} id=${studentA.id} emailVerified=${(studentA as Row).emailVerified} hasPw=${Boolean((studentA as Row).passwordHash)}`);
  const pinSaltB = randomBytes(16).toString('hex');
  const studentB: Row = {
    id: 'test-1061-student-b', name: 'Test Six One B', email: 'test1061b@example.com',
    classRoll: '01', boardRoll: '999001', regNumber: '1000000001',
    college: 'Barishal Polytechnic Institute', department: 'Computer Science and Technology (CST)',
    semester: 4, shift: 'Day', section: 'B2', phone: '01800000000',
    accountType: 'student', captainVerificationStatus: 'NotApplied', attendanceRate: '',
    createdAt: new Date().toISOString(), isRegisteredAccount: true,
    pinSalt: pinSaltB, pinHash: pbkdf(PIN_B, pinSaltB, 100000), pinHashVersion: 2
  };
  const seedStore = { ...originalStore, students: [...originalStore.students, studentB] };
  const seedBytes = JSON.stringify(seedStore, null, 2);
  writeFileSync(STORE, seedBytes);

  // --- Stub Postgres rows (A now; B added mid-test in phase 2). ---
  const pwSaltA = randomBytes(16).toString('hex');
  const rowA = pgRowFromJson(studentA, {
    emailVerified: true,
    passwordHash: pbkdf(TEST_PASSWORD, pwSaltA, 600000), passwordSalt: pwSaltA, passwordHashVersion: 2,
    pinHash: null, pinSalt: null, pinHashVersion: null
  });
  const pwSaltB = randomBytes(16).toString('hex');
  const rowB = pgRowFromJson(studentB, {
    emailVerified: true,
    passwordHash: pbkdf(TEST_PASSWORD, pwSaltB, 600000), passwordSalt: pwSaltB, passwordHashVersion: 2,
    pinHash: null, pinSalt: null, pinHashVersion: null
  });

  let stub: StubHandle | null = null;
  try {
    phase0();
    execSync('npx tsc --noEmit', { stdio: 'ignore', timeout: 180_000 });
    check('tsc --noEmit clean', true);

    // --- Phase 2: boot A, stub seeded with A only. ---
    stub = await startPostgrestStub(new Map([[String(rowA.id), rowA]]));
    const stubEnv = {
      SUPABASE_URL: `http://127.0.0.1:${stub.port}`,
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key'
    };
    const bootA = await bootServer(3100, stubEnv);
    check('test server booted (boot A, Postgres seeded for A)', bootA.ready, bootA.log().slice(-600));
    if (bootA.ready) {
      await phase2BootA('http://127.0.0.1:3100', stub, studentA, studentB, rowB);
    }
    await killServer(bootA.server, 3100);

    // --- Phase 3: deploy simulation — JSON back to the seed, same stub. ---
    writeFileSync(STORE, seedBytes);
    const bootB = await bootServer(3100, stubEnv);
    check('test server booted (boot B, deploy simulation)', bootB.ready, bootB.log().slice(-600));
    if (bootB.ready) {
      await phase3DeploySim('http://127.0.0.1:3100', stub, studentA);
    }
    await killServer(bootB.server, 3100);
    await stub.close();
    stub = null;

    // --- Phase 4: no Postgres at all — JSON fallback. ---
    writeFileSync(STORE, seedBytes);
    const bootC = await bootServer(3100, { SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '' });
    check('test server booted (boot C, no Postgres)', bootC.ready, bootC.log().slice(-600));
    if (bootC.ready) {
      await phase4NoPostgres('http://127.0.0.1:3100', studentB);
    }
    await killServer(bootC.server, 3100);

    await phase5Bundle();
  } finally {
    try { if (stub) await stub.close(); } catch { /* already closed */ }
    try { execSync('git checkout -- data/bteb-notices-cache.json', { stdio: 'ignore' }); } catch { /* unchanged */ }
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
