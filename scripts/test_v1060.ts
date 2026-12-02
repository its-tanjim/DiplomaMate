// v1.0.60 test harness — run with:  npx tsx scripts/test_v1060.ts
// Boots local test servers (PORT=3100, NODE_ENV=production) with the
// REAL store files backed up first, runs the v1.0.60 gazette checks,
// kills the servers, and restores the store files byte-identical
// (verified by md5). Kill with `fuser -k 3100/tcp` if it ever hangs —
// NEVER pkill -f tsx.
//
// Item under test (live failure, Render logs Dec 3 00:55–01:14 +06):
// v1.0.59 kept all ~159k gazette records (~104 MB) in RAM forever and
// rebuilt them from Google Drive on EVERY boot, so the Render free
// instance restarted ~every 5 minutes and GET /api/results/gazette
// answered not_indexed most of the time. v1.0.60 reads Postgres FIRST,
// one roll at a time (PK SELECT on gazette_results); the Drive rebuild
// is a backfill only (table empty/missing, or admin-triggered); after
// a Postgres persist the in-memory map is released and no 104 MB JSON
// file is written.
//
// The "Postgres" in these tests is a local PostgREST stub (node:http)
// implementing exactly the queries supabase-js issues: per-roll SELECT
// (select=data&roll=eq.<roll>&limit=1), head-count (HEAD with
// Prefer: count=exact, total in the content-range header), and
// upserts (POST array of {roll, data, updated_at}). The stub records
// every request so the harness can prove the server read Postgres
// per roll and never downloaded anything from Drive.
//
// Ground truth (same as v1.0.59, real Nov 10 2026 3rd-sem gazette):
//   roll 843906, Barishal Govt. Polytechnic Institute (code 42045),
//   reg 2022: sem 3 referred, sem 2 referred, sem 1 passed GPA 3.13,
//   currently failed [25921, 25922, 25931, 28531].
//   600629 (7th sem 2022, exam 2024): passed, gpa7 2.93, gpa1 3.15.
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { parseGazetteText, type GazetteParseMeta } from '../server/gazetteParser';
import { mergeGazetteEntries, type GazetteRollRecord } from '../server/gazetteIndexer';

const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const GAZETTE_INDEX = 'data/gazette-index.json';
const SEED_DIR = `${process.env.HOME}/workspace/scratch-gazette-test/nov2026`;
const SEED_7TH_TXT = `${process.env.HOME}/workspace/scratch-gazette-test/re_7th_2022_nolayout.txt`;
const SEED_3RD_TXT = `${SEED_DIR}/RESULT_3rd_nolayout.txt`;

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

async function req(base: string, path: string, opts: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try { data = JSON.parse(text); } catch { /* HTML shell */ }
  return { status: res.status, data, isJson: text.trim().startsWith('{'), raw: text };
}

