// v1.0.62 test harness — run with:  npx tsx scripts/test_v1062.ts
// Pure view-model tests (no server boot, no store files touched).
//
// Item under test (user request Dec 3 ~02:50 +06, with Result Zone
// screenshots): show the BTEB result in Result Zone's format — institute
// header + "N subjects yet to pass" red chips + per-semester cards with
// the FULL subject list (failed red, passed green) + the next semester
// with every subject "Not yet graded". Data still comes only from the
// gazette (GET /api/results/gazette); subject names and semester lists
// come from the app's own 2022-regulation curriculum catalog.
//
// Accuracy rules the harness proves (no wrong result, ever):
// - A semester card exists ONLY for a semester the gazette published
//   for this roll. Semesters below the latest with no record get NO
//   card (the student sat them — gpaBySemester proves it — but their
//   subject detail is not in the indexed exam, so "not yet graded"
//   would be false).
// - A full subject list appears only when the technology is inferred
//   from single-technology codes AND the regulation is 2022 (the
//   uploaded catalog is 2022-only). Otherwise the card shows only the
//   gazette publication's own subjects, exactly as v1.0.59 did.
// - A catalog subject is "failed" only when its code is in that
//   publication's referred set; every other catalog subject is "passed".
// - Carried referred subjects keep their TRUE curriculum semester as
//   the origin label (from the inferred technology's dataset), never
//   the gazette's publication semester.
// - The next-semester "Not yet graded" card appears only when the
//   catalog can list it, and never for the final 8th semester.
// - No marks, no CGPA anywhere in the view-model.
// - An unknown subject code is shown as the code alone; a name is
//   NEVER guessed.
//
// Fixtures use the exact live gazette responses (Dec 3, 2026):
//   A = roll 843906 (Barishal 42045, sem 3 referred + promoted, 4 failed)
//   B = roll 843902 (Faridpur 46026, sem 4 referred + promoted, 4 failed)
//   C = roll 542889 (all passed, no referred subjects)
//   D = a 2016-regulation roll (full lists must NOT appear)
//   E = an unknown subject code (99999)
import {
  getBtebSemesterSubjects,
  getBtebSubjectSemester,
  inferBtebTechnology
} from '../src/data/directoryData';
import { buildGazetteResultView, type GazetteResultViewInput } from '../src/utils/gazetteResultView';

let pass = 0;
let fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, extra?: string): void {
  if (cond) {
    pass += 1;
  } else {
    fail += 1;
    failures.push(`${name}${extra ? ` — ${extra}` : ''}`);
    console.error(`FAIL: ${name}${extra ? ` — ${extra}` : ''}`);
  }
}
function codes(subjects: Array<{ code: string }>): string[] {
  return subjects.map((s) => s.code);
}
function failedCodes(subjects: Array<{ code: string; status: string }>): string[] {
  return subjects.filter((s) => s.status === 'failed').map((s) => s.code);
}

// ---------------------------------------------------------------------------
// Helpers — catalog accessors in directoryData.ts
// ---------------------------------------------------------------------------
check('infer: common code 25921 votes for no technology', inferBtebTechnology(['25921']) === null);
check(
  'infer: single-tech code 28531 votes CST',
  inferBtebTechnology(['28531']) === 'Computer Science & Technology'
);
check(
  'infer: mixed common + CST code votes CST',
  inferBtebTechnology(['25921', '28543']) === 'Computer Science & Technology'
);
check('infer: empty list votes for no technology', inferBtebTechnology([]) === null);
check(
  'infer: code in two technologies (26841: CST + Electronics) does not vote',
  inferBtebTechnology(['26841']) === null
);
check(
  'infer: unknown code 99999 votes for no technology',
  inferBtebTechnology(['99999']) === null
);

const cstSem3 = getBtebSemesterSubjects('Computer Science & Technology', 2022, 3);
check('catalog: CST sem 3 has 7 subjects', !!cstSem3 && cstSem3.length === 7, JSON.stringify(codes(cstSem3 ?? [])));
check(
  'catalog: CST sem 3 codes are the verified 2022 syllabus',
  !!cstSem3 &&
    JSON.stringify(codes(cstSem3)) ===
      JSON.stringify(['25811', '25922', '25931', '28531', '28532', '28533', '26831']),
  JSON.stringify(codes(cstSem3 ?? []))
);
check(
  'catalog: 28531 is Theory & Practical (2 theory + 3 practical/week)',
  !!cstSem3 && cstSem3.find((s) => s.code === '28531')?.type === 'T,P'
);
check(
  'catalog: 2016 regulation has no list (datasets are 2022-only)',
  getBtebSemesterSubjects('Computer Science & Technology', 2016, 3) === null
);
check(
  'catalog: unknown technology has no list',
  getBtebSemesterSubjects('No Such Technology', 2022, 3) === null
);
check(
  'catalog: unknown semester has no list',
  getBtebSemesterSubjects('Computer Science & Technology', 2022, 9) === null
);
check(
  'origin: 25921 belongs to CST sem 2',
  getBtebSubjectSemester('Computer Science & Technology', 2022, '25921') === 2
);
check(
  'origin: 28531 belongs to CST sem 3',
  getBtebSubjectSemester('Computer Science & Technology', 2022, '28531') === 3
);
check(
  'origin: unknown code has no semester',
  getBtebSubjectSemester('Computer Science & Technology', 2022, '99999') === null
);

