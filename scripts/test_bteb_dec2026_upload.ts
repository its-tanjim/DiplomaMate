// BTEB Dec 2026 upload harness (2026-12-19):
// 1. The 2026-12-15 Allied rescrutiny PDF parses (production layout
//    extractor) into exactly the 6 published entries.
// 2. Merge ordering: the 2026-12-15 revised publication wins over an
//    older same roll+semester entry in both processing orders.
// 3. Curriculum guard: Allied entries never merge into a diploma
//    record and vice versa.
// 4. Manual CGPA merge: attaches to 187869's existing 8th-semester
//    record without touching it; creates bare 8th-passed records for
//    186432/403996 with CGPA stored as CGPA (never a semester GPA);
//    a conflicting referred 8th semester is skipped, not overwritten.
// 5. Manifest wiring: rescrutiny entry + manual publication present.
import fs from 'node:fs';
import { parseGazetteText, type GazetteEntry } from '../server/gazetteParser';
import {
  GAZETTE_MANIFEST,
  MANUAL_CGPA_PUBLICATIONS,
  mergeGazetteEntries,
  mergeManualCgpaPublication,
  findManualCgpaPublication,
  type GazetteRollRecord
} from '../server/gazetteIndexer';
import { extractPdfLayoutText } from '../src/services/serverDocumentIntelligence';
import { buildGazetteResultView } from '../src/utils/gazetteResultView';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const PDF_PATH =
  process.env.RESCRUTINY_PDF ||
  '/home/hatch/workspace/proactivity/2026-12-19-afternoon/bteb-new-result/rescrutiny.pdf';

const REVISED_META = {
  semester: 2,
  regulation: '2016',
  examLabel: 'Diploma in Engineering, Examination 2025 (Held Aug–Sep 2026) Rescrutiny & Correction',
  publishedDate: '2026-12-15',
  fileName: 're_RESULT_2nd_2016_Allied_Rescrutiny_2026-12-15.pdf',
  curriculum: 'allied'
};

const EXPECTED: Array<{ roll: string; status: string; gpa?: number; referred: string[]; inst: string }> = [
  { roll: '190507', status: 'passed', gpa: 3.36, referred: [], inst: '20099' },
  { roll: '192631', status: 'passed', gpa: 3.45, referred: [], inst: '35048' },
  { roll: '192262', status: 'passed', gpa: 3.0, referred: [], inst: '50117' },
  { roll: '191706', status: 'referred', referred: ['67032(T)', '67062(T)', '67076(T)'], inst: '50117' },
  { roll: '192873', status: 'referred', referred: ['67071(T)'], inst: '57067' },
  { roll: '192951', status: 'passed', gpa: 2.85, referred: [], inst: '70048' }
];

