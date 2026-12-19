// v1.0.63 harness — 5-year gazette backfill + GPA-history summary.
// Run: npx tsx scripts/test_v1063.ts (exit 0 = all green).
//
// Covers:
//  A. Parser section-context fix (bare-list referred vs droppedOut,
//     cgpa: entry starts, 4-digit 2010 subject codes, 2022
//     "promoted" / "declared dropped out" intros, Nov 2026 1st-sem
//     promoted bare lists -> referred).
//  B. Manifest: 109 entries, 102 engineering files with Drive IDs,
//     no duplicate Drive IDs, newest-first grouping, rescrutiny
//     after main within an exam, re_7th_2022.pdf Drive ID wired,
//     no out-of-scope (Naval/Tourism/Allied/Marine/manual/
//     DIP_UNCHANGE/Army/makeup) entries.
//  C. GPA-history summary (view-model): fixture A (843906 — ladder
//     {1: 3.13, 2: 'ref', 3: 'ref'} -> Sem 1 GPA 3.13 passed,
//     Sem 2 referred, no row for sem 3); fixture C (all-passed,
//     no ladder -> empty); never invents a GPA.
//  D. Server gpaBySemester keeps 'ref' (entryToSemesterResult via a
//     synthetic parse) — the ladder the summary reads.
//  E. Regression: Nov 2026 behaviour (843906 shape) — sem 3 card,
//     4 yet-to-pass [25921, 25922, 25931, 28531], gpa1 3.13.
import { parseGazetteText } from '../server/gazetteParser';
import { GAZETTE_MANIFEST, mergeGazetteEntries, resolveGazetteSubsetFile } from '../server/gazetteIndexer';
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

const META_2016 = {
  semester: 8,
  regulation: '2016',
  examLabel: '8th IRR',
  publishedDate: '2023-01-01',
  fileName: 'Result_8th_IRR_2016_Regulation.PDF'
};
const META_2010 = {
  semester: 8,
  regulation: '2010',
  examLabel: '8th IRR',
  publishedDate: '2023-01-01',
  fileName: 'RESULT_8th_Irr_2010_Regulation.pdf'
};
const META_2022_S1 = {
  semester: 1,
  regulation: '2022',
  examLabel: '1st',
  publishedDate: '2026-11-10',
  fileName: 'RESULT_1st_2022_Regulation.pdf'
};