// ---------------------------------------------------------------------------
// Fixture A — roll 843906 (live gazette response, Dec 3 2026)
// ---------------------------------------------------------------------------
const fixtureA: GazetteResultViewInput = {
  roll: '843906',
  regulation: 2022,
  currentFailedSubjects: [
    { subCode: 25921, subName: '', type: 'T', originSemester: 3, passed: false },
    { subCode: 25922, subName: '', type: 'T', originSemester: 3, passed: false },
    { subCode: 25931, subName: '', type: 'T', originSemester: 3, passed: false },
    { subCode: 28531, subName: '', type: 'T', originSemester: 3, passed: false }
  ],
  semesterResults: [
    {
      semester: 3,
      status: 'referred',
      promoted: true,
      publications: [
        {
          publishedDate: '2026-11-10',
          fileName: 'RESULT_3rd_2022_Regulation.pdf',
          promotionType: 'promoted',
          subjects: [
            { subCode: 25921, subName: '', type: 'T', originSemester: 3, passed: false },
            { subCode: 25922, subName: '', type: 'T', originSemester: 3, passed: false },
            { subCode: 25931, subName: '', type: 'T', originSemester: 3, passed: false },
            { subCode: 28531, subName: '', type: 'T', originSemester: 3, passed: false }
          ]
        }
      ]
    }
  ]
};
const viewA = buildGazetteResultView(fixtureA);
check('A: technology inferred as CST', viewA.technologyName === 'Computer Science & Technology');
check('A: full lists available (2022 reg)', viewA.fullListsAvailable === true);
check('A: 4 subjects yet to pass', viewA.yetToPass.length === 4);
check(
  'A: yet-to-pass codes are the 4 referred codes',
  JSON.stringify(codes(viewA.yetToPass)) === JSON.stringify(['25921', '25922', '25931', '28531'])
);
check(
  'A: yet-to-pass subjects all have catalog names (never code alone)',
  viewA.yetToPass.every((s) => s.name.trim().length > 0),
  JSON.stringify(viewA.yetToPass)
);
check('A: exactly 2 semester cards (4th not-graded + 3rd published)', viewA.semesters.length === 2);
check('A: first card is the next semester (4th), newest first', viewA.semesters[0].semester === 4);
check('A: next-semester card is unpublished', viewA.semesters[0].published === false);
check(
  'A: next-semester card has all 7 CST 4th-sem subjects, all not graded',
  viewA.semesters[0].subjects.length === 7 &&
    viewA.semesters[0].subjects.every((s) => s.status === 'not_graded'),
  JSON.stringify(viewA.semesters[0].subjects)
);
check(
  'A: next-semester card lists the verified CST 4th-sem syllabus',
  JSON.stringify(codes(viewA.semesters[0].subjects)) ===
    JSON.stringify(['25831', '28541', '28542', '28543', '28544', '26841', '29041'])
);
const cardA3 = viewA.semesters[1];
check('A: second card is sem 3, published', cardA3.semester === 3 && cardA3.published === true);
check('A: sem 3 keeps its publication line', cardA3.publishedDate === '2026-11-10');
check('A: sem 3 keeps its file name', cardA3.fileName === 'RESULT_3rd_2022_Regulation.pdf');
check('A: sem 3 promoted flag kept', cardA3.promoted === true);
check(
  'A: sem 3 has 8 rows (7 catalog + 1 carried)',
  cardA3.subjects.length === 8,
  JSON.stringify(codes(cardA3.subjects))
);
check(
  'A: sem 3 failed codes are exactly the 4 referred codes',
  JSON.stringify(failedCodes(cardA3.subjects).sort()) ===
    JSON.stringify(['25921', '25922', '25931', '28531']),
  JSON.stringify(failedCodes(cardA3.subjects))
);
check(
  'A: sem 3 passed subjects are the non-referred catalog subjects',
  JSON.stringify(
    cardA3.subjects
      .filter((s) => s.status === 'passed')
      .map((s) => s.code)
      .sort()
  ) === JSON.stringify(['25811', '26831', '28532', '28533'])
);
const carriedA = cardA3.subjects.find((s) => s.code === '25921');
check('A: carried 25921 is failed', carriedA?.status === 'failed');
check(
  'A: carried 25921 origin is its TRUE curriculum semester (2nd), not the gazette publication semester (3rd)',
  carriedA?.originSemester === 2,
  `origin=${carriedA?.originSemester}`
);
check('A: NO cards for semesters 1-2 (no gazette record — must not invent "not yet graded")', !viewA.semesters.some((s) => s.semester === 1 || s.semester === 2));
check(
  'A: no marks / CGPA anywhere in the view-model',
  JSON.stringify(viewA).toLowerCase().indexOf('cgpa') === -1 &&
    !JSON.stringify(viewA).includes('marks')
);

