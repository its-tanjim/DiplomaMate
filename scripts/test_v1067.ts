// v1.0.67 harness — gazette boot gate, limit-1 probe (fail closed).
// Run: npx tsx scripts/test_v1067.ts (exit 0 = all green).
//
// Bug (2026-12-05, live): after the v1.0.66 deploy the Render server
// OOM-crashed 3x in 12 minutes (02:07:58, 02:13:48, 02:19:49) and
// restarted each time, so the user's reminder tap hit a dead server.
// Root cause: at boot, ensureGazetteStoreReady() asked Postgres for
// an EXACT count (count=exact HEAD) over the now-260k-row
// gazette_results table; the query fails, the gate thought the table
// was unreachable, and it started a FULL Drive rebuild — which holds
// every roll in one Map + pdf.js parsing and OOMs the 512 MB Render
// box in ~5 min, then the cycle repeats.
// Fix: the gate probes with limit-1 instead of an exact count —
// rows present -> no rebuild; table genuinely empty -> rebuild;
// probe itself throws -> FAIL CLOSED (no rebuild, per-roll Postgres
// lookups keep working).
//
// Covers (local test server PORT=3100 + in-process stub PostgREST
// 3211, same pattern as scripts/test_v1051.ts / test_v1066.ts):
//  Phase 1 — rows present, count query FAILS (500 on HEAD /
//    Prefer: count=exact), limit-1 probe + per-roll lookup succeed:
//    boot log has "no rebuild", has NO "starting backfill", the
//    server stays up, and GET /api/results/gazette?roll=843906
//    returns the stubbed roll (per-roll path intact).
//  Phase 2 — table EMPTY: boot log HAS "starting backfill"
//    (a genuinely empty table still rebuilds).
//  Phase 3 — probe itself THROWS (every gazette_results request
//    500s): boot log has "NOT rebuilding" (fail closed), has NO
//    "starting backfill", the server stays up, and the gazette
//    endpoint answers available:false instead of crashing.
//
// Store files are backed up first, restored byte-identical (md5) at
// the end. Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER
// pkill -f tsx.
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

const BASE = 'http://127.0.0.1:3100';
const STUB_PORT = 3211;
const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';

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

async function req(path: string, opts: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data: data as Record<string, unknown> };
}

// ---------- Stub PostgREST ----------
type Row = Record<string, unknown>;
// 'rows': gazette table holds 1 roll, but the exact-count query 500s
// (the live failure). 'empty': table holds nothing. 'error': every
// gazette_results request 500s (probe throws -> fail closed).
const stub = {
  gazetteMode: 'rows' as 'rows' | 'empty' | 'error',
  gazetteRows: new Map<string, Row>(),
};

function gazetteRecord(): Row {
  return {
    roll: '843906',
    data: {
      roll: '843906',
      regulation: '2022',
      instituteCode: '42045',
      instituteName: 'Barishal Govt. Polytechnic Institute, Barishal',
      district: 'Barishal',
      semesters: [
        {
          semester: 3,
          regulation: '2022',
          status: 'referred',
          promoted: true,
          gpa: 3.13,
          gpaBySemester: { '1': 3.13, '3': 'ref' },
          referredSubjects: [{ subCode: '25921', type: 'T' }],
          examLabel: 'Exam 2024',
          publishedDate: '2025-01-15',
          fileName: 'test.pdf'
        }
      ],
      indexedAt: '2026-12-05T00:00:00.000Z'
    }
  };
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
    const prefer = String(req.headers.prefer || '');
    if (table === 'gazette_results') {
      // The exact-count query (HEAD, Prefer: count=exact) fails in
      // 'rows' mode — the live failure the probe must survive.
      if (stub.gazetteMode === 'error') {
        return sendJson(res, 500, { code: 'PGRST_ERROR', message: 'stub: gazette table unreachable' });
      }
      if (req.method === 'HEAD' || prefer.includes('count=exact')) {
        if (stub.gazetteMode === 'rows') {
          return sendJson(res, 500, { code: 'PGRST_ERROR', message: 'stub: exact count failed' });
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Range': '*/0' });
        return res.end(JSON.stringify([]));
      }
      if (req.method === 'GET') {
        let rows = [...stub.gazetteRows.values()];
        const rollEq = url.searchParams.get('roll');
        if (rollEq && rollEq.startsWith('eq.')) rows = rows.filter((r) => String(r.roll) === decodeURIComponent(rollEq.slice(3)));
        const limit = url.searchParams.get('limit');
        if (limit !== null) rows = rows.slice(0, Number(limit));
        const select = url.searchParams.get('select');
        if (select && select !== '*') {
          const cols = select.split(',').map((s) => s.trim());
          rows = rows.map((r) => {
            const out: Row = {};
            for (const c of cols) out[c] = r[c] ?? null;
            return out;
          });
        }
        return sendJson(res, 200, rows);
      }
      if (req.method === 'POST') {
        const body = (await readBody(req)) as Row | Row[];
        const rows = Array.isArray(body) ? body : [body];
        for (const row of rows) stub.gazetteRows.set(String((row as Row).roll), row as Row);
        return sendJson(res, 201, rows);
      }
      return sendJson(res, 200, []);
    }
    // Every other table: empty reads, accepting writes (boot backfill).
    if (req.method === 'GET') return sendJson(res, 200, []);
    if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE') return sendJson(res, 200, []);
    return sendJson(res, 200, []);
  } catch (err) {
    return sendJson(res, 500, { code: 'STUB_ERROR', message: String(err) });
  }
});

