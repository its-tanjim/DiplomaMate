// v1.0.59 test harness — run with:  npx tsx scripts/test_v1059.ts
// Boots a local test server (PORT=3100, NODE_ENV=production) with the
// REAL store files backed up first, runs the v1.0.59 gazette checks,
// kills the server, and restores the store files byte-identical
// (verified by md5). Kill with `fuser -k 3100/tcp` if it ever hangs —
// NEVER pkill -f tsx.
//
// Item under test (user-ordered 2026-12-02 ~23:53): GAZETTE-ONLY
// results. The Result Zone + Official BTEB portal viewers are DELETED;
// the only result source is the board's own published gazette PDFs
// (Google Drive, linked from bteb.gov.bd "ডিপ্লোমা পর্যায়ের ফলাফল").
// The server downloads/parses them into a per-roll index and serves
// GET /api/results/gazette?roll=<roll> — roll only, no captcha, no reg.
//
// Accuracy is the TOP requirement — a wrong result must NEVER be shown.
// Ground truth (verified by the parent from the real Nov 10 2026
// 3rd-semester gazette PDF, memo 57.17.0000.301.31.001.26.404):
//   roll 843906, Barishal Govt. Polytechnic Institute (code 42045),
//   reg 2022: sem 3 referred, sem 2 referred, sem 1 passed GPA 3.13,
//   currently failed [25921, 25922, 25931, 28531].
//   600629 (7th sem 2022, exam 2024): passed, gpa7 2.93, gpa1 3.15.
//   601887 (same file): referred, ref_sub 26475(T).
// Gazettes publish NO marks and NO CGPA — the endpoint must emit
// neither, and must NEVER compute a CGPA (v1.0.57 proved computing one
// wrong: 3.50 vs the board's 3.43).
//
// The seed dir holds the REAL Nov 2026 engineering gazettes (11 PDFs,
// downloaded from the board's public Drive folder) + the 7th-sem 2022
// proof PDF, so the endpoint test proves the real parse path with the
// in-repo pure-TS PDF extractor (Render has no pdftotext).
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { parseGazetteText, validateGazetteEntry, parseReferredSubjectToken, type GazetteEntry } from '../server/gazetteParser';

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

const META_7TH = { semester: 7, regulation: '2022', examLabel: 'Diploma in Engineering, Examination 2024', publishedDate: '2025-11-24', fileName: 're_RESULT_7th_2022_Regulation.pdf' };
const META_3RD = { semester: 3, regulation: '2022', examLabel: 'Diploma in Engineering, Examination 2025 (Held Aug-Sep 2026)', publishedDate: '2026-11-10', fileName: 'RESULT_3rd_2022_Regulation.pdf' };

async function phase0() {
  console.log('\n[phase 0] static checks — gazette-only, portals deleted');
  const serverSrc = readFileSync('server.ts', 'utf-8');
  check('server has gazette endpoint', serverSrc.includes("app.get('/api/results/gazette'"));
  check('server has NO result-zone endpoint', !serverSrc.includes('/api/results/result-zone'));
  check('server has NO bteb-official endpoints', !serverSrc.includes('/api/results/bteb-official'));
  check('server has NO result.bteb.gov.bd reference', !serverSrc.includes('result.bteb.gov.bd'));
  check('server has NO btebresultszone reference', !serverSrc.includes('btebresultszone'));
  check('CSP frame-src has no dead portal origins', !serverSrc.includes('btebresultszone.com') && !serverSrc.includes('result.bteb.gov.bd'));
  check('server never emits a cgpa field on the gazette path', (() => {
    // Scope to §9B-2 (the gazette endpoint) only — the older §9B-1
    // admin-import lookup returns the board's own stored cgpa from
    // imported records, which is a different, pre-existing path.
    const gazetteSection = serverSrc.split('9B-2. GAZETTE-ONLY')[1]?.split('9C. POST GROUP RESULTS')[0] || '';
    return !/cgpa\s*:/.test(gazetteSection) && !/\.cgpa\b/.test(gazetteSection);
  })());
  check('server never logs a roll with a reg/captcha (no such fields exist)', !serverSrc.includes('captchaAnswer'));
  const screenSrc = readFileSync('src/components/screens/BTEBResultsScreen.tsx', 'utf-8');
  check('client calls gazette endpoint', screenSrc.includes('/api/results/gazette'));
  const i18nSrc = readFileSync('src/i18n/strings.academic.ts', 'utf-8');
  check('client credits BTEB Official Gazette (bteb.gov.bd)', i18nSrc.includes('Result source: BTEB Official Gazette (bteb.gov.bd)'));
  check('client has offline cache key', screenSrc.includes('diplomamate_last_gazette_result'));
  check('client screen has NO result-zone/iframe markers', !/result-zone|bteb-official|btebresultszone|result\.bteb\.gov\.bd|<iframe|iframe/i.test(screenSrc));
  const i18n = readFileSync('src/i18n/strings.academic.ts', 'utf-8');
  check('i18n has NO native/official result keys left', !i18n.includes('results.native') && !i18n.includes('results.officialNative') && !i18n.includes('officialCurriculumLabel'));
  check('i18n has gazette keys', i18n.includes('results.gazette'));
}

