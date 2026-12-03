// v1.0.64 harness — gazette "v2" layout extractor.
// Run: npx tsx scripts/test_v1064.ts (exit 0 = all green).
//
// Extends scripts/test_v1063.ts (85/85) — do not rewrite that file.
// Ground truth: ~/workspace/scratch-gazette-test/v2/report-v2.json
// (extractor agent's validation run over 8 real PDFs). The harness
// re-runs the LIVE extractor (extractPdfLayoutText) + parser on those
// same PDFs and asserts the report's numbers, so a regression in the
// extractor or the parser fails here before it can ship.
//
// Covers:
//  A. Layout extractor, live, per file (report-v2.json numbers):
//     - 2016 8th IRR (1Dfd…): 4,416 entries — 1,798 passed,
//       2,613 referred, 5 droppedOut, 2,613 bare lists, 0 GT diffs.
//     - 2010 8th Irr (1t48…): 11 entries — 5 cgpa: passes, 6 referred
//       with 4-digit codes, 0 GT diffs.
//     - Nov 2026 1st-sem (1XqS…): 6,443 entries — 104 passed,
//       6,008 referred, 331 droppedOut; roll 200017 referred (NOT
//       droppedOut); the ~6,008 promoted bare lists classify referred.
//     - Jan-Mar 2026 1st-sem (1pJ7…, column-major): 51,573 entries,
//       section-attribution reconcile clean (0 mismatches, 0 missing,
//       0 unattributed).
//     - re 2nd-sem Jan-Mar 2026 (1Yxr…, column-major): 3,533 entries,
//       reconcile clean.
//     - Nov 2026 7th-sem (15lf…): 31,099 entries; spots 734642
//       referred, 721898 droppedOut; GT diff is ONLY the 3 known
//       extra rolls the layout pass found and pdftotext missed
//       (738159, 754948, 677775) — 0 missing, 0 differing.
//     - Nov 2026 2nd-sem (1qV4…): 39,130 entries; GT diff is ONLY
//       the 2 known extra rolls (222083, 341006).
//     - Nov 2026 8th-irr 2016 (1CjJ…, unflagged regression file):
//       4,553 entries, 0 GT diffs.
//  B. Parser-level excerpts for the spot rolls (fast, no PDF):
//     200017 promoted bare list -> referred; 734642 Expelled_sub
//     normal entry -> referred with its 5-subject list; 721898
//     disciplinary "N Expelled:" -> droppedOut with [26474(T)];
//     313834 stays droppedOut (verifier independently confirms
//     721898; the harness asserts the extractor report's status).
//  C. Live behaviour intact (fixture-level, same as test_v1063 §E):
//     843906 -> available shape, Barishal 42045, referred
//     [25921, 25922, 25931, 28531], sem 3, gpa1 3.13.
//  D. Manifest still carries the 8 validated files by Drive ID.
//
// PDFs live in ~/workspace/scratch-gazette-test/backfill-verify/
// (same files the extractor agent validated). If a PDF is missing
// the harness FAILS with the missing path named — never silently
// skips a file. Runtime ~1-2 min (8 full extractions).
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { extractPdfLayoutText } from '../src/services/serverDocumentIntelligence';
import { parseGazetteText, type GazetteEntry, type GazetteParseMeta } from '../server/gazetteParser';
import { GAZETTE_MANIFEST } from '../server/gazetteIndexer';
import { buildGazetteResultView } from '../src/utils/gazetteResultView';

