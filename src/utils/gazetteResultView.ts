// v1.0.81 — Result Zone format view-model for the gazette result page.
//
// Pure functions over the validated GET /api/results/gazette payload plus
// the app's own 2022-regulation curriculum catalog. NOTHING is invented:
//
// - A semester card exists only for a semester the gazette actually
//   published for this roll. Semesters below the latest one with no
//   gazette record get NO card: the student sat them (gpaBySemester
//   proves it) but their subject detail is not in the indexed exam, so
//   showing them as "not yet graded" would be false. They DO get a
//   one-line GPA-history row each (GPA + Passed, or Referred) —
//   only what the ladder actually says, never an invented GPA.
//   Semesters with no card AND no ladder entry get an honest
//   "Gazette not indexed yet" gap row — never silently skipped.
// - A full subject list is shown only when the student's technology is
//   known (the logged-in student's own profile, or inferred from
//   single-technology codes) AND the regulation is 2022 (the uploaded
//   catalog is 2022-only). Otherwise the card shows only the gazette
//   publication's own subjects, exactly as before.
// - Every subject lives under ITS OWN semester. A failed subject's
//   status is the CURRENT truth: it is failed in a card only when it
//   is still in the latest still-failed list with that card's semester
//   as its origin. Carried subjects are never piled into the latest
//   card — they sit in their origin semester's card, or in the
//   "Still referred" group (with their origin semester tagged) when
//   that semester has no card. A subject failed in an old gazette but
//   cleared since shows as passed: the ladder proves the semester
//   is passed, so the old referred mark is history, not the present.
// - The failed component (Theory / Practical) is shown ONLY when the
//   gazette itself marked it: a "(P)" token means failed in
//   practical, "(T,P)" means failed in both. An unmarked subject
//   shows NO component claim — the parser's old default 'T' is NOT
//   evidence of a theory failure, and a subject's curriculum type
//   (it has theory + practical hours) is NOT evidence either.
// - NO card is built for the semester after the latest published one
//   (the semester the student is sitting now). A running semester's
//   subjects are not results and must not be shown as "yet to pass".
// - No marks anywhere: gazettes publish none. CGPA appears only
//   when the server sends a board-published one (manual CGPA
//   publications) — it is passed through untouched, never computed
//   from semester GPAs and never shown as a semester GPA.
import {
  getBtebSemesterSubjects,
  getBtebSubjectSemester,
  inferBtebTechnology,
  resolveBtebSubjectCode
} from '../data/directoryData';

export type GazetteViewSubjectStatus = 'failed' | 'passed' | 'not_graded';

export type GazetteViewSubject = {
  code: string;
  name: string;
  type: string;
  originSemester: number;
  status: GazetteViewSubjectStatus;
  /**
   * Failed component, from the gazette's own marker only. 'practical'
   * = the gazette marked (P); 'both' = it marked (T,P). Null when the
   * gazette did not mark a component — never guessed from the
   * subject's curriculum type and never defaulted to theory.
   */
  failedComponent: 'practical' | 'both' | null;
};

export type GazetteViewSemester = {
  semester: number;
  published: boolean;
  status: string;
  gpa?: number;
  promoted?: boolean;
  publishedDate?: string;
  fileName?: string;
  subjects: GazetteViewSubject[];
};

/**
 * One row of the compact "Previous semesters" summary: a semester the
 * gazette proves the student sat (its GPA ladder names it) but for
 * which no full card exists, because its own gazette is not indexed
 * yet. `gpa` present + 'passed' = passed with that GPA; 'referred'
 * = the ladder says 'ref' for that semester. A semester absent from
 * every ladder is never shown — no GPA is ever invented.
 */
export type GazetteGpaHistoryRow = {
  semester: number;
  gpa?: number;
  status: 'passed' | 'referred';
};

export type GazetteResultView = {
  technologyName: string | null;
  fullListsAvailable: boolean;
  yetToPass: GazetteViewSubject[];
  semesters: GazetteViewSemester[];
  gpaHistory: GazetteGpaHistoryRow[];
  /**
   * Board-published CGPA from a manual CGPA publication, passed
   * through untouched. Never computed here; absent unless the
   * server sent one.
   */
  cgpa?: { value: number; publishedDate?: string; fileName?: string };
  /**
   * Still-failed subjects whose origin semester has no card (its
   * gazette is not indexed). Each carries its origin semester so the
   * UI can tag it — these subjects are never hidden inside the
   * latest card.
   */
  stillReferredOrphans: GazetteViewSubject[];
  /**
   * Semesters at or below the latest published one with no card and
   * no ladder entry — the gazette is not indexed yet. Never includes
   * the running semester above the latest published one.
   */
  gaps: number[];
};

