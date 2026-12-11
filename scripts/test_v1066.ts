// v1.0.66 harness — reminders PUT/DELETE, Postgres-first single lookup.
// Run: npx tsx scripts/test_v1066.ts (exit 0 = all green).
//
// Bug (reported 2026-12-05, user screenshot): a reminder visible in the
// Academic Reminders list ("Go to couching", 2026-12-02) toasted
// "Reminder not found." on toggle/delete. Root cause: GET /api/reminders
// reads Postgres first (merged with the JSON store), but PUT and DELETE
// /api/reminders/:id only searched academicStore.reminders — so a reminder
// that survived only in Postgres (the JSON store resets to the committed
// seed on every Render deploy/restart) showed in the list yet 404'd.
// Fix: findReminderPostgresFirst() — JSON store first, then
// getRecordByIdFromSupabase('reminders', id); PUT heals a Postgres-only
// reminder back into the JSON store; DELETE removes from Postgres.
//
// Covers (local test server PORT=3100 + in-process stub PostgREST 3211,
// same pattern as scripts/test_v1051.ts):
//  A. JSON-store path still works: POST -> GET -> PUT toggle x2 -> DELETE
//     -> PUT/DELETE on the deleted id still 404.
//  B. Postgres-only path (the bug): a reminder inserted DIRECTLY into
//     the stub (bypassing POST) — GET shows it, PUT toggle returns 200
//     (was 404 before the fix), the stub row flips is_completed, the
//     store file gains the id (heal), second PUT works, DELETE 200s and
//     the stub row is gone.
//  C. Ownership still enforced on the Postgres-fetched row: another
//     user's PUT/DELETE -> 403; the owner can still toggle/delete.
//  D. Store files restored byte-identical (md5) at the end.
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
  return { status: res.status, data: data as Record<string, unknown> };
}

// ---------- Stub PostgREST ----------
type Row = Record<string, unknown>;
const stub = {
  students: new Map<string, Row>(),
  reminders: new Map<string, Row>(),
};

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
    const map = table === 'students' ? stub.students : table === 'reminders' ? stub.reminders : null;
    if (!map) {
      // Every other table: empty. Reads fall back to the JSON store.
      if (req.method === 'GET') return sendJson(res, 200, single ? null : []);
      if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE') return sendJson(res, 200, single ? {} : []);
      return sendJson(res, 200, []);
    }
    const filters = parseFilters(url.searchParams);
    if (req.method === 'GET') {
      let rows = [...map.values()].filter((r) => rowMatches(r, filters)).map((r) => project(r, select));
      const order = url.searchParams.get('order');
      if (order) {
        const [col, dir] = order.split('.');
        rows = [...rows].sort((a, b) => {
          const av = String(a[col] ?? '');
          const bv = String(b[col] ?? '');
          return dir === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv);
        });
      }
      const offset = Number(url.searchParams.get('offset') || 0);
      const limit = url.searchParams.get('limit');
      if (limit !== null) rows = rows.slice(offset, offset + Number(limit));
      else if (offset) rows = rows.slice(offset);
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
      for (const target of [...map.values()].filter((r) => rowMatches(r, filters))) {
        map.delete(String(target.id));
      }
      return sendJson(res, 200, []);
    }
    return sendJson(res, 200, []);
  } catch (err) {
    return sendJson(res, 500, { code: 'STUB_ERROR', message: String(err) });
  }
});

async function startStub(): Promise<void> {
  await new Promise<void>((resolve) => stubServer.listen(STUB_PORT, '127.0.0.1', () => resolve()));
}

// Seed two fully-set-up students into the store FILE (server reads it
// at boot only): verified email + v2 password (PBKDF2-SHA256, 600k) so
// the login yields a session with needsSetup=false and the profile
// gate does not block /api/reminders (requireAuth 403s setup-flagged
// sessions). Password is generated fresh per run (TEST_PASSWORD below).
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
const TEST_PASSWORD = randomTestPassword();
function seedStudents() {
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const students = raw.students as Array<Record<string, unknown>>;
  for (const [id, roll, email] of [
    ['std_v1066_owner', '921066', 'v1066-owner@test.com'],
    ['std_v1066_other', '921067', 'v1066-other@test.com'],
  ] as const) {
    const salt = randomBytes(16).toString('hex');
    const passwordHash = pbkdf2Sync(TEST_PASSWORD, salt, 600000, 32, 'sha256').toString('hex');
    students.push({
      id,
      name: `Test ${roll}`,
      email,
      classRoll: '03',
      boardRoll: roll,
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
      emailVerified: true,
      passwordHash,
      passwordSalt: salt,
      passwordHashVersion: 2
    });
  }
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
}