async function main() {
  // ---- 1. Parser proof on the production extractor path ----
  const pdf = fs.readFileSync(PDF_PATH);
  const extracted = await extractPdfLayoutText(pdf);
  const parsed = parseGazetteText(extracted.combinedText, REVISED_META, { useSectionContext: true });
  check('parser: exactly 6 entries', parsed.entries.length === 6, `got ${parsed.entries.length}`);
  check('parser: 5 institutes', parsed.instituteCount === 5, `got ${parsed.instituteCount}`);
  check('parser: no warnings', parsed.warnings.length === 0, JSON.stringify(parsed.warnings));
  for (const exp of EXPECTED) {
    const e = parsed.entries.find((x) => x.roll === exp.roll);
    check(`parser: ${exp.roll} present`, !!e);
    if (!e) continue;
    check(`parser: ${exp.roll} status ${exp.status}`, e.status === exp.status, e.status);
    check(`parser: ${exp.roll} institute ${exp.inst}`, e.instituteCode === exp.inst, e.instituteCode);
    if (exp.gpa !== undefined) {
      check(`parser: ${exp.roll} gpa2 ${exp.gpa}`, e.gpas[2] === exp.gpa, JSON.stringify(e.gpas));
    }
    check(
      `parser: ${exp.roll} referred subjects`,
      JSON.stringify(e.referred) === JSON.stringify(exp.referred),
      JSON.stringify(e.referred)
    );
  }

  // ---- 2. Merge ordering: revised (2026-12-15) beats older (2026-11-10) ----
  const olderEntry: GazetteEntry = {
    roll: '191706',
    gpas: {},
    referred: ['67032(T)'],
    instituteCode: '50117',
    instituteName: 'Dhaka Govt. Polytechnic Institute, Dhaka',
    district: 'Dhaka',
    status: 'referred'
  };
  const olderMeta = { ...REVISED_META, publishedDate: '2026-11-10', fileName: 'RESULT_2nd_Allied.pdf' };

  const mapA = new Map<string, GazetteRollRecord>();
  mergeGazetteEntries(mapA, [olderEntry], olderMeta);
  mergeGazetteEntries(mapA, parsed.entries, REVISED_META);
  const a191706 = mapA.get('191706')?.semesters.find((s) => s.semester === 2);
  check(
    'merge order A (older first): revised subjects win',
    JSON.stringify(a191706?.referredSubjects.map((s) => s.subCode)) === JSON.stringify(['67032', '67062', '67076']),
    JSON.stringify(a191706?.referredSubjects)
  );
  check('merge order A: revised publishedDate kept', a191706?.publishedDate === '2026-12-15', a191706?.publishedDate);

  const mapB = new Map<string, GazetteRollRecord>();
  mergeGazetteEntries(mapB, parsed.entries, REVISED_META);
  mergeGazetteEntries(mapB, [olderEntry], olderMeta);
  const b191706 = mapB.get('191706')?.semesters.find((s) => s.semester === 2);
  check(
    'merge order B (revised first): older does not overwrite',
    JSON.stringify(b191706?.referredSubjects.map((s) => s.subCode)) === JSON.stringify(['67032', '67062', '67076']),
    JSON.stringify(b191706?.referredSubjects)
  );
  check('merge: allied record tagged allied', mapB.get('190507')?.curriculum === 'allied', mapB.get('190507')?.curriculum);
  check('merge: passed entry gpa stored', mapB.get('190507')?.semesters[0]?.gpa === 3.36);
  check('merge: referred sem2 promoted flag', mapB.get('191706')?.semesters[0]?.promoted === true);

  // ---- 3. Curriculum guard ----
  const diplomaEntry: GazetteEntry = {
    roll: '190507',
    gpas: { 2: 3.9 },
    referred: [],
    instituteCode: '50001',
    instituteName: 'Some Diploma Institute',
    district: 'Dhaka',
    status: 'passed'
  };
  const guardRes = mergeGazetteEntries(mapB, [diplomaEntry], {
    semester: 2,
    regulation: '2022',
    examLabel: 'Diploma in Engineering, Examination 2025',
    publishedDate: '2026-12-20',
    fileName: 'RESULT_2nd_2022_Regulation.pdf',
    curriculum: 'diploma_in_engineering'
  });
  check('guard: diploma entry into allied record skipped', guardRes.skipped === 1, JSON.stringify(guardRes));
  check('guard: allied record unchanged', mapB.get('190507')?.semesters[0]?.gpa === 3.36);

  const mapC = new Map<string, GazetteRollRecord>();
  mergeGazetteEntries(mapC, [diplomaEntry], {
    semester: 2,
    regulation: '2022',
    examLabel: 'Diploma in Engineering, Examination 2025',
    publishedDate: '2026-11-10',
    fileName: 'RESULT_2nd_2022_Regulation.pdf',
    curriculum: 'diploma_in_engineering'
  });
  const allied190507 = parsed.entries.find((e) => e.roll === '190507')!;
  const guardRes2 = mergeGazetteEntries(mapC, [allied190507], REVISED_META);
  check('guard: allied entry into diploma record skipped', guardRes2.skipped === 1, JSON.stringify(guardRes2));
  check('guard: diploma record unchanged', mapC.get('190507')?.semesters[0]?.gpa === 3.9);

  // ---- 4. Manual CGPA merge ----
  const pub = findManualCgpaPublication('manual-cgpa-2026-12-15');
  check('manual: publication resolvable by id', !!pub);
  if (!pub) throw new Error('manual publication missing');

  const mapD = new Map<string, GazetteRollRecord>();
  // 187869's pre-existing indexed 8th-semester record (2026-04-28 gazette).
  mapD.set('187869', {
    roll: '187869',
    regulation: '2016',
    instituteCode: '52041',
    instituteName: 'Narsingdi Govt. Polytechnic Institute, Narsingdi',
    district: 'Narsingdi',
    semesters: [
      {
        semester: 8,
        regulation: '2016',
        status: 'passed',
        promoted: false,
        gpaBySemester: { 8: 3.2 },
        gpa: 3.2,
        referredSubjects: [],
        examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026)',
        publishedDate: '2026-04-28',
        fileName: 'RESULT_8th_2016_Regulation.pdf'
      }
    ],
    indexedAt: new Date().toISOString(),
    curriculum: 'diploma_in_engineering'
  });
  const manualRes = mergeManualCgpaPublication(mapD, pub);
  check('manual: 2 added, 1 updated, 0 skipped', manualRes.added === 2 && manualRes.updated === 1 && manualRes.skipped === 0, JSON.stringify(manualRes));

  const r187869 = mapD.get('187869')!;
  check('manual: 187869 cgpa 3.14 attached', r187869.cgpa === 3.14, String(r187869.cgpa));
  check('manual: 187869 cgpa provenance', r187869.cgpaPublication?.publishedDate === '2026-12-15');
  check('manual: 187869 existing 8th entry untouched', r187869.semesters.length === 1 && r187869.semesters[0].fileName === 'RESULT_8th_2016_Regulation.pdf' && r187869.semesters[0].gpa === 3.2);
  check('manual: 187869 cgpa not written as semester gpa', r187869.semesters[0].gpa !== 3.14);

  const r186432 = mapD.get('186432')!;
  check('manual: 186432 record created', !!r186432);
  check('manual: 186432 cgpa 3.58', r186432.cgpa === 3.58);
  check('manual: 186432 bare 8th passed, no gpa', r186432.semesters.length === 1 && r186432.semesters[0].semester === 8 && r186432.semesters[0].status === 'passed' && r186432.semesters[0].gpa === undefined && r186432.semesters[0].referredSubjects.length === 0);
  check('manual: 186432 8th dated at original memo 2025-10-26', r186432.semesters[0].publishedDate === '2025-10-26', r186432.semesters[0].publishedDate);

  const r403996 = mapD.get('403996')!;
  check('manual: 403996 cgpa 3.44', r403996.cgpa === 3.44);
  check('manual: 403996 8th dated at original memo 2025-03-11', r403996.semesters[0].publishedDate === '2025-03-11', r403996.semesters[0].publishedDate);

  // A real 8th gazette indexed later replaces the bare entry.
  const real8th: GazetteEntry = {
    roll: '186432',
    gpas: { 8: 3.61 },
    referred: [],
    instituteCode: '45024',
    instituteName: 'Gopalganj Biggan & Projukti Mohabiddaloy, Gopalganj',
    district: 'Gopalganj',
    status: 'passed'
  };
  mergeGazetteEntries(mapD, [real8th], {
    semester: 8,
    regulation: '2016',
    examLabel: 'Diploma in Engineering, Examination 2024 (Held Jul-Aug 2025)',
    publishedDate: '2025-10-26',
    fileName: 'RESULT_8th_2016_Regulation.pdf',
    curriculum: 'diploma_in_engineering'
  });
  const r186432b = mapD.get('186432')!;
  check('manual: later real 8th gazette replaces bare entry', r186432b.semesters[0].gpa === 3.61 && r186432b.semesters[0].fileName === 'RESULT_8th_2016_Regulation.pdf');
  check('manual: cgpa survives real-gazette merge', r186432b.cgpa === 3.58);

  // Conflict: indexed 8th referred -> manual entry skipped.
  const mapE = new Map<string, GazetteRollRecord>();
  mapE.set('403996', {
    roll: '403996',
    regulation: '2016',
    instituteCode: '13206',
    instituteName: 'Oriental Polytechnic Institute, Dinajpur',
    district: 'Dinajpur',
    semesters: [
      {
        semester: 8,
        regulation: '2016',
        status: 'referred',
        promoted: false,
        gpaBySemester: {},
        referredSubjects: [{ subCode: '26781', type: 'T' }],
        examLabel: 'Diploma in Engineering, Examination 2024 (Held Dec 2024-Jan 2025)',
        publishedDate: '2025-03-11',
        fileName: 'RESULT_8th_2016_Regulation.pdf'
      }
    ],
    indexedAt: new Date().toISOString()
  });
  const conflictRes = mergeManualCgpaPublication(mapE, pub);
  check('manual conflict: referred 8th skips cgpa attach', conflictRes.skipped === 1 && mapE.get('403996')?.cgpa === undefined, JSON.stringify(conflictRes));

  // ---- 5. View model: CGPA passthrough + allied origins ----
  const alliedView = buildGazetteResultView({
    roll: '191706',
    regulation: '2016',
    curriculumId: 'allied',
    currentFailedSubjects: [
      { subCode: 67032, subName: '', type: 'T', originSemester: 2, passed: false },
      { subCode: 67062, subName: '', type: 'T', originSemester: 2, passed: false },
      { subCode: 67076, subName: '', type: 'T', originSemester: 2, passed: false }
    ],
    semesterResults: [
      {
        semester: 2,
        status: 'referred',
        promoted: true,
        gpaBySemester: {},
        publications: [
          {
            publishedDate: '2026-12-15',
            fileName: 're_RESULT_2nd_2016_Allied_Rescrutiny_2026-12-15.pdf',
            promotionType: 'promoted',
            subjects: [
              { subCode: 67032, subName: '', type: 'T', originSemester: 2, passed: false },
              { subCode: 67062, subName: '', type: 'T', originSemester: 2, passed: false },
              { subCode: 67076, subName: '', type: 'T', originSemester: 2, passed: false }
            ]
          }
        ]
      }
    ]
  });
  check('view: allied gets no technology inference', alliedView.technologyName === null, String(alliedView.technologyName));
  check('view: allied full lists off', alliedView.fullListsAvailable === false);
  const alliedCard = alliedView.semesters.find((s) => s.semester === 2);
  check('view: allied subjects stay in sem 2 card', alliedCard?.subjects.length === 3 && alliedCard.subjects.every((s) => s.originSemester === 2 && s.status === 'failed'), JSON.stringify(alliedCard?.subjects));
  check('view: allied no orphan misplacement', alliedView.stillReferredOrphans.length === 0, JSON.stringify(alliedView.stillReferredOrphans));

  const cgpaView = buildGazetteResultView({
    roll: '186432',
    regulation: '2016',
    curriculumId: 'diploma_in_engineering',
    cgpa: { value: 3.58, publishedDate: '2026-12-15', fileName: pub.fileName },
    currentFailedSubjects: [],
    semesterResults: [
      {
        semester: 8,
        status: 'passed',
        promoted: false,
        gpaBySemester: {},
        publications: [{ publishedDate: '2025-10-26', fileName: pub.fileName, subjects: [] }]
      }
    ]
  });
  check('view: cgpa passed through', cgpaView.cgpa?.value === 3.58);
  check('view: cgpa not turned into semester gpa', cgpaView.semesters[0]?.gpa === undefined);
  check('view: gaps 1-7 honest', JSON.stringify(cgpaView.gaps) === JSON.stringify([1, 2, 3, 4, 5, 6, 7]), JSON.stringify(cgpaView.gaps));

  // ---- 6. Manifest wiring ----
  const manifestEntry = GAZETTE_MANIFEST.find((f) => f.fileName === 're_RESULT_2nd_2016_Allied_Rescrutiny_2026-12-15.pdf');
  check('manifest: rescrutiny entry present', !!manifestEntry);
  check('manifest: allied + opt-in + 2026-12-15', manifestEntry?.curriculum === 'allied' && manifestEntry?.indexNonDiploma === true && manifestEntry?.publishedDate === '2026-12-15' && manifestEntry?.semester === 2 && manifestEntry?.regulation === '2016');
  check('manifest: sourceUrl is official Oracle host', (manifestEntry?.sourceUrl || '').startsWith('https://objectstorage.ap-dcc-gazipur-1.oraclecloud15.com/'));
  check('manifest: manual publication registered', MANUAL_CGPA_PUBLICATIONS.length === 1 && MANUAL_CGPA_PUBLICATIONS[0].entries.length === 3);

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
