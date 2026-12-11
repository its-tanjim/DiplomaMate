// v1.0.72 harness — profile photo: tap the hero avatar, upload one
// photo per student to the public `profile-photos` Storage bucket,
// record the URL on students.photo_url, show it in the hero.
// Run: npx tsx scripts/test_v1072.ts (exit 0 = all green).
//
// Covers (local test server PORT=3100 + in-process stub PostgREST 3211
// + stub CareerJet 3212, same pattern as scripts/test_v1069.ts — the
// stub also answers the Supabase Storage API the photo flow uses:
// POST /storage/v1/bucket (createBucket), POST
// /storage/v1/object/profile-photos/<path> (upload, upsert) and POST
// /storage/v1/object/profile-photos { prefixes } (remove)):
//  A. Guards: POST/DELETE without a token -> 401.
//  B. Non-image upload -> 400 (only JPEG/PNG/WebP).
//  C. Oversize upload (JPEG magic bytes, 5 MB + 1) -> 400.
//  D. Happy path: 1x1 PNG -> 200 + public URL; stub Storage holds the
//     bytes at <userId>.jpg; stub students row photo_url set.
//  E. Re-upload (different PNG) -> same URL, same single Storage
//     object, bytes replaced (upsert).
//  F. Re-login -> account.photoUrl flows through (toStudent +
//     sanitizeStudent + applyStudentSession merge).
//  G. DELETE -> 200; row photo_url null; Storage object gone;
//     re-login -> account.photoUrl null.
//  H. PGRST204: stub flag makes the students PATCH fail with
//     PGRST204 for photo_url -> 503 naming the exact ALTER SQL.
//
// Store files are backed up first, restored byte-identical (md5) at the
// end. Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER pkill -f tsx.
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

const BASE = 'http://127.0.0.1:3100';
const STUB_PORT = 3211;
const CJ_PORT = 3212;
const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const COLLEGE = 'Barishal Polytechnic Institute';
const DEPT = 'Computer Science and Technology (CST)';
const USER_ID = 'std_v1072_user';
const PHOTO_PATH = `${USER_ID}.jpg`;
const EXPECTED_PHOTO_URL = `http://127.0.0.1:${STUB_PORT}/storage/v1/object/public/profile-photos/${PHOTO_PATH}`;
const PHOTO_SQL = 'alter table students add column if not exists photo_url text;';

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

// ---------- Stub PostgREST + Stub Storage ----------
type Row = Record<string, unknown>;
const stub = {
  students: new Map<string, Row>(),
  system_admins: new Map<string, Row>(),
  // Storage objects: path -> raw bytes (profile-photos bucket only).
  storage: new Map<string, Buffer>(),
};
// Flipped by phase H so the students PATCH fails PGRST204 for photo_url.
const stubFlags = { photoUrlColumnMissing: false };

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