function rssMB(pid: number | undefined): number | null {
  if (!pid) return null;
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf-8');
    const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return m ? Math.round(Number(m[1]) / 1024) : null;
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// PostgREST stub — stands in for Supabase Postgres in these tests.
// ---------------------------------------------------------------------------
interface StubState {
  rows: Map<string, GazetteRollRecord>;
  requests: string[];
  upserts: number;
}
interface StubHandle {
  port: number;
  state: StubState;
  close: () => Promise<void>;
}

function startPostgrestStub(seed: Map<string, GazetteRollRecord>): Promise<StubHandle> {
  const state: StubState = { rows: new Map(seed), requests: [], upserts: 0 };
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
    if (url.pathname === '/rest/v1/gazette_results') {
      if (req.method === 'HEAD') {
        // Count query (head:true): total in the content-range header.
        res.writeHead(200, { 'content-range': `*/${state.rows.size}` });
        res.end();
        return;
      }
      if (req.method === 'GET') {
        const rollEq = url.searchParams.get('roll');
        if (rollEq && rollEq.startsWith('eq.')) {
          const rec = state.rows.get(rollEq.slice(3));
          sendJson(200, rec ? [{ data: rec }] : []);
          return;
        }
        sendJson(200, [], { 'content-range': `*/${state.rows.size}` });
        return;
      }
      if (req.method === 'POST') {
        // Upsert: array of {roll, data, updated_at}.
        const body = await readBody();
        try {
          const arr = JSON.parse(body);
          if (Array.isArray(arr)) {
            for (const r of arr) {
              if (r && typeof r.roll === 'string') {
                state.rows.set(r.roll, r.data as GazetteRollRecord);
                state.upserts++;
              }
            }
          }
        } catch { /* malformed body — count nothing */ }
        sendJson(201, []);
        return;
      }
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
    env: { ...process.env, PORT: String(port), NODE_ENV: 'production', RESEND_API_KEY: '', ...extraEnv },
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

const META_7TH: GazetteParseMeta = { semester: 7, regulation: '2022', examLabel: 'Diploma in Engineering, Examination 2024', publishedDate: '2025-11-24', fileName: 're_RESULT_7th_2022_Regulation.pdf' };
const META_3RD: GazetteParseMeta = { semester: 3, regulation: '2022', examLabel: 'Diploma in Engineering, Examination 2025 (Held Aug-Sep 2026)', publishedDate: '2026-11-10', fileName: 'RESULT_3rd_2022_Regulation.pdf' };

/** Build real roll records from the real gazette texts (same parser + merge the server uses). */
function buildSeedRecords(): Map<string, GazetteRollRecord> {
  const map = new Map<string, GazetteRollRecord>();
  mergeGazetteEntries(map, parseGazetteText(readFileSync(SEED_3RD_TXT, 'utf-8'), META_3RD).entries, META_3RD);
  mergeGazetteEntries(map, parseGazetteText(readFileSync(SEED_7TH_TXT, 'utf-8'), META_7TH).entries, META_7TH);
  return map;
}

async function phase0() {
  console.log('\n[phase 0] static checks — Postgres-first, no boot rebuild');
  const serverSrc = readFileSync('server.ts', 'utf-8');
  const idxSrc = readFileSync('server/gazetteIndexer.ts', 'utf-8');
  check('endpoint uses lookupGazetteRoll (Postgres-first)', serverSrc.includes('await lookupGazetteRoll(rawRoll)'));
  check('endpoint no longer reads the in-memory Map directly', !serverSrc.includes('getGazetteResult(rawRoll)') && !serverSrc.includes('isGazetteIndexReady()'));
  check('boot calls ensureGazetteStoreReady, not a bare rebuild', serverSrc.includes('void ensureGazetteStoreReady()') && !serverSrc.includes('void startGazetteIndexBuild();\n}, 1000)'));
  check('admin backfill endpoint exists behind requireSystemAdmin', serverSrc.includes("app.post('/api/admin/gazette/backfill', requireSystemAdmin"));
  check('indexer has lookupGazetteRoll + ensureGazetteStoreReady', idxSrc.includes('export async function lookupGazetteRoll') && idxSrc.includes('export async function ensureGazetteStoreReady'));
  check('indexer does a per-roll PK SELECT (limit 1, eq roll)', idxSrc.includes(".eq('roll', roll)") && idxSrc.includes('.limit(1)'));
  check('indexer releases the in-memory map after a Postgres persist', idxSrc.includes('Postgres persist complete — released the'));
  check('indexer skips the JSON write when Postgres persisted', idxSrc.includes('if (pgPersisted) {'));
  check('server still has the gazette endpoint + fail-closed reasons', serverSrc.includes("app.get('/api/results/gazette'") && idxSrc.includes("export type GazetteLookupStatus = 'found' | 'not_found' | 'not_indexed' | 'upstream_unavailable'") && serverSrc.includes('reason: lookup.status'));
}

async function phase1Parser() {
  console.log('\n[phase 1] parser unit tests (real gazette text — unchanged parser)');
  const r3 = parseGazetteText(readFileSync(SEED_3RD_TXT, 'utf-8'), META_3RD);
  check('3rd-sem file parses >34000 entries', r3.entryCount > 34000, `got ${r3.entryCount}`);
  const e843906 = r3.entries.find(e => e.roll === '843906');
  check('843906 referred, institute 42045 (Barishal)', !!e843906 && e843906.status === 'referred' && e843906.instituteCode === '42045', JSON.stringify({ st: e843906?.status, inst: e843906?.instituteCode }));
  check('843906 referred subjects exactly the 4 known codes', !!e843906 && ['25921(T)', '25922(T)', '25931(T)', '28531(T)'].every(w => e843906.referred.includes(w)) && e843906.referred.length === 4, JSON.stringify(e843906?.referred));
  const r7 = parseGazetteText(readFileSync(SEED_7TH_TXT, 'utf-8'), META_7TH);
  check('7th-sem file parses exactly 311 entries', r7.entryCount === 311, `got ${r7.entryCount}`);
  const e600629 = r7.entries.find(e => e.roll === '600629');
  check('600629 passed, gpa7 2.93, gpa1 3.15', !!e600629 && e600629.status === 'passed' && e600629.gpas[7] === 2.93 && e600629.gpas[1] === 3.15, JSON.stringify(e600629?.gpas));
}

async function phase2ColdBootPgSeeded(base: string, stub: StubHandle, log: () => string, pid: number | undefined) {
  console.log('\n[phase 2] COLD BOOT, Drive unreachable, Postgres seeded — the v1.0.59 live failure must not repeat');
  // No GAZETTE_SEED_DIR, no JSON file, no Drive access possible from
  // this boot's point of view: the ONLY store is the stub Postgres.
  // Wait a moment for the +1s boot check to run, then look up.
  await new Promise(r => setTimeout(r, 3000));
  const bootRss = rssMB(pid);
  console.log(`  boot RSS: ${bootRss === null ? 'unknown' : `${bootRss} MB`}`);

  const res = await req(base, '/api/results/gazette?roll=843906');
  const d = res.data.data as Record<string, unknown> | undefined;
  check('843906 → available:true from Postgres (cold boot, no rebuild)', res.status === 200 && res.data.available === true && !!d, `got ${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
  if (d) {
    check('843906 institute is 42045 Barishal', (d.institute as Record<string, unknown>).code === 42045 && String((d.institute as Record<string, unknown>).name).includes('Barishal'), JSON.stringify(d.institute));
    const failed = ((d.currentFailedSubjects as Array<Record<string, unknown>>) || []).map(s => Number(s.subCode)).sort((a, b) => a - b);
    check('843906 currently failed exactly [25921,25922,25931,28531]', JSON.stringify(failed) === JSON.stringify([25921, 25922, 25931, 28531]), JSON.stringify(failed));
    const blob = JSON.stringify(res.data);
    check('843906 response has NO cgpa anywhere', !blob.includes('cgpa'));
    check('843906 response has NO marks (no totalMark/fullMark)', !blob.includes('totalMark') && !blob.includes('fullMark'));
  }
  const r600 = await req(base, '/api/results/gazette?roll=600629');
  check('600629 → available:true from Postgres (second seeded roll)', r600.data.available === true, JSON.stringify(r600.data).slice(0, 120));
  const nf = await req(base, '/api/results/gazette?roll=999999');
  check('unknown roll 999999 → not_found (table is populated, not not_indexed)', nf.status === 200 && nf.data.available === false && nf.data.reason === 'not_found', JSON.stringify(nf.data).slice(0, 120));
  const bad = await req(base, '/api/results/gazette?roll=abc');
  check('invalid roll "abc" → invalid_roll', bad.status === 200 && bad.data.available === false && bad.data.reason === 'invalid_roll', JSON.stringify(bad.data).slice(0, 120));

  const postRss = rssMB(pid);
  console.log(`  post-lookup RSS: ${postRss === null ? 'unknown' : `${postRss} MB`}`);
  check('boot RSS stays well under the free-tier limit (no 104 MB index held)', bootRss !== null && bootRss < 350, `boot RSS ${bootRss} MB`);
  check('post-lookup RSS stays well under the free-tier limit', postRss !== null && postRss < 350, `post-lookup RSS ${postRss} MB`);

  const serverLog = log();
  check('boot log says the Postgres index is present, no rebuild', serverLog.includes('Postgres gazette index present ('), serverLog.slice(serverLog.indexOf('[Gazette Index]'), serverLog.indexOf('[Gazette Index]') + 200));
  check('boot log has NO backfill start', !serverLog.includes('starting backfill'), 'found "starting backfill" in the log');
  check('boot log has NO per-file build lines', !/\[Gazette Index\] file /.test(serverLog), 'found a per-file build line');
  check('stub saw a per-roll SELECT for 843906 (Postgres-first read)', stub.state.requests.some(r => r.includes('roll=eq.843906')), stub.state.requests.filter(r => r.includes('gazette_results')).slice(0, 5).join(' | ') || 'no gazette_results requests at all');
  check('stub saw a HEAD count query', stub.state.requests.some(r => r.startsWith('HEAD /rest/v1/gazette_results')), stub.state.requests.filter(r => r.startsWith('HEAD')).slice(0, 3).join(' | ') || 'no HEAD requests');
  check('no gazette-index.json was written (no full index persisted)', !existsSync(GAZETTE_INDEX));

  console.log('\n[phase 2b] admin backfill is NOT a public trigger');
  const unauth = await req(base, '/api/admin/gazette/backfill', { method: 'POST', body: {} });
  check('POST /api/admin/gazette/backfill without admin auth → 401/403 (not public)', unauth.status === 401 || unauth.status === 403, `got ${unauth.status} ${JSON.stringify(unauth.data).slice(0, 100)}`);
  const rz = await req(base, '/api/results/result-zone?roll=843906');
  check('GET result-zone stays dead', !rz.isJson || rz.data.available !== true, `status ${rz.status}`);
}

/**
 * Wait for a backfill to COMPLETE (not just for one roll to appear —
 * rows land in Postgres progressively, so the endpoint can answer
 * available:true mid-build). Complete = the memory-release line is in
 * the log AND the proof roll resolves.
 */
async function waitForBackfillDone(base: string, logFn: () => string, timeoutMs = 300_000): Promise<Record<string, unknown> | null> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    if (logFn().includes('Postgres persist complete — released the')) {
      try {
        const r = await req(base, '/api/results/gazette?roll=843906');
        last = r.data;
        if (r.data.available === true) return r.data;
      } catch { /* not up yet */ }
    }
    await new Promise(r => setTimeout(r, 10000));
  }
  return last;
}

async function phase3Backfill(base: string, stub: StubHandle, log: () => string, pid: number | undefined) {
  console.log('\n[phase 3] EMPTY Postgres table + seed dir — backfill must still work, then release the memory');
  const ready = await waitForBackfillDone(base, log);
  check('backfill completes: 843906 available:true', ready?.available === true, JSON.stringify(ready).slice(0, 160));
  if (ready?.available !== true) return;

  const res = await req(base, '/api/results/gazette?roll=843906');
  const d = res.data.data as Record<string, unknown> | undefined;
  const failed = ((d?.currentFailedSubjects as Array<Record<string, unknown>>) || []).map(s => Number(s.subCode)).sort((a, b) => a - b);
  check('843906 resolves correctly after backfill', !!d && (d.institute as Record<string, unknown>).code === 42045 && JSON.stringify(failed) === JSON.stringify([25921, 25922, 25931, 28531]), JSON.stringify(failed));
  const r600 = await req(base, '/api/results/gazette?roll=600629');
  check('600629 resolves after backfill (7th-sem proof file)', r600.data.available === true, JSON.stringify(r600.data).slice(0, 120));
  const nf = await req(base, '/api/results/gazette?roll=999999');
  check('unknown roll → not_found after backfill (count cache refreshed)', nf.status === 200 && nf.data.available === false && nf.data.reason === 'not_found', JSON.stringify(nf.data).slice(0, 120));

  check('backfill upserted >=150000 rows into Postgres (stub)', stub.state.rows.size >= 150000, `stub holds ${stub.state.rows.size} rows, ${stub.state.upserts} upserted`);
  const serverLog = log();
  check('log says the in-memory index was released after Postgres persist', serverLog.includes('Postgres persist complete — released the'), serverLog.slice(serverLog.indexOf('Postgres persist complete'), serverLog.indexOf('Postgres persist complete') + 160));
  check('log has NO JSON index write (no 104 MB file on Render)', !serverLog.includes('rolls written to data/gazette-index.json'), 'found a JSON persist line');
  check('no gazette-index.json exists after the backfill', !existsSync(GAZETTE_INDEX));
  const rss = rssMB(pid);
  console.log(`  post-backfill RSS: ${rss === null ? 'unknown' : `${rss} MB`} (transient build peak; the steady-state proof is phase 2)`);
  check('post-backfill RSS under 550 MB (transient peak bound)', rss !== null && rss < 550, `RSS ${rss} MB`);
}

async function phase4Bundle() {
  console.log('\n[phase 4] built bundle markers');
  execSync('npm run build', { stdio: 'ignore', timeout: 180_000 });
  const dir = 'dist/assets';
  const files = readdirSync(dir).filter(f => /^index-.*\.js$/.test(f));
  check('built bundle exists', files.length > 0);
  if (files.length === 0) return;
  const bundle = readFileSync(`${dir}/${files[0]}`, 'utf-8');
  check('bundle has gazette endpoint', bundle.includes('/api/results/gazette'));
  check('bundle has BTEB Official Gazette credit', bundle.includes('BTEB Official Gazette'));
  check('bundle has offline cache key', bundle.includes('diplomamate_last_gazette_result'));
  check('bundle is build 60', bundle.includes('build 60'), 'no "build 60" marker found');
  check('bundle has NO result-zone markers', !bundle.includes('result-zone') && !bundle.includes('btebresultszone'));
  check('bundle has NO bteb-official markers', !bundle.includes('bteb-official') && !bundle.includes('result.bteb.gov.bd'));
}

async function main() {
  try { execSync('fuser -k 3100/tcp', { stdio: 'ignore' }); } catch { /* port was free */ }
  await new Promise(r => setTimeout(r, 1000));
  if (existsSync(GAZETTE_INDEX)) rmSync(GAZETTE_INDEX);
  const seed7 = `${SEED_DIR}/re_7th_2022.pdf`;
  if (!existsSync(seed7)) copyFileSync(`${process.env.HOME}/workspace/scratch-gazette-test/re_7th_2022.pdf`, seed7);
  const storeBackup = `/tmp/v1060-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1060-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  // Seed records for the stub, built with the real parser + merge.
  const allRecords = buildSeedRecords();
  const seedRows = new Map<string, GazetteRollRecord>();
  for (const roll of ['843906', '600629']) {
    const rec = allRecords.get(roll);
    if (rec) seedRows.set(roll, rec);
  }
  console.log(`seed records built: 843906 ${seedRows.has('843906') ? 'yes' : 'NO'}, 600629 ${seedRows.has('600629') ? 'yes' : 'NO'}`);

  let stub2: StubHandle | null = null;
  let stub3: StubHandle | null = null;
  try {
    phase0();
    execSync('npx tsc --noEmit', { stdio: 'ignore', timeout: 180_000 });
    check('tsc --noEmit clean', true);
    await phase1Parser();

    // --- Phase 2: cold boot, Postgres seeded, Drive unreachable. ---
    if (existsSync(GAZETTE_INDEX)) rmSync(GAZETTE_INDEX);
    stub2 = await startPostgrestStub(seedRows);
    const boot2 = await bootServer(3100, {
      SUPABASE_URL: `http://127.0.0.1:${stub2.port}`,
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
      GAZETTE_SEED_DIR: ''
    });
    check('test server booted (cold boot, Postgres seeded)', boot2.ready, boot2.log().slice(-600));
    if (boot2.ready) {
      await phase2ColdBootPgSeeded('http://127.0.0.1:3100', stub2, boot2.log, boot2.server.pid);
    }
    await killServer(boot2.server, 3100);
    await stub2.close();

    // --- Phase 3: empty Postgres + seed dir → backfill. ---
    if (existsSync(GAZETTE_INDEX)) rmSync(GAZETTE_INDEX);
    stub3 = await startPostgrestStub(new Map());
    const boot3 = await bootServer(3100, {
      SUPABASE_URL: `http://127.0.0.1:${stub3.port}`,
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
      GAZETTE_SEED_DIR: SEED_DIR
    });
    check('test server booted (empty Postgres, seed dir)', boot3.ready, boot3.log().slice(-600));
    if (boot3.ready) {
      await phase3Backfill('http://127.0.0.1:3100', stub3, boot3.log, boot3.server.pid);
    }
    await killServer(boot3.server, 3100);
    await stub3.close();

    await phase4Bundle();
  } finally {
    try { if (stub2) await stub2.close(); } catch { /* already closed */ }
    try { if (stub3) await stub3.close(); } catch { /* already closed */ }
    if (existsSync(GAZETTE_INDEX)) { try { rmSync(GAZETTE_INDEX); } catch { /* leave it */ } }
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
