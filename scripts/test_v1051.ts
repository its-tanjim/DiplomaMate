// v1.0.51 test harness — run with:  npx tsx scripts/test_v1051.ts
// Boots a local test server (PORT=3100, NODE_ENV=production) against a
// STUB PostgREST server (in-process, 127.0.0.1:3211) that emulates the
// live Supabase skew: with `columnExists=false` the stub silently drops
// `email_verified` from every insert/patch and never returns it —
// exactly what the live Postgres row looks like while the
// supabase-email-verified-v1.0.50.sql ALTER has not been run. Flipping
// `columnExists=true` emulates the ALTER having run. The stub records
// every PATCH so the harness can prove the heal attempted the write.
//
// Store files are backed up first, restored byte-identical (md5) at the
// end. Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER pkill -f tsx.
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

const BASE = 'http://127.0.0.1:3100';
const STUB_PORT = 3211;
const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const COLLEGE = 'Barishal Polytechnic Institute';
const DEPT = 'Computer Science and Technology (CST)';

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
  return { status: res.status, data };
}

// ---------- Stub PostgREST ----------
type Row = Record<string, unknown>;
const stub = {
  columnExists: false,
  students: new Map<string, Row>(),
  patchLog: [] as Array<{ id: string; patch: Row; hadEmailVerified: boolean }>,
};

function parseFilters(search: URLSearchParams): Array<{ col: string; op: 'eq' | 'ilike' | 'in'; val: string }> {
  const out: Array<{ col: string; op: 'eq' | 'ilike' | 'in'; val: string }> = [];
  for (const [key, val] of search.entries()) {
    if (key === 'select' || key === 'order' || key === 'limit' || key === 'offset') continue;
    if (val.startsWith('eq.')) out.push({ col: key, op: 'eq', val: decodeURIComponent(val.slice(3)) });
    // The codebase has exactly one ilike (getStudentByEmail): the
    // server escapes % and _ in the value, so it is a literal email
    // matched case-insensitively.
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
    if (table !== 'students') {
      // Every other table: empty. Reads fall back to the JSON store.
      if (req.method === 'GET') return sendJson(res, 200, single ? null : []);
      if (req.method === 'POST' || req.method === 'PATCH') return sendJson(res, 200, single ? {} : []);
      return sendJson(res, 200, []);
    }
    const filters = parseFilters(url.searchParams);
    if (req.method === 'GET') {
      const rows = [...stub.students.values()].filter((r) => rowMatches(r, filters)).map((r) => project(r, select));
      return sendJson(res, 200, single ? (rows[0] ?? null) : rows);
    }
    if (req.method === 'POST') {
      const body = (await readBody(req)) as Row;
      const row: Row = { ...body };
      if (!stub.columnExists) delete row.email_verified;
      stub.students.set(String(row.id), row);
      return sendJson(res, 201, single ? project(row, select) : [project(row, select)]);
    }
    if (req.method === 'PATCH') {
      const body = (await readBody(req)) as Row;
      const target = [...stub.students.values()].find((r) => rowMatches(r, filters));
      if (!target) return sendJson(res, 200, single ? null : []);
      stub.patchLog.push({ id: String(target.id), patch: { ...body }, hadEmailVerified: body.email_verified === true });
      const next: Row = { ...target, ...body };
      if (!stub.columnExists) delete next.email_verified;
      stub.students.set(String(target.id), next);
      return sendJson(res, 200, single ? project(next, select) : [project(next, select)]);
    }
    return sendJson(res, 200, []);
  } catch (err) {
    return sendJson(res, 500, { code: 'STUB_ERROR', message: String(err) });
  }
});

async function startStub(): Promise<void> {
  await new Promise<void>((resolve) => stubServer.listen(STUB_PORT, '127.0.0.1', () => resolve()));
}

// Seed verification records into the store FILE (server reads it at boot
// only), with code hashes computed the same way the server does.
function seedCodes(entries: { email: string; code: string; expiresInMs?: number }[]) {
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const map = (raw.emailVerifications && typeof raw.emailVerifications === 'object'
    ? raw.emailVerifications
    : {}) as Record<string, unknown>;
  for (const e of entries) {
    map[e.email] = {
      email: e.email,
      codeHash: createHash('sha256').update(e.code).digest('hex'),
      expiresAt: Date.now() + (e.expiresInMs ?? 10 * 60 * 1000),
      attempts: 0,
      verifiedAt: null,
      verifiedUntil: null
    };
  }
  raw.emailVerifications = map;
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
}