function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (d) => { chunks.push(Buffer.from(d)); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const stubServer = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://127.0.0.1:${STUB_PORT}`);
    // ---- Supabase Storage API (photo flow) ----
    if (url.pathname.startsWith('/storage/v1/')) {
      // createBucket: POST /storage/v1/bucket { id, name, public }
      if (req.method === 'POST' && url.pathname === '/storage/v1/bucket') {
        await readBody(req);
        return sendJson(res, 200, {});
      }
      // remove: DELETE /storage/v1/object/profile-photos { prefixes: [...] }
      // (supabase-js remove() is a DELETE with a JSON body, not a POST).
      if (req.method === 'DELETE' && url.pathname === '/storage/v1/object/profile-photos') {
        const body = (await readBody(req)) as { prefixes?: string[] };
        for (const p of body.prefixes || []) stub.storage.delete(p);
        return sendJson(res, 200, []);
      }
      // upload (upsert): POST /storage/v1/object/profile-photos/<path>
      const uploadMatch = url.pathname.match(/^\/storage\/v1\/object\/profile-photos\/(.+)$/);
      if (req.method === 'POST' && uploadMatch) {
        const bytes = await readRawBody(req);
        stub.storage.set(decodeURIComponent(uploadMatch[1]), bytes);
        return sendJson(res, 200, { Id: 'stub-object-id', Key: decodeURIComponent(uploadMatch[1]) });
      }
      return sendJson(res, 404, { message: 'stub storage: unknown path' });
    }
    // ---- PostgREST ----
    const table = url.pathname.replace('/rest/v1/', '').split('/')[0];
    const accept = String(req.headers.accept || '');
    const single = accept.includes('vnd.pgrst.object+json');
    const select = url.searchParams.get('select');
    const map = table === 'students' ? stub.students : table === 'system_admins' ? stub.system_admins : null;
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
      // Phase H: simulate the photo_url column not existing yet.
      if (table === 'students' && stubFlags.photoUrlColumnMissing && 'photo_url' in body) {
        return sendJson(res, 400, {
          code: 'PGRST204',
          message: "Could not find the 'photo_url' column of 'students' in the schema cache",
          details: null,
          hint: null
        });
      }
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

// ---------- Stub CareerJet ----------
// Boot sync only — always empty so nothing is inserted at boot.
const cjServer = createServer((_req, res) => {
  sendJson(res, 200, { jobs: [] });
});

async function startCareerjetStub(): Promise<void> {
  await new Promise<void>((resolve) => cjServer.listen(CJ_PORT, '127.0.0.1', () => resolve()));
}

// Seed one fully-set-up student: the JSON-store record (server reads it
// at boot) AND the Postgres row (same id + credentials, so a
// Postgres-first login finds it). Verified email + v2 password
// (PBKDF2-SHA256, 600k) so the login yields a session with
// needsSetup=false. Password is generated fresh per run (TEST_PASSWORD).
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
const TEST_PASSWORD = randomTestPassword();
function seedStudent() {
  const salt = randomBytes(16).toString('hex');
  const passwordHash = pbkdf2Sync(TEST_PASSWORD, salt, 600000, 32, 'sha256').toString('hex');
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const students = raw.students as Array<Record<string, unknown>>;
  students.push({
    id: USER_ID,
    name: 'Test 921072',
    email: 'v1072-user@test.com',
    classRoll: '03',
    boardRoll: '921072',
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
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
  stub.students.set(USER_ID, {
    id: USER_ID,
    name: 'Test 921072',
    email: 'v1072-user@test.com',
    class_roll: '03',
    board_roll: '921072',
    reg_number: '',
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    shift: 'Day',
    section: 'A2',
    phone: '01800000000',
    account_type: 'student',
    captain_verification_status: 'NotApplied',
    attendance_rate: null,
    pin_hash: null,
    pin_salt: null,
    pin_hash_version: null,
    password_hash: passwordHash,
    password_salt: salt,
    password_hash_version: 2,
    consent_accepted: null,
    consent_version: null,
    consent_at: null,
    enrolled_subjects: null,
    academic_session: null,
    regulation: null,
    identity_edit_count: null,
    email_verified: true,
    photo_url: null,
    notification_preferences: null,
    failed_pin_attempts: 0,
    lockout_until: null,
    is_registered_account: true,
    auth_user_id: null,
    created_at: new Date().toISOString(),
    updated_at: null
  });
}

async function bootServer(): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: '3100',
      NODE_ENV: 'production',
      RESEND_API_KEY: 'test-dummy-resend-key-1072',
      SUPABASE_URL: `http://127.0.0.1:${STUB_PORT}`,
      SUPABASE_SERVICE_ROLE_KEY: 'test-key-1072',
      CAREERJET_API_KEY: 'test-key-1072',
      CAREERJET_API_BASE_URL: `http://127.0.0.1:${CJ_PORT}/v4/query`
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

async function loginStudent(): Promise<{ token: string; account: Record<string, unknown> }> {
  const res = await req('/api/students/login', { method: 'POST', body: { email: 'v1072-user@test.com', password: TEST_PASSWORD } });
  check('student login -> 200 + sessionToken', res.status === 200 && typeof res.data.sessionToken === 'string', `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  return { token: String(res.data.sessionToken || ''), account: (res.data.account as Record<string, unknown>) || {} };
}

// 1x1 transparent PNG (valid PNG magic bytes).
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
// 1x1 red PNG (different bytes, still a valid PNG).
const PNG_1X1_RED = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function main() {
  const storeBackup = `/tmp/v1072-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1072-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  await startStub();
  await startCareerjetStub();
  try {
    seedStudent();
    const boot = await bootServer();
    check('test server booted', boot.ready, boot.log().slice(-500));
    if (!boot.ready) {
      console.log(boot.log().slice(-2000));
      return;
    }

    const { token } = await loginStudent();

    // ---------- A. Guards ----------
    const noAuthPost = await req('/api/profile/photo', { method: 'POST', body: { base64_data: `data:image/png;base64,${PNG_1X1}`, fileName: 'a.png' } });
    check('A1 POST photo without token -> 401', noAuthPost.status === 401, `got ${noAuthPost.status}`);
    const noAuthDelete = await req('/api/profile/photo', { method: 'DELETE' });
    check('A2 DELETE photo without token -> 401', noAuthDelete.status === 401, `got ${noAuthDelete.status}`);

    // ---------- B. Non-image rejected ----------
    const notImage = await req('/api/profile/photo', {
      method: 'POST', token,
      body: { base64_data: Buffer.from('hello world this is not an image').toString('base64'), fileName: 'note.txt' }
    });
    check('B1 non-image upload -> 400 (JPEG/PNG/WebP only)', notImage.status === 400 && String(notImage.data.error || '').includes('JPEG'), `got ${notImage.status} ${JSON.stringify(notImage.data).slice(0, 200)}`);

    // ---------- C. Oversize rejected ----------
    const big = Buffer.alloc(5 * 1024 * 1024 + 1);
    big[0] = 0xff; big[1] = 0xd8; big[2] = 0xff; // JPEG magic bytes
    const oversize = await req('/api/profile/photo', {
      method: 'POST', token,
      body: { base64_data: `data:image/jpeg;base64,${big.toString('base64')}`, fileName: 'big.jpg' }
    });
    check('C1 oversize upload (5 MB + 1) -> 400', oversize.status === 400 && String(oversize.data.error || '').includes('5 MB'), `got ${oversize.status} ${JSON.stringify(oversize.data).slice(0, 200)}`);

    // ---------- D. Happy path ----------
    const upload = await req('/api/profile/photo', {
      method: 'POST', token,
      body: { base64_data: `data:image/png;base64,${PNG_1X1}`, fileName: 'photo.png' }
    });
    check('D1 upload -> 200 + public URL', upload.status === 200 && upload.data.photoUrl === EXPECTED_PHOTO_URL, `got ${upload.status} ${JSON.stringify(upload.data).slice(0, 300)}`);
    check('D2 stub Storage holds the bytes at <userId>.jpg', stub.storage.has(PHOTO_PATH) && Buffer.from(PNG_1X1, 'base64').equals(stub.storage.get(PHOTO_PATH)!), `keys: ${[...stub.storage.keys()].join(',')}`);
    check('D3 stub students row photo_url set', stub.students.get(USER_ID)?.photo_url === EXPECTED_PHOTO_URL, `got ${String(stub.students.get(USER_ID)?.photo_url)}`);

    // ---------- E. Re-upload overwrites the same path ----------
    const reupload = await req('/api/profile/photo', {
      method: 'POST', token,
      body: { base64_data: `data:image/png;base64,${PNG_1X1_RED}`, fileName: 'photo2.png' }
    });
    check('E1 re-upload -> 200 + same URL', reupload.status === 200 && reupload.data.photoUrl === EXPECTED_PHOTO_URL, `got ${reupload.status} ${JSON.stringify(reupload.data).slice(0, 200)}`);
    check('E2 still one Storage object, bytes replaced', stub.storage.size === 1 && Buffer.from(PNG_1X1_RED, 'base64').equals(stub.storage.get(PHOTO_PATH)!), `size ${stub.storage.size}`);

    // ---------- F. Photo flows through on re-login ----------
    const relogin = await loginStudent();
    check('F1 re-login account.photoUrl set', (relogin.account.photoUrl as string | undefined) === EXPECTED_PHOTO_URL, `got ${JSON.stringify(relogin.account.photoUrl)}`);

    // ---------- G. DELETE clears it ----------
    const del = await req('/api/profile/photo', { method: 'DELETE', token });
    check('G1 DELETE -> 200', del.status === 200 && del.data.success === true, `got ${del.status} ${JSON.stringify(del.data).slice(0, 200)}`);
    check('G2 stub students row photo_url null', stub.students.get(USER_ID)?.photo_url === null, `got ${String(stub.students.get(USER_ID)?.photo_url)}`);
    check('G3 Storage object gone', !stub.storage.has(PHOTO_PATH), `keys: ${[...stub.storage.keys()].join(',')}`);
    const relogin2 = await loginStudent();
    check('G4 re-login after delete -> account.photoUrl null', relogin2.account.photoUrl === null, `got ${JSON.stringify(relogin2.account.photoUrl)}`);

    // ---------- H. PGRST204 -> 503 with the exact SQL ----------
    stubFlags.photoUrlColumnMissing = true;
    const missing = await req('/api/profile/photo', {
      method: 'POST', token,
      body: { base64_data: `data:image/png;base64,${PNG_1X1}`, fileName: 'photo.png' }
    });
    check('H1 missing column -> 503 naming the ALTER', missing.status === 503 && String(missing.data.error || '').includes('photo_url') && String(missing.data.error || '').includes(PHOTO_SQL), `got ${missing.status} ${JSON.stringify(missing.data).slice(0, 300)}`);
    stubFlags.photoUrlColumnMissing = false;
    // Column back: the same upload now succeeds again (and cleans up
    // the orphaned Storage object the 503 attempt left behind).
    const afterFlag = await req('/api/profile/photo', {
      method: 'POST', token,
      body: { base64_data: `data:image/png;base64,${PNG_1X1}`, fileName: 'photo.png' }
    });
    check('H2 upload succeeds once the column exists', afterFlag.status === 200 && afterFlag.data.photoUrl === EXPECTED_PHOTO_URL, `got ${afterFlag.status} ${JSON.stringify(afterFlag.data).slice(0, 200)}`);
    const cleanup = await req('/api/profile/photo', { method: 'DELETE', token });
    check('H3 cleanup DELETE -> 200', cleanup.status === 200, `got ${cleanup.status}`);

    await killServer(boot.server);
  } finally {
    stubServer.close();
    cjServer.close();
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
