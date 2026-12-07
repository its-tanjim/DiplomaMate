// v1.0.81 harness — gazette result honesty fixes (Mahafuj's four
// complaints, 2026-12-07 18:40).
//
//  1. Theory/Practical: the failed component is shown ONLY when the
//     gazette itself marks it — '(P)' = failed in practical,
//     '(T,P)' = failed in both. An unmarked subject shows NO
//     component claim (the parser's default 'T' is not evidence,
//     and a subject's curriculum type is not evidence either).
//  2. All semesters: the running semester's card is gone; semesters
//     with no gazette record get an honest "not indexed yet" gap
//     row instead of being silently skipped or shown as not-graded.
//  3. Subject's semester: carried subjects live under their ORIGIN
//     semester — never piled into the latest card. When the origin
//     semester has no card, they sit in the "Still referred" group
//     with the origin tagged.
//  4. Names: no cross-technology guessing. The 2016-prefix fallback
//     in resolveBtebSubjectCode is removed; unknown codes are
//     code-only. The student's own technology (profile) beats code
//     inference for their own roll.
//
// Synthetic payload A mirrors the stale 843523 screenshot shape:
// the latest (8th) publication lists all still-failed subjects
// together, including ones from sems 1/2/3/6, plus one (P) marker
// and one still-failed subject (28599) whose origin semester (4th)
// has no card at all.
//
// Run: npx tsx scripts/test_v1081.ts (exit 0 = all green).
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGazetteResultView, type GazetteResultViewInput } from '../src/utils/gazetteResultView';
import { resolveBtebSubjectCode } from '../src/data/directoryData';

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

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const viewSrc = readFileSync(join(root, 'src/utils/gazetteResultView.ts'), 'utf8');
const screenSrc = readFileSync(join(root, 'src/components/screens/BTEBResultsScreen.tsx'), 'utf8');
const serverSrc = readFileSync(join(root, 'server.ts'), 'utf8');
const siteSrc = readFileSync(join(root, 'website/index.html'), 'utf8');

// --- synthetic payload A (stale-screenshot shape) ----------------------
const payloadA: GazetteResultViewInput = {
  roll: 843523,
  regulation: 2022,
  currentFailedSubjects: [
    { subCode: 28539, type: 'T', originSemester: 1, passed: false },
    { subCode: 28517, type: 'T', originSemester: 2, passed: false },
    { subCode: 28527, type: 'T', originSemester: 2, passed: false },
    { subCode: 28537, type: 'T', originSemester: 3, passed: false },
    { subCode: 28547, type: 'T', originSemester: 3, passed: false },
    { subCode: 28557, type: 'P', originSemester: 6, passed: false },
    { subCode: 28567, type: 'T', originSemester: 6, passed: false },
    { subCode: 28577, type: 'T', originSemester: 6, passed: false },
    { subCode: 28581, type: 'T', originSemester: 8, passed: false },
    { subCode: 28599, type: 'P', originSemester: 4, passed: false }
  ],
  semesterResults: [
    {
      semester: 8,
      status: 'referred',
      gpaBySemester: { 1: 'ref', 2: 3.34, 3: 3.51, 4: 3.54, 5: 3.46, 6: 'ref', 8: 'ref' },
      publications: [
        {
          publishedDate: '2026-11-12',
          fileName: 'RESULT_8th_2022_Regulation.pdf',
          subjects: [
            { subCode: 28539, type: 'T', originSemester: 1, passed: false },
            { subCode: 28517, type: 'T', originSemester: 2, passed: false },
            { subCode: 28527, type: 'T', originSemester: 2, passed: false },
            { subCode: 28537, type: 'T', originSemester: 3, passed: false },
            { subCode: 28547, type: 'T', originSemester: 3, passed: false },
            { subCode: 28557, type: 'P', originSemester: 6, passed: false },
            { subCode: 28567, type: 'T', originSemester: 6, passed: false },
            { subCode: 28577, type: 'T', originSemester: 6, passed: false },
            { subCode: 28581, type: 'T', originSemester: 8, passed: false },
            { subCode: 28599, type: 'P', originSemester: 4, passed: false }
          ]
        }
      ]
    },
    {
      semester: 6,
      status: 'referred',
      gpaBySemester: { 1: 3.65, 2: 3.34, 3: 3.51, 4: 3.54, 5: 3.46, 6: 'ref' },
      publications: [
        {
          publishedDate: '2026-04-13',
          fileName: 'RESULT_6th_2022_Regulation.pdf',
          subjects: [
            { subCode: 28557, type: 'P', originSemester: 6, passed: false },
            { subCode: 28567, type: 'T', originSemester: 6, passed: false },
            { subCode: 28577, type: 'T', originSemester: 6, passed: false }
          ]
        }
      ]
    },
    {
      semester: 2,
      status: 'referred',
      publications: [
        {
          publishedDate: '2025-03-11',
          fileName: 'RESULT_2nd_2022_Regulation.pdf',
          subjects: [
            { subCode: 28517, type: 'T', originSemester: 2, passed: false },
            { subCode: 28527, type: 'T', originSemester: 2, passed: false }
          ]
        }
      ]
    },
    {
      semester: 1,
      status: 'referred',
      publications: [{ publishedDate: '2024-08-20', fileName: 'RESULT_1st_2022_Regulation.pdf', subjects: [{ subCode: 28539, type: 'T', originSemester: 1, passed: false }] }]
    }
  ]
};

