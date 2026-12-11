// v1.0.69 harness — Jobs dedupe: cleanup + sync no longer re-adds.
// Run: npx tsx scripts/test_v1069.ts (exit 0 = all green).
//
// Bug (live 2026-12-05, total 503 for 29 real jobs): every CareerJet sync
// re-added the same jobs as brand-new Postgres rows. Root cause, three
// parts: (1) the sync deduped ONLY against academicStore.jobs, but the
// seed holds 0 jobs, so after every Render deploy/restart the check found
// nothing; (2) a new job's id is sha1 of its tracking URL, and CareerJet
// changes the tracking link on every sync, so the upsert (onConflict id)
// could never match the old row; (3) GET /api/jobs reads Postgres-first
// merged, so the pile-up showed in the feed (each job ~22x).
// Fix: syncCareerjetJobs matches against the Postgres-first merged list
// (same URL, or same title+company) and updates the matched row in place
// (same id, fresh apply URL), healing Postgres-only rows into the JSON
// store; dedupeJobsStore() collapses one title+company group to its
// freshest copy (boot hook before the boot sync + POST /api/admin/jobs/dedupe).
// Live data proved title+company is the identity: all 503 rows group into
// 29 groups with identical location + description; the 6 groups with two
// published dates are the same job re-listed the next day.
//
// Covers (local test server PORT=3100 + in-process stub PostgREST 3211 +
// stub CareerJet 3212, same pattern as scripts/test_v1066.ts):
//  A. Dedupe endpoint guards: no token -> 401 (global auth guard),
//     student token -> 403 (requireSystemAdmin).
//  B. Seed: 3 PG-only dupes (group 1) + 2 PG-only dupes (group 2) +
//     1 imported job X (JSON+PG) + 1 PG-only dupe of X -> GET total 7.
//  C. POST /api/admin/jobs/dedupe -> removed 4, kept 3, totalAfter 3;
//     freshest copy kept per group (21:17 URL); stub holds 3 rows;
//     second dedupe -> removed 0 (idempotent).
//  D. Sync re-list: same title+company under a NEW tracking URL + one
//     genuinely new job -> inserted 1, updated 1, total 3 -> 4, the
//     re-listed job keeps its id with the fresh apply URL.
//  E. Same sync again -> inserted 0, updated 2, total still 4.
//  F. Store + admins files restored byte-identical (md5) at the end.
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
  jobs: new Map<string, Row>(),
  system_admins: new Map<string, Row>(),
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
    const map = table === 'students' ? stub.students : table === 'jobs' ? stub.jobs : table === 'system_admins' ? stub.system_admins : null;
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

// ---------- Stub CareerJet ----------
// Mutable canned response: boot starts with [] (boot sync inserts
// nothing), each phase sets what the next sync sees.
let cannedJobs: Array<Record<string, unknown>> = [];
const cjServer = createServer((_req, res) => {
  sendJson(res, 200, { jobs: cannedJobs });
});

async function startCareerjetStub(): Promise<void> {
  await new Promise<void>((resolve) => cjServer.listen(CJ_PORT, '127.0.0.1', () => resolve()));
}