// ---------------------------------------------------------------- A. Parser
console.log('A. parser section-context fix');
{
  // 2016: referred bare lists under the "three or less" intro must
  // be referred; bare lists under "four or more" must be droppedOut.
  const text = [
    '42045 - BARISHAL GOVT. POLYTECHNIC INSTITUTE, BARISHAL',
    'The following students have passed in all subjects.',
    '200001 ( 3.50 )',
    'The following students have failed in three or less subjects and are referred to the next semester.',
    '200002 { 25911(T), 25912(T) }',
    '200003 { 25911(T) }',
    'The following students have failed in four or more subjects and are declared dropped out on this semester.',
    '200004 { 25911(T), 25912(T), 25913(T), 25914(T) }',
    '200005 { 25911(T) }'
  ].join('\n');
  const r = parseGazetteText(text, META_2016, { useSectionContext: true });
  const byRoll = new Map(r.entries.map((e) => [e.roll, e]));
  check('2016 passed entry', byRoll.get('200001')?.status === 'passed');
  check('2016 bare list under referred intro -> referred', byRoll.get('200002')?.status === 'referred');
  check('2016 bare list under referred intro -> referred (2)', byRoll.get('200003')?.status === 'referred');
  check('2016 bare list under dropped-out intro -> droppedOut', byRoll.get('200004')?.status === 'droppedOut');
  check('2016 bare list under dropped-out intro -> droppedOut (2)', byRoll.get('200005')?.status === 'droppedOut');
  check('2016 bareListCount', r.bareListCount === 4, `got ${r.bareListCount}`);

  // Same text WITHOUT section context (the server path): shape-only
  // rules — all bare lists are droppedOut. The fix is opt-in, so the
  // production extractor path is unchanged.
  const rOff = parseGazetteText(text, META_2016);
  const off = new Map(rOff.entries.map((e) => [e.roll, e]));
  check('2016 section OFF: bare lists stay droppedOut', off.get('200002')?.status === 'droppedOut');
}
{
  // 2010: cgpa: entry starts are accepted (never stored) and
  // 4-digit subject codes parse; 5-digit rules still hold for 2016.
  // The cgpa: entry here has an all-numeric ladder -> passed.
  const text = [
    '42045 - BARISHAL GOVT. POLYTECHNIC INSTITUTE, BARISHAL',
    'The following students have passed in all subjects.',
    '204914 cgpa: 2.61 (gpa4: 2.61, gpa5: 2.41, gpa6: 2.38, gpa7: 2.64, gpa8: 4.00)',
    '204915 { 5941(T), 5942(T) }',
    'The following students have failed in three or less subjects and are referred to the next semester.',
    '204916 { 5941(T) }'
  ].join('\n');
  const r = parseGazetteText(text, META_2010, { useSectionContext: true });
  const byRoll = new Map(r.entries.map((e) => [e.roll, e]));
  check('2010 cgpa: passed entry parsed', byRoll.get('204914')?.status === 'passed');
  check('2010 cgpa: never stored', !JSON.stringify(byRoll.get('204914')).includes('cgpa'));
  check('2010 cgpa: ladder kept', byRoll.get('204914')?.gpas['8'] === 4);
  // Bare lists keep the raw subject tokens ('5941(T)') — the
  // indexer splits code/type from them.
  check('2010 4-digit code in referred list', byRoll.get('204916')?.referred.some((t) => t.startsWith('5941')) === true);
  check('2010 bare list with 4-digit codes -> referred', byRoll.get('204916')?.status === 'referred');
  // 2016 must NOT accept 4-digit codes: the token is dropped.
  const bad = parseGazetteText(
    '42045 - X INSTITUTE, BARISHAL\nThe following students have failed in three or less subjects and are referred to the next semester.\n204916 { 5941(T) }',
    META_2016,
    { useSectionContext: true }
  );
  check('2016 rejects 4-digit subject code', (bad.entries.find((e) => e.roll === '204916')?.referred.length ?? -1) === 0);
}
{
  // 2022: "have been promoted to the next semester" = referred;
  // "have been declared dropped out" = droppedOut; bare lists
  // under the promoted intro are referred (the Nov 2026 1st-sem
  // shape — 6,008 rolls live).
  const text = [
    '42045 - BARISHAL GOVT. POLYTECHNIC INSTITUTE, BARISHAL',
    'The following students have passed in all subjects in the 1st Semester Examination.',
    '200010 ( 3.50 )',
    'The following students have been promoted to the next semester.',
    '200017 { 25711(T), 25911(T), 25913(T), 26111(T) }',
    '200021 { 25711(T), 25911(T), 25913(T), 26111(T), 26711(T) }',
    'The following students have been declared dropped out on this semester.',
    '200030 { 25711(T), 25911(T), 25913(T), 26111(T) }'
  ].join('\n');
  const r = parseGazetteText(text, META_2022_S1, { useSectionContext: true });
  const byRoll = new Map(r.entries.map((e) => [e.roll, e]));
  check('2022 promoted bare list -> referred (200017)', byRoll.get('200017')?.status === 'referred');
  check('2022 promoted bare list -> referred (200021)', byRoll.get('200021')?.status === 'referred');
  check('2022 promoted entry keeps subjects', (byRoll.get('200021')?.referred.length ?? 0) === 5);
  check('2022 declared dropped out bare list -> droppedOut', byRoll.get('200030')?.status === 'droppedOut');
  // The `promoted` flag lives in the indexer, not the parser: any
  // non-dropped-out semester below the 8th is promoted.
  const merged = new Map();
  mergeGazetteEntries(merged as never, r.entries, META_2022_S1);
  const rec200017 = (merged as Map<string, { semesters: Array<{ semester: number; promoted: boolean }> }>).get('200017');
  const rec200030 = (merged as Map<string, { semesters: Array<{ semester: number; promoted: boolean }> }>).get('200030');
  check('2022 promoted entry is promoted (indexer)', rec200017?.semesters[0]?.promoted === true);
  check('2022 dropped-out entry is not promoted (indexer)', rec200030?.semesters[0]?.promoted === false);
}
{
  // Expelled / Withheld paren bodies (v1.0.63 fix): an Expelled_sub
  // paren entry sits in the REFERRED section, never the dropped-out
  // one (measured: 128/128 across all backfill files) — the expelled
  // subject is one failed subject among others. The reffered_sub
  // list (board spelling) is the referred subjects.
  const text = [
    '42045 - BARISHAL GOVT. POLYTECHNIC INSTITUTE, BARISHAL',
    'The following students have failed in three or less subjects and are referred to the next semester.',
    '711901 ( Expelled_sub - 28542)',
    '711929 ( Expelled_sub - 25922; reffered_sub 25913(T), 25921(T))',
    '711930 ( Withheld_sub - 26421(PF), 27011(PF); reffered_sub - 25841(T))',
    '711931 ( Withheld_sub - 26421(PF))'
  ].join('\n');
  const r = parseGazetteText(text, META_2022_S1, { useSectionContext: true });
  const byRoll = new Map(r.entries.map((e) => [e.roll, e]));
  check('Expelled_sub only -> referred (711901)', byRoll.get('711901')?.status === 'referred');
  check('Expelled_sub only -> no referred subjects', (byRoll.get('711901')?.referred.length ?? -1) === 0);
  check('Expelled_sub + reffered_sub -> referred (711929)', byRoll.get('711929')?.status === 'referred');
  check('Expelled_sub reffered_sub list kept', JSON.stringify(byRoll.get('711929')?.referred) === JSON.stringify(['25913(T)', '25921(T)']));
  check('Withheld_sub + reffered_sub -> referred (711930)', byRoll.get('711930')?.status === 'referred');
  check('Withheld_sub reffered_sub list kept', JSON.stringify(byRoll.get('711930')?.referred) === JSON.stringify(['25841(T)']));
  check('Withheld_sub only, referred section -> referred (711931)', byRoll.get('711931')?.status === 'referred');
  // Same text WITHOUT section context (the server path): Expelled /
  // continuous-fail bodies are still referred (measured distribution
  // is unanimous); a bare Withheld body with no list and no section
  // is skipped, never guessed.
  const rOff = parseGazetteText(text, META_2022_S1);
  const off = new Map(rOff.entries.map((e) => [e.roll, e]));
  check('Expelled_sub -> referred with section OFF', off.get('711901')?.status === 'referred');
  check('Withheld_sub + list -> referred with section OFF', off.get('711930')?.status === 'referred');
  check('Withheld_sub bare, no section -> skipped (fail closed)', !off.has('711931'));
  check('Withheld_sub bare, no section -> warned', rOff.warnings.some((w) => w.includes('711931')));
}
{
  // The numbered disciplinary list is DIFFERENT from a paren body:
  // "4 Expelled: (Combined Disciplinary Rule 1.2) ROLL (...)" means
  // expelled from the whole exam -> droppedOut. Live roll 313834
  // (Nov 2026 1st-sem) proves it: the live index correctly stores
  // droppedOut for him. The fix must NOT flip him to referred.
  const text = [
    '42045 - BARISHAL GOVT. POLYTECHNIC INSTITUTE, BARISHAL',
    'The following students have failed in three or less subjects and are referred to the next semester.',
    '4 Expelled: (Combined Disciplinary Rule 1.2) 313834 ( Expelled_sub - 26711; reffered_sub 25911(T), 25912(T))',
    '5 Expelled: (Combined Disciplinary Rule 1.3) 712088'
  ].join('\n');
  const r = parseGazetteText(text, META_2022_S1, { useSectionContext: true });
  const byRoll = new Map(r.entries.map((e) => [e.roll, e]));
  check('disciplinary Expelled list -> droppedOut (313834)', byRoll.get('313834')?.status === 'droppedOut');
  check('disciplinary Expelled list keeps reffered subjects', JSON.stringify(byRoll.get('313834')?.referred) === JSON.stringify(['25911(T)', '25912(T)']));
  check('bare disciplinary Expelled list -> droppedOut (712088)', byRoll.get('712088')?.status === 'droppedOut');
}
{
  // A disciplinary Expelled entry whose paren body spans several
  // lines ("( Expelled_sub - 67064;\nreffered_sub ... )") must still
  // parse as droppedOut with its reffered_sub list — the line is
  // never split, and the pending join completes it.
  const text = [
    '42045 - BARISHAL GOVT. POLYTECHNIC INSTITUTE, BARISHAL',
    'The following students have failed in three or less subjects and are referred to the next semester.',
    '4 Expelled: (Combined Disciplinary Rule 1.2) 414269 ( Expelled_sub - 67064;',
    'reffered_sub 25911(T), 25912(T))',
    '200001 { 25911(T), 25912(T) }'
  ].join('\n');
  const r = parseGazetteText(text, META_2016, { useSectionContext: true });
  const byRoll = new Map(r.entries.map((e) => [e.roll, e]));
  check('multi-line Expelled list -> droppedOut (414269)', byRoll.get('414269')?.status === 'droppedOut');
  check('multi-line Expelled list keeps reffered subjects', JSON.stringify(byRoll.get('414269')?.referred) === JSON.stringify(['25911(T)', '25912(T)']));
  check('entry after a multi-line Expelled still parses', byRoll.get('200001')?.status === 'referred');
}
{
  // Brace-form special bodies (v1.0.63 fix, round 2): the board prints
  // the same Expelled/Withheld/continuous-fail shape in braces —
  // "419014 { expelled_sub- 66454; reffered_sub- 65851(T), 66454(T) }"
  // and "956262 { continuousfail_sub- 66781 (P) }" (5th-sem 2016 and
  // 8th-result 2016 files). Before the fix the brace opener never
  // reached the special-body branch: 419014 was dropped outright
  // (residue check) and 956262 was misread as droppedOut. The shape
  // decides, not the bracket — both are referred, in both parse paths.
  const text = [
    '27114 - BHERAMARA POLYTECHNIC AND ENGINEERING INSTITUTE, KUSHTIA',
    'The following students have failed in three or less subjects and are referred to the next semester.',
    '419014 { expelled_sub- 66454;',
    'reffered_sub- 65851(T), 66454(T) }',
    '956262 { continuousfail_sub- 66781 (P)',
    '}'
  ].join('\n');
  const r = parseGazetteText(text, META_2016, { useSectionContext: true });
  const byRoll = new Map(r.entries.map((e) => [e.roll, e]));
  check('brace Expelled_sub -> referred (419014)', byRoll.get('419014')?.status === 'referred');
  check('brace Expelled_sub keeps reffered list', JSON.stringify(byRoll.get('419014')?.referred) === JSON.stringify(['65851(T)', '66454(T)']));
  check('brace continuousfail_sub -> referred (956262)', byRoll.get('956262')?.status === 'referred');
  check('brace continuousfail_sub keeps subject', JSON.stringify(byRoll.get('956262')?.referred) === JSON.stringify(['66781(P)']));
  const rOff = parseGazetteText(text, META_2016);
  const off = new Map(rOff.entries.map((e) => [e.roll, e]));
  check('brace Expelled_sub -> referred with section OFF', off.get('419014')?.status === 'referred');
  check('brace continuousfail_sub -> referred with section OFF', off.get('956262')?.status === 'referred');
}
{
  // Brace-form disciplinary Expelled list (v1.0.63 fix, round 2):
  // "4 Expelled: (Combined Disciplinary Rule 1.2) 418667
  // { expelled_sub- 66454; reffered_sub- ... }" — the roll is on the
  // disciplinary list, so droppedOut (not referred), with the
  // reffered_sub list kept. Before the fix the line matched no
  // expelled pattern (the regex only accepted a paren body) and the
  // entry was silently lost.
  const text = [
    '42045 - BARISHAL GOVT. POLYTECHNIC INSTITUTE, BARISHAL',
    'The following students have failed in four or more subjects and are dropped out.',
    '4 Expelled: (Combined Disciplinary Rule 1.2) 418667 { expelled_sub- 66454;',
    'reffered_sub- 66441(T), 66445(T),',
    '66454(T), 66455(T), 66456(T) }',
    '200001 { 25911(T), 25912(T) }'
  ].join('\n');
  const r = parseGazetteText(text, META_2016, { useSectionContext: true });
  const byRoll = new Map(r.entries.map((e) => [e.roll, e]));
  check('brace disciplinary Expelled -> droppedOut (418667)', byRoll.get('418667')?.status === 'droppedOut');
  check('brace disciplinary Expelled keeps reffered list', JSON.stringify(byRoll.get('418667')?.referred) === JSON.stringify(['66441(T)', '66445(T)', '66454(T)', '66455(T)', '66456(T)']));
  check('entry after a brace Expelled still parses', byRoll.get('200001')?.status === 'droppedOut');
}
{
  // "practical continous assesment" intro (v1.0.63 fix, round 2): the
  // board writes "failed in one or more subjects in the practical
  // continous assesment part" — the old pattern required "in the
  // continous assesment" with no word between, so it never matched
  // and the section stayed 'passed' from the previous intro. A
  // Withheld-only entry under it must be 'referred' (continuous
  // section), not 'passed'.
  const text = [
    '27114 - BHERAMARA POLYTECHNIC AND ENGINEERING INSTITUTE, KUSHTIA',
    '1 It is to be notified all concerned that roll numbers who have passed in all subjects in the 4th, 5th, 6th, 7th and 8th Semester (2016 Regulation) Examination are listed below.',
    '956209 (3.90)',
    '3 It is to be notified all concerned that roll numbers who have failed in one or more subjects in the practical continous assesment part of the 8th (2016 Regulation) Semester Examination are listed below. The subjects in which the student has failed and the subjects in which he/she got Refered are listed beside the respective roll numbers.',
    '956262 ( Withheld_sub - 66781(P))'
  ].join('\n');
  const r = parseGazetteText(text, META_2016, { useSectionContext: true });
  const byRoll = new Map(r.entries.map((e) => [e.roll, e]));
  check('practical continuous intro: passed entry stays passed', byRoll.get('956209')?.status === 'passed');
  check('practical continuous intro: Withheld-only -> referred', byRoll.get('956262')?.status === 'referred');
}
{
  // "Declared to be withheld" intro (v1.0.63 fix, round 2): a
  // separate section AFTER the passed intro in the same institute
  // block (24 files). Its entries are Withheld_sub bodies. The status
  // comes from their SHAPE, never the section: a Withheld entry with
  // a reffered list is 'referred'; one with no list is skipped
  // (fail-closed) — it is neither passed nor referred. Before the
  // fix the intro was not recognised, the section stayed 'passed'
  // from the previous intro, and a Withheld-no-list entry was called
  // 'passed' while the verifier (which also missed the intro)
  // expected 'passed' for the listed ones — the mismatch hid the
  // real shape. Live pattern: 875448 / 865652.
  const text = [
    '50117 - DHAKA POLYTECHNIC INSTITUTE, DHAKA',
    '1 It is to be notified all concerned that roll numbers who have passed in all subjects in the 4th, 5th and 6th Semester (2010 Regulation) Examination are listed below.',
    '403115 (2.75)',
    '7 The following students are declared to be withheld.',
    '875448 { withheld_sub- 5840(TC), 5852(TC); reffered_sub- 5840(T), 5852(T), 6354(T) }',
    '875449 ( Withheld_sub - 5840(TC))'
  ].join('\n');
  const META_2010_S6 = { semester: 6, regulation: '2010', examLabel: '6th', publishedDate: '2023-05-15', fileName: 'result_6th_2010_Regulation.pdf' };
  const r = parseGazetteText(text, META_2010_S6, { useSectionContext: true });
  const byRoll = new Map(r.entries.map((e) => [e.roll, e]));
  check('withheld intro: passed entry before it stays passed', byRoll.get('403115')?.status === 'passed');
  check('withheld intro: Withheld + list -> referred (875448)', byRoll.get('875448')?.status === 'referred');
  check('withheld intro: Withheld list kept', JSON.stringify(byRoll.get('875448')?.referred) === JSON.stringify(['5840(T)', '5852(T)', '6354(T)']));
  check('withheld intro: Withheld-no-list -> skipped, not passed (875449)', !byRoll.has('875449'));
  check('withheld intro: Withheld-no-list -> warned', r.warnings.some((w) => w.includes('875449')));
  // Server path (section OFF): the shape still decides — the listed
  // entry is referred, the list-less one is skipped.
  const rOff = parseGazetteText(text, META_2010_S6);
  const off = new Map(rOff.entries.map((e) => [e.roll, e]));
  check('withheld: listed entry referred with section OFF', off.get('875448')?.status === 'referred');
  check('withheld: list-less entry skipped with section OFF', !off.has('875449'));
}
{
  // Empty paren body: "315226 ()" — a passed entry with no GPA
  // printed (multi-semester pass lists). Measured: 11/11 under the
  // passed intro across all backfill files, never referred or
  // dropped-out. The shape itself means passed, in both paths.
  {
    const text = [
      '42045 - BARISHAL GOVT. POLYTECHNIC INSTITUTE, BARISHAL',
      'The following students have passed in all subjects in the 4th, 5th, 6th, 7th and 8th Semester (2016 Regulation) Examination.',
      '315226 ()',
      '315227 ( 3.50 )'
    ].join('\n');
    const r = parseGazetteText(text, META_2016, { useSectionContext: true });
    const byRoll = new Map(r.entries.map((e) => [e.roll, e]));
    check('empty paren body -> passed (315226)', byRoll.get('315226')?.status === 'passed');
    check('empty paren body -> no GPA invented', Object.keys(byRoll.get('315226')?.gpas ?? {}).length === 0);
    const rOff = parseGazetteText(text, META_2016);
    check('empty paren body -> passed with section OFF', rOff.entries.find((e) => e.roll === '315226')?.status === 'passed');
  }
  // Section resets on each institute header — a bare list after a
  // new institute with no intro yet must NOT inherit the previous
  // institute's referred section.
  const text = [
    '42045 - FIRST INSTITUTE, BARISHAL',
    'The following students have failed in three or less subjects and are referred to the next semester.',
    '200040 { 25911(T) }',
    '42046 - SECOND INSTITUTE, BARISHAL',
    '200041 { 25911(T) }'
  ].join('\n');
  const r = parseGazetteText(text, META_2016, { useSectionContext: true });
  const byRoll = new Map(r.entries.map((e) => [e.roll, e]));
  check('section resets at institute header', byRoll.get('200041')?.status === 'droppedOut');
  check('section reset warns', r.warnings.some((w) => w.includes('200041')));
}