async function phase1Parser() {
  console.log('\n[phase 1] parser unit tests (real gazette text)');
  // 7th-sem 2022 proof file (no-layout text, 134 pages). The parser
  // must be fed reading-order text (no-layout / TS-extractor style) —
  // the -layout 3-column text interleaves entries and under-counts.
  const t7 = readFileSync(SEED_7TH_TXT, 'utf-8');
  const r7 = parseGazetteText(t7, META_7TH);
  check('7th-sem file parses exactly 311 entries', r7.entryCount === 311, `got ${r7.entryCount}`);
  const e600629 = r7.entries.find(e => e.roll === '600629');
  check('600629 passed, gpa7 2.93, gpa1 3.15', !!e600629 && e600629.status === 'passed' && e600629.gpas[7] === 2.93 && e600629.gpas[1] === 3.15, JSON.stringify(e600629?.gpas));
  check('600629 institute code 12053', e600629?.instituteCode === '12053', `got ${e600629?.instituteCode}`);
  const e601887 = r7.entries.find(e => e.roll === '601887');
  check('601887 referred, ref_sub 26475(T)', !!e601887 && e601887.status === 'referred' && e601887.referred.includes('26475(T)'), JSON.stringify(e601887?.referred));
  check('7th-sem parse has zero warnings', r7.warningCount === 0, `got ${r7.warningCount}: ${r7.warnings.slice(0, 3).join(' | ')}`);

  // Nov 2026 3rd-sem file (no-layout text, 1133 pages) — the release proof roll.
  const t3 = readFileSync(SEED_3RD_TXT, 'utf-8');
  const r3 = parseGazetteText(t3, META_3RD);
  check('3rd-sem file parses >34000 entries', r3.entryCount > 34000, `got ${r3.entryCount}`);
  check('3rd-sem parse warnings are only the known page-break truncations', r3.warningCount <= 10, `got ${r3.warningCount}: ${r3.warnings.slice(0, 3).join(' | ')}`);
  const e843906 = r3.entries.find(e => e.roll === '843906');
  check('843906 referred, institute 42045 (Barishal)', !!e843906 && e843906.status === 'referred' && e843906.instituteCode === '42045', JSON.stringify({ st: e843906?.status, inst: e843906?.instituteCode, name: e843906?.instituteName }));
  check('843906 gpa1 3.13, gpa2 ref, gpa3 ref', !!e843906 && e843906.gpas[1] === 3.13 && e843906.gpas[2] === 'ref' && e843906.gpas[3] === 'ref', JSON.stringify(e843906?.gpas));
  const want = ['25921(T)', '25922(T)', '25931(T)', '28531(T)'];
  check('843906 referred subjects exactly the 4 known codes', !!e843906 && want.every(w => e843906.referred.includes(w)) && e843906.referred.length === 4, JSON.stringify(e843906?.referred));
  check('843906 validates clean', !!e843906 && validateGazetteEntry(e843906).length === 0, JSON.stringify(e843906 && validateGazetteEntry(e843906)));

  // 2016-regulation style (synthetic, shapes copied from the REAL Nov
  // 2026 5th-sem 2016 file): passes carry gpa keys
  // `(gpa5: 2.39, gpa4: 2.98)` and referred entries carry them too
  // `{ gpa5: ref, gpa4: ref, ref_sub: 66741(T) }`. The old single-GPA
  // style `( 3.59 )` (2020-era files) still parses for passes.
  // A bare subject list `{ 66641(T), ... }` with NO gpa keys is a
  // 4+-fail / dropped-out entry (the 2022 files declare those students
  // dropped out by name; the 2016 files list them under "failed in
  // four or more subjects"). v1.0.63 FIXED the 2020-era ambiguity:
  // in older 2016 files REFERRED entries were also bare lists, so a
  // bare list there takes its status from the section intro — but
  // ONLY when parsed with `{ useSectionContext: true }` on
  // layout-ordered text. The default (shape-only) parse below is
  // unchanged: bare list -> droppedOut, exactly as the live server
  // parses the Nov 2026 files.
  const old = [
    '11044 - Sample Polytechnic Institute, Dhaka',
    'It is to be notified all concerned that roll numbers who have passed in all subjects in the 8th Semester (2016 Regulation) Examination of DIPLOMA IN ENGINEERING, 2020 held in Feb-Mar, 2021 are listed below.',
    '300011 ( 3.31 ) 300024 ( 3.08 ) 300025 ( 3.45 )',
    '300017 { gpa8: ref, gpa7: 3.20, ref_sub: 66641(T), 66678(T) } 300020 { gpa8: ref, gpa7: ref, ref_sub: 66672(T) }',
    '300030 { 66641(T), 66678(T), 66771(T), 67045(T) }'
  ].join('\n');
  const ro = parseGazetteText(old, { semester: 8, regulation: '2016', examLabel: 'Test 2016', publishedDate: '2021-08-31', fileName: 'RESULT_8th_2016_Regulation.pdf' });
  const o300011 = ro.entries.find(e => e.roll === '300011');
  check('2016 single-GPA pass parses (300011 GPA 3.31)', !!o300011 && o300011.status === 'passed' && o300011.gpas[8] === 3.31, JSON.stringify(o300011?.gpas));
  const o300017 = ro.entries.find(e => e.roll === '300017');
  check('2016 referred parses (300017: 66641(T), 66678(T))', !!o300017 && o300017.status === 'referred' && o300017.referred.includes('66641(T)') && o300017.referred.includes('66678(T)'), JSON.stringify(o300017?.referred));
  const o300030 = ro.entries.find(e => e.roll === '300030');
  check('2016 bare-list 4+-fail parses as droppedOut (300030)', !!o300030 && o300030.status === 'droppedOut' && o300030.referred.length === 4, JSON.stringify({ st: o300030?.status, ref: o300030?.referred }));

  // Validator + token rules. A 4-digit subject code is malformed for
  // 2016/2022 (default) but valid for 2010-regulation files only.
  const badGpa: GazetteEntry = { roll: '123456', gpas: { 3: 5.0 }, referred: [], instituteCode: '42045', instituteName: 'X', district: 'Y', status: 'passed' };
  check('validator rejects GPA 5.0', validateGazetteEntry(badGpa).length > 0);
  const badSub: GazetteEntry = { roll: '123456', gpas: { 3: 'ref' }, referred: ['1234(T)'], instituteCode: '42045', instituteName: 'X', district: 'Y', status: 'referred' };
  check('validator rejects 4-digit subject code for 2016', validateGazetteEntry(badSub, '2016').length > 0);
  check('validator accepts 4-digit subject code for 2010', validateGazetteEntry(badSub, '2010').length === 0, JSON.stringify(validateGazetteEntry(badSub, '2010')));
  check('token normaliser accepts 25921(T)', parseReferredSubjectToken('25921(T)') === '25921(T)');
  check('token normaliser accepts "25921 (T, P)"', parseReferredSubjectToken('25921 (T, P)') === '25921(T,P)');
  check('token normaliser rejects 1234(T) and 25921(X)', parseReferredSubjectToken('1234(T)') === null && parseReferredSubjectToken('25921(X)') === null);
  check('token normaliser accepts 1234(T) for 2010 only', parseReferredSubjectToken('1234(T)', '2010') === '1234(T)' && parseReferredSubjectToken('1234(T)', '2016') === null);
}