// Seed one fully-set-up student into the store FILE (server reads it at
// boot only): verified email + v2 password (PBKDF2-SHA256, 600k) so the
// login yields a session with needsSetup=false. Password is generated
// fresh per run (STUDENT_PASSWORD below).
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
const STUDENT_PASSWORD = randomTestPassword();
const ADMIN_PASSWORD = randomTestPassword();
function seedStudent() {
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const students = raw.students as Array<Record<string, unknown>>;
  const salt = randomBytes(16).toString('hex');
  const passwordHash = pbkdf2Sync(STUDENT_PASSWORD, salt, 600000, 32, 'sha256').toString('hex');
  students.push({
    id: 'std_v1069_user',
    name: 'Test 921069',
    email: 'v1069-user@test.com',
    classRoll: '03',
    boardRoll: '921069',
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
}

// Seed a system_admin founder: the disk record (data/system-admins.json,
// read at boot into the systemAdmins map — getAuthenticatedSession checks
// it) + the Postgres row (resolveAdminAuthRecord is Postgres-first, so
// the stub must answer). Password is generated fresh per run
// (ADMIN_PASSWORD above), v2 hash. The PIN gate
// is off in the harness (no ADMIN_PANEL_PIN env), so login is direct.
function seedAdmin() {
  const salt = randomBytes(16).toString('hex');
  const passwordHash = pbkdf2Sync(ADMIN_PASSWORD, salt, 600000, 32, 'sha256').toString('hex');
  const id = 'sysadmin_v1069';
  const email = 'v1069-admin@test.com';
  const now = new Date().toISOString();
  const disk = { admins: [{ id, name: 'Test Admin', email, passwordHash, passwordSalt: salt, passwordHashVersion: 2, role: 'system_admin', failedAttempts: 0, lockoutUntil: null, createdAt: now, lastLoginAt: '' }] };
  writeFileSync(ADMINS, JSON.stringify(disk, null, 2));
  stub.system_admins.set(id, {
    id, name: 'Test Admin', email,
    password_hash: passwordHash, password_salt: salt, password_hash_version: 2,
    role: 'system_admin', failed_attempts: 0, lockout_until: null,
    created_at: now, last_login_at: null
  });
}

async function bootServer(): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: '3100',
      NODE_ENV: 'production',
      RESEND_API_KEY: 'test-dummy-resend-key-1069',
      SUPABASE_URL: `http://127.0.0.1:${STUB_PORT}`,
      SUPABASE_SERVICE_ROLE_KEY: 'test-key-1069',
      TURNSTILE_SECRET_KEY: 'test-dummy-turnstile-key',
      ADMIN_PIN_GATE_DISABLED: 'true',
      CAREERJET_API_KEY: 'test-key-1069',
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

function pgJobRow(partial: Row): Row {
  return {
    location: 'Bangladesh',
    type: 'Full-Time',
    target_departments: ['All Diploma Technologies'],
    published_at: '2026-11-30T00:00:00.000Z',
    deadline: null,
    stipend_or_salary: 'Negotiable (See Employer Circular)',
    experience_requirements: 'Refer to original job circular',
    educational_qualifications: 'Diploma in Engineering',
    description: 'Same job, re-listed.',
    requirements: ['Same job, re-listed.'],
    source_name: 'Careerjet Bangladesh (Official API v4)',
    source_url: partial.apply_url ?? null,
    posted_by: 'Careerjet Automated Sync',
    posted_by_id: null,
    posted_by_role: null,
    application_method: 'external_url',
    media_type: null,
    media_name: null,
    status: 'active',
    posted_at: '2026-12-01T06:10:00.000Z',
    ...partial
  };
}

async function loginStudent(): Promise<string> {
  const res = await req('/api/students/login', { method: 'POST', body: { email: 'v1069-user@test.com', password: STUDENT_PASSWORD } });
  check('student login -> 200 + sessionToken', res.status === 200 && typeof res.data.sessionToken === 'string', `got ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  return String(res.data.sessionToken || '');
}

async function loginAdmin(): Promise<string> {
  const res = await req('/api/admin/login', { method: 'POST', body: { email: 'v1069-admin@test.com', password: ADMIN_PASSWORD } });
  check('admin login -> 200 + sessionToken', res.status === 200 && typeof res.data.sessionToken === 'string', `got ${res.status} ${JSON.stringify(res.data).slice(0, 300)}`);
  return String(res.data.sessionToken || '');
}

async function jobsTotal(): Promise<number> {
  const res = await req('/api/jobs?page=1&pageSize=100');
  return Number(res.data.total ?? -1);
}

async function jobsList(): Promise<Array<Record<string, unknown>>> {
  const res = await req('/api/jobs?page=1&pageSize=100');
  return (res.data.jobs as Array<Record<string, unknown>>) || [];
}

async function main() {
  const storeBackup = `/tmp/v1069-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1069-admins-${Date.now()}.json`;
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
    seedAdmin();
    const boot = await bootServer();
    check('test server booted', boot.ready, boot.log().slice(-500));
    if (!boot.ready) {
      console.log(boot.log().slice(-2000));
      return;
    }

    const studentToken = await loginStudent();
    const adminToken = await loginAdmin();

    // ---------- A. Dedupe endpoint guards ----------
    const noAuth = await req('/api/admin/jobs/dedupe', { method: 'POST' });
    check('A1 dedupe without token -> 401', noAuth.status === 401, `got ${noAuth.status}`);
    const studentDedupe = await req('/api/admin/jobs/dedupe', { method: 'POST', token: studentToken });
    check('A2 dedupe with student token -> 403', studentDedupe.status === 403, `got ${studentDedupe.status}`);

    // ---------- B. Seed duplicates (Postgres-only, bypassing POST) ----------
    // Group 1: 3 copies, freshest posted 21:17. Group 2: 2 copies.
    stub.jobs.set('job_cj_cad0610', pgJobRow({ id: 'job_cj_cad0610', title: 'Senior CAD BIM Design Engineer', company: 'AAAA Consulting', apply_url: 'https://www.careerjet.com.bd/job/cad-06-10', posted_at: '2026-12-01T06:10:00.000Z' }));
    stub.jobs.set('job_cj_cad2019', pgJobRow({ id: 'job_cj_cad2019', title: 'Senior CAD BIM Design Engineer', company: 'AAAA Consulting', apply_url: 'https://www.careerjet.com.bd/job/cad-20-19', posted_at: '2026-12-01T20:19:00.000Z' }));
    stub.jobs.set('job_cj_cad2117', pgJobRow({ id: 'job_cj_cad2117', title: 'Senior CAD BIM Design Engineer', company: 'AAAA Consulting', apply_url: 'https://www.careerjet.com.bd/job/cad-21-17', posted_at: '2026-12-01T21:17:00.000Z' }));
    stub.jobs.set('job_cj_itt1', pgJobRow({ id: 'job_cj_itt1', title: 'Project Engineer', company: 'ITT', apply_url: 'https://www.careerjet.com.bd/job/itt-1', posted_at: '2026-12-01T08:00:00.000Z', description: 'ITT project.', requirements: ['ITT project.'] }));
    stub.jobs.set('job_cj_itt2', pgJobRow({ id: 'job_cj_itt2', title: 'Project Engineer', company: 'ITT', apply_url: 'https://www.careerjet.com.bd/job/itt-2', posted_at: '2026-12-01T09:00:00.000Z', description: 'ITT project.', requirements: ['ITT project.'] }));
    // Job X via the real import path (JSON store + Postgres), then a
    // Postgres-only dupe of X with an older posted_at.
    const imported = await req('/api/admin/jobs/import', {
      method: 'POST', token: adminToken,
      body: { jobsPayload: [{ title: 'Test Engineer', company: 'Test Corp', applyUrl: 'https://example.com/jobs/1', location: 'Dhaka, Bangladesh' }] }
    });
    check('B1 import job X -> 200 + inserted 1', imported.status === 200 && imported.data.insertedCount === 1, `got ${imported.status} ${JSON.stringify(imported.data).slice(0, 200)}`);
    stub.jobs.set('job_cj_xdup', pgJobRow({ id: 'job_cj_xdup', title: 'Test Engineer', company: 'Test Corp', apply_url: 'https://www.careerjet.com.bd/job/x-dup', posted_at: '2026-12-01T10:00:00.000Z', description: 'Test Corp job.', requirements: ['Test Corp job.'] }));
    check('B2 GET total is 7 before dedupe', (await jobsTotal()) === 7, `got ${await jobsTotal()}`);

    // ---------- C. Dedupe ----------
    const dedupe = await req('/api/admin/jobs/dedupe', { method: 'POST', token: adminToken });
    check('C1 dedupe -> 200, removed 4, kept 3, totalAfter 3', dedupe.status === 200 && dedupe.data.removed === 4 && dedupe.data.kept === 3 && dedupe.data.totalAfter === 3, `got ${dedupe.status} ${JSON.stringify(dedupe.data).slice(0, 300)}`);
    check('C2 GET total is 3 after dedupe', (await jobsTotal()) === 3, `got ${await jobsTotal()}`);
    check('C3 stub holds exactly 3 job rows', stub.jobs.size === 3, `got ${stub.jobs.size}`);
    const afterList = await jobsList();
    const keptCad = afterList.find((j) => String(j.title) === 'Senior CAD BIM Design Engineer');
    check('C4 freshest copy kept (21:17 URL, same id)', keptCad?.id === 'job_cj_cad2117' && keptCad?.applyUrl === 'https://www.careerjet.com.bd/job/cad-21-17', `got ${JSON.stringify(keptCad)?.slice(0, 200)}`);
    const keptX = afterList.find((j) => String(j.title) === 'Test Engineer');
    check('C5 imported job X kept with its own URL', keptX?.applyUrl === 'https://example.com/jobs/1', `got ${JSON.stringify(keptX)?.slice(0, 200)}`);
    const dedupe2 = await req('/api/admin/jobs/dedupe', { method: 'POST', token: adminToken });
    check('C6 second dedupe -> removed 0 (idempotent)', dedupe2.status === 200 && dedupe2.data.removed === 0 && dedupe2.data.totalAfter === 3, `got ${dedupe2.status} ${JSON.stringify(dedupe2.data).slice(0, 200)}`);

    // ---------- D. Sync re-list: same job, NEW tracking URL + one new job ----------
    const cadIdBefore = String(keptCad?.id || '');
    cannedJobs = [
      { title: 'Senior CAD BIM Design Engineer', company: 'AAAA Consulting', url: 'https://www.careerjet.com.bd/job/new-track-999', description: 'Same job, re-listed.', salary: 'Negotiable (See Employer Circular)', locations: 'Bangladesh', date: '2026-11-30' },
      { title: 'Brand New Role', company: 'New Co Ltd', url: 'https://www.careerjet.com.bd/job/brand-new-1', description: 'Fresh job.', salary: 'Negotiable', locations: 'Dhaka', date: '2026-12-05' }
    ];
    // POST /api/jobs/sync allows system_admin or verified teachers
    // (role check inside the handler), so the admin token drives it.
    const sync1 = await req('/api/jobs/sync', { method: 'POST', token: adminToken });
    check('D1 sync re-list -> inserted 1, updated 1', sync1.status === 200 && sync1.data.insertedCount === 1 && sync1.data.updatedCount === 1, `got ${sync1.status} ${JSON.stringify(sync1.data).slice(0, 300)}`);
    check('D2 GET total is 4 after sync', (await jobsTotal()) === 4, `got ${await jobsTotal()}`);
    const afterSync = await jobsList();
    const cadAfter = afterSync.find((j) => String(j.title) === 'Senior CAD BIM Design Engineer');
    check('D3 re-listed job keeps its id, fresh apply URL', cadAfter?.id === cadIdBefore && cadAfter?.applyUrl === 'https://www.careerjet.com.bd/job/new-track-999', `got ${JSON.stringify(cadAfter)?.slice(0, 200)}`);
    check('D4 genuinely new job inserted', afterSync.some((j) => String(j.title) === 'Brand New Role' && String(j.company) === 'New Co Ltd'), `got ${JSON.stringify(afterSync.map((j) => j.title))}`);

    // ---------- E. Same sync again: no growth ----------
    const sync2 = await req('/api/jobs/sync', { method: 'POST', token: adminToken });
    check('E1 second sync -> inserted 0, updated 2', sync2.status === 200 && sync2.data.insertedCount === 0 && sync2.data.updatedCount === 2, `got ${sync2.status} ${JSON.stringify(sync2.data).slice(0, 300)}`);
    check('E2 GET total still 4', (await jobsTotal()) === 4, `got ${await jobsTotal()}`);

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
