// v1.0.57 test harness — run with:  npx tsx scripts/test_v1057.ts
// Boots a local test server (PORT=3100, NODE_ENV=production) with the
// REAL store files backed up first, runs the v1.0.57 checks, kills the
// server, and restores the store files byte-identical (verified by md5).
// Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER pkill -f tsx.
//
// Item under test (user-confirmed 2026-12-02 ~09:12): native BTEB Result
// Zone page. Accuracy is the TOP requirement — a wrong result must NEVER
// be shown. The harness therefore compares EVERY field of the new
// endpoint's response against the LIVE Result Zone data, fetched
// independently with its OWN parser (not the server's code, so a server
// bug cannot hide behind itself).
//
// Ground truth (verified live 2026-12-02, before the build):
//   843906 — Barishal Govt. Polytechnic Institute, Reg 2022, 4 subjects
//     yet to pass (25921 Mathematics-II, 25922 Physics-II, 25931
//     Mathematics-III, 28531 Application Development Using Python),
//     Sem 3 failed + promoted, Sem 2 failed (25921), Sem 1 passed GPA 3.13.
//   542889 — Barguna Govt. Polytechnic Institute, Reg 2016, 0 failed now,
//     Sems 4-8 passed (GPA 3.32 / 3.40 / 3.45 / 3.38 / 4.00).
//   758182 — Dhaka Govt. Polytechnic Institute, Reg 2022, 8 failed now,
//     Sem 1 failed. (The app's gazette chip says "Confidence Poly" —
//     Result Zone says Dhaka Govt. Poly; the native page shows Result
//     Zone's institute, labelled as such.)
//   542891 — Barguna Govt. Polytechnic Institute, Reg 2016, 4 failed now
//     (66841, 66851, 66853, 66854), Sem 5 failed, Sem 4 failed.
//   758184 / 000000 / 9999999999 — NO result on Result Zone:
//     endpoint must answer available:false, never a fabricated result.
//   CGPA: Result Zone publishes NO cgpa in this payload, and computing
//     one from partial semester GPAs is PROVEN wrong (542889: 3.50
//     computed vs the site's 3.43) — the endpoint must never emit one.
//
// Server patch (v1.0.57, after the browser-header patch): Result Zone is
// fetched via a Cloudflare Worker proxy FIRST (RESULT_ZONE_PROXY_URL,
// default https://rz-proxy.diplomamate.online) because Render's egress
// gets HTTP 403 directly while a Worker fetch gets 200 (live
// 2026-12-02). Proxy non-200 / fetch failure falls back to direct;
// only a 200 with success:false / no Diploma entry is not_found.
// Phase 4 proves the proxy path against a local passthrough proxy:
// rz-probe.diplomamate.online is a diagnostic stub ({upstreamStatus,
// ok, bytes, head}, head truncated to 500 chars), NOT a passthrough,
// so it cannot be the smoke-test proxy.
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { execSync } from 'node:child_process';

const BASE = 'http://127.0.0.1:3100';
const BASE_FAIL = 'http://127.0.0.1:3101';
const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const COLLEGE = 'Barishal Polytechnic Institute';
const DEPT = 'Computer Science and Technology (CST)';

const EMAIL_A = 'v1057-a@test.com';
// Test passwords are generated fresh on every run (crypto.randomBytes) —
// no fixed known password is ever baked into this harness.
function randomTestPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(24);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
const PASS_A = randomTestPassword();
const ROLL_A = '920102';

const RZ_URL = 'https://btebresultszone.com';
const RZ_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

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