// Minimal structural input — the screen's GazetteResult satisfies this.
export type GazetteResultViewInput = {
  roll: number | string;
  regulation: number | string;
  /** 'diploma_in_engineering' | 'allied' | ...; absent = diploma. */
  curriculumId?: string;
  /** Board-published CGPA (manual CGPA publications only). */
  cgpa?: { value: number; publishedDate?: string; fileName?: string };
  currentFailedSubjects: Array<{
    subCode: number | string;
    subName?: string;
    type: string;
    originSemester?: number;
    passed: boolean;
  }>;
  semesterResults: Array<{
    semester: number;
    status: string;
    gpa?: number;
    promoted?: boolean;
    /** GPA ladder as printed (semester -> GPA or 'ref'). */
    gpaBySemester?: { [semester: number]: number | 'ref' };
    publications: Array<{
      publishedDate?: string;
      date?: string;
      fileName?: string;
      gpa?: number;
      promotionType?: string;
      subjects: Array<{
        subCode: number | string;
        subName?: string;
        type: string;
        originSemester?: number;
        passed: boolean;
      }>;
    }>;
  }>;
};

function viewSubjectName(sub: { subCode: number | string; subName?: string }): string {
  const serverName = typeof sub.subName === 'string' ? sub.subName.trim() : '';
  if (serverName) return serverName;
  return resolveBtebSubjectCode(String(sub.subCode)).name ?? '';
}

/**
 * Failed component from a gazette marker only. The parser stores the
 * token's parenthetical when present ('P', 'T,P'); an unmarked token
 * arrives as 'T' (the parser's default), which proves nothing about
 * which component was failed — so it maps to null, never 'theory'.
 */
function failedComponentFromMarker(type: string | undefined): 'practical' | 'both' | null {
  const t = (type || '').replace(/\s+/g, '');
  if (t === 'P') return 'practical';
  if (t === 'T,P') return 'both';
  return null;
}