const viewA = buildGazetteResultView(payloadA, 'Computer Science & Technology');
const semsA = viewA.semesters.map((s) => s.semester);
const cardA = (n: number) => viewA.semesters.find((s) => s.semester === n);
const failedCodesA = (n: number) =>
  (cardA(n)?.subjects || []).filter((s) => s.status === 'failed').map((s) => s.code);

check('no running-semester card (no 9th after latest 8th)', !semsA.includes(9) && !semsA.includes(7));
check('cards are exactly the published semesters', JSON.stringify(semsA) === JSON.stringify([8, 6, 2, 1]), `(got ${semsA})`);
check('latest card holds only its own subject (28581, listed twice in the 8th-sem catalog)', JSON.stringify(failedCodesA(8)) === JSON.stringify(['28581', '28581']), `(got ${failedCodesA(8)})`);
check('carried subjects sit in their origin card (6th)', ['28557', '28567', '28577'].every((c) => failedCodesA(6).includes(c)));
check('carried subjects sit in their origin card (2nd)', ['28517', '28527'].every((c) => failedCodesA(2).includes(c)));
check('1st-semester carried subject (28539) is not in the latest card', !failedCodesA(8).includes('28539'));
check('orphan group holds the no-card origin subjects (28537, 28547, 28599)', JSON.stringify(viewA.stillReferredOrphans.map((s) => s.code)) === JSON.stringify(['28537', '28547', '28599']) && viewA.stillReferredOrphans.every((s) => s.originSemester === 3 || s.originSemester === 4), `(got ${viewA.stillReferredOrphans.map((s) => s.code + '@' + s.originSemester)})`);
check('(P) marker becomes failed in practical', cardA(6)?.subjects.find((s) => s.code === '28557')?.failedComponent === 'practical');
check('(P) marker on the orphan is kept', viewA.stillReferredOrphans.find((s) => s.code === '28599')?.failedComponent === 'practical');
check('unmarked (T) subjects get NO component claim', cardA(8)?.subjects.find((s) => s.code === '28581')?.failedComponent === null && cardA(6)?.subjects.find((s) => s.code === '28567')?.failedComponent === null);
check('yet-to-pass counts every still-failed subject', viewA.yetToPass.length === 10, `(got ${viewA.yetToPass.length})`);
check('gap row for the unindexed semester (7th)', JSON.stringify(viewA.gaps) === JSON.stringify([7]), `(got ${viewA.gaps})`);
check('ladder semesters become history rows, not gaps', viewA.gpaHistory.map((r) => r.semester).join(',') === '3,4,5' && viewA.gpaHistory.find((r) => r.semester === 4)?.gpa === 3.54);
check('tech override gives full lists (CST 2nd-sem catalog present)', viewA.fullListsAvailable === true && (cardA(2)?.subjects.length ?? 0) > 5, `(rows ${cardA(2)?.subjects.length})`);
check('catalog subject cleared since shows passed (25921 Mathematics-II, 2nd sem)', cardA(2)?.subjects.find((s) => s.code === '25921')?.status === 'passed');

// --- name resolution: no guessing ---------------------------------------
check('unknown 2022 code is code-only (28517)', resolveBtebSubjectCode('28517').name === null);
check('unknown 2022 code is code-only (28539)', resolveBtebSubjectCode('28539').name === null);
check('exact catalog match still resolves (25921 Mathematics-II)', (resolveBtebSubjectCode('25921').name ?? '').startsWith('Mathematics-II'));
check('exact catalog match still resolves (25922 Physics-II)', (resolveBtebSubjectCode('25922').name ?? '').startsWith('Physics-II'));