// Seed an UNVERIFIED registered student into the store FILE (the
// backfill inserts it into the stub at boot). PIN '1234', PBKDF2 v2.
function seedUnverifiedStudent() {
  const salt = randomBytes(16).toString('hex');
  const pinHash = pbkdf2Sync('1234', salt, 100000, 32, 'sha256').toString('hex');
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const students = raw.students as Array<Record<string, unknown>>;
  students.push({
    id: 'std_v1051_unverified',
    name: 'Test Unverified',
    email: 'unverified-a@test.com',
    classRoll: '03',
    boardRoll: '921003',
    regNumber: '',
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    shift: 'Day',
    section: 'A2',
    phone: '01800000000',
    accountType: 'student',
    captainVerificationStatus: 'NotApplied',
    attendanceRate: '',
    createdAt: new Date().toISOString(),
    isRegisteredAccount: true,
    pinHash,
    pinSalt: salt,
    pinHashVersion: 2
    // NOTE: no emailVerified field — this account never verified.
  });
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
}

function registerBody(roll: string, extra: Record<string, unknown> = {}) {
  return {
    name: `Test ${roll}`,
    boardRoll: roll,
    regNumber: '',
    email: extra.email ?? 'v1051-default@test.com',
    pin: '1234',
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    section: 'A2',
    shift: 'Day',
    phone: '01800000000',
    ...extra
  };
}

async function bootServer(): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: '3100',
      NODE_ENV: 'production',
      RESEND_API_KEY: '',
      SUPABASE_URL: `http://127.0.0.1:${STUB_PORT}`,
      SUPABASE_SERVICE_ROLE_KEY: 'test-key-1051'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout?.on('data', (d) => { serverLog += String(d); });
  server.stderr?.on('data', (d) => { serverLog += String(d); });
  const deadline = Date.now() + 60_000;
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
  try { server.kill('SIGTERM'); } catch { /* already dead */ }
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
}

async function waitFor(cond: () => boolean, label: string, timeoutMs = 15000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  console.log(`  (wait timed out: ${label})`);
  return false;
}

// ---------- Phase 1: live bug reproduced + heal (column missing) ----------
async function phase1() {
  console.log('Phase 1 — live bug: column missing, JSON verified, PG row without flag');
  // Verify-code flow still works end to end (with Supabase configured).
  let res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: 'heal-a@test.com', code: '111111' } });
  check('verify-code → 200', res.status === 200 && res.data.verified === true, `got ${res.status}`);
  // Fresh register → 201 with emailVerified=true (JSON record).
  res = await req('/api/students/register', { method: 'POST', body: registerBody('921001', { email: 'heal-a@test.com' }) });
  check('fresh register → 201 + emailVerified', res.status === 201 && res.data.account?.emailVerified === true, `got ${res.status} verified=${res.data.account?.emailVerified}`);
  const studentId = res.data.account?.id as string;
  check('fresh register returned an id', typeof studentId === 'string' && studentId.length > 0, `id=${studentId}`);
  // The stub PG row exists but has NO email_verified key — the live skew.
  const pgRow = stub.students.get(studentId);
  check('stub PG row exists without email_verified (column missing)', !!pgRow && !('email_verified' in (pgRow as Row)), `row keys=${pgRow ? Object.keys(pgRow).join(',') : 'none'}`);
  // Login = the reported bug: PG-first read, JSON says verified.
  const login = await req('/api/students/login', { method: 'POST', body: { boardRoll: '921001', pin: '1234' } });
  check('login returns emailVerified=true (healed)', login.status === 200 && login.data.account?.emailVerified === true, `got ${login.status} verified=${login.data.account?.emailVerified}`);
  // The heal attempted the Postgres write even though the column is missing.
  const healPatch = stub.patchLog.find((p) => p.id === studentId && p.hadEmailVerified);
  check('heal attempted PG write email_verified:true', !!healPatch, `patchLog=${JSON.stringify(stub.patchLog)}`);
  // And the write was dropped by the stub (column missing) — the row
  // still has no flag, but the RESPONSE was healed.
  const pgRowAfter = stub.students.get(studentId);
  check('PG row still lacks the flag (write dropped, column missing)', !!pgRowAfter && !('email_verified' in (pgRowAfter as Row)), `row keys=${pgRowAfter ? Object.keys(pgRowAfter).join(',') : 'none'}`);
  // Second login still heals (idempotent, no crash).
  const login2 = await req('/api/students/login', { method: 'POST', body: { boardRoll: '921001', pin: '1234' } });
  check('second login still heals → true', login2.status === 200 && login2.data.account?.emailVerified === true, `got ${login2.status} verified=${login2.data.account?.emailVerified}`);
}