async function bootServer(): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: '3100',
      NODE_ENV: 'production',
      RESEND_API_KEY: 'test-dummy-resend-key-1066',
      SUPABASE_URL: `http://127.0.0.1:${STUB_PORT}`,
      SUPABASE_SERVICE_ROLE_KEY: 'test-key-1066',
      TURNSTILE_SECRET_KEY: 'test-dummy-turnstile-key',
      ADMIN_PIN_GATE_DISABLED: 'true'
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

function storeHasReminder(id: string): boolean {
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const rems = (raw.reminders as Array<Record<string, unknown>>) || [];
  return rems.some((r) => r.id === id);
}

function pgReminderRow(id: string, ownerId: string): Row {
  const now = new Date().toISOString();
  return {
    id,
    owner_id: ownerId,
    title: 'Postgres-only reminder',
    category: 'Personal',
    due_date: '2026-12-02T00:00:00.000Z',
    due_time: '10:00 AM',
    priority: 'High',
    is_completed: false,
    note: null,
    college_id: null,
    department_id: null,
    semester: null,
    shift: null,
    section: null,
    routine_id: null,
    created_at: now,
    updated_at: now
  };
}

async function login(email: string): Promise<string> {
  const res = await req('/api/students/login', { method: 'POST', body: { email, password: TEST_PASSWORD } });
  check(`login ${email} -> 200 + sessionToken`, res.status === 200 && typeof res.data.sessionToken === 'string', `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  return String(res.data.sessionToken || '');
}

async function main() {
  const storeBackup = `/tmp/v1066-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1066-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  await startStub();
  try {
    seedStudents();
    const boot = await bootServer();
    check('test server booted', boot.ready, boot.log().slice(-500));
    if (!boot.ready) {
      console.log(boot.log().slice(-2000));
      return;
    }

    const ownerToken = await login('v1066-owner@test.com');
    const otherToken = await login('v1066-other@test.com');

    // ---------- A. JSON-store path still works ----------
    const created = await req('/api/reminders', {
      method: 'POST', token: ownerToken,
      body: { title: 'JSON path reminder', category: 'Personal', dueDate: '2026-12-05', dueTime: '10:00 AM', priority: 'Normal' }
    });
    check('A1 POST reminder -> 201', created.status === 201 && typeof (created.data.reminder as Record<string, unknown>)?.id === 'string', `got ${created.status} ${JSON.stringify(created.data).slice(0, 200)}`);
    const jsonId = String((created.data.reminder as Record<string, unknown>)?.id || '');
    const listA = await req('/api/reminders', { token: ownerToken });
    const remsA = (listA.data.reminders as Array<Record<string, unknown>>) || [];
    check('A2 GET lists the new reminder', listA.status === 200 && remsA.some((r) => r.id === jsonId), `got ${listA.status}, ${remsA.length} rows`);
    const putA = await req(`/api/reminders/${encodeURIComponent(jsonId)}`, {
      method: 'PUT', token: ownerToken, body: { isCompleted: true }
    });
    check('A3 PUT toggle (JSON path) -> 200 completed', putA.status === 200 && (putA.data.reminder as Record<string, unknown>)?.isCompleted === true, `got ${putA.status}`);
    const putA2 = await req(`/api/reminders/${encodeURIComponent(jsonId)}`, {
      method: 'PUT', token: ownerToken, body: { isCompleted: false }
    });
    check('A4 PUT toggle back -> 200 pending', putA2.status === 200 && (putA2.data.reminder as Record<string, unknown>)?.isCompleted === false, `got ${putA2.status}`);
    const delA = await req(`/api/reminders/${encodeURIComponent(jsonId)}`, { method: 'DELETE', token: ownerToken });
    check('A5 DELETE (JSON path) -> 200', delA.status === 200, `got ${delA.status}`);
    const listA2 = await req('/api/reminders', { token: ownerToken });
    const remsA2 = (listA2.data.reminders as Array<Record<string, unknown>>) || [];
    check('A6 GET no longer lists it', !remsA2.some((r) => r.id === jsonId), `${remsA2.length} rows`);
    const putGone = await req(`/api/reminders/${encodeURIComponent(jsonId)}`, {
      method: 'PUT', token: ownerToken, body: { isCompleted: true }
    });
    check('A7 PUT deleted id -> 404 Reminder not found.', putGone.status === 404 && (putGone.data as Record<string, unknown>).error === 'Reminder not found.', `got ${putGone.status}`);
    const delGone = await req(`/api/reminders/${encodeURIComponent(jsonId)}`, { method: 'DELETE', token: ownerToken });
    check('A8 DELETE deleted id -> 404', delGone.status === 404, `got ${delGone.status}`);

    // ---------- B. Postgres-only path (the bug) ----------
    const pgId = 'rem_pg_only_1066';
    stub.reminders.set(pgId, pgReminderRow(pgId, 'std_v1066_owner'));
    const listB = await req('/api/reminders', { token: ownerToken });
    const remsB = (listB.data.reminders as Array<Record<string, unknown>>) || [];
    check('B1 GET shows the Postgres-only reminder', remsB.some((r) => r.id === pgId), `${remsB.length} rows`);
    check('B2 Postgres-only reminder NOT in JSON store file yet', !storeHasReminder(pgId));
    const putB = await req(`/api/reminders/${encodeURIComponent(pgId)}`, {
      method: 'PUT', token: ownerToken, body: { isCompleted: true }
    });
    check('B3 PUT toggle (Postgres-only) -> 200 completed (was 404)', putB.status === 200 && (putB.data.reminder as Record<string, unknown>)?.isCompleted === true, `got ${putB.status} ${JSON.stringify(putB.data).slice(0, 200)}`);
    check('B4 stub Postgres row flipped is_completed', stub.reminders.get(pgId)?.is_completed === true, `is_completed=${stub.reminders.get(pgId)?.is_completed}`);
    check('B5 PUT healed it into the JSON store file', storeHasReminder(pgId));
    const putB2 = await req(`/api/reminders/${encodeURIComponent(pgId)}`, {
      method: 'PUT', token: ownerToken, body: { isCompleted: false }
    });
    check('B6 second PUT (now JSON-backed) -> 200 pending', putB2.status === 200 && (putB2.data.reminder as Record<string, unknown>)?.isCompleted === false, `got ${putB2.status}`);
    const delB = await req(`/api/reminders/${encodeURIComponent(pgId)}`, { method: 'DELETE', token: ownerToken });
    check('B7 DELETE (Postgres-only, healed) -> 200', delB.status === 200, `got ${delB.status}`);
    check('B8 stub Postgres row gone after DELETE', !stub.reminders.has(pgId));
    const listB2 = await req('/api/reminders', { token: ownerToken });
    const remsB2 = (listB2.data.reminders as Array<Record<string, unknown>>) || [];
    check('B9 GET no longer lists it', !remsB2.some((r) => r.id === pgId), `${remsB2.length} rows`);

    // ---------- C. Ownership still enforced on Postgres rows ----------
    const pgOtherId = 'rem_pg_other_1066';
    stub.reminders.set(pgOtherId, { ...pgReminderRow(pgOtherId, 'std_v1066_other'), title: 'Other user reminder' });
    const putC = await req(`/api/reminders/${encodeURIComponent(pgOtherId)}`, {
      method: 'PUT', token: ownerToken, body: { isCompleted: true }
    });
    check('C1 owner PUT on other user Postgres row -> 403', putC.status === 403, `got ${putC.status}`);
    const delC = await req(`/api/reminders/${encodeURIComponent(pgOtherId)}`, { method: 'DELETE', token: ownerToken });
    check('C2 owner DELETE on other user Postgres row -> 403', delC.status === 403, `got ${delC.status}`);
    check('C3 other user row still in Postgres after 403s', stub.reminders.has(pgOtherId));
    const putC2 = await req(`/api/reminders/${encodeURIComponent(pgOtherId)}`, {
      method: 'PUT', token: otherToken, body: { isCompleted: true }
    });
    check('C4 owner (other user) PUT -> 200', putC2.status === 200, `got ${putC2.status}`);
    const delC2 = await req(`/api/reminders/${encodeURIComponent(pgOtherId)}`, { method: 'DELETE', token: otherToken });
    check('C5 owner (other user) DELETE -> 200 cleanup', delC2.status === 200, `got ${delC2.status}`);

    await killServer(boot.server);
  } finally {
    stubServer.close();
    if (storeExisted) copyFileSync(storeBackup, STORE);
    if (adminsExisted) copyFileSync(adminsBackup, ADMINS);
    const storeMd5After = storeExisted ? md5(STORE) : '';
    const adminsMd5After = adminsExisted ? md5(ADMINS) : '';
    check('store file byte-identical after tests', storeMd5After === storeMd5Before, `${storeMd5Before} vs ${storeMd5After}`);
    check('admins file byte-identical after tests', adminsMd5After === adminsMd5Before, `${adminsMd5Before} vs ${adminsMd5After}`);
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