// ---------------------------------------------------------------- B. Manifest
console.log('B. manifest (91 engineering backfill entries)');
{
  check('manifest has 110 entries', GAZETTE_MANIFEST.length === 110, `got ${GAZETTE_MANIFEST.length}`);
  const engWithId = GAZETTE_MANIFEST.filter((f) => f.curriculum === 'diploma_in_engineering' && f.driveFileId);
  check('102 engineering files have Drive IDs', engWithId.length === 102, `got ${engWithId.length}`);
  const ids = GAZETTE_MANIFEST.filter((f) => f.driveFileId).map((f) => f.driveFileId as string);
  check('no duplicate Drive IDs', new Set(ids).size === ids.length);
  // Chunk resolution: fileNames REPEAT across exams (4x
  // RESULT_5th_2022_Regulation.pdf), so a chunk must resolve by Drive
  // ID. By ID, the Jul-Aug 2025 5th-sem file resolves to its own
  // exam (published 2025-10-26); by bare fileName it resolves to the
  // NEWEST entry with that name (Nov 2026) — the documented fallback.
  const old5th = resolveGazetteSubsetFile('1oBk9-9Ea6xEb1BmbUKAsobxaB4GlzC12');
  check('chunk resolves an old exam file by Drive ID',
    old5th?.publishedDate === '2025-10-26' && old5th?.examLabel.includes('Jul-Aug 2025') === true,
    `got ${old5th?.publishedDate} ${old5th?.examLabel}`);
  const newest5th = resolveGazetteSubsetFile('RESULT_5th_2022_Regulation.pdf');
  check('chunk resolves a bare fileName to the newest entry',
    newest5th?.publishedDate === '2026-11-10', `got ${newest5th?.publishedDate}`);
  check('chunk resolver returns undefined for an unknown ID', resolveGazetteSubsetFile('no-such-id') === undefined);
  const re7 = GAZETTE_MANIFEST.find((f) => f.fileName === 're_7th_2022.pdf');
  check(
    're_7th_2022.pdf Drive ID wired',
    re7?.driveFileId === '1T2eSZ69QVVog4d0AoTlSb3Gwm3te44FE',
    `got ${re7?.driveFileId}`
  );
  // The 7 PRE-EXISTING non-engineering files (Allied / Marine
  // Trade / Tourism / manual) stay skipped. The 8th non-engineering
  // file is the 2026-12-15 Allied rescrutiny, the only one that
  // opts in with indexNonDiploma (curriculum-tagged, merge-guarded).
  const KNOWN_NON_ENG = [
    'RESULT_1st_Allied.pdf', 'RESULT_2nd_Allied.pdf', 'RESULT_2nd_Marine_Trade.pdf',
    'RESULT_3rd_Marine_Trade.pdf', 'RESULT_4th_Marine_Trade.pdf', 'RESULT_7th_Tourism.pdf',
    'Manual Result-2026.pdf'
  ];
  const nonEng = GAZETTE_MANIFEST.filter((f) => f.curriculum !== 'diploma_in_engineering').map((f) => f.fileName).sort();
  check('non-engineering files are the 7 pre-existing ones plus the 2026-12-15 allied rescrutiny',
    JSON.stringify(nonEng) === JSON.stringify([...KNOWN_NON_ENG, 're_RESULT_2nd_2016_Allied_Rescrutiny_2026-12-15.pdf'].sort()),
    nonEng.join(', '));
  const optIns = GAZETTE_MANIFEST.filter((f) => f.indexNonDiploma);
  check('only the 2026-12-15 allied rescrutiny opts into indexing',
    optIns.length === 1 && optIns[0].fileName === 're_RESULT_2nd_2016_Allied_Rescrutiny_2026-12-15.pdf',
    optIns.map((f) => f.fileName).join(', '));
  const outOfScope = GAZETTE_MANIFEST.filter((f) =>
    f.curriculum === 'diploma_in_engineering' &&
    /naval|tourism|allied|marine|manual|cgpa|unchanged|army|makeup/i.test(f.fileName)
  );
  check('no out-of-scope v1 files among engineering entries', outOfScope.length === 0, outOfScope.map((f) => f.fileName).join(', '));
  // Ordering is by EXAM GROUP, not by raw date: a rescrutiny file
  // is dated LATER than its main exam, so raw dates rise inside a
  // group. The invariants are: (1) base-exam groups appear
  // newest-first (by their main-exam date); (2) within a group,
  // main files precede rescrutiny files.
  const baseLabel = (label: string): string => label.replace(/ Rescrutiny & Correction$/, '');
  const isRescrutiny = (f: (typeof GAZETTE_MANIFEST)[number]): boolean =>
    f.examLabel.endsWith(' Rescrutiny & Correction');
  const groupOrder: string[] = [];
  const groupMainDate = new Map<string, string>();
  for (const f of GAZETTE_MANIFEST) {
    const base = baseLabel(f.examLabel);
    if (!groupOrder.includes(base)) groupOrder.push(base);
    if (!isRescrutiny(f) && !groupMainDate.has(base)) groupMainDate.set(base, f.publishedDate);
  }
  let groupsOrdered = true;
  let prevDate = '';
  for (const base of groupOrder) {
    const d = groupMainDate.get(base);
    if (!d) continue;
    if (prevDate && d > prevDate) {
      groupsOrdered = false;
      break;
    }
    prevDate = d;
  }
  check('exam groups newest-first', groupsOrdered, `groups: ${groupOrder.length}`);
  let rescAfterMain = true;
  const seenMain = new Set<string>();
  for (const f of GAZETTE_MANIFEST) {
    const base = baseLabel(f.examLabel);
    if (isRescrutiny(f)) {
      if (!seenMain.has(base)) rescAfterMain = false;
    } else {
      seenMain.add(base);
    }
  }
  check('rescrutiny after main within an exam', rescAfterMain);
}