async function req(base: string, path: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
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

function builtBundle(): string {
  const dir = 'dist/assets';
  const files = readdirSync(dir).filter(f => /^index-.*\.js$/.test(f));
  if (files.length === 0) throw new Error('no built bundle in dist/assets');
  return readFileSync(`${dir}/${files[0]}`, 'utf-8');
}

// ---------- Independent live Result Zone parser (harness-owned) ----------
// Fetches the RSC flight payload straight from btebresultszone.com and
// extracts the result object with its own balanced-brace scan. Deliberately
// shares NO code with server.ts so the comparison is a real check.
function extractBalanced(text: string, start: number): unknown | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

type LiveSubject = { subCode: number; subName: string; type: string; originSemester: number; passed: boolean };
type LivePub = { date: string; fileName?: string; gpa?: number; promotionType?: string; republished?: boolean; failedSubjects: LiveSubject[] };

function cleanDate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.startsWith('$D') ? raw.slice(2) : raw;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function cleanResult(raw: unknown, roll: number): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (o.roll !== roll || o.curriculumId !== 'diploma_in_engineering') return null;
  if (typeof o.regulation !== 'number') return null;
  const inst = o.institute as Record<string, unknown>;
  if (!inst || typeof inst.name !== 'string' || !inst.name.trim()) return null;
  if (!Array.isArray(o.currentFailedSubjects) || !Array.isArray(o.semesterResults) || o.semesterResults.length === 0) return null;
  const currentFailed = (o.currentFailedSubjects as Record<string, unknown>[]).map(f => ({
    subCode: f.subCode, subName: String(f.subName).trim(), type: f.type, originSemester: f.originSemester
  }));
  const semesterResults = (o.semesterResults as Record<string, unknown>[]).map(s => {
    const pubs: LivePub[] = ((s.results as Record<string, unknown>[]) || []).map(p => {
      const pub: LivePub = {
        date: cleanDate(p.date) as string,
        failedSubjects: ((p.failedSubjects as Record<string, unknown>[]) || []).map(f => ({
          subCode: f.subCode as number, subName: String(f.subName).trim(), type: f.type as string,
          originSemester: f.originSemester as number, passed: f.passed as boolean
        }))
      };
      if (typeof p.fileName === 'string') pub.fileName = p.fileName;
      if (typeof p.gpa === 'number') pub.gpa = p.gpa;
      if (typeof p.promotionType === 'string') pub.promotionType = p.promotionType;
      if (typeof p.republished === 'boolean') pub.republished = p.republished;
      return pub;
    });
    pubs.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    return { semester: s.semester, status: s.status, publications: pubs };
  });
  const institute: Record<string, unknown> = { district: String(inst.district).trim(), name: String(inst.name).trim() };
  if (typeof inst.code === 'number') institute.code = inst.code;
  if (typeof inst.districtBn === 'string') institute.districtBn = inst.districtBn;
  if (typeof inst.nameBn === 'string') institute.nameBn = inst.nameBn;
  return { roll, regulation: o.regulation, curriculumId: 'diploma_in_engineering', institute, currentFailedSubjects: currentFailed, semesterResults };
}

async function fetchLiveResult(roll: number): Promise<Record<string, unknown> | null> {
  // The live RSC page rate-limits bursts too — retry a 429 a few times
  // with backoff instead of failing the ground-truth check on transport.
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const res = await fetch(`${RZ_URL}/results/${roll}?curriculumId=diploma_in_engineering`, {
        headers: { RSC: '1', Accept: 'text/x-component', 'User-Agent': RZ_UA },
        signal: AbortSignal.timeout(30000)
      });
      if (res.status === 429 && attempt < 3) {
        await new Promise(r => setTimeout(r, 5000 * (attempt + 1)));
        continue;
      }
      if (!res.ok) throw new Error(`live fetch HTTP ${res.status} for roll ${roll}`);
      const text = await res.text();
      const anchor = '"result":{';
      let from = 0;
      for (;;) {
        const at = text.indexOf(anchor, from);
        if (at < 0) return null;
        const candidate = extractBalanced(text, at + anchor.length - 1);
        if (candidate) {
          const cleaned = cleanResult(candidate, roll);
          if (cleaned) return cleaned;
        }
        from = at + anchor.length;
      }
    } catch (e) {
      lastErr = e;
      if (attempt < 3) {
        await new Promise(r => setTimeout(r, 5000 * (attempt + 1)));
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`live fetch failed for roll ${roll}`);
}