export function buildGazetteResultView(
  result: GazetteResultViewInput,
  technologyOverride?: string | null
): GazetteResultView {
  const regulation = result.regulation;
  // The still-failed list may be absent on very old saved payloads;
  // when it is, fall back to each publication's own referred set
  // (historical state) instead of marking everything passed.
  const stillList = Array.isArray(result.currentFailedSubjects) ? result.currentFailedSubjects : null;
  const allCodes: string[] = [];
  for (const f of stillList ?? []) allCodes.push(String(f.subCode));
  for (const sem of result.semesterResults) {
    for (const pub of sem.publications) {
      for (const sub of pub.subjects) allCodes.push(String(sub.subCode));
    }
  }

  // The student's own technology (from their profile) wins over
  // guessing from codes — common subjects (Mathematics, English)
  // appear in many technologies, so code inference alone often
  // returns null and the full lists collapse. The override is used
  // only when it names a real dataset for this regulation.
  // Non-diploma curricula (e.g. Allied) never get technology
  // inference or catalog lists: the catalog is the 2022 Diploma in
  // Engineering curriculum, and borrowing its semester mapping for
  // another curriculum would misplace subjects.
  const isDiplomaCurriculum =
    result.curriculumId === undefined || result.curriculumId === 'diploma_in_engineering';
  let technologyName: string | null = null;
  if (isDiplomaCurriculum && technologyOverride) {
    let valid = false;
    for (let s = 1; s <= 8; s++) {
      if (getBtebSemesterSubjects(technologyOverride, regulation, s)) {
        valid = true;
        break;
      }
    }
    if (valid) technologyName = technologyOverride;
  }
  if (!technologyName && isDiplomaCurriculum) technologyName = inferBtebTechnology(allCodes);
  const fullListsAvailable = technologyName !== null && String(regulation) === '2022';

  // The still-failed list (from the latest publication): code ->
  // { origin semester, gazette marker }. This is the CURRENT truth
  // about what the student has yet to pass. Null when the payload
  // predates the field — then each publication's own list is used.
  const stillFailed = new Map<string, { origin: number; marker: string }>();
  for (const f of stillList ?? []) {
    const code = String(f.subCode);
    if (stillFailed.has(code)) continue;
    // The catalog's semester mapping is the 2022 Diploma curriculum;
    // it is an origin source only when full lists are in play. For
    // other regulations/curricula the server's earliest-gazette
    // origin is the honest one (a 2022 catalog semester for a 2016
    // Allied subject would misplace it).
    const origin =
      (fullListsAvailable && technologyName ? getBtebSubjectSemester(technologyName, regulation, code) : null) ??
      (typeof f.originSemester === 'number' ? f.originSemester : null) ??
      0;
    stillFailed.set(code, { origin, marker: f.type || '' });
  }
  // Origin of a code: the catalog's curriculum semester first (the
  // true home of the subject — 2022 diploma only, see above), then
  // the server's earliest-gazette origin, then the semester whose
  // publication lists it.
  const originOf = (code: string, fallbackSemester: number, serverOrigin?: number): number => {
    const fromCatalog =
      fullListsAvailable && technologyName
        ? getBtebSubjectSemester(technologyName, regulation, code)
        : null;
    if (fromCatalog !== null) return fromCatalog;
    if (typeof serverOrigin === 'number' && serverOrigin >= 1 && serverOrigin <= 8) return serverOrigin;
    const fromStill = stillFailed.get(code);
    if (fromStill && fromStill.origin >= 1 && fromStill.origin <= 8) return fromStill.origin;
    return fallbackSemester;
  };

  const yetToPass: GazetteViewSubject[] = []; // filled after the cards below
  const semesters: GazetteViewSemester[] = [];
  const sorted = [...result.semesterResults].sort((a, b) => b.semester - a.semester);
  for (const sem of sorted) {
    const latest = sem.publications[0];
    // This publication's own referred set (historical state), used
    // only when the payload has no still-failed list at all.
    const pubReferred = new Set<string>();
    if (latest) {
      for (const sub of latest.subjects) {
        if (!sub.passed) pubReferred.add(String(sub.subCode));
      }
    }
    // Failed in this card: current truth when the still-failed list
    // exists (failed now, and this is the subject's semester), else
    // the publication's own referred set.
    const failedInCard = (code: string): { failed: boolean; marker: string } => {
      if (stillList !== null) {
        const info = stillFailed.get(code);
        if (info && info.origin === sem.semester) return { failed: true, marker: info.marker };
        return { failed: false, marker: '' };
      }
      if (pubReferred.has(code)) {
        const sub = latest?.subjects.find((s) => String(s.subCode) === code);
        return { failed: true, marker: sub?.type || '' };
      }
      return { failed: false, marker: '' };
    };
    const catalog =
      fullListsAvailable && technologyName
        ? getBtebSemesterSubjects(technologyName, regulation, sem.semester)
        : null;
    const rows: GazetteViewSubject[] = [];
    const seen = new Set<string>();
    if (catalog) {
      // Every catalog row is kept — even when two subjects share one
      // code (8th semester lists 28581 twice: "Industrial Attachment"
      // and "Project Presentation"). The seen set only stops a
      // publication subject from duplicating a catalog row below.
      for (const c of catalog) {
        seen.add(c.code);
        const check = failedInCard(c.code);
        rows.push({
          code: c.code,
          name: c.name,
          type: c.type,
          originSemester: sem.semester,
          status: check.failed ? 'failed' : 'passed',
          failedComponent: check.failed ? failedComponentFromMarker(check.marker) : null
        });
      }
    }
    // Publication subjects of THIS semester that are not in the
    // catalog list (catalog gap, or no catalog at all). In
    // current-truth mode only those whose origin is this semester
    // belong to this card — a carried subject from an earlier
    // semester never lands here; it lives in its origin semester's
    // card, or in the orphan group. In historical-fallback mode
    // (no still-failed list) the old behaviour stays: the
    // publication's own subjects stay in its card, with their true
    // origin kept on the row so the UI can tag it.
    if (latest) {
      for (const sub of latest.subjects) {
        const code = String(sub.subCode);
        if (seen.has(code)) continue;
        const origin = originOf(code, sem.semester, sub.originSemester);
        if (origin !== sem.semester && stillList !== null) continue;
        seen.add(code);
        const check = failedInCard(code);
        // In current-truth mode a publication subject that is not
        // still failed was cleared since — it shows as passed.
        // In historical-fallback mode the publication's own flag rules.
        const isFailed = stillList !== null ? check.failed : !sub.passed;
        rows.push({
          code,
          name: viewSubjectName(sub),
          type: sub.type || 'T',
          originSemester: origin,
          status: isFailed ? 'failed' : 'passed',
          failedComponent: isFailed
            ? failedComponentFromMarker(stillList !== null ? check.marker : sub.type)
            : null
        });
      }
    }
    // Still-failed subjects of this semester that no publication of
    // this semester named (e.g. failed in a later re-exam of this
    // semester's subjects) — they belong to this card, not the latest.
    if (stillList !== null) {
      for (const [code, info] of stillFailed) {
        if (info.origin !== sem.semester) continue;
        if (seen.has(code)) continue;
        seen.add(code);
        rows.push({
          code,
          name: viewSubjectName({ subCode: code }),
          type: 'T',
          originSemester: sem.semester,
          status: 'failed',
          failedComponent: failedComponentFromMarker(info.marker)
        });
      }
    }
    const gpa =
      typeof sem.gpa === 'number'
        ? sem.gpa
        : latest && typeof latest.gpa === 'number'
          ? latest.gpa
          : undefined;
    semesters.push({
      semester: sem.semester,
      published: true,
      status: sem.status,
      gpa,
      promoted: latest?.promotionType === 'promoted' || sem.promoted === true,
      publishedDate: latest?.publishedDate ?? latest?.date,
      fileName: latest?.fileName,
      subjects: rows
    });
  }

  // NO card for the semester after the latest published one: the
  // student is sitting it now, its subjects are not results, and
  // listing them reads as "everything yet to pass". (Removed in
  // v1.0.81 — the old "Not yet graded" card is gone by design.)

  // Still-failed subjects whose origin semester has no card: they
  // are shown in their own group with the origin tagged, never
  // hidden inside the latest card.
  const cardSemesters = new Set(result.semesterResults.map((s) => s.semester));
  const stillReferredOrphans: GazetteViewSubject[] = [];
  for (const [code, info] of stillFailed) {
    if (cardSemesters.has(info.origin)) continue;
    stillReferredOrphans.push({
      code,
      name: viewSubjectName({ subCode: code }),
      type: 'T',
      originSemester: info.origin,
      status: 'failed',
      failedComponent: failedComponentFromMarker(info.marker)
    });
  }
  stillReferredOrphans.sort((a, b) => a.originSemester - b.originSemester || a.code.localeCompare(b.code));

  // Compact GPA history for semesters with NO card. The gazette's GPA
  // ladder (carried on every semester entry) names earlier semesters
  // even when their own gazettes are not indexed yet — e.g. roll
  // 843906's only card is sem 3, but its ladder says gpa1 3.13 and
  // gpa2 ref. Those two semesters get a one-line summary each, never
  // a full card and never "not yet graded" (the student sat them).
  // Ladders are merged with the latest entry winning per semester
  // (a rescrutiny can clear an earlier 'ref' into a GPA).
  const gpaHistory: GazetteGpaHistoryRow[] = [];
  const ladder = new Map<number, number | 'ref'>();
  const bySemesterAsc = [...result.semesterResults].sort((a, b) => a.semester - b.semester);
  for (const sem of bySemesterAsc) {
    const map = sem.gpaBySemester;
    if (!map) continue;
    for (const [key, value] of Object.entries(map)) {
      const n = Number(key);
      if (!Number.isInteger(n) || n < 1 || n > 8) continue;
      if (value !== 'ref' && typeof value !== 'number') continue;
      ladder.set(n, value);
    }
  }
  for (const sem of [...ladder.keys()].sort((a, b) => a - b)) {
    if (cardSemesters.has(sem)) continue;
    const value = ladder.get(sem);
    if (value === 'ref') gpaHistory.push({ semester: sem, status: 'referred' });
    else if (typeof value === 'number') gpaHistory.push({ semester: sem, gpa: value, status: 'passed' });
  }

  // Gap rows: semesters at or below the latest published one with
  // no card and no ladder entry — the gazette is not indexed yet.
  // Shown as "Gazette not indexed yet", never as a grade, and never
  // for the running semester above the latest published one.
  const latestPublished = sorted.length > 0 ? Math.max(...sorted.map((s) => s.semester)) : 0;
  const gaps: number[] = [];
  for (let n = 1; n <= latestPublished; n++) {
    if (!cardSemesters.has(n) && !ladder.has(n)) gaps.push(n);
  }

  // The top "N subjects yet to pass" alert counts the still-failed
  // list. On old payloads without that list, it counts the latest
  // card's failed rows instead — never an empty "All passed".
  if (stillList !== null) {
    for (const f of stillList) {
      yetToPass.push({
        code: String(f.subCode),
        name: viewSubjectName(f),
        type: f.type || 'T',
        originSemester:
          (fullListsAvailable && technologyName ? getBtebSubjectSemester(technologyName, regulation, String(f.subCode)) : null) ??
          f.originSemester ??
          0,
        status: 'failed' as const,
        failedComponent: failedComponentFromMarker(f.type)
      });
    }
  } else if (semesters.length > 0) {
    for (const sub of semesters[0].subjects) {
      if (sub.status === 'failed') yetToPass.push(sub);
    }
  }

  return {
    technologyName,
    fullListsAvailable,
    yetToPass,
    semesters,
    gpaHistory,
    ...(result.cgpa && typeof result.cgpa.value === 'number' ? { cgpa: result.cgpa } : {}),
    stillReferredOrphans,
    gaps
  };
}