// ---------------------------------------------------------------- C. GPA history
console.log('C. GPA-history summary (view-model)');
{
  // Fixture A: 843906 — only sem 3 has a card; the ladder says
  // sem 1 GPA 3.13, sem 2 ref, sem 3 ref.
  const fixtureA = {
    roll: '843906',
    regulation: 2022,
    curriculumId: 'diploma_in_engineering',
    institute: { code: 42045, district: 'Barishal', name: 'Barishal Govt. Polytechnic Institute' },
    currentFailedSubjects: [
      { subCode: 25921, subName: 'Mathematics-II', type: 'T', originSemester: 2, passed: false },
      { subCode: 25922, subName: 'Physics-II', type: 'T', originSemester: 3, passed: false },
      { subCode: 25931, subName: 'Mathematics-III', type: 'T', originSemester: 3, passed: false },
      { subCode: 28531, subName: 'App Dev Using Python', type: 'T,P', originSemester: 3, passed: false }
    ],
    semesterResults: [
      {
        semester: 3,
        status: 'referred',
        gpa: undefined,
        promoted: true,
        gpaBySemester: { 1: 3.13, 2: 'ref', 3: 'ref' },
        publications: [
          {
            publishedDate: '2026-11-10',
            fileName: 'RESULT_3rd_2022_Regulation.pdf',
            subjects: [
              { subCode: 25811, subName: 'Social Science', type: 'T', originSemester: 3, passed: true },
              { subCode: 25922, subName: 'Physics-II', type: 'T', originSemester: 3, passed: false },
              { subCode: 25931, subName: 'Mathematics-III', type: 'T', originSemester: 3, passed: false },
              { subCode: 28531, subName: 'App Dev Using Python', type: 'T,P', originSemester: 3, passed: false },
              { subCode: 28532, subName: 'Web Design', type: 'T,P', originSemester: 3, passed: true },
              { subCode: 28533, subName: 'Database', type: 'T,P', originSemester: 3, passed: true },
              { subCode: 26831, subName: 'Digital Electronics-I', type: 'T,P', originSemester: 3, passed: true }
            ]
          }
        ]
      }
    ],
    latestResults: undefined
  };
  const viewA = buildGazetteResultView(fixtureA as never);
  check('fixture A: sem 1 row is GPA 3.13 passed',
    viewA.gpaHistory.some((r) => r.semester === 1 && r.gpa === 3.13 && r.status === 'passed'));
  check('fixture A: sem 2 row is referred',
    viewA.gpaHistory.some((r) => r.semester === 2 && r.status === 'referred' && r.gpa === undefined));
  check('fixture A: no row for sem 3 (has a card)', !viewA.gpaHistory.some((r) => r.semester === 3));
  check('fixture A: exactly 2 history rows', viewA.gpaHistory.length === 2, `got ${viewA.gpaHistory.length}`);
  check('fixture A: 4 yet-to-pass', viewA.yetToPass.length === 4, `got ${viewA.yetToPass.length}`);
  check('fixture A: yet-to-pass codes',
    viewA.yetToPass.map((s) => s.code).sort().join(',') === '25921,25922,25931,28531');
  check('fixture A: sem 3 card exists', viewA.semesters.some((s) => s.semester === 3 && s.published));

  // Fixture C: all-passed, no ladder at all -> empty history, and
  // no GPA is ever invented.
  const fixtureC = {
    roll: '100001',
    regulation: 2022,
    curriculumId: 'diploma_in_engineering',
    institute: { code: 42045, district: 'Barishal', name: 'Barishal Govt. Polytechnic Institute' },
    currentFailedSubjects: [],
    semesterResults: [
      {
        semester: 1,
        status: 'passed',
        gpa: 3.5,
        promoted: true,
        publications: [{ publishedDate: '2026-11-10', fileName: 'RESULT_1st_2022_Regulation.pdf', subjects: [] }]
      }
    ],
    latestResults: undefined
  };
  const viewC = buildGazetteResultView(fixtureC as never);
  check('fixture C: no ladder -> empty history', viewC.gpaHistory.length === 0);
}