// ---------------------------------------------------------------------------
// Fixture B — roll 843902 (live gazette response, Dec 3 2026)
// ---------------------------------------------------------------------------
const fixtureB: GazetteResultViewInput = {
  roll: '843902',
  regulation: 2022,
  currentFailedSubjects: [
    { subCode: 25922, subName: '', type: 'T', originSemester: 4, passed: false },
    { subCode: 26831, subName: '', type: 'T', originSemester: 4, passed: false },
    { subCode: 26841, subName: '', type: 'T', originSemester: 4, passed: false },
    { subCode: 28543, subName: '', type: 'T', originSemester: 4, passed: false }
  ],
  semesterResults: [
    {
      semester: 4,
      status: 'referred',
      promoted: true,
      publications: [
        {
          publishedDate: '2026-11-10',
          fileName: 'RESULT_4th_2022_Regulation.pdf',
          promotionType: 'promoted',
          subjects: [
            { subCode: 25922, subName: '', type: 'T', originSemester: 4, passed: false },
            { subCode: 26831, subName: '', type: 'T', originSemester: 4, passed: false },
            { subCode: 26841, subName: '', type: 'T', originSemester: 4, passed: false },
            { subCode: 28543, subName: '', type: 'T', originSemester: 4, passed: false }
          ]
        }
      ]
    }
  ]
};
const viewB = buildGazetteResultView(fixtureB);
check('B: technology inferred as CST', viewB.technologyName === 'Computer Science & Technology');
check('B: exactly 2 cards (5th not-graded + 4th published)', viewB.semesters.length === 2);
check('B: first card is the next semester (5th)', viewB.semesters[0].semester === 5);
check(
  'B: 5th-sem card has all 7 CST 5th-sem subjects, all not graded',
  viewB.semesters[0].subjects.length === 7 &&
    viewB.semesters[0].subjects.every((s) => s.status === 'not_graded'),
  JSON.stringify(codes(viewB.semesters[0].subjects))
);
const cardB4 = viewB.semesters[1];
check(
  'B: sem 4 has 9 rows (7 catalog + 2 carried from sem 3)',
  cardB4.subjects.length === 9,
  JSON.stringify(codes(cardB4.subjects))
);
check(
  'B: sem 4 failed codes are exactly the 4 referred codes',
  JSON.stringify(failedCodes(cardB4.subjects).sort()) ===
    JSON.stringify(['25922', '26831', '26841', '28543'])
);
const carriedB1 = cardB4.subjects.find((s) => s.code === '25922');
const carriedB2 = cardB4.subjects.find((s) => s.code === '26831');
check('B: carried 25922 origin is 3rd (true curriculum semester)', carriedB1?.originSemester === 3);
check('B: carried 26831 origin is 3rd (true curriculum semester)', carriedB2?.originSemester === 3);
check('B: sem 4 catalog subject 28541 is passed (not referred)', cardB4.subjects.find((s) => s.code === '28541')?.status === 'passed');
check('B: NO cards for semesters 1-3 (no gazette record)', !viewB.semesters.some((s) => s.semester <= 3));

// ---------------------------------------------------------------------------
// Fixture C — roll 542889, all passed, no referred subjects at all
// ---------------------------------------------------------------------------
function passedSemester(semester: number): GazetteResultViewInput['semesterResults'][number] {
  return {
    semester,
    status: 'passed',
    promoted: true,
    gpa: 3.4,
    publications: [{ publishedDate: '2026-11-10', fileName: `RESULT_${semester}th_2022_Regulation.pdf`, subjects: [] }]
  };
}
const fixtureC: GazetteResultViewInput = {
  roll: '542889',
  regulation: 2022,
  currentFailedSubjects: [],
  semesterResults: [4, 5, 6, 7, 8].map(passedSemester)
};
const viewC = buildGazetteResultView(fixtureC);
check('C: no technology inferred (no subject codes at all)', viewC.technologyName === null);
check('C: full lists NOT available', viewC.fullListsAvailable === false);
check('C: no subjects yet to pass', viewC.yetToPass.length === 0);
check('C: 5 cards, one per published semester, no next-semester card', viewC.semesters.length === 5);
check('C: cards are newest first (8 down to 4)', viewC.semesters[0].semester === 8 && viewC.semesters[4].semester === 4);
check(
  'C: every card has zero rows (referred-only view, nothing to invent)',
  viewC.semesters.every((s) => s.subjects.length === 0)
);
check('C: 8th-semester latest means NO 9th card', !viewC.semesters.some((s) => s.semester === 9));