let failures = 0;
let checks = 0;
function check(name: string, cond: boolean, extra?: string): void {
  checks += 1;
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

const HOME = process.env.HOME || '';
const VERIFY_DIR = path.join(HOME, 'workspace', 'scratch-gazette-test', 'backfill-verify');
const V2_DIR = path.join(HOME, 'workspace', 'scratch-gazette-test', 'v2');

function byStatus(entries: GazetteEntry[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of entries) out[e.status] = (out[e.status] ?? 0) + 1;
  return out;
}
function entryKey(e: GazetteEntry): string {
  const gpas = Object.entries(e.gpas).sort(([a], [b]) => Number(a) - Number(b));
  return JSON.stringify({ s: e.status, g: gpas, r: [...e.referred].sort() });
}

// ---- section-attribution reconcile (copied from the v2 validator,
// which copied it from scripts/gazette-backfill-verify.mts) ----
type Section = 'passed' | 'referred' | 'droppedOut' | 'continuous' | 'withheld' | 'expelled' | 'unknown';
function detectSection(line: string): Section | null {
  if (/continous assesment/i.test(line)) return 'continuous';
  if (/declared to be withheld/i.test(line)) return 'withheld';
  if (/passed in all subjects/i.test(line)) return 'passed';
  if (/failed in three or less subjects/i.test(line)) return 'referred';
  if (/failed in four or more subjects/i.test(line)) return 'droppedOut';
  if (/have been promoted to/i.test(line)) return 'referred';
  if (/declared\s+dropped out/i.test(line)) return 'droppedOut';
  if (/failed in one or more subjects in the \d/i.test(line)) return 'referred';
  return null;
}
function attributeSections(text: string): Map<string, { section: Section; startLine: string }> {
  const out = new Map<string, { section: Section; startLine: string }>();
  let section: Section = 'unknown';
  let prev = '';
  let expelledListActive = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const hasEntry = /(\d{6})\s*([\({]|cgpa:)/.test(line);
    const s = detectSection(line) ?? (hasEntry ? null : detectSection(`${prev} ${line}`));
    if (s) { section = s; expelledListActive = false; }
    prev = line;
    if (/^\d{4,6}\s*-\s*.+/.test(line)) { section = 'unknown'; expelledListActive = false; }
    const exp = line.match(/^\d+\s+Expelled:\s*\([^)]*\)\s*(\d{6})/i);
    if (exp) { out.set(exp[1], { section: 'expelled', startLine: line.slice(0, 80) }); expelledListActive = true; }
    else if (/^\d+\s+Expelled:\s*\([^)]*\)/i.test(line)) { expelledListActive = true; }
    if (/^\d{6}$/.test(line) && !out.has(line)) out.set(line, { section: expelledListActive ? 'expelled' : section, startLine: line });
    for (const m of line.matchAll(/(\d{6})\s*([\({]|cgpa:)/g)) {
      if (!out.has(m[1])) out.set(m[1], { section, startLine: line.slice(0, 100) });
    }
  }
  return out;
}
function reconcile(parsed: { entries: GazetteEntry[]; warnings: string[] }, truth: Map<string, { section: Section }>) {
  const warnedRolls = new Set<string>();
  for (const w of parsed.warnings) { const m = w.match(/roll (\d{6})/); if (m) warnedRolls.add(m[1]); }
  let mismatches = 0; const mismatchExamples: string[] = [];
  let missing = 0; let expectedSkipped = 0; const missingExamples: string[] = [];
  for (const [roll, t] of truth) {
    const p = parsed.entries.find((e) => e.roll === roll);
    if (!p) {
      if (t.section === 'continuous' || warnedRolls.has(roll)) expectedSkipped += 1;
      else { missing += 1; if (missingExamples.length < 5) missingExamples.push(`${roll} [${t.section}]`); }
      continue;
    }
    const want = t.section === 'expelled' ? 'droppedOut' : t.section === 'continuous' || t.section === 'withheld' || t.section === 'unknown' ? null : t.section;
    if (want && p.status !== want) { mismatches += 1; if (mismatchExamples.length < 5) mismatchExamples.push(`${roll} [${t.section}] -> ${p.status}`); }
  }
  const unattributed = parsed.entries.filter((e) => !truth.has(e.roll)).length;
  return { mismatches, missing, expectedSkipped, unattributed, mismatchExamples, missingExamples };
}

interface FileSpec {
  driveFileId: string;
  fileName: string;
  semester: number;
  regulation: string;
  examLabel: string;
  publishedDate: string;
  entries: number;
  byStatus: Record<string, number>;
  bareList?: number;
  /** GT comparison: 'exact' = 0 missing/extra/differing; or the exact known-extra set */
  gt?: 'exact' | string[];
  reconcileClean?: boolean;
  spot?: Record<string, { status: string; instituteCode?: string; referred?: string[] }>;
}

const FILES: FileSpec[] = [
  {
    driveFileId: '1DfdDrnK5-LeGvvCR2t22X7Spw6hQqGDV', fileName: 'Result_8th_IRR_2016_Regulation.PDF',
    semester: 8, regulation: '2016', examLabel: 'Diploma in Engineering, Examination 2023 (Held Dec 2023)', publishedDate: '2024-03-03',
    entries: 4416, byStatus: { passed: 1798, referred: 2613, droppedOut: 5 }, bareList: 2613, gt: 'exact'
  },
  {
    driveFileId: '1t48JMSGDeuunY5OpSQU8JVZi7x_-QLtN', fileName: 'RESULT_8th_Irr_2010_Regulation.pdf',
    semester: 8, regulation: '2010', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026)', publishedDate: '2026-04-28',
    entries: 11, byStatus: { passed: 5, referred: 6 }, gt: 'exact'
  },
  {
    driveFileId: '1XqSFilA9sqHI9eU3CHETIuXUdHVCOEN1', fileName: 'RESULT_1st_2022_Regulation.pdf',
    semester: 1, regulation: '2022', examLabel: 'Diploma in Engineering, Examination 2025 (Held Aug–Sep 2026)', publishedDate: '2026-11-10',
    entries: 6443, byStatus: { passed: 104, referred: 6008, droppedOut: 331 }, bareList: 6337, gt: 'exact',
    spot: {
      '200017': { status: 'referred', instituteCode: '12053', referred: ['25911(T)', '25913(T)', '26111(T)', '26711(T)'] },
      '313834': { status: 'droppedOut', instituteCode: '23106', referred: ['25911(T)', '25912(T)'] }
    }
  },
  {
    driveFileId: '1pJ7Y0myJ8CYRh1ZkpGdrYmtx9NUryFft', fileName: 'RESULT_1st_2022_Regulation.pdf',
    semester: 1, regulation: '2022', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026)', publishedDate: '2026-04-28',
    entries: 51573, byStatus: { droppedOut: 18582, passed: 7913, referred: 25078 }, bareList: 43649, reconcileClean: true
  },
  {
    driveFileId: '1Yxrw1mCAfYbE3u35GyViDU4zaFtL0dtt', fileName: 're_RESULT_2nd_2022_Regulation.pdf',
    semester: 2, regulation: '2022', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026) Rescrutiny & Correction', publishedDate: '2026-05-23',
    entries: 3533, byStatus: { passed: 870, referred: 2252, droppedOut: 411 }, bareList: 411, reconcileClean: true
  },
  {
    driveFileId: '15lfE-gCcP3IxXWFSacKR_g0ktuHWRpm9', fileName: 'RESULT_7th_2022_Regulation.pdf',
    semester: 7, regulation: '2022', examLabel: 'Diploma in Engineering, Examination 2025 (Held Aug–Sep 2026)', publishedDate: '2026-11-10',
    entries: 31099, byStatus: { passed: 13250, referred: 17573, droppedOut: 276 }, bareList: 267,
    gt: ['738159', '754948', '677775'],
    spot: {
      '734642': { status: 'referred', instituteCode: '33053', referred: ['26742(T)', '26761(T)', '26763(T)', '26771(T)', '26773(T)'] },
      '721898': { status: 'droppedOut', instituteCode: '23106', referred: ['26474(T)'] }
    }
  },
  {
    driveFileId: '1qV4X7lCoJ3u3sCuysnB8OAugC8VOW8Um', fileName: 'RESULT_2nd_2022_Regulation.pdf',
    semester: 2, regulation: '2022', examLabel: 'Diploma in Engineering, Examination 2025 (Held Aug–Sep 2026)', publishedDate: '2026-11-10',
    entries: 39130, byStatus: { passed: 7819, referred: 29296, droppedOut: 2015 }, bareList: 1995,
    gt: ['222083', '341006']
  },
  {
    driveFileId: '1CjJKR-8Rhw5lR0FGpxpIoRfc7hpce-up', fileName: 'RESULT_8th_irr_2016_Regulation.pdf',
    semester: 8, regulation: '2016', examLabel: 'Diploma in Engineering, Examination 2025 (Held Aug–Sep 2026)', publishedDate: '2026-11-10',
    entries: 4553, byStatus: { referred: 2161, passed: 2390, droppedOut: 2 }, gt: 'exact'
  }
];