// ---------------------------------------------------------------- D. Server ladder
console.log('D. server gpaBySemester keeps ref');
{
  // A synthetic parse whose entry carries a ladder with a 'ref'
  // must keep it (the summary reads it). entryToSemesterResult is
  // exercised through the public parse -> merge path is not needed
  // here: the parse itself must carry the gpas, including 'ref'.
  // Real referred shape: the ladder sits INSIDE the brace, before
  // `ref_sub:` — `843906 { gpa3: ref, gpa2: ref, gpa1: 3.13,
  // ref_sub: 25921(T), ... }`.
  const text = [
    '42045 - BARISHAL GOVT. POLYTECHNIC INSTITUTE, BARISHAL',
    'The following students have failed in three or less subjects and are referred to the next semester.',
    '843906 { gpa3: ref, gpa2: ref, gpa1: 3.13, ref_sub: 25921(T), 25922(T), 25931(T), 28531(T) }'
  ].join('\n');
  const r = parseGazetteText(text, { semester: 3, regulation: '2022', examLabel: '3rd', publishedDate: '2026-11-10', fileName: 'RESULT_3rd_2022_Regulation.pdf' }, { useSectionContext: true });
  const e = r.entries.find((x) => x.roll === '843906');
  check('843906 parsed as referred', e?.status === 'referred');
  check('843906 ladder gpa1 3.13', e?.gpas['1'] === 3.13, `got ${JSON.stringify(e?.gpas)}`);
  check('843906 ladder gpa2 ref', e?.gpas['2'] === 'ref');
  check('843906 ladder gpa3 ref', e?.gpas['3'] === 'ref');
  check('843906 referred subjects', (e?.referred.length ?? 0) === 4);
}

// ---------------------------------------------------------------- E. Regression
console.log('E. Nov 2026 regression (843906 shape)');
{
  // The live shape must be unchanged: sem 3 referred + promoted,
  // gpa1 3.13, 4 failed subjects. This is the harness copy of the
  // live endpoint shape; the live check runs after the deploy.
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
  check('843906 view: sem 3 card', view.semesters.some((s) => s.semester === 3));
  check('843906 view: gpaHistory has sem 1 + sem 2', view.gpaHistory.length === 2);
}

console.log(`\n${checks - failures}/${checks} checks passed${failures > 0 ? ` — ${failures} FAILURES` : ''}`);
process.exit(failures > 0 ? 1 : 0);