// ---------- Phase 2: column present — heal persists ----------
async function phase2() {
  console.log('Phase 2 — column present: heal persists to Postgres');
  stub.columnExists = true;
  const studentId = [...stub.students.values()].find((r) => r.board_roll === '921001')?.id as string;
  const login = await req('/api/students/login', { method: 'POST', body: { boardRoll: '921001', pin: '1234' } });
  check('login returns emailVerified=true', login.status === 200 && login.data.account?.emailVerified === true, `got ${login.status} verified=${login.data.account?.emailVerified}`);
  const pgRow = stub.students.get(studentId);
  check('stub PG row now HAS email_verified=true (durable heal)', !!pgRow && pgRow.email_verified === true, `email_verified=${pgRow?.email_verified}`);
  // A fresh login reads the flag straight from Postgres now — no heal
  // needed (no new email_verified PATCH for this account).
  const patchesBefore = stub.patchLog.filter((p) => p.id === studentId && p.hadEmailVerified).length;
  const login2 = await req('/api/students/login', { method: 'POST', body: { boardRoll: '921001', pin: '1234' } });
  const patchesAfter = stub.patchLog.filter((p) => p.id === studentId && p.hadEmailVerified).length;
  check('re-login true from Postgres, no extra heal write', login2.status === 200 && login2.data.account?.emailVerified === true && patchesAfter === patchesBefore, `got ${login2.status} verified=${login2.data.account?.emailVerified} patches ${patchesBefore}->${patchesAfter}`);
}

// ---------- Phase 3: fresh signup end-to-end with the column present ----------
async function phase3() {
  console.log('Phase 3 — fresh signup with column present (future signups)');
  let res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: 'heal-b@test.com', code: '222222' } });
  check('verify-code B → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/students/register', { method: 'POST', body: registerBody('921002', { email: 'heal-b@test.com' }) });
  check('fresh register B → 201 + verified', res.status === 201 && res.data.account?.emailVerified === true, `got ${res.status} verified=${res.data.account?.emailVerified}`);
  const studentId = res.data.account?.id as string;
  const pgRow = stub.students.get(studentId);
  check('fresh insert carried email_verified:true (no heal needed)', !!pgRow && pgRow.email_verified === true, `email_verified=${pgRow?.email_verified}`);
  const login = await req('/api/students/login', { method: 'POST', body: { boardRoll: '921002', pin: '1234' } });
  check('login B → true from Postgres', login.status === 200 && login.data.account?.emailVerified === true, `got ${login.status} verified=${login.data.account?.emailVerified}`);
}

// ---------- Phase 4: unverified stays unverified (one-way only) ----------
async function phase4() {
  console.log('Phase 4 — unverified account must NOT be healed');
  const ok = await waitFor(() => stub.students.has('std_v1051_unverified'), 'unverified student backfilled into stub');
  check('unverified student backfilled into stub', ok);
  const login = await req('/api/students/login', { method: 'POST', body: { boardRoll: '921003', pin: '1234' } });
  check('unverified login → 200, emailVerified NOT true', login.status === 200 && login.data.account?.emailVerified !== true, `got ${login.status} verified=${login.data.account?.emailVerified}`);
  const healPatch = stub.patchLog.find((p) => p.id === 'std_v1051_unverified' && p.hadEmailVerified);
  check('no email_verified write attempted for unverified account', !healPatch, `patchLog=${JSON.stringify(stub.patchLog.filter((p) => p.id === 'std_v1051_unverified'))}`);
}

// ---------- Boot / run / restore ----------
async function main() {
  const storeBackup = `/tmp/v1051-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1051-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  await startStub();
  try {
    // Boot 1 — column missing (live skew): phase 1.
    stub.columnExists = false;
    seedCodes([{ email: 'heal-a@test.com', code: '111111' }]);
    let boot = await bootServer();
    check('test server booted (phase 1)', boot.ready, boot.log().slice(-500));
    if (boot.ready) await phase1();
    await killServer(boot.server);

    // Boot 2 — column present (ALTER run): phases 2-4.
    seedCodes([{ email: 'heal-b@test.com', code: '222222' }]);
    seedUnverifiedStudent();
    boot = await bootServer();
    check('test server booted (phase 2-4)', boot.ready, boot.log().slice(-500));
    if (boot.ready) {
      await phase2();
      await phase3();
      await phase4();
    }
    await killServer(boot.server);
  } finally {
    stubServer.close();
    // Restore the store files byte-identical.
    if (storeExisted) copyFileSync(storeBackup, STORE);
    if (adminsExisted) copyFileSync(adminsBackup, ADMINS);
    const storeMd5After = storeExisted ? md5(STORE) : '';
    const adminsMd5After = adminsExisted ? md5(ADMINS) : '';
    check('store file byte-identical after tests', storeMd5After === storeMd5Before, `${storeMd5Before} vs ${storeMd5After}`);
    check('admins file byte-identical after tests', adminsMd5After === adminsMd5Before, `${adminsMd5Before} vs ${adminsMd5After}`);
    // The test-server boot runtime-modifies the notices cache — never commit it.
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