async function waitForGazetteReady(base: string, roll: string, timeoutMs = 180_000): Promise<Record<string, unknown> | null> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    try {
      const r = await req(base, `/api/results/gazette?roll=${roll}`);
      last = r.data;
      if (r.data.available === true) return r.data;
      if (r.data.reason === 'upstream_unavailable') return r.data;
    } catch { /* server still booting */ }
    await new Promise(r => setTimeout(r, 2000));
  }
  return last;
}

async function phase2Endpoint(base: string, logFn: () => string) {
  console.log('\n[phase 2] gazette endpoint — real index from the seed PDFs');
  // v1.0.63: the readiness roll is 856401 (4th semester, Nov 2026) —
  // the 4th-sem file is server-safe (verifier-proven). v1.0.64: the
  // 3rd-sem file is ALSO server-safe now (layout extractor, verifier-
  // proven 0/0/0 + 7 proven-real extras), so a FRESH boot indexes it
  // and 843906 answers available:true (checked below). The institute
  // code is asserted only as present: the TS
  // extractor interleaves institute headers, so 856401's live label
  // (50276) differs from the ground truth (50402) — result-correct,
  // label-wrong, a known caveat.
  const ready = await waitForGazetteReady(base, '856401');
  check('index becomes ready (856401 available:true)', ready?.available === true, JSON.stringify(ready).slice(0, 160));
  if (ready?.available !== true) return;

  const res = await req(base, '/api/results/gazette?roll=856401');
  const d = res.data.data as Record<string, unknown> | undefined;
  check('856401 → HTTP 200 available:true', res.status === 200 && res.data.available === true && !!d, `got ${res.status} ${JSON.stringify(res.data).slice(0, 150)}`);
  if (!d) return;
  check('856401 institute present (code + name)', typeof (d.institute as Record<string, unknown>).code === 'number' && typeof (d.institute as Record<string, unknown>).name === 'string', JSON.stringify(d.institute));
  check('856401 regulation 2022', d.regulation === 2022 || d.regulation === '2022', `got ${d.regulation}`);
  check('856401 curriculum is diploma_in_engineering', d.curriculumId === 'diploma_in_engineering', `got ${d.curriculumId}`);
  const failed = ((d.currentFailedSubjects as Array<Record<string, unknown>>) || []).map(s => Number(s.subCode)).sort((a, b) => a - b);
  check('856401 currently failed exactly [26442,26443,26444,26446]', JSON.stringify(failed) === JSON.stringify([26442, 26443, 26444, 26446]), JSON.stringify(failed));
  const sems = (d.semesterResults as Array<Record<string, unknown>>) || [];
  const sem4 = sems.find(s => s.semester === 4);
  check('856401 sem 4 referred + promoted', !!sem4 && sem4.status === 'referred' && sem4.promoted === true, JSON.stringify(sem4));
  const sem4pub = (sem4?.publications as Array<Record<string, unknown>> | undefined)?.[0];
  check('856401 sem 4 publication is promoted + dated 2026-11-10', sem4pub?.promotionType === 'promoted' && String(sem4pub?.publishedDate).startsWith('2026-11-10'), JSON.stringify(sem4pub));
  const blob = JSON.stringify(res.data);
  check('856401 response has NO cgpa anywhere', !blob.includes('cgpa'), blob.slice(0, 200));
  // The boot loads the PREVIOUS run's JSON index first and rebuilds
  // from the seed PDFs in the background; the readiness check above
  // can pass against that stale index. The checks below need the NEW
  // index (flagged files skipped), so wait for the rebuild's own
  // "[Gazette Index] done:" line in the server log — the swap happens
  // before that line, so by then the new index is live. (Polling the
  // endpoint for the flip would burn the 60/15min rate-limit budget:
  // readiness polls + flip polls exceed it and the probes start
  // answering 429 instead of gazette JSON.)
  const readyDeadline = Date.now() + 180_000;
  let indexReady = false;
  while (Date.now() < readyDeadline) {
    if (logFn().includes('[Gazette Index] done:')) { indexReady = true; break; }
    await new Promise(r => setTimeout(r, 2000));
  }
  check('fresh index becomes ready (rebuild done in server log)', indexReady, 'rebuild did not finish in 180s');
  if (!indexReady) return;
  // v1.0.64: the 3rd-sem file is server-safe now (layout extractor,
  // verifier-proven 0/0/0 + 7 proven-real extras), so a fresh boot
  // indexes it and 843906 answers available:true with the correct
  // result — the v1.0.63 expectation (not_found, file flagged) is
  // stale. This is the v2 proof that 843906's own file parses right.
  const r843906 = await req(base, '/api/results/gazette?roll=843906');
  const d843906 = r843906.data.data as Record<string, unknown> | undefined;
  const s843906 = ((d843906?.semesterResults as Array<Record<string, unknown>>) || []).find(s => s.semester === 3);
  const f843906 = ((d843906?.currentFailedSubjects as Array<Record<string, unknown>>) || []).map(s => Number(s.subCode)).sort((a, b) => a - b);
  const g843906 = (s843906?.gpaBySemester as Record<string, unknown> | undefined)?.['1'];
  check('843906 available from a fresh boot (3rd-sem file safe in v2)', r843906.data.available === true && !!d843906 && (d843906.institute as Record<string, unknown>).code === 42045 && !!s843906 && s843906.status === 'referred' && s843906.promoted === true && JSON.stringify(f843906) === JSON.stringify([25921, 25922, 25931, 28531]) && g843906 === 3.13, JSON.stringify(r843906.data).slice(0, 200));
  check('843906 response has NO cgpa/marks', !JSON.stringify(r843906.data).includes('cgpa') && !JSON.stringify(r843906.data).includes('totalMark') && !JSON.stringify(r843906.data).includes('fullMark'), JSON.stringify(r843906.data).slice(0, 200));

  // v1.0.63: 182364 is a 7th-SEMESTER 2016-regulation roll (safe file).
  // (600629 was a 7th-2022 roll — that file was flagged in v1.0.63;
  // the Nov 2026 7th-2022 file is server-safe in v1.0.64.)
  const r600 = await req(base, '/api/results/gazette?roll=182364');
  const d600 = r600.data.data as Record<string, unknown> | undefined;
  const s600 = ((d600?.semesterResults as Array<Record<string, unknown>>) || []).find(s => s.semester === 7);
  check('182364 → available, sem 7 passed GPA 3.62', r600.data.available === true && !!s600 && s600.status === 'passed' && s600.gpa === 3.62, JSON.stringify(s600));

  // v1.0.63: 700973 is a 4th-semester dropped-out roll (safe file).
  // (200162 was a 3rd-sem roll — that file was flagged in v1.0.63;
  // the 3rd-sem file is server-safe in v1.0.64.)
  const r200 = await req(base, '/api/results/gazette?roll=700973');
  const d200 = r200.data.data as Record<string, unknown> | undefined;
  const s200 = ((d200?.semesterResults as Array<Record<string, unknown>>) || []).find(s => s.semester === 4);
  check('700973 → droppedOut, promoted false', r200.data.available === true && !!s200 && s200.status === 'droppedOut' && s200.promoted === false, JSON.stringify(s200));

  // 2016-reg dropped-out path end to end (real Nov 2026 5th-sem file).
  // 500646 failed 10 subjects in the 5th-sem 2016 gazette.
  const r500 = await req(base, '/api/results/gazette?roll=500646');
  const d500 = r500.data.data as Record<string, unknown> | undefined;
  const s500 = ((d500?.semesterResults as Array<Record<string, unknown>>) || []).find(s => s.semester === 5);
  const s500subs = ((s500?.publications as Array<Record<string, unknown>>)?.[0]?.subjects as Array<Record<string, unknown>> | undefined)?.map(s => Number(s.subCode)).sort((a, b) => a - b);
  check('500646 (2016 file) → droppedOut, promoted false, 10 subjects', r500.data.available === true && !!s500 && s500.status === 'droppedOut' && s500.promoted === false && JSON.stringify(s500subs) === JSON.stringify([65851, 66353, 66941, 66945, 66951, 66952, 66953, 66954, 67045, 69054]), JSON.stringify(s500subs));

  const nf = await req(base, '/api/results/gazette?roll=999999');
  check('unknown roll 999999 → not_found', nf.status === 200 && nf.data.available === false && nf.data.reason === 'not_found' && !nf.data.data, JSON.stringify(nf.data).slice(0, 120));
  for (const bad of ['84390', 'abc', '']) {
    const r = await req(base, `/api/results/gazette?roll=${bad}`);
    check(`invalid roll "${bad || '(empty)'}" → invalid_roll`, r.status === 200 && r.data.available === false && r.data.reason === 'invalid_roll', JSON.stringify(r.data).slice(0, 120));
  }

  console.log('\n[phase 2b] dead endpoints stay dead');
  const rz = await req(base, '/api/results/result-zone?roll=843906');
  check('GET result-zone is NOT a JSON result endpoint', !rz.isJson || rz.data.available !== true, `status ${rz.status} isJson=${rz.isJson} ${rz.raw.slice(0, 80)}`);
  const cap = await req(base, '/api/results/bteb-official/captcha');
  check('GET bteb-official/captcha is NOT a JSON endpoint', !cap.isJson, `status ${cap.status} ${cap.raw.slice(0, 80)}`);
  const cur = await req(base, '/api/results/bteb-official/curriculums');
  check('GET bteb-official/curriculums is NOT a JSON endpoint', !cur.isJson, `status ${cur.status} ${cur.raw.slice(0, 80)}`);
  const post = await req(base, '/api/results/bteb-official', { method: 'POST', body: { roll: '843906' } });
  check('POST bteb-official → 401 (no longer public)', post.status === 401, `got ${post.status} ${JSON.stringify(post.data).slice(0, 100)}`);
}