async function startStub(): Promise<void> {
  await new Promise<void>((resolve) => stubServer.listen(STUB_PORT, '127.0.0.1', () => resolve()));
}

async function bootServer(): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: '3100',
      NODE_ENV: 'production',
      RESEND_API_KEY: 'test-dummy-resend-key-1067',
      SUPABASE_URL: `http://127.0.0.1:${STUB_PORT}`,
      SUPABASE_SERVICE_ROLE_KEY: 'test-key-1067',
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

async function waitForLog(log: () => string, needle: string, timeoutMs = 30000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (log().includes(needle)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function main() {
  const storeBackup = `/tmp/v1067-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1067-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  await startStub();
  try {
    // ---------- Phase 1: rows present, count fails ----------
    stub.gazetteMode = 'rows';
    stub.gazetteRows.set('843906', gazetteRecord());
    let boot = await bootServer();
    check('P1 test server booted', boot.ready, boot.log().slice(-500));
    if (boot.ready) {
      const gateLogged = await waitForLog(boot.log, 'no rebuild');
      check('P1 boot gate says "no rebuild" (probe, not count)', gateLogged, boot.log().slice(-1500));
      check('P1 boot did NOT start a backfill', !boot.log().includes('starting backfill'), boot.log().slice(-1500));
      const lookup = await req('/api/results/gazette?roll=843906');
      check(
        'P1 gazette lookup returns the stubbed roll (per-roll path intact)',
        lookup.status === 200 && lookup.data.available === true && (lookup.data.data as Record<string, unknown>)?.roll === '843906',
        `got ${lookup.status} ${JSON.stringify(lookup.data).slice(0, 200)}`
      );
      const stillUp = await req('/api/admin/pin-status');
      check('P1 server still up after boot + lookup', stillUp.status === 200, `got ${stillUp.status}`);
    }
    await killServer(boot.server);

    // ---------- Phase 2: table empty -> rebuild still triggers ----------
    stub.gazetteMode = 'empty';
    stub.gazetteRows.clear();
    boot = await bootServer();
    check('P2 test server booted', boot.ready, boot.log().slice(-500));
    if (boot.ready) {
      const rebuildLogged = await waitForLog(boot.log, 'starting backfill');
      check('P2 empty table still starts a backfill', rebuildLogged, boot.log().slice(-1500));
      const stillUp = await req('/api/admin/pin-status');
      check('P2 server still up', stillUp.status === 200, `got ${stillUp.status}`);
    }
    await killServer(boot.server);

    // ---------- Phase 3: probe throws -> fail closed, no rebuild ----------
    stub.gazetteMode = 'error';
    stub.gazetteRows.clear();
    boot = await bootServer();
    check('P3 test server booted', boot.ready, boot.log().slice(-500));
    if (boot.ready) {
      const closedLogged = await waitForLog(boot.log, 'NOT rebuilding');
      check('P3 boot gate fails closed ("NOT rebuilding")', closedLogged, boot.log().slice(-1500));
      check('P3 boot did NOT start a backfill', !boot.log().includes('starting backfill'), boot.log().slice(-1500));
      const lookup = await req('/api/results/gazette?roll=843906');
      check(
        'P3 gazette endpoint answers available:false (no crash)',
        lookup.status === 200 && lookup.data.available === false,
        `got ${lookup.status} ${JSON.stringify(lookup.data).slice(0, 200)}`
      );
      const stillUp = await req('/api/admin/pin-status');
      check('P3 server still up', stillUp.status === 200, `got ${stillUp.status}`);
    }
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