// Canonical JSON (sorted keys) for exact deep comparison.
function canon(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}`;
}

function firstDiff(a: unknown, b: unknown, path = '$'): string {
  if (canon(a) === canon(b)) return '';
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) {
    return `${path}: live=${JSON.stringify(a)} endpoint=${JSON.stringify(b)}`;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${path}.length: live=${a.length} endpoint=${b.length}`;
    for (let i = 0; i < a.length; i += 1) {
      const d = firstDiff(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return '';
  }
  const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
  for (const k of keys) {
    const d = firstDiff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
    if (d) return d;
  }
  return '';
}

// Result Zone's API rate-limits bursts (HTTP 429) — the endpoint retries
// once internally, but a shared egress IP can still 429 the retry. For
// the harness, one upstream_unavailable is a TRANSPORT issue, not a data
// failure: wait and try the endpoint again (up to 3 times) before asserting.
async function reqRz(roll: string | number, base: string = BASE) {
  let ep = await req(base, `/api/results/result-zone?roll=${roll}`);
  for (let i = 0; i < 3 && ep.data?.reason === 'upstream_unavailable'; i += 1) {
    await new Promise(r => setTimeout(r, 5000));
    ep = await req(base, `/api/results/result-zone?roll=${roll}`);
  }
  return ep;
}