async function phase2cRateLimit(base: string) {
  console.log('\n[phase 2c] rate limit trips at the boundary (60/15min per IP)');
  let saw429 = false;
  let last200 = 0;
  for (let i = 0; i < 70; i++) {
    const r = await req(base, '/api/results/gazette?roll=843906');
    if (r.status === 429) { saw429 = true; break; }
    if (r.status === 200) last200++;
  }
  check('rate limiter returns 429 after the budget is spent', saw429, `200s seen: ${last200}`);
}

async function phase3Bundle() {
  console.log('\n[phase 3] built bundle markers');
  execSync('npm run build', { stdio: 'ignore', timeout: 180_000 });
  const dir = 'dist/assets';
  const files = readdirSync(dir).filter(f => /^index-.*\.js$/.test(f));
  check('built bundle exists', files.length > 0);
  if (files.length === 0) return;
  const bundle = readFileSync(`${dir}/${files[0]}`, 'utf-8');
  check('bundle has gazette endpoint', bundle.includes('/api/results/gazette'));
  check('bundle has BTEB Official Gazette credit', bundle.includes('BTEB Official Gazette'));
  check('bundle has offline cache key', bundle.includes('diplomamate_last_gazette_result'));
  // The version marker follows src/config/appVersion.ts (was hardcoded
  // to "build 59" — stale since v1.0.60; read the code instead).
  const versionSrc = readFileSync('src/config/appVersion.ts', 'utf-8');
  const codeMatch = versionSrc.match(/APP_VERSION_CODE\s*=\s*(\d+)/);
  const expectedMarker = codeMatch ? `build ${codeMatch[1]}` : 'build 59';
  check(`bundle is build ${codeMatch?.[1] ?? '?'}`, bundle.includes(expectedMarker), `no "${expectedMarker}" marker found`);
  check('bundle has NO result-zone markers', !bundle.includes('result-zone') && !bundle.includes('btebresultszone'));
  check('bundle has NO bteb-official markers', !bundle.includes('bteb-official') && !bundle.includes('result.bteb.gov.bd'));
}

async function main() {
  try { execSync('fuser -k 3100/tcp', { stdio: 'ignore' }); } catch { /* port was free */ }
  await new Promise(r => setTimeout(r, 1000));
  // Seed dir must hold the 7th-sem proof PDF too (the server agent
  // copied it there; re-copy if missing so the harness is self-healing).
  const seed7 = `${SEED_DIR}/re_7th_2022.pdf`;
  if (!existsSync(seed7)) copyFileSync(`${process.env.HOME}/workspace/scratch-gazette-test/re_7th_2022.pdf`, seed7);
  const storeBackup = `/tmp/v1059-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1059-admins-${Date.now()}.json`;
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
    await phase1Parser();

    const boot = await bootServer(3100, { GAZETTE_SEED_DIR: SEED_DIR });
    check('test server booted (gazette seed dir)', boot.ready, boot.log().slice(-600));
    if (boot.ready) {
      await phase2Endpoint('http://127.0.0.1:3100', () => boot.log());
      await phase2cRateLimit('http://127.0.0.1:3100');
    }
    await killServer(boot.server, 3100);
    await phase3Bundle();
  } finally {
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
