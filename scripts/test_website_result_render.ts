// Live render test for the website's gazette result card.
//
// The website result must look like the app's gazette page (v1.0.68
// mockup): roll first, then regulation + institute, Save / Copy /
// Download / Share, a centred yet-to-pass alert, and per-semester cards
// (newest first) where a passed semester shows only its GPA — plus the
// compact "Previous semesters" GPA history from the latest gazette's
// ladder. Subject names resolve from the built-in booklist data, then
// from the live catalogue. Nothing is guessed: no CGPA, no marks.
//
// This runs the REAL render code from website/index.html (extracted
// between rollStatusText and rollGo) in a tiny DOM sandbox against the
// live gazette API, roll 843902 (Faridpur, sem 2 passed GPA 3.24,
// sem 4 referred with 4 subjects, ladder sem 1 GPA 3.33 + sem 3 ref).
//
// Run: npx tsx scripts/test_website_result_render.ts (exit 0 = all green).
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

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
const site = readFileSync(join(root, 'website/index.html'), 'utf8');
const start = site.indexOf('  function rollStatusText(s){');
const end = site.indexOf('  function rollGo(){');
if (start < 0 || end <= start) throw new Error('result block not found in website/index.html');
const block = site.slice(start, end);

// --- sandbox -------------------------------------------------------------
const rollResult: any = { innerHTML: '', hidden: true };
const rollHint: any = { textContent: '', style: {} };
const sandbox: any = {
  API: 'https://api.diplomamate.online',
  rollResult,
  rollHint,
  document: { getElementById: () => null, createElement: () => ({}) },
  window: {},
  navigator: {},
  console,
  fetch,
  URL,
  Promise,
  setTimeout,
  clearTimeout,
  esc: (v: unknown) =>
    String(v ?? '').replace(/[&<>"']/g, (c: string) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c
    )
};
vm.createContext(sandbox);
// The block declares functions; run it, then call renderRollResult.
vm.runInContext(block + '\nthis.__render = renderRollResult;', sandbox);

const res = await fetch('https://api.diplomamate.online/api/results/gazette?roll=843902');
const j: any = await res.json();
check('live gazette returns 843902', j.available === true && j.data?.roll === '843902');
await sandbox.__render(j.data);
const html: string = rollResult.innerHTML;

check('card rendered (not hidden)', rollResult.hidden === false && html.length > 1000, `(len ${html.length})`);
check('roll shown large', html.includes('>843902<'));
check('institute + code + district', html.includes('Faridpur Govt. Polytechnic Institute, Faridpur') && html.includes('46026') && html.includes('Faridpur'));
check('regulation line', html.includes('Diploma in Engineering · Regulation 2022'));
check('yet-to-pass alert', html.includes('4 subjects yet to pass'));
check('Save / Copy / Download / Share buttons', ['data-act="save"', 'data-act="copy"', 'data-act="download"', 'data-act="share"'].every((s) => html.includes(s)));
check(
  'newest semester first (4th before 2nd)',
  html.indexOf('4th Semester') > 0 && html.indexOf('4th Semester') < html.indexOf('2nd Semester')
);
check('passed semester shows only its GPA', html.includes('GPA 3.24') && !html.includes('GPA 3.24</p>\n'));
check('referred subjects have real names', ['Physics-II', 'Digital Electronics-I', 'Digital Electronics-II', 'Computer Peripherals &amp; Interfacing'].every((s) => html.includes(s)));
check('referred rows show codes, no invented Theory tag', html.includes('>25922<') && html.includes('>26831<') && !html.includes('Theory'));
check('published dates shown', html.includes('10 November 2026') && html.includes('11 March 2025'));
check('Promoted chip present', html.includes('Promoted'));
check('previous semesters from the ladder', html.includes('Previous semesters') && html.includes('1st Semester') && html.includes('GPA 3.33') && html.includes('3rd Semester') && html.includes('Referred'));
check('source credit + Result Zone link', html.includes('BTEB Official Gazette (bteb.gov.bd)') && html.includes('Also check on BTEB Result Zone'));
check('no CGPA or marks shown', !/CGPA|Marks:/.test(html));

// --- v1.0.81: synthetic payload — the stale 843523 screenshot shape ----
// The latest (8th) publication lists all still-failed subjects
// together, including ones from sems 1/2/6, plus a (P) marker and
// one still-failed subject (28599) whose origin semester (4th) has
// no card. The website must split them by origin, tag the orphan,
// show the (P) component only, and add a gap row for the 7th.
const synthetic: any = {
  roll: '843523',
  regulation: 2022,
  institute: { name: 'Dinajpur Govt. Polytechnic Institute, Dinajpur', code: 13085, district: 'Dinajpur' },
  currentFailedSubjects: [
    { subCode: 28539, type: 'T', originSemester: 1, passed: false },
    { subCode: 28517, type: 'T', originSemester: 2, passed: false },
    { subCode: 28527, type: 'T', originSemester: 2, passed: false },
    { subCode: 28557, type: 'P', originSemester: 6, passed: false },
    { subCode: 28567, type: 'T', originSemester: 6, passed: false },
    { subCode: 28577, type: 'T', originSemester: 6, passed: false },
    { subCode: 28581, type: 'T', originSemester: 8, passed: false },
    { subCode: 28599, type: 'P', originSemester: 4, passed: false }
  ],
  semesterResults: [
    {
      semester: 8, status: 'referred',
      gpaBySemester: { 1: 'ref', 2: 3.34, 3: 3.51, 4: 3.54, 5: 3.46, 6: 'ref', 8: 'ref' },
      publications: [{ publishedDate: '2026-11-12', fileName: 'RESULT_8th_2022_Regulation.pdf', subjects: [
        { subCode: 28539, type: 'T', originSemester: 1, passed: false },
        { subCode: 28517, type: 'T', originSemester: 2, passed: false },
        { subCode: 28527, type: 'T', originSemester: 2, passed: false },
        { subCode: 28557, type: 'P', originSemester: 6, passed: false },
        { subCode: 28567, type: 'T', originSemester: 6, passed: false },
        { subCode: 28577, type: 'T', originSemester: 6, passed: false },
        { subCode: 28581, type: 'T', originSemester: 8, passed: false },
        { subCode: 28599, type: 'P', originSemester: 4, passed: false }
      ] }]
    },
    {
      semester: 6, status: 'referred',
      publications: [{ publishedDate: '2026-04-13', fileName: 'RESULT_6th_2022_Regulation.pdf', subjects: [
        { subCode: 28557, type: 'P', originSemester: 6, passed: false },
        { subCode: 28567, type: 'T', originSemester: 6, passed: false },
        { subCode: 28577, type: 'T', originSemester: 6, passed: false }
      ] }]
    },
    {
      semester: 2, status: 'referred',
      publications: [{ publishedDate: '2025-03-11', fileName: 'RESULT_2nd_2022_Regulation.pdf', subjects: [
        { subCode: 28517, type: 'T', originSemester: 2, passed: false },
        { subCode: 28527, type: 'T', originSemester: 2, passed: false }
      ] }]
    },
    {
      semester: 1, status: 'referred',
      publications: [{ publishedDate: '2024-08-20', fileName: 'RESULT_1st_2022_Regulation.pdf', subjects: [
        { subCode: 28539, type: 'T', originSemester: 1, passed: false }
      ] }]
    }
  ]
};
await sandbox.__render(synthetic);
const shtml: string = rollResult.innerHTML;
const ord = (n: number) => (n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : n + 'th');
const cardOf = (htmlStr: string, n: number) => {
  const start = htmlStr.indexOf(ord(n) + ' Semester');
  if (start < 0) return '';
  const next = htmlStr.indexOf('th Semester', start + 10);
  return next < 0 ? htmlStr.slice(start) : htmlStr.slice(start, next);
};
check('synthetic: latest card holds only its own subject (28581)', cardOf(shtml, 8).includes('>28581<') && !cardOf(shtml, 8).includes('>28517<') && !cardOf(shtml, 8).includes('>28557<'));
check('synthetic: carried subjects sit in their origin cards', cardOf(shtml, 6).includes('>28557<') && cardOf(shtml, 6).includes('>28577<') && cardOf(shtml, 2).includes('>28517<'));
const orphanStart = shtml.indexOf('Referred subjects from earlier semesters');
const orphanEnd = shtml.indexOf('Previous semesters', orphanStart);
const orphanHtml = orphanStart >= 0 && orphanEnd > orphanStart ? shtml.slice(orphanStart, orphanEnd) : '';
check('synthetic: orphan group tags the origin semester', orphanHtml.includes('>28599<') && orphanHtml.includes('4th Semester'));
check('synthetic: (P) marker shows Failed in Practical, unmarked shows nothing', shtml.includes('Failed in Practical') && !shtml.includes('Theory'));
check('synthetic: gap row for the unindexed 7th semester', shtml.includes('7th Semester') && shtml.includes('Gazette not indexed yet'));
check('synthetic: no running-semester card', !shtml.includes('9th Semester') && !shtml.includes('Not yet graded'));

console.log(`\n${pass} passed, ${fail} failed${fail ? ` — ${failures.join(', ')}` : ''}`);
if (fail > 0) process.exit(1);