// ---------------------------------------------------------------- A. Live extractor
console.log('A. layout extractor live (report-v2.json ground truth)');
{
  for (const spec of FILES) {
    const safeName = `${spec.driveFileId}_${spec.fileName}`.replace(/[^A-Za-z0-9._-]+/g, '_');
    const pdfPath = path.join(VERIFY_DIR, safeName);
    const label = `${spec.driveFileId.slice(0, 6)}… ${spec.fileName}`;
    if (!existsSync(pdfPath)) {
      check(`${label}: PDF present`, false, `missing ${pdfPath}`);
      continue;
    }
    const meta: GazetteParseMeta = {
      semester: spec.semester, regulation: spec.regulation,
      examLabel: spec.examLabel, publishedDate: spec.publishedDate, fileName: spec.fileName
    };
    const t0 = Date.now();
    const extracted = await extractPdfLayoutText(readFileSync(pdfPath));
    const parsed = parseGazetteText(extracted.combinedText, meta, { useSectionContext: true });
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    const st = byStatus(parsed.entries);
    check(`${label}: entries ${spec.entries}`, parsed.entryCount === spec.entries, `got ${parsed.entryCount} in ${secs}s`);
    for (const [status, want] of Object.entries(spec.byStatus)) {
      check(`${label}: ${status} ${want}`, st[status] === want, `got ${st[status] ?? 0}`);
    }
    if (spec.bareList !== undefined) {
      check(`${label}: bareList ${spec.bareList}`, parsed.bareListCount === spec.bareList, `got ${parsed.bareListCount}`);
    }
    if (spec.spot) {
      for (const [roll, want] of Object.entries(spec.spot)) {
        const e = parsed.entries.find((x) => x.roll === roll);
        check(`${label}: spot ${roll} -> ${want.status}`, e?.status === want.status, `got ${e?.status ?? 'NOT PARSED'}`);
        if (want.instituteCode) {
          check(`${label}: spot ${roll} institute ${want.instituteCode}`, e?.instituteCode === want.instituteCode, `got ${e?.instituteCode}`);
        }
        if (want.referred) {
          check(`${label}: spot ${roll} referred list`, JSON.stringify(e?.referred) === JSON.stringify(want.referred), `got ${JSON.stringify(e?.referred)}`);
        }
      }
    }
    // 2010 file: the 5 passed entries are exactly the 5 `cgpa:` lines
    // in the extracted text, and every referred entry carries
    // 4-digit subject codes.
    if (spec.driveFileId.startsWith('1t48')) {
      const cgpaLines = extracted.combinedText.split('\n').filter((l) => l.includes('cgpa:')).length;
      check('2010: exactly 5 cgpa: lines in extracted text', cgpaLines === 5, `got ${cgpaLines}`);
      const referred = parsed.entries.filter((e) => e.status === 'referred');
      check('2010: all 6 referred carry 4-digit codes',
        referred.length === 6 && referred.every((e) => e.referred.some((t) => /^\d{4}\(/.test(t))),
        `referred=${referred.length}`);
      const passed = parsed.entries.filter((e) => e.status === 'passed');
      check('2010: all 5 passed carry a GPA ladder', passed.length === 5 && passed.every((e) => Object.keys(e.gpas).length > 0));
    }
    // Ground-truth comparison (re-derive GT from stored nolayout text).
    if (spec.gt) {
      const gtPath = path.join(VERIFY_DIR, `${safeName}.nolayout.txt`);
      if (!existsSync(gtPath)) {
        check(`${label}: GT text present`, false, `missing ${gtPath}`);
      } else {
        const gt = parseGazetteText(readFileSync(gtPath, 'utf-8'), meta, { useSectionContext: true });
        const truthMap = new Map(gt.entries.map((e) => [e.roll, entryKey(e)]));
        const mineMap = new Map(parsed.entries.map((e) => [e.roll, entryKey(e)]));
        let missing = 0; let differing = 0; const extras: string[] = [];
        for (const [roll, key] of truthMap) {
          const m = mineMap.get(roll);
          if (m === undefined) missing += 1;
          else if (m !== key) differing += 1;
        }
        for (const roll of mineMap.keys()) if (!truthMap.has(roll)) extras.push(roll);
        check(`${label}: GT missing 0`, missing === 0, `got ${missing}`);
        check(`${label}: GT differing 0`, differing === 0, `got ${differing}`);
        if (spec.gt === 'exact') {
          check(`${label}: GT extra 0`, extras.length === 0, `got ${extras.join(', ')}`);
        } else {
          check(`${label}: GT extra is exactly the known set`,
            JSON.stringify([...extras].sort()) === JSON.stringify([...spec.gt].sort()),
            `got ${extras.join(', ')}`);
        }
      }
    }
    // Column-major files: reconcile against section attribution.
    if (spec.reconcileClean) {
      const truth = attributeSections(extracted.combinedText);
      const rec = reconcile(parsed, truth);
      check(`${label}: reconcile attributed ${truth.size}`, truth.size === parsed.entryCount, `attributed ${truth.size} vs parsed ${parsed.entryCount}`);
      check(`${label}: reconcile mismatches 0`, rec.mismatches === 0, rec.mismatchExamples.join('; '));
      check(`${label}: reconcile missing 0`, rec.missing === 0, rec.missingExamples.join('; '));
      check(`${label}: reconcile unattributed 0`, rec.unattributed === 0, `got ${rec.unattributed}`);
    }
  }
}

// ---------------------------------------------------------------- B. Spot excerpts
console.log('B. parser-level spot excerpts (no PDF)');
{
  const META_2022_S1 = { semester: 1, regulation: '2022', examLabel: '1st', publishedDate: '2026-11-10', fileName: 'RESULT_1st_2022_Regulation.pdf' };
  const META_2022_S7 = { semester: 7, regulation: '2022', examLabel: '7th', publishedDate: '2026-11-10', fileName: 'RESULT_7th_2022_Regulation.pdf' };
  // 200017, live shape: promoted bare list (multi-line brace body)
  // must be referred, never droppedOut.
  {
    const text = [
      '12053 - TEST INSTITUTE, DHAKA',
      'The following students have been promoted to the next semester.',
      '200017 { 25911(T), 25913(T), 26111(T),',
      '26711(T) }',
      'The following students have been declared dropped out on this semester.',
      '200030 { 25911(T), 25912(T) }'
    ].join('\n');
    const r = parseGazetteText(text, META_2022_S1, { useSectionContext: true });
    const byRoll = new Map(r.entries.map((e) => [e.roll, e]));
    check('200017 promoted bare list -> referred (excerpt)', byRoll.get('200017')?.status === 'referred');
    check('200017 referred list kept (excerpt)',
      JSON.stringify(byRoll.get('200017')?.referred) === JSON.stringify(['25911(T)', '25913(T)', '26111(T)', '26711(T)']));
    check('200030 dropped-out bare list -> droppedOut (excerpt)', byRoll.get('200030')?.status === 'droppedOut');
  }
  // 734642: Expelled_sub paren body in the REFERRED section is a
  // normal referred entry (one failed subject among others).
  {
    const text = [
      '33053 - TEST INSTITUTE, DHAKA',
      'The following students have failed in three or less subjects and are referred to the next semester.',
      '734642 ( Expelled_sub - 29472; reffered_sub -',
      '26742(T), 26761(T), 26763(T), 26771(T),',
      '26773(T))'
    ].join('\n');
    const r = parseGazetteText(text, META_2022_S7, { useSectionContext: true });
    const e = r.entries.find((x) => x.roll === '734642');
    check('734642 Expelled_sub normal -> referred (excerpt)', e?.status === 'referred');
    check('734642 referred list kept (excerpt)',
      JSON.stringify(e?.referred) === JSON.stringify(['26742(T)', '26761(T)', '26763(T)', '26771(T)', '26773(T)']));
  }
  // 721898: disciplinary "N Expelled:" list entry is droppedOut,
  // with the reffered_sub list kept. (Extractor report status:
  // droppedOut; the verifier agent independently confirms it.)
  {
    const text = [
      '23106 - TEST INSTITUTE, DHAKA',
      'The following students have failed in three or less subjects and are referred to the next semester.',
      '4 Expelled: (Combined Disciplinary Rule 1.2) 721898 ( Expelled_sub - 27373; reffered_sub -',
      '26474(T))'
    ].join('\n');
    const r = parseGazetteText(text, META_2022_S7, { useSectionContext: true });
    const e = r.entries.find((x) => x.roll === '721898');
    check('721898 disciplinary Expelled -> droppedOut (excerpt)', e?.status === 'droppedOut');
    check('721898 referred list kept (excerpt)', JSON.stringify(e?.referred) === JSON.stringify(['26474(T)']));
  }
  // 313834 stays droppedOut (same shape as 721898, Nov 2026 1st-sem).
  {
    const text = [
      '23106 - TEST INSTITUTE, DHAKA',
      'The following students have failed in three or less subjects and are referred to the next semester.',
      '4 Expelled: (Combined Disciplinary Rule 1.2) 313834 ( Expelled_sub - 26711; reffered_sub -',
      '25911(T), 25912(T))'
    ].join('\n');
    const r = parseGazetteText(text, META_2022_S1, { useSectionContext: true });
    const e = r.entries.find((x) => x.roll === '313834');
    check('313834 disciplinary Expelled stays droppedOut (excerpt)', e?.status === 'droppedOut');
    check('313834 referred list kept (excerpt)', JSON.stringify(e?.referred) === JSON.stringify(['25911(T)', '25912(T)']));
  }
}

// ---------------------------------------------------------------- C. Live behaviour
console.log('C. live behaviour intact (843906 fixture)');
{
  const view = buildGazetteResultView({
    roll: '843906',
    regulation: 2022,
    curriculumId: 'diploma_in_engineering',
    institute: { code: 42045, district: 'Barishal', name: 'Barishal Govt. Polytechnic Institute' },
    currentFailedSubjects: [
      { subCode: 25921, type: 'T', originSemester: 2, passed: false },
      { subCode: 25922, type: 'T', originSemester: 3, passed: false },
      { subCode: 25931, type: 'T', originSemester: 3, passed: false },
      { subCode: 28531, type: 'T,P', originSemester: 3, passed: false }
    ],
    semesterResults: [
      {
        semester: 3,
        status: 'referred',
        promoted: true,
        gpaBySemester: { 1: 3.13, 2: 'ref', 3: 'ref' },
        publications: [
          {
            publishedDate: '2026-11-10',
            fileName: 'RESULT_3rd_2022_Regulation.pdf',
            subjects: [
              { subCode: 25922, type: 'T', originSemester: 3, passed: false },
              { subCode: 25931, type: 'T', originSemester: 3, passed: false },
              { subCode: 28531, type: 'T,P', originSemester: 3, passed: false }
            ]
          }
        ]
      }
    ],
    latestResults: undefined
  } as never);
  // (The institute code is pinned at the parse level below — the
  // view-model carries no institute block.)
  check('843906 view: sem 3 card', view.semesters.some((s) => s.semester === 3));
  check('843906 view: gpaHistory has sem 1 + sem 2', view.gpaHistory.length === 2);
  check('843906 view: gpa1 3.13', view.gpaHistory.some((r) => r.semester === 1 && r.gpa === 3.13));
  check('843906 view: 4 yet-to-pass', view.yetToPass.length === 4);
  check('843906 view: referred codes', view.yetToPass.map((s) => s.code).sort().join(',') === '25921,25922,25931,28531');
  // The server-side shape for this roll (GET /api/results/gazette):
  // institute 42045 Barishal + sem 3 referred + the same ladder.
  // Proven at the parse level: the ladder parses out of real text.
  const text = [
    '42045 - BARISHAL GOVT. POLYTECHNIC INSTITUTE, BARISHAL',
    'The following students have failed in three or less subjects and are referred to the next semester.',
    '843906 { gpa3: ref, gpa2: ref, gpa1: 3.13, ref_sub: 25921(T), 25922(T), 25931(T), 28531(T) }'
  ].join('\n');
  const r = parseGazetteText(text, { semester: 3, regulation: '2022', examLabel: '3rd', publishedDate: '2026-11-10', fileName: 'RESULT_3rd_2022_Regulation.pdf' }, { useSectionContext: true });
  const e = r.entries.find((x) => x.roll === '843906');
  check('843906 parse: institute 42045 Barishal', e?.instituteCode === '42045');
  check('843906 parse: referred, gpa1 3.13', e?.status === 'referred' && e?.gpas['1'] === 3.13);
  check('843906 parse: 4 referred subjects', (e?.referred.length ?? 0) === 4);
}

// ---------------------------------------------------------------- D. Manifest
console.log('D. manifest carries the 8 validated files');
{
  const ids = new Set(GAZETTE_MANIFEST.filter((f) => f.driveFileId).map((f) => f.driveFileId as string));
  for (const spec of FILES) {
    check(`manifest has ${spec.driveFileId.slice(0, 6)}…`, ids.has(spec.driveFileId));
  }
}

console.log(`\n${checks - failures}/${checks} checks passed${failures > 0 ? ` — ${failures} FAILURES` : ''}`);
process.exit(failures > 0 ? 1 : 0);