// ---------- Phase 0: static checks (build + source + bundle) ----------
function phase0() {
  console.log('Phase 0 — build + static checks (native page wiring, no CGPA, fallback)');
  // Build the web bundle the release ships (same env as the release).
  // The Google OAuth client ID is a public identifier, not a secret —
  // but it must NOT be hard-coded here: read it from the environment
  // (same value the release build bakes in) and fail loudly if unset.
  const googleClientId = (process.env.VITE_GOOGLE_CLIENT_ID || '').trim();
  if (!googleClientId) {
    throw new Error('VITE_GOOGLE_CLIENT_ID is not set — export it before running this harness (e.g. VITE_GOOGLE_CLIENT_ID=<id> npx tsx scripts/test_v1057.ts).');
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
  const screenSrc = readFileSync('src/components/screens/BTEBResultsScreen.tsx', 'utf-8');
  const serverSrc = readFileSync('server.ts', 'utf-8');
  const acadEn = readFileSync('src/i18n/strings.academic.ts', 'utf-8');

  check('(0) bundle calls the new endpoint', bundle.includes('/api/results/result-zone'));
  check('(0) bundle has the native view mode', bundle.includes('result-zone-native'));
  check('(0) bundle has the native failed-subjects line', bundle.includes('subjects yet to pass'));
  check('(0) native view tries endpoint first, falls back to iframe viewer',
    screenSrc.includes('openResultZoneBest') && screenSrc.includes('if (!shown) openResultZone(targetRoll, fromGazetteMiss)'));
  check('(0) native lookup returns false on any bad payload',
    screenSrc.includes('data.available !== true') && screenSrc.includes('return false'));
  const nativeBlock = screenSrc.slice(
    screenSrc.indexOf("viewMode === 'result-zone-native'"),
    screenSrc.indexOf('VIEW MODE: BTEB RESULT ZONE')
  );
  check('(0) native page shows NO CGPA anywhere', !/cgpa/i.test(nativeBlock), nativeBlock.slice(0, 80));
  check('(0) server endpoint exists + fail-closed', serverSrc.includes("app.get('/api/results/result-zone'") && serverSrc.includes('available: false'));
  // The ResultZoneResult TYPE must carry no CGPA field: the endpoint can
  // only return what the type allows, so no computed CGPA can sneak out.
  // (The 9B-2 comment block mentions "CGPA" in prose explaining WHY it
  // is never computed — that is not a computation.)
  const rzTypeBlock = serverSrc.slice(serverSrc.indexOf('type ResultZoneResult'), serverSrc.indexOf('type ResultZoneCacheEntry'));
  check('(0) server ResultZoneResult type carries no CGPA field', rzTypeBlock.length > 0 && !/cgpa/i.test(rzTypeBlock));
  check('(0) i18n native keys present EN+BN',
    acadEn.includes("'results.nativeYetToPass'") && acadEn.includes("'results.nativeViewOnZone'") &&
    acadEn.includes('টি বিষয়ে এখনো পাস হয়নি') && acadEn.includes('Result Zone-এ দেখুন'));
}

// ---------- Phase 1: ground truth vs live Result Zone ----------
async function phase1() {
  console.log('Phase 1 — ground truth: endpoint vs LIVE Result Zone, field by field');
  // 843902 is the proof case for the user's hard condition (2026-11-22):
  // the roll once showed an HSC (BMT) result in the app while Result
  // Zone's own search showed Diploma in Engineering. available:false is
  // NOT a pass here — the Diploma entry exists live.
  const goodRolls = [843906, 542889, 758182, 542891, 843902];
  for (const roll of goodRolls) {
    let live: Record<string, unknown> | null = null;
    try {
      live = await fetchLiveResult(roll);
    } catch (e) {
      check(`(1) live fetch for ${roll} succeeded`, false, String(e));
      continue;
    }
    check(`(1) live Result Zone HAS data for ${roll}`, live !== null);
    if (!live) continue;
    const ep = await reqRz(roll);
    // Space calls out so the harness itself does not trip the upstream burst limit.
    await new Promise(r => setTimeout(r, 3000));
    check(`(1) endpoint ${roll} → 200 available:true`, ep.status === 200 && ep.data.available === true && !!ep.data.result, `got ${ep.status} ${JSON.stringify(ep.data).slice(0, 120)}`);
    if (ep.data.available !== true) continue;
    check(`(1) endpoint ${roll} source is btebresultszone.com`, ep.data.source === 'btebresultszone.com');
    check(`(1) endpoint ${roll} emits NO cgpa field`, !/cgpa/i.test(JSON.stringify(ep.data)));
    const diff = firstDiff(live, ep.data.result);
    check(`(1) ${roll} EVERY field matches live Result Zone`, diff === '', diff.slice(0, 300));
  }

  // Named spot checks (the exact values the user saw in his screenshots).
  const r843906 = await reqRz(843906);
  const res843906 = r843906.data.result as Record<string, any>;
  check('(1) 843906 institute Barishal Govt. Polytechnic Institute', res843906?.institute?.name === 'Barishal Govt. Polytechnic Institute');
  check('(1) 843906 regulation 2022', res843906?.regulation === 2022);
  const failed843906 = (res843906?.currentFailedSubjects as { subCode: number }[] || []).map(f => f.subCode).sort((a, b) => a - b);
  check('(1) 843906 exactly 4 subjects yet to pass (25921/25922/25931/28531)',
    JSON.stringify(failed843906) === JSON.stringify([25921, 25922, 25931, 28531]), JSON.stringify(failed843906));
  const sem3 = (res843906?.semesterResults as { semester: number; status: string; publications: { promotionType?: string }[] }[] || []).find(s => s.semester === 3);
  check('(1) 843906 sem 3 failed + promoted', sem3?.status === 'failed' && sem3?.publications?.[0]?.promotionType === 'promoted');
  const sem1 = (res843906?.semesterResults as { semester: number; publications: { gpa?: number }[] }[] || []).find(s => s.semester === 1);
  check('(1) 843906 sem 1 GPA 3.13', sem1?.publications?.[0]?.gpa === 3.13, JSON.stringify(sem1?.publications?.[0]?.gpa));

  const r542889 = await reqRz(542889);
  const res542889 = r542889.data.result as Record<string, any>;
  check('(1) 542889 Barguna, 2016, 0 failed now',
    res542889?.institute?.name === 'Barguna Govt. Polytechnic Institute' && res542889?.regulation === 2016 &&
    (res542889?.currentFailedSubjects as unknown[])?.length === 0);
  const sem8 = (res542889?.semesterResults as { semester: number; publications: { gpa?: number }[] }[] || []).find(s => s.semester === 8);
  check('(1) 542889 sem 8 GPA 4.00', sem8?.publications?.[0]?.gpa === 4, JSON.stringify(sem8?.publications?.[0]?.gpa));

  const r758182 = await reqRz(758182);
  const res758182 = r758182.data.result as Record<string, any>;
  check('(1) 758182 institute is Dhaka Govt. Polytechnic Institute (Result Zone truth)',
    res758182?.institute?.name === 'Dhaka Govt. Polytechnic Institute', res758182?.institute?.name);
  check('(1) 758182 exactly 8 subjects yet to pass',
    (res758182?.currentFailedSubjects as unknown[])?.length === 8, String((res758182?.currentFailedSubjects as unknown[])?.length));

  const r542891 = await reqRz(542891);
  const res542891 = r542891.data.result as Record<string, any>;
  const failed542891 = (res542891?.currentFailedSubjects as { subCode: number }[] || []).map(f => f.subCode).sort((a, b) => a - b);
  check('(1) 542891 exactly 4 failed now (66841/66851/66853/66854)',
    JSON.stringify(failed542891) === JSON.stringify([66841, 66851, 66853, 66854]), JSON.stringify(failed542891));

  // 843902 — the wrong-exam proof case: MUST be the Diploma entry
  // (Faridpur Govt. Polytechnic Institute). An HSC/BMT entry must never
  // appear; available:false is NOT a pass here.
  const r843902 = await reqRz(843902);
  check('(1) 843902 → available:true with the DIPLOMA entry (not available:false)',
    r843902.status === 200 && r843902.data.available === true && !!r843902.data.result, `got ${r843902.status} ${JSON.stringify(r843902.data).slice(0, 120)}`);
  const res843902 = r843902.data.result as Record<string, any>;
  check('(1) 843902 institute Faridpur Govt. Polytechnic Institute (NOT Islami Academy)',
    res843902?.institute?.name === 'Faridpur Govt. Polytechnic Institute', res843902?.institute?.name);
  check('(1) 843902 regulation 2022', res843902?.regulation === 2022, String(res843902?.regulation));
  const failed843902 = (res843902?.currentFailedSubjects as { subCode: number }[] || []).map(f => f.subCode).sort((a, b) => a - b);
  check('(1) 843902 exactly 4 failed now (25922/26831/26841/28543)',
    JSON.stringify(failed843902) === JSON.stringify([25922, 26831, 26841, 28543]), JSON.stringify(failed843902));
  const sems843902 = (res843902?.semesterResults as { semester: number; status: string; publications: { date?: string; gpa?: number; promotionType?: string }[] }[] || []);
  const s4 = sems843902.find(s => s.semester === 4);
  check('(1) 843902 sem 4 failed, latest pub 2026-11-10, promoted',
    s4?.status === 'failed' && (s4?.publications?.[0]?.date || '').slice(0, 10) === '2026-11-10' && s4?.publications?.[0]?.promotionType === 'promoted',
    JSON.stringify(s4?.publications?.[0]));
  const s3 = sems843902.find(s => s.semester === 3);
  check('(1) 843902 sem 3 failed', s3?.status === 'failed', String(s3?.status));
  const s2 = sems843902.find(s => s.semester === 2);
  check('(1) 843902 sem 2 passed GPA 3.24', s2?.status === 'passed' && s2?.publications?.[0]?.gpa === 3.24, JSON.stringify(s2?.publications?.[0]?.gpa));
  const s1 = sems843902.find(s => s.semester === 1);
  check('(1) 843902 sem 1 passed GPA 3.33', s1?.status === 'passed' && s1?.publications?.[0]?.gpa === 3.33, JSON.stringify(s1?.publications?.[0]?.gpa));

  // No-result rolls: available:false, never fabricated.
  for (const roll of ['758184', '000000', '9999999999']) {
    const ep = await reqRz(roll);
    await new Promise(r => setTimeout(r, 2000));
    check(`(1) ${roll} → available:false, no fabricated result`,
      ep.status === 200 && ep.data.available === false && !ep.data.result, `got ${ep.status} ${JSON.stringify(ep.data).slice(0, 120)}`);
  }
  const bad = await reqRz('abc');
  check('(1) non-numeric roll → available:false', bad.status === 200 && bad.data.available === false && !bad.data.result);
}

// ---------- Phase 2: upstream failure → available:false ----------
// A second server with RESULT_ZONE_BASE_URL pointed at a dead host proves
// the fail-closed path without touching production code.
async function phase2() {
  console.log('Phase 2 — upstream failure (dead host override on port 3101)');
  try { execSync('fuser -k 3101/tcp', { stdio: 'ignore' }); } catch { /* free */ }
  await new Promise(r => setTimeout(r, 500));
  // Proxy disabled here on purpose: with proxy-first, a live proxy would
  // answer this roll and the check would stop proving the DIRECT path.
  const boot = await bootServer(3101, { RESULT_ZONE_BASE_URL: 'http://127.0.0.1:9', RESULT_ZONE_PROXY_URL: '' });
  check('(2) dead-host server booted', boot.ready, boot.log().slice(-300));
  if (boot.ready) {
    const ep = await req(BASE_FAIL, '/api/results/result-zone?roll=843906');
    check('(2) upstream dead → available:false reason upstream_unavailable',
      ep.status === 200 && ep.data.available === false && ep.data.reason === 'upstream_unavailable' && !ep.data.result,
      `got ${ep.status} ${JSON.stringify(ep.data).slice(0, 160)}`);
  }
  await killServer(boot.server, 3101);
}

// ---------- Phase 4: Cloudflare Worker proxy path (proxy-first + fallback) ----------
// rz-probe.diplomamate.online is a DIAGNOSTIC probe, NOT a passthrough
// proxy: it answers {upstreamStatus, ok, bytes, head} with head truncated
// to 500 chars, so it CANNOT serve as the smoke-test proxy — the server
// would read success:undefined and call every roll not_found. The real
// proxy (rz-proxy.diplomamate.online) must return the upstream JSON
// verbatim. This phase therefore proves the exact production code path
// against a LOCAL passthrough proxy with the identical response shape,
// plus the two fallback rules: proxy non-200 → direct (never not_found);
// both dead → upstream_unavailable.
function startLocalProxy(port: number, failRolls: Set<number>): Promise<http.Server> {
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || '', `http://127.0.0.1:${port}`);
      if (u.pathname !== '/api/student-results') { res.writeHead(404); res.end(); return; }
      const roll = Number(u.searchParams.get('roll'));
      if (failRolls.has(roll)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Forbidden (test stub)' }));
        return;
      }
      const upstream = await fetch(`${RZ_URL}/api/student-results?roll=${roll}&curriculumId=diploma_in_engineering`, {
        headers: { Accept: 'application/json', 'User-Agent': RZ_UA },
        signal: AbortSignal.timeout(30000)
      });
      const body = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(body);
    } catch {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'proxy upstream error' }));
    }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function phase4() {
  console.log('Phase 4 — proxy-first + fallback (local passthrough proxy, port 3105)');
  try { execSync('fuser -k 3105/tcp', { stdio: 'ignore' }); } catch { /* free */ }
  await new Promise(r => setTimeout(r, 500));
  const proxy = await startLocalProxy(3105, new Set([542889]));
  try {
    // 4a: direct DEAD + proxy live → available:true via the proxy.
    try { execSync('fuser -k 3102/tcp', { stdio: 'ignore' }); } catch { /* free */ }
    await new Promise(r => setTimeout(r, 500));
    const bootA = await bootServer(3102, { RESULT_ZONE_BASE_URL: 'http://127.0.0.1:9', RESULT_ZONE_PROXY_URL: 'http://127.0.0.1:3105' });
    check('(4) direct-dead + proxy-live server booted', bootA.ready, bootA.log().slice(-300));
    if (bootA.ready) {
      const ep = await reqRz(843906, 'http://127.0.0.1:3102');
      check('(4) direct dead + proxy live → available:true', ep.status === 200 && ep.data.available === true && !!ep.data.result, `got ${ep.status} ${JSON.stringify(ep.data).slice(0, 160)}`);
      check('(4) proxy path was used (server log says "via proxy")', bootA.log().includes('via proxy'), bootA.log().slice(-400));
      const res = ep.data.result as Record<string, any>;
      check('(4) proxied result is the right roll/institute', res?.roll === 843906 && res?.institute?.name === 'Barishal Govt. Polytechnic Institute', JSON.stringify(res?.institute));
    }
    await killServer(bootA.server, 3102);

    // 4b: proxy returns 403 + direct LIVE → available:true via direct.
    // A proxy non-200 is a transport failure, NEVER a not_found.
    try { execSync('fuser -k 3103/tcp', { stdio: 'ignore' }); } catch { /* free */ }
    await new Promise(r => setTimeout(r, 500));
    const bootB = await bootServer(3103, { RESULT_ZONE_PROXY_URL: 'http://127.0.0.1:3105' });
    check('(4) proxy-403 + direct-live server booted', bootB.ready, bootB.log().slice(-300));
    if (bootB.ready) {
      const ep = await reqRz(542889, 'http://127.0.0.1:3103');
      check('(4) proxy 403 + direct live → available:true (fallback, not not_found)',
        ep.status === 200 && ep.data.available === true && !!ep.data.result, `got ${ep.status} ${JSON.stringify(ep.data).slice(0, 160)}`);
      check('(4) proxy-403 fallback logged', bootB.log().includes('proxy transport failure'), bootB.log().slice(-400));
    }
    await killServer(bootB.server, 3103);

    // 4c: BOTH dead → available:false upstream_unavailable.
    try { execSync('fuser -k 3104/tcp', { stdio: 'ignore' }); } catch { /* free */ }
    await new Promise(r => setTimeout(r, 500));
    const bootC = await bootServer(3104, { RESULT_ZONE_BASE_URL: 'http://127.0.0.1:9', RESULT_ZONE_PROXY_URL: 'http://127.0.0.1:9' });
    check('(4) both-dead server booted', bootC.ready, bootC.log().slice(-300));
    if (bootC.ready) {
      const ep = await req('http://127.0.0.1:3104', '/api/results/result-zone?roll=843906');
      check('(4) both dead → available:false reason upstream_unavailable',
        ep.status === 200 && ep.data.available === false && ep.data.reason === 'upstream_unavailable' && !ep.data.result,
        `got ${ep.status} ${JSON.stringify(ep.data).slice(0, 160)}`);
    }
    await killServer(bootC.server, 3104);
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
}

// ---------- Phase 3: regressions (login + gate + PIN removal) ----------
async function phase3() {
  console.log('Phase 3 — regressions: email+password login, gate, PIN 401, setup-pin 410');
  // Diagnostic: is the seeded verification record actually in the store
  // file the server booted from? (A 400 here once traced to a stale
  // server answering with pre-seed state.)
  try {
    const snap = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
    const rec = (snap.emailVerifications as Record<string, any> | undefined)?.[EMAIL_A];
    console.log(`  [diag] pre-verify record: ${rec ? `expiresAt=${rec.expiresAt} now=${Date.now()} attempts=${rec.attempts} codeHash=${String(rec.codeHash).slice(0, 12)}` : 'MISSING'}`);
  } catch (e) {
    console.log(`  [diag] could not read store file: ${String(e)}`);
  }
  let res = await req(BASE, '/api/auth/email/verify-code', { method: 'POST', body: { email: EMAIL_A, code: '111111' } });
  check('(3) verify signup code → 200', res.status === 200, `got ${res.status}`);
  res = await req(BASE, '/api/students/register', {
    method: 'POST',
    body: { name: 'Test Student', email: EMAIL_A, password: PASS_A, confirmPassword: PASS_A, consentAccepted: true, consentVersion: '2026-11-26' }
  });
  check('(3) register → 201 + session + profileIncomplete', res.status === 201 && !!res.data.sessionToken && res.data.profileIncomplete === true, `got ${res.status}`);
  let login = await req(BASE, '/api/students/login', { method: 'POST', body: { email: EMAIL_A, password: PASS_A } });
  check('(3) email+password login → 200', login.status === 200 && !!login.data.sessionToken, `got ${login.status}`);
  const token = login.data.sessionToken as string;
  res = await req(BASE, '/api/me/profile', {
    method: 'PATCH', token,
    body: { boardRoll: ROLL_A, regNumber: '', college: COLLEGE, department: DEPT, semester: 4, shift: 'Day', section: 'A2', phone: '01800000001', session: '2023-2024' }
  });
  check('(3) complete profile → 200 + flags clear', res.status === 200 && res.data.profileIncomplete === false && res.data.needsSetup === false, `got ${res.status}`);
  res = await req(BASE, '/api/students/login', { method: 'POST', body: { boardRoll: ROLL_A, pin: '1234' } });
  check('(3) PIN login for password-having account → 401', res.status === 401, `got ${res.status}`);
  res = await req(BASE, '/api/students/setup-pin', { method: 'POST', body: { boardRoll: ROLL_A, pin: '1234' } });
  check('(3) setup-pin still → 410', res.status === 410, `got ${res.status}`);
}

async function main() {
  try {
    const { execSync: ex } = await import('node:child_process');
    ex('fuser -k 3100/tcp', { stdio: 'ignore' });
    await new Promise(r => setTimeout(r, 1000));
  } catch { /* port was free */ }
  const storeBackup = `/tmp/v1057-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1057-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  try {
    phase0();
    execSync('npx tsc --noEmit', { stdio: 'ignore', timeout: 180_000 });
    check('tsc --noEmit clean', true);

    seedCodes([{ email: EMAIL_A, code: '111111' }]);
    // Guard against a stale/orphaned server from an earlier run answering
    // on 3100 with pre-seed state (that silently broke phase 3 once):
    // kill again right before boot and prove the port is free first.
    try { execSync('fuser -k 3100/tcp', { stdio: 'ignore' }); } catch { /* free */ }
    await new Promise(r => setTimeout(r, 1000));
    let staleOn3100 = false;
    try {
      const probe = await fetch(`${BASE}/api/admin/pin-status`, { signal: AbortSignal.timeout(1000) });
      staleOn3100 = probe.status === 200;
    } catch { staleOn3100 = false; }
    check('no stale server on 3100 before boot', !staleOn3100);
    // Baseline runs direct-only by default (rz-proxy.diplomamate.online
    // was not live when the proxy patch landed; direct works from the
    // sandbox). Pass RESULT_ZONE_PROXY_URL=<passthrough proxy URL> in
    // the runner env to exercise the proxy path in the baseline too —
    // the proxy path itself is proven in phase 4.
    const boot = await bootServer(3100, { RESULT_ZONE_PROXY_URL: process.env.RESULT_ZONE_PROXY_URL ?? '' });
    check('test server booted', boot.ready, boot.log().slice(-500));
    if (boot.ready) {
      await phase1();
      await phase3();
    }
    await killServer(boot.server, 3100);
    await phase2();
    await phase4();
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
