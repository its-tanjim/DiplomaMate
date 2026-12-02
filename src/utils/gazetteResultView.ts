// v1.0.62 — Result Zone format view-model for the gazette result page.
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
// - A full subject list is shown only when the student's technology can
//   be inferred from single-technology codes AND the regulation is 2022
//   (the uploaded catalog is 2022-only). Otherwise the card shows only
//   the gazette publication's own subjects, exactly as before.
// - In a published semester, a catalog subject is "failed" only when its
//   code is in that publication's referred set; every other catalog
//   subject is "passed". Referred subjects from earlier semesters that
//   the gazette lists in this publication are appended as carried rows
//   with their true curriculum semester as the origin label.
// - One extra card is shown for the semester AFTER the latest published
//   one (the semester the student is sitting now), with every subject
//   "Not yet graded" — and only when the catalog can list it, never for
//   the final 8th semester.
// - No marks and no CGPA anywhere: gazettes publish neither.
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
};

// Minimal structural input — the screen's GazetteResult satisfies this.
export type GazetteResultViewInput = {
  roll: number | string;
  regulation: number | string;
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

export function buildGazetteResultView(result: GazetteResultViewInput): GazetteResultView {
  const regulation = result.regulation;
  const allCodes: string[] = [];
  for (const f of result.currentFailedSubjects) allCodes.push(String(f.subCode));
  for (const sem of result.semesterResults) {
    for (const pub of sem.publications) {
      for (const sub of pub.subjects) allCodes.push(String(sub.subCode));
    }
  }
  const technologyName = inferBtebTechnology(allCodes);
  const fullListsAvailable = technologyName !== null && String(regulation) === '2022';

  const yetToPass: GazetteViewSubject[] = result.currentFailedSubjects.map((f) => ({
    code: String(f.subCode),
    name: viewSubjectName(f),
    type: f.type || 'T',
    originSemester:
      (technologyName ? getBtebSubjectSemester(technologyName, regulation, String(f.subCode)) : null) ??
      f.originSemester ??
      0,
    status: 'failed' as const
  }));

  const semesters: GazetteViewSemester[] = [];
  const sorted = [...result.semesterResults].sort((a, b) => b.semester - a.semester);
  for (const sem of sorted) {
    const latest = sem.publications[0];
    const referred = new Set<string>();
    if (latest) {
      for (const sub of latest.subjects) {
        if (!sub.passed) referred.add(String(sub.subCode));
      }
    }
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
        rows.push({
          code: c.code,
          name: c.name,
          type: c.type,
          originSemester: sem.semester,
          status: referred.has(c.code) ? 'failed' : 'passed'
        });
      }
    }
    // Publication subjects not in this semester's catalog list — carried
    // referred subjects from earlier semesters (and any catalog gap).
    // Their origin is their true curriculum semester in this technology.
    if (latest) {
      for (const sub of latest.subjects) {
        const code = String(sub.subCode);
        if (seen.has(code)) continue;
        seen.add(code);
        const origin =
          (technologyName ? getBtebSubjectSemester(technologyName, regulation, code) : null) ??
          sub.originSemester ??
          sem.semester;
        rows.push({
          code,
          name: viewSubjectName(sub),
          type: sub.type || 'T',
          originSemester: origin,
          status: sub.passed ? 'passed' : 'failed'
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

  // The next semester — the one the student is sitting now. Its subjects
  // are all "Not yet graded": no gazette record exists for it. Shown only
  // when the catalog can list it; never for the final (8th) semester.
  const latestPublished = sorted.length > 0 ? Math.max(...sorted.map((s) => s.semester)) : 0;
  if (fullListsAvailable && technologyName && latestPublished >= 1 && latestPublished < 8) {
    const nextCatalog = getBtebSemesterSubjects(technologyName, regulation, latestPublished + 1);
    if (nextCatalog && nextCatalog.length > 0) {
      semesters.unshift({
        semester: latestPublished + 1,
        published: false,
        status: 'not_graded',
        subjects: nextCatalog.map((c) => ({
          code: c.code,
          name: c.name,
          type: c.type,
          originSemester: latestPublished + 1,
          status: 'not_graded' as const
        }))
      });
    }
  }

  // Compact GPA history for semesters with NO card. The gazette's GPA
  // ladder (carried on every semester entry) names earlier semesters
  // even when their own gazettes are not indexed yet — e.g. roll
  // 843906's only card is sem 3, but its ladder says gpa1 3.13 and
  // gpa2 ref. Those two semesters get a one-line summary each, never
  // a full card and never "not yet graded" (the student sat them).
  // Ladders are merged with the latest entry winning per semester
  // (a rescrutiny can clear an earlier 'ref' into a GPA).
  const gpaHistory: GazetteGpaHistoryRow[] = [];
  const cardSemesters = new Set(result.semesterResults.map((s) => s.semester));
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

  return { technologyName, fullListsAvailable, yetToPass, semesters, gpaHistory };
}