// Variant C2 — a passed subject in the publication still lets the
// technology be inferred, so full lists appear with all subjects passed.
const fixtureC2: GazetteResultViewInput = {
  roll: '542889',
  regulation: 2022,
  currentFailedSubjects: [],
  semesterResults: [
    {
      semester: 8,
      status: 'passed',
      promoted: false,
      gpa: 4.0,
      publications: [
        {
          publishedDate: '2026-11-10',
          fileName: 'RESULT_8th_2022_Regulation.pdf',
          subjects: [{ subCode: 28581, subName: '', type: 'T', passed: true }]
        }
      ]
    }
  ]
};
const viewC2 = buildGazetteResultView(fixtureC2);
check('C2: technology inferred from a PASSED subject code', viewC2.technologyName === 'Computer Science & Technology');
check('C2: full lists available', viewC2.fullListsAvailable === true);
check('C2: exactly 1 card (8th, published) — no 9th card', viewC2.semesters.length === 1);
check(
  'C2: 8th-sem rows keep BOTH catalog subjects sharing code 28581 (Industrial Attachment + Project Presentation), both passed',
  viewC2.semesters[0].subjects.length === 2 &&
    viewC2.semesters[0].subjects.every((s) => s.status === 'passed') &&
    JSON.stringify(viewC2.semesters[0].subjects.map((s) => s.name).sort()) ===
      JSON.stringify(['Industrial Attachment', 'Project Presentation']),
  JSON.stringify(viewC2.semesters[0].subjects)
);
check('C2: 8th-sem GPA kept', viewC2.semesters[0].gpa === 4.0);

// ---------------------------------------------------------------------------
// Fixture D — 2016 regulation: no full lists even when tech is inferred
// ---------------------------------------------------------------------------
const fixtureD: GazetteResultViewInput = {
  roll: '600001',
  regulation: 2016,
  currentFailedSubjects: [{ subCode: 28531, subName: '', type: 'T', originSemester: 3, passed: false }],
  semesterResults: [
    {
      semester: 3,
      status: 'referred',
      promoted: true,
      publications: [
        {
          publishedDate: '2026-11-10',
          fileName: 'RESULT_3rd_2016_Regulation.pdf',
          subjects: [{ subCode: 28531, subName: '', type: 'T', originSemester: 3, passed: false }]
        }
      ]
    }
  ]
};
const viewD = buildGazetteResultView(fixtureD);
check('D: technology still inferred (exact code match)', viewD.technologyName === 'Computer Science & Technology');
check('D: full lists NOT available for 2016 regulation', viewD.fullListsAvailable === false);
check('D: exactly 1 card, no next-semester card', viewD.semesters.length === 1);
check(
  'D: sem 3 shows only the gazette publication subject (referred-only view)',
  viewD.semesters[0].subjects.length === 1 && viewD.semesters[0].subjects[0].status === 'failed'
);

// ---------------------------------------------------------------------------
// Fixture E — unknown subject code: shown as the code alone, no crash
// ---------------------------------------------------------------------------
const fixtureE: GazetteResultViewInput = {
  roll: '123456',
  regulation: 2022,
  currentFailedSubjects: [{ subCode: 99999, subName: '', type: 'T', originSemester: 1, passed: false }],
  semesterResults: [
    {
      semester: 1,
      status: 'referred',
      promoted: true,
      publications: [
        {
          publishedDate: '2026-11-10',
          fileName: 'RESULT_1st_2022_Regulation.pdf',
          subjects: [{ subCode: 99999, subName: '', type: 'T', originSemester: 1, passed: false }]
        }
      ]
    }
  ]
};
const viewE = buildGazetteResultView(fixtureE);
check('E: no technology inferred for an unknown code', viewE.technologyName === null);
check('E: unknown code chip has an empty name (code alone, never a guessed name)', viewE.yetToPass[0].name === '');
check('E: unknown code still renders as a failed row', viewE.semesters[0].subjects[0].status === 'failed');

console.log(`\nv1.0.62 harness: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.error(`Failures:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