// --- source checks: the old behaviour is gone ---------------------------
check('view builds no next-semester card', !viewSrc.includes('latestPublished + 1'));
check('view exposes orphans + gaps', viewSrc.includes('stillReferredOrphans') && viewSrc.includes('gaps: number[]'));
check('screen uses the profile technology for the own roll', screenSrc.includes("resolveStrictTechnology(userProfile.department"));
check('screen renders failed-component chips, not curriculum type on failed rows', screenSrc.includes('sub.failedComponent ===') && screenSrc.includes('gazetteFailedPractical'));
check('screen shows the cached date + a live re-check button', screenSrc.includes('gazetteCheckAgain') && screenSrc.includes('handleViewResult(String(native.roll))'));
check('server sends originSemester on publication subjects', serverSrc.includes('originSemester: firstSeenSemester.get(s.subCode) ?? sem.semester'));
check('website splits cards by origin + marker-only chips', siteSrc.includes('cardFailedSubjects(d, sm)') && siteSrc.includes('failedComponentLabelFor') && siteSrc.includes('stillReferredOrphans(d)'));
check('website never invents a Theory tag for failed rows', !siteSrc.includes('typeLabelFor'));

// --- live data: 843523 (the roll in his screenshots) ----------------------
const res523 = await fetch('https://api.diplomamate.online/api/results/gazette?roll=843523');
const j523: any = await res523.json();
check('live gazette returns 843523', j523.available === true && j523.data?.roll === '843523');
const view523 = buildGazetteResultView(j523.data, 'Computer Science & Technology');
check('843523: only the two published cards (5th, 2nd)', JSON.stringify(view523.semesters.map((s) => s.semester)) === JSON.stringify([5, 2]), `(got ${view523.semesters.map((s) => s.semester)})`);
check('843523: NO running-semester (6th) card', !view523.semesters.some((s) => s.semester === 6));
check('843523: nothing yet to pass', view523.yetToPass.length === 0);
check('843523: ladder semesters become history rows (1st/3rd/4th)', JSON.stringify(view523.gpaHistory.map((r) => r.semester)) === JSON.stringify([1, 3, 4]) && view523.gpaHistory.find((r) => r.semester === 1)?.gpa === 3.65);
check('843523: no gap rows (ladder covers 1-5)', view523.gaps.length === 0);

// --- live data: 843902 (the website harness roll) -------------------------
const res902 = await fetch('https://api.diplomamate.online/api/results/gazette?roll=843902');
const j902: any = await res902.json();
check('live gazette returns 843902', j902.available === true && j902.data?.roll === '843902');
const view902 = buildGazetteResultView(j902.data, 'Computer Science & Technology');
check('843902: cards are 4th + 2nd only, no 5th (running)', JSON.stringify(view902.semesters.map((s) => s.semester)) === JSON.stringify([4, 2]));
const failed902 = (view902.semesters.find((s) => s.semester === 4)?.subjects || []).filter((s) => s.status === 'failed').map((s) => s.code).sort();
check('843902: 4th card fails only its own 4th-sem subjects (26841, 28543)', JSON.stringify(failed902) === JSON.stringify(['26841', '28543']), `(got ${failed902})`);
check('843902: the 3rd-sem subjects sit in the orphan group, tagged 3rd', JSON.stringify(view902.stillReferredOrphans.map((s) => s.code)) === JSON.stringify(['25922', '26831']) && view902.stillReferredOrphans.every((s) => s.originSemester === 3), `(got ${view902.stillReferredOrphans.map((s) => s.code + '@' + s.originSemester)})`);
check('843902: 2nd-sem card has no failed rows', (view902.semesters.find((s) => s.semester === 2)?.subjects || []).filter((s) => s.status === 'failed').length === 0);
check('843902: unmarked failed subjects get no component claim', (view902.semesters.find((s) => s.semester === 4)?.subjects || []).filter((s) => s.status === 'failed').every((s) => s.failedComponent === null));
check('843902: history is 1st (3.33) + 3rd (referred)', JSON.stringify(view902.gpaHistory.map((r) => r.semester)) === JSON.stringify([1, 3]) && view902.gpaHistory.find((r) => r.semester === 1)?.gpa === 3.33 && view902.gpaHistory.find((r) => r.semester === 3)?.status === 'referred');

console.log(`\n${pass} passed, ${fail} failed${fail ? ` — ${failures.join(', ')}` : ''}`);
if (fail > 0) process.exit(1);
