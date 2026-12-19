/**
 * Gazette parser — pure functions (v1.0.59, gazette-only results).
 *
 * Parses the plain text of a BTEB Diploma-in-Engineering gazette PDF
 * (as extracted by the in-repo TS PDF extractor,
 * extractPdfContentInBatches) into per-roll entries.
 *
 * Formats seen in real gazettes (verified against the Nov 10 2026
 * 3rd-semester file and the 2024 7th-semester file):
 * - Passed:    `226486 (gpa3: 3.08, gpa2: 3.09, gpa1: 3.26)`
 * - Referred:  `843906 { gpa3: ref, gpa2: ref, gpa1: 3.13, ref_sub: 25921(T), 25922(T), 25931(T), 28531(T) }`
 * - Dropped:   `200162 { 25911(T), 25912(T), 25913(T), ... }` (bare subject list, no gpa keys)
 * - Old regs (2016/2010): single-GPA style `542880 ( 3.59 )` — the one
 *   number is that file's semester GPA.
 * - 2010 passed entries carry a cgpa: prefix, `802109 cgpa: 2.61
 *   (gpa8: 4.00, ...)` — the prefix is stripped, the cgpa is never
 *   stored; 2010 referred subjects use 4-digit codes (`5941(T)`).
 *
 * v1.0.63 — bare-list ambiguity (2016/2010 files): a bare subject
 * list is used for BOTH referred entries ("failed in three or less
 * subjects") and dropped-out entries ("failed in four or more
 * subjects") in older files, so shape alone cannot tell them apart
 * (verified: the 2023 8th IRR 2016 file holds 2,613 referred bare
 * lists the old parser stored as droppedOut). The section intro IS
 * the signal — but only on layout-ordered text (pdftotext -layout):
 * the production TS extractor hoists both intros above all entries
 * in each block, so section tracking on its text mis-attributes.
 * `parseGazetteText` therefore takes `options.useSectionContext`
 * (default off): on when the caller feeds layout text, off on the
 * server path. All other statuses still come from the entry's shape.
 *
 * Entries wrap across 2-3 lines — callers must NOT assume one entry
 * per line; this parser joins lines until the entry's brackets balance.
 * Entry detection requires exactly 6 digits: referred-subject codes are
 * 5 digits (e.g. 25921(T)) and would otherwise masquerade as new
 * entries on wrapped continuation lines.
 * Institute comes from the nearest preceding `NNNNN - Name, District`
 * header; institutes are matched by CODE, never by name (the gazette
 * spells Barishal as "Barisal").
 *
 * Fail-closed: a malformed entry is skipped with a warning, never
 * guessed. No CGPA is ever computed; no marks exist in gazettes.
 */

export type GazetteEntryStatus = 'passed' | 'referred' | 'droppedOut';

/** Semester number (1-8) -> that semester's GPA, or 'ref' when referred. */
export type GazetteGpaMap = { [semester: number]: number | 'ref' };

export interface GazetteEntry {
  roll: string;
  /** GPA ladder as printed (semester -> GPA or 'ref'). */
  gpas: GazetteGpaMap;
  /**
   * Referred subject codes with their failed component, e.g. "25921(T)",
   * "25922(T,P)". Empty for a clean pass.
   */
  referred: string[];
  instituteCode: string;
  instituteName: string;
  district: string;
  status: GazetteEntryStatus;
}

export interface GazetteParseMeta {
  /** The semester this file covers (1-8). */
  semester: number;
  /** Regulation this file covers, e.g. '2022' | '2016' | '2010'. */
  regulation: string;
  examLabel: string;
  /** ISO date (YYYY-MM-DD) the gazette was published. */
  publishedDate: string;
  fileName: string;
  /**
   * Curriculum the file belongs to ('diploma_in_engineering' |
   * 'allied' | ...). Carried for the indexer's merge guard; the
   * parser itself does not use it. Absent = diploma_in_engineering.
   */
  curriculum?: string;
}

export interface GazetteParseResult {
  entries: GazetteEntry[];
  instituteCount: number;
  entryCount: number;
  /** Bare-list entries (`{ 25911(T), ... }`, no gpa keys) — the shape the v1.0.63 section fix disambiguates. */
  bareListCount: number;
  /** Non-fatal problems (malformed entries, missing institute, ...). Capped at 50. */
  warnings: string[];
  /** Total warning count, including ones beyond the cap. */
  warningCount: number;
}

const MAX_WARNINGS = 500;

/** Bangla digits -> ASCII (gazettes are ASCII, but be tolerant). */
function toAsciiDigits(input: string): string {
  return input.replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
}

function isValidGpa(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 4;
}

/**
 * A referred subject token: exactly 5 digits + (T), (P) or (T,P).
 * 2010-regulation files use 4-digit codes (e.g. "5941(T)"), so pass
 * regulation '2010' to accept 4-5 digits there; any other regulation
 * (or none) keeps exactly 5 digits — a 4-digit token there stays
 * malformed. Returns the normalised token, e.g. "25921(T)", or null
 * when malformed.
 */
export function parseReferredSubjectToken(token: string, regulation?: string): string | null {
  const digits = regulation === '2010' ? String.raw`\d{4,5}` : String.raw`\d{5}`;
  const m = token.trim().match(new RegExp(`^(${digits})\\s*\\(\\s*(T|P|T\\s*,\\s*P|P\\s*,\\s*T)\\s*\\)$`));
  if (!m) return null;
  const component = m[2].replace(/\s+/g, '');
  return `${m[1]}(${component})`;
}

/**
 * Validate one parsed entry. Returns a list of problems; empty = valid.
 * GPA must be 0-4 or 'ref'; subject codes 5 digits + (T)/(P)/(T,P)
 * (4 digits allowed only for regulation '2010').
 */
export function validateGazetteEntry(entry: GazetteEntry, regulation?: string): string[] {
  const problems: string[] = [];
  if (!/^\d{4,8}$/.test(entry.roll)) problems.push(`roll ${entry.roll} is not 4-8 digits`);
  if (!entry.instituteCode) problems.push(`roll ${entry.roll} has no institute code`);
  for (const [sem, gpa] of Object.entries(entry.gpas)) {
    const n = Number(sem);
    if (!Number.isInteger(n) || n < 1 || n > 8) problems.push(`roll ${entry.roll} has GPA for invalid semester ${sem}`);
    if (gpa !== 'ref' && !isValidGpa(gpa)) problems.push(`roll ${entry.roll} has out-of-range GPA ${gpa} for semester ${sem}`);
  }
  for (const token of entry.referred) {
    if (!parseReferredSubjectToken(token, regulation)) problems.push(`roll ${entry.roll} has malformed referred subject ${token}`);
  }
  if (entry.status === 'passed' && entry.referred.length > 0) {
    problems.push(`roll ${entry.roll} is passed but lists referred subjects`);
  }
  if (entry.status === 'referred' && entry.referred.length === 0 && !Object.values(entry.gpas).includes('ref')) {
    problems.push(`roll ${entry.roll} is referred but has no referred subjects and no 'ref' GPA`);
  }
  return problems;
}

function isSkippableLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (/^\[Page \d+\]$/.test(t)) return true;
  if (/^Page \d+ of \d+$/.test(t)) return true;
  // Bare page numbers (the extractor puts the printed page number on
  // its own line, e.g. "1" before an intro, "487" at a page break).
  if (/^\d{1,4}$/.test(t)) return true;
  return false;
}

interface PendingEntry {
  roll: string;
  text: string;
  /** Section at the entry's start (undefined when tracking is off). */
  section?: GazetteSection | null;
  /** True when this is a disciplinary "N Expelled:" entry whose paren
   * body spans several lines — flushed as droppedOut, not parsed as
   * a normal entry (see recordExpelledEntry). */
  expelled?: boolean;
}

/**
 * Which section an intro line belongs to, from the board's own
 * wording. Checked in this order: the continuous-assessment intro
 * also contains "one or more subjects", so it must win over the
 * referred pattern. Returns null when the line is no intro.
 */
function detectGazetteSection(line: string): GazetteSection | null {
  // The continuous-assessment intro also contains "one or more
  // subjects", so it must win over the referred pattern. The board
  // spells it "continous assesment" (one 'u') and sometimes writes
  // "in the practical continous assesment" — the bare phrase is the
  // only reliable match, and it appears in no other intro.
  if (/continous assesment/i.test(line)) return 'continuous';
  // "7 The following students are declared to be withheld." — a
  // separate section AFTER the passed intro in the same institute
  // block (24 files). Its entries are Withheld_sub bodies; the status
  // comes from their shape (reffered list -> referred, no list ->
  // skipped), never from the section — so the section must be its own
  // value, not the carried-over 'passed' (which would call a
  // Withheld-no-list entry 'passed') and not 'referred' (which would
  // call it 'referred').
  if (/declared to be withheld/i.test(line)) return 'withheld';
  if (/passed in all subjects/i.test(line)) return 'passed';
  if (/failed in three or less subjects/i.test(line)) return 'referred';
  if (/failed in four or more subjects/i.test(line)) return 'droppedOut';
  // 2022-regulation vocabulary (the Nov 2026 1st-semester file and
  // its siblings): referred students are listed under "have been
  // promoted to the next semester" — and, for the 1st semester, as
  // BARE lists (no GPA ladder to print), so shape alone calls them
  // dropped out. Genuinely dropped-out students are listed under
  // "have been declared dropped out on this semester" (also bare
  // lists). Only the intro tells them apart.
  if (/have been promoted to/i.test(line)) return 'referred';
  if (/declared\s+dropped out/i.test(line)) return 'droppedOut';
  if (/failed in one or more subjects in the \d/i.test(line)) return 'referred';
  return null;
}

/** Section a roll's entry sits under, from the gazette's own intro text. */
export type GazetteSection = 'passed' | 'referred' | 'droppedOut' | 'continuous' | 'withheld';

export interface GazetteParseOptions {
  /**
   * Track the section from intro lines ("failed in three or less
   * subjects" = referred, "failed in four or more subjects" =
   * droppedOut, ...) and let a bare subject list take its section's
   * status. ONLY for layout-ordered text (pdftotext -layout): the
   * production TS extractor hoists both intros above all entries in
   * each block, so section tracking on its text mis-attributes
   * entries. Default off — the server path (TS extractor) keeps the
   * shape-only rules, which are correct for every file it indexes.
   */
  useSectionContext?: boolean;
}

/**
 * Expelled / Withheld / continuous-fail bodies:
 * "( Expelled_sub - 25912; reffered_sub 25913(T), 26431(T) )",
 * "( Withheld_sub - 26421(PF), 27011(PF); reffered_sub - 25841(T) )",
 * "( continuousfail_sub- 28881; reffered_sub- 26474(T), 28881(P) )".
 * The board prints the SAME shape in braces too — "ROLL
 * { expelled_sub- 66454; reffered_sub- 65851(T), 66454(T) }" (5th-sem
 * 2016 file, Dec 2026) — so this runs for either opener, before the
 * paren/brace dispatch below. The board spells it "reffered_sub";
 * "referred_sub" is accepted too. Measured across every backfill file
 * (Dec 2026, 216 special bodies): Expelled_sub entries sit in the
 * REFERRED section, never the dropped-out one — the expelled subject
 * is one failed subject among others, not an expulsion from the exam.
 * (The numbered "N Expelled: (Combined Disciplinary Rule …) ROLL"
 * list at the end of a block is different: those students ARE out —
 * handled by the expelled-block path, not here.) The reffered_sub
 * list is the referred subjects; the special subject itself is not a
 * subject to re-sit. A Withheld_sub entry with no referred subjects
 * and no section to classify by is skipped (fail closed) — withheld
 * is neither passed nor failed. Returns null when the body is not a
 * special body (caller falls through to the normal shape handling).
 */
function parseSpecialBodyEntry(
  roll: string,
  body: string,
  meta: GazetteParseMeta,
  institute: { code: string; name: string; district: string } | null,
  section: GazetteSection | null | undefined,
  warnings: string[]
): GazetteEntry | null {
  const specialBody = body.match(/(Expelled_sub|Withheld_sub|continuousfail_sub)\s*-\s*(.*?)\s*(?:;\s*(?:reffered_sub|referred_sub)\s*[-:]?\s*(.*))?$/i);
  if (!specialBody) return null;
  const kind = specialBody[1].toLowerCase();
  const refListText = specialBody[3] || '';
  const referred: string[] = [];
  const codeRe =
    meta.regulation === '2010'
      ? /(\d{4,5})\s*\(\s*([TP](?:\s*,\s*[TP])?)\s*\)/g
      : /(\d{5})\s*\(\s*([TP](?:\s*,\s*[TP])?)\s*\)/g;
  for (const [, code, comp] of refListText.matchAll(codeRe)) {
    const token = parseReferredSubjectToken(`${code}(${comp})`, meta.regulation);
    if (!token) {
      // A code the regulation gate rejects (e.g. a 4-digit code
      // in a 2016 file): drop just that token, not the entry.
      warnings.push(`roll ${roll}: referred subject ${code}(${comp}) not valid for regulation ${meta.regulation}, skipped`);
    } else {
      referred.push(token);
    }
  }
  // A continuous-fail subject with a (T)/(P) component IS a failed
  // subject: "956262 { continuousfail_sub- 66781 (P) }" carries no
  // reffered_sub list, so the special subject is the only failed
  // subject on record — dropping it would show the student as
  // referred with no failed subjects. Measured Dec 2026: all 66
  // list-less continuousfail bodies carry a component token, never a
  // bare code. (Expelled/Withheld list-less bodies are bare codes —
  // the established rule keeps them out of the referred list.)
  // Only added when the reffered list does not already carry it.
  if (kind === 'continuousfail_sub') {
    for (const [, code, comp] of specialBody[2].matchAll(codeRe)) {
      const token = parseReferredSubjectToken(`${code}(${comp})`, meta.regulation);
      if (token && !referred.includes(token)) referred.push(token);
    }
  }
  if (!institute) {
    warnings.push(`roll ${roll}: no institute header seen yet, skipped`);
    return null;
  }
  let specialStatus: GazetteEntryStatus;
  if (referred.length > 0 || kind === 'continuousfail_sub' || kind === 'expelled_sub') {
    specialStatus = 'referred';
  } else if (section === 'passed') {
    specialStatus = 'passed';
  } else if (section === 'referred' || section === 'continuous') {
    specialStatus = 'referred';
  } else {
    warnings.push(`roll ${roll}: withheld result with no referred subjects and no section, skipped`);
    return null;
  }
  return {
    roll,
    gpas: {},
    referred,
    instituteCode: institute.code,
    instituteName: institute.name,
    district: institute.district,
    status: specialStatus
  };
}

function parseEntryText(
  text: string,
  meta: GazetteParseMeta,
  institute: { code: string; name: string; district: string } | null,
  warnings: string[],
  /**
   * Section at the entry's start, when section tracking is on.
   * `undefined` = tracking off (shape rules only, as before);
   * `null` = tracking on but no intro seen yet for this institute.
   */
  section?: GazetteSection | null
): GazetteEntry | null {
  const rollMatch = text.match(/^(\d{6})\s*([\({])/);
  if (!rollMatch) return null;
  const roll = rollMatch[1];
  const opener = rollMatch[2];
  const inner = text.slice(text.indexOf(opener) + 1);
  const closer = opener === '(' ? ')' : '}';
  const closeIdx = inner.lastIndexOf(closer);
  if (closeIdx === -1) {
    warnings.push(`roll ${roll}: unbalanced brackets, skipped`);
    return null;
  }
  const body = inner.slice(0, closeIdx).trim();

  const gpas: GazetteGpaMap = {};
  let referred: string[] = [];
  let malformed = false;

  // Special bodies (Expelled/Withheld/continuous-fail) in either
  // bracket — see parseSpecialBodyEntry. Checked before the opener
  // dispatch so a brace body is classified by its shape, not dropped
  // by the generic brace path.
  const specialEntry = parseSpecialBodyEntry(roll, body, meta, institute, section, warnings);
  if (specialEntry) return specialEntry;

  if (opener === '(') {
    // Special bodies are handled before the opener dispatch (see
    // parseSpecialBodyEntry above): the same shape is printed in
    // parens "( Expelled_sub ... )" and braces "{ expelled_sub- ... }".
    // printed (multi-semester pass lists print the roll with no GPA;
    // the GPA lives in the student's own semester file). Measured
    // across every backfill file (Dec 2026, 11 occurrences): always
    // under the "passed in all subjects" intro, never referred or
    // dropped-out. A dropped-out entry is a bare list, a referred
    // entry always carries a reffered_sub list or a 'ref' GPA — so
    // the empty shape itself means passed, in both parse paths.
    if (body === '') {
      if (!institute) {
        warnings.push(`roll ${roll}: no institute header seen yet, skipped`);
        return null;
      }
      return {
        roll,
        gpas,
        referred,
        instituteCode: institute.code,
        instituteName: institute.name,
        district: institute.district,
        status: 'passed'
      };
    }
    // "GPA missing": "(GPA missing-1st/2nd/3rd)" — the student passed
    // but earlier-semester GPAs are missing, so the gazette prints
    // this note instead of the GPA list. This note only ever replaces
    // a passed entry's GPA list (a referred entry lists ref_sub
    // instead), so the honest reading is status 'passed' with no GPA
    // and no referred subjects — never a guessed GPA.
    if (/^\s*GPA missing/i.test(body)) {
      if (!institute) {
        warnings.push(`roll ${roll}: no institute header seen yet, skipped`);
        return null;
      }
      return {
        roll,
        gpas,
        referred,
        instituteCode: institute.code,
        instituteName: institute.name,
        district: institute.district,
        status: 'passed'
      };
    }
    // Passed style: "(gpa7: 2.93, ..., gpa1: 3.15)" — or the old
    // single-GPA style "( 3.59 )".
    const gpaPairs = [...body.matchAll(/gpa(\d)\s*:\s*(ref|\d+(?:\.\d+)?)/gi)];
    if (gpaPairs.length > 0) {
      for (const [, sem, raw] of gpaPairs) {
        const n = Number(sem);
        if (raw.toLowerCase() === 'ref') {
          gpas[n] = 'ref';
        } else {
          const v = Number(raw);
          if (!isValidGpa(v)) {
            warnings.push(`roll ${roll}: GPA ${raw} out of range 0-4, skipped`);
            malformed = true;
          } else {
            gpas[n] = v;
          }
        }
      }
    } else {
      const single = body.match(/^\s*(\d+(?:\.\d+)?)\s*$/);
      if (single) {
        const v = Number(single[1]);
        if (!isValidGpa(v)) {
          warnings.push(`roll ${roll}: GPA ${single[1]} out of range 0-4, skipped`);
          malformed = true;
        } else {
          gpas[meta.semester] = v;
        }
      } else if (body) {
        warnings.push(`roll ${roll}: unrecognised "(...)" body ${JSON.stringify(body.slice(0, 60))}, skipped`);
        malformed = true;
      }
    }
  } else {
    // Brace style: "{ gpa3: ref, ..., ref_sub: 25921(T), ... }" or the
    // dropped-out bare list "{ 25911(T), 25922(T), ... }".
    const refSubIdx = body.search(/ref_sub\s*:/i);
    const gpaPart = refSubIdx === -1 ? body : body.slice(0, refSubIdx);
    const subjectPart = refSubIdx === -1 ? '' : body.slice(refSubIdx).replace(/ref_sub\s*:/i, '');
    const gpaPairs = [...gpaPart.matchAll(/gpa(\d)\s*:\s*(ref|\d+(?:\.\d+)?)/gi)];
    for (const [, sem, raw] of gpaPairs) {
      const n = Number(sem);
      if (raw.toLowerCase() === 'ref') {
        gpas[n] = 'ref';
      } else {
        const v = Number(raw);
        if (!isValidGpa(v)) {
          warnings.push(`roll ${roll}: GPA ${raw} out of range 0-4, skipped`);
          malformed = true;
        } else {
          gpas[n] = v;
        }
      }
    }
    // Subject tokens live after ref_sub: — or, for the dropped-out
    // bare list, the whole body is the subject list. 2010-regulation
    // files use 4-digit subject codes (e.g. 5941(T)); every other
    // regulation keeps exactly 5 digits.
    const codeDigits = meta.regulation === '2010' ? String.raw`\d{4,5}` : String.raw`\d{5}`;
    const tokenPattern = new RegExp(`(${codeDigits})\\s*\\(\\s*([TP](?:\\s*,\\s*[TP])?)\\s*\\)`, 'g');
    const subjectText = refSubIdx === -1 ? body : subjectPart;
    const tokens = [...subjectText.matchAll(tokenPattern)];
    const leftover = subjectText.replace(tokenPattern, '').replace(/[,\s]/g, '');
    // Reject only when the residue holds a roll-like (6-digit) or
    // subject-like (5-digit, 4-digit for 2010) number run — a mangled
    // subject code may hide in it, which would silently drop a failed
    // subject. Pure word residue is page furniture the extractor
    // merged into the entry
    // ("BangladeshTechnicalEducationBoard...Phone:02-55006525") — the
    // phone's 8-digit run is neither a roll nor a subject.
    const residueDigits = meta.regulation === '2010' ? String.raw`\d{4,6}` : String.raw`\d{5,6}`;
    if (new RegExp(`(?:^|[^\\d])${residueDigits}(?:[^\\d]|$)`).test(leftover) && gpaPairs.length === 0) {
      warnings.push(`roll ${roll}: unparseable subject list residue ${JSON.stringify(leftover.slice(0, 40))}, skipped`);
      malformed = true;
    }
    for (const [, code, comp] of tokens) {
      const token = parseReferredSubjectToken(`${code}(${comp})`, meta.regulation);
      if (!token) {
        warnings.push(`roll ${roll}: malformed referred subject ${code}(${comp}), skipped`);
        malformed = true;
      } else {
        referred.push(token);
      }
    }
  }

  if (malformed) return null;
  if (!institute) {
    warnings.push(`roll ${roll}: no institute header seen yet, skipped`);
    return null;
  }

  const anyRef = Object.values(gpas).includes('ref');
  // Status comes from the ENTRY's own shape, never from the section
  // intro — with ONE exception, the bare subject list (see below).
  // The TS extractor interleaves multi-column pages, so a passed
  // intro and a promoted intro can both appear before the passed
  // entries in stream order — the section is unreliable there. The
  // shapes are unambiguous:
  // - "(gpaN: x, ...)" all numeric, or single "( 3.59 )" -> passed
  // - "{ gpaN: ref, ..., ref_sub: ... }" (or any 'ref' GPA) -> referred
  // - "{ 25911(T), ... }" bare subject list, no gpa keys -> see below
  // - "( Expelled_sub / Withheld_sub / continuousfail_sub ... )" ->
  //   referred when it carries a reffered_sub list (or is an
  //   Expelled/continuous-fail body); a Withheld body with neither a
  //   list nor a section is skipped (early return above).
  // A referred entry can carry a NUMERIC current-semester GPA (passed
  // the semester, still carrying older referred subjects) — it is
  // still 'referred' here; promotion is derived separately (see the
  // indexer's `promoted` flag).
  //
  // The bare list is the exception: in 2016/2010-regulation files a
  // bare list is used for BOTH referred entries ("failed in three or
  // less subjects") and dropped-out entries ("failed in four or more
  // subjects") — the shape carries no signal. Only when section
  // tracking is on (layout-ordered text) does the section decide:
  // 'referred' section -> referred, anything else -> droppedOut with
  // a warning when no section was seen. When tracking is off (the
  // server path, TS-extractor text) the old default stands:
  // droppedOut. That default is correct for every file the server
  // indexes (their bare lists are genuinely dropped-out; their
  // referred entries carry gpa/ref_sub, so shape wins there).
  let status: GazetteEntryStatus;
  if (opener === '{' && Object.keys(gpas).length === 0 && referred.length > 0) {
    if (section === 'referred') {
      status = 'referred';
    } else {
      // A bare list under the dropped-out section is the normal case
      // (no warning). Anything else with tracking on is anomalous and
      // stays visible: no intro seen yet (null), or a section whose
      // entries should never be bare lists (passed / continuous).
      if (section !== undefined && section !== 'droppedOut') {
        warnings.push(
          `roll ${roll}: bare subject list with ${section === null ? 'no section intro seen' : `section '${section}'`}, treated as dropped out`
        );
      }
      status = 'droppedOut';
    }
  } else if (anyRef || referred.length > 0) status = 'referred';
  else if (Object.keys(gpas).length > 0) status = 'passed';
  else status = 'droppedOut';

  const entry: GazetteEntry = {
    roll,
    gpas,
    referred,
    instituteCode: institute.code,
    instituteName: institute.name,
    district: institute.district,
    status
  };
  const problems = validateGazetteEntry(entry, meta.regulation);
  if (problems.length > 0) {
    warnings.push(`roll ${roll}: ${problems.join('; ')}`);
    return null;
  }
  return entry;
}

/**
 * Parse gazette text into per-roll entries.
 *
 * Line-walking state machine: institute headers set the current
 * institute, and roll entries are joined across lines until their
 * brackets balance. Each entry's status is decided by its own shape
 * (see parseEntryText) — NOT by the "It is to be notified..." intro
 * above it, because the TS extractor interleaves multi-column pages
 * and the intros can arrive out of order in stream text. The ONE
 * exception is the bare subject list (2016/2010 files use it for
 * both referred and dropped-out entries): when
 * `options.useSectionContext` is true — layout-ordered text only —
 * the section tracked from the intro decides it (see
 * GazetteParseOptions).
 */
export function parseGazetteText(
  text: string,
  meta: GazetteParseMeta,
  options?: GazetteParseOptions
): GazetteParseResult {
  const useSectionContext = options?.useSectionContext === true;
  const warnings: string[] = [];
  const pushWarning = (w: string) => {
    if (warnings.length < MAX_WARNINGS) warnings.push(w);
  };
  const entries: GazetteEntry[] = [];
  const institutes = new Set<string>();
  const seenRolls = new Set<string>();
  let bareListCount = 0;

  /** True when an entry's text is the bare-list shape: `{ ... }` with no gpa keys and no ref_sub:. */
  const isBareListText = (t: string): boolean => {
    const m = t.match(/^\d{6}\s*\{([\s\S]*)$/);
    if (!m) return false;
    const body = m[1].slice(0, m[1].lastIndexOf('}'));
    return !/gpa\d?\s*:/i.test(body) && !/ref_sub\s*:/i.test(body);
  };

  const lines = toAsciiDigits(String(text || '')).split(/\r?\n/);
  let institute: { code: string; name: string; district: string } | null = null;
  // Section the current entries sit under (layout text only — see
  // GazetteParseOptions). Reset on each institute header: intros
  // repeat per institute in the gazette.
  let currentSection: GazetteSection | null = null;
  let pending: PendingEntry | null = null;
  // Previous non-skippable line, so an intro phrase split across a
  // line break ("failed in three or\nless subjects") is still seen.
  let prevContentLine = '';

  // One printed line can hold two entries side by side (multi-column
  // pages): split a line at any mid-line entry start so each entry is
  // walked on its own. A roll + bracket mid-line is always an entry
  // start — subject codes are 5 digits, GPAs have no brackets. A
  // 2010-regulation passed entry starts "ROLL cgpa: X.XX (" — split
  // before that too (the cgpa: prefix is stripped in the walk below
  // and never stored).
  const logicalLines: string[] = [];
  for (const raw of lines) {
    // An expelled-list line ("4 Expelled: (Rule) ROLL (...)") is one
    // logical unit: splitting before the roll would detach the roll
    // from its "Expelled:" marker, and the entry would then parse as
    // a plain referred paren body. Never split those lines — the
    // expelled-block check below needs the whole line.
    if (/^\d+\s+Expelled:/i.test(raw.trim())) {
      logicalLines.push(raw);
      continue;
    }
    const split = raw.replace(/(\s)(\d{6}\s*(?:cgpa\s*:\s*[\d.]+\s*)?[\({])/g, '$1\n$2');
    logicalLines.push(...split.split('\n'));
  }

  // Extract the reffered_sub list from a disciplinary "N Expelled:"
  // entry's paren body and record the roll as droppedOut (expelled
  // from the exam). The expelled subject itself is not a subject to
  // re-sit — only the reffered_sub list is.
  const recordExpelledEntry = (roll: string, body: string) => {
    const referred: string[] = [];
    const refPart = body.match(/reffered_sub\s*(.*)/i);
    if (refPart) {
      const expelledDigits = meta.regulation === '2010' ? String.raw`\d{4,5}` : String.raw`\d{5}`;
      for (const [, code, comp] of refPart[1].matchAll(new RegExp(`(${expelledDigits})\\s*\\(\\s*([TP](?:\\s*,\\s*[TP])?)\\s*\\)`, 'g'))) {
        const token = parseReferredSubjectToken(`${code}(${comp})`, meta.regulation);
        if (token) referred.push(token);
      }
    }
    if (!institute) {
      pushWarning(`roll ${roll}: expelled entry with no institute header seen yet, skipped`);
      return;
    }
    recordEntry({
      roll,
      gpas: {},
      referred,
      instituteCode: institute.code,
      instituteName: institute.name,
      district: institute.district,
      status: 'droppedOut'
    });
  };

  const flushPending = () => {
    if (!pending) return;
    if (pending.expelled) {
      // A multi-line disciplinary entry, now joined: the whole text
      // must match the expelled shape, or it is dropped (fail closed).
      // The body bracket can be a paren or a brace (see above).
      const m = pending.text.match(/^\d+\s+Expelled:\s*\([^)]*\)\s*(\d{6})\s*(?:[\({](.*)[\)}])?\s*$/i);
      if (m) {
        recordExpelledEntry(pending.roll, m[2] || '');
      } else {
        pushWarning(`roll ${pending.roll}: expelled entry never balanced, skipped`);
      }
      pending = null;
      return;
    }
    const entry = parseEntryText(pending.text, meta, institute, warnings, pending.section);
    if (entry) {
      if (isBareListText(pending.text)) bareListCount += 1;
      if (seenRolls.has(entry.roll)) {
        pushWarning(`duplicate roll ${entry.roll} in ${meta.fileName}, kept first`);
      } else {
        seenRolls.add(entry.roll);
        entries.push(entry);
      }
    }
    pending = null;
  };

  const recordEntry = (entry: GazetteEntry | null) => {
    if (!entry) return;
    if (seenRolls.has(entry.roll)) {
      pushWarning(`duplicate roll ${entry.roll} in ${meta.fileName}, kept first`);
    } else {
      seenRolls.add(entry.roll);
      entries.push(entry);
    }
  };

  // Next non-skippable line at/after index j (page markers and bare
  // page numbers do not count as content lines).
  const nextMeaningful = (j: number): { index: number; line: string } | null => {
    for (let k = j; k < logicalLines.length; k += 1) {
      const l = logicalLines[k].trim();
      if (!isSkippableLine(l)) return { index: k, line: l };
    }
    return null;
  };

  let expelledBlockSeen = false;

  for (let i = 0; i < logicalLines.length; i += 1) {
    const rawLine = logicalLines[i];
    let line = rawLine.trim();
    if (isSkippableLine(line)) continue;
    // 2010-regulation passed entries start "ROLL cgpa: X.XX (" — the
    // cgpa: prefix is not part of the entry and is never stored; strip
    // it so the entry-start regex below sees a plain "ROLL (" start.
    const cgpaStart = line.match(/^(\d{6})\s+cgpa\s*:\s*[\d.]+\s*(\(.*)$/i);
    if (cgpaStart) line = `${cgpaStart[1]} ${cgpaStart[2]}`;
    if (/Expelled:/i.test(line)) expelledBlockSeen = true;

    // Section tracking (layout-ordered text only): the intro line
    // above a section's entries names the section. Checked on this
    // line and on the previous line joined to it, so a phrase split
    // across a line break is still seen. Never runs while an entry
    // is open — intros sit between entries, never inside one.
    if (useSectionContext && !pending) {
      const section = detectGazetteSection(line) ?? detectGazetteSection(`${prevContentLine} ${line}`);
      if (section) currentSection = section;
    }
    prevContentLine = line;

    // Institute header: "42045 - Barishal Govt. Polytechnic Institute, Barishal"
    const header = line.match(/^(\d{4,6})\s*-\s*(.+?)\s*$/);
    if (header) {
      flushPending();
      const code = header[1];
      const name = header[2].trim();
      const commaIdx = name.lastIndexOf(',');
      const district = commaIdx === -1 ? '' : name.slice(commaIdx + 1).trim();
      institute = { code, name, district };
      institutes.add(code);
      expelledBlockSeen = false;
      currentSection = null;
      continue;
    }

    // Expelled students: "4 Expelled: (Combined Disciplinary Rule 1.2)
    // 209018 ( Expelled_sub - 25722; reffered_sub 25931(T), 27231(T))"
    // or a bare "5 Expelled: (Combined Disciplinary Rule 1.3) 201759".
    // The body after the roll can also be a BRACE body — "4 Expelled:
    // (Combined Disciplinary Rule 1.2) 418667 { expelled_sub- 66454;
    // reffered_sub- ... }" (5th-sem 2016 file) — same meaning, same
    // handling. An expelled student is out of the exam — status
    // 'droppedOut', with the reffered_sub list as the referred
    // subjects (the expelled subject itself is not a subject to
    // re-sit). The body can span several lines ("( Expelled_sub -
    // 67064;\nreffered_sub ... )") — then the entry is held as pending
    // and joined by the pending-append below, never split (the
    // logical-lines step never splits an Expelled: line).
    const expelled = line.match(/^\d+\s+Expelled:\s*\([^)]*\)\s*(\d{6})\s*(?:[\({](.*))?$/i);
    if (expelled) {
      flushPending();
      const roll = expelled[1];
      const body = expelled[2];
      if (body === undefined) {
        recordExpelledEntry(roll, '');
        continue;
      }
      // Balance is judged on the whole line (the rule paren is
      // balanced; the body bracket — paren or brace — is the one that
      // may still be open).
      const opens = (line.match(/[\({]/g) || []).length;
      const closes = (line.match(/[}\)]/g) || []).length;
      if (closes >= opens) {
        recordExpelledEntry(roll, body);
      } else {
        pending = { roll, text: line, expelled: true };
      }
      continue;
    }

    // A new entry starting while the previous one is still open means
    // the previous entry was cut by a page break (its tail lands after
    // the next entry, orphaned). Drop the truncated entry with a
    // warning — never merge two rolls' data — and start the new one.
    const looksLikeEntryStart =
      /^\d{6}\s*[\({]/.test(line) ||
      (/^\d{6}$/.test(line) && (() => {
        const n = nextMeaningful(i + 1);
        return !!n && /^[\({]/.test(n.line);
      })());
    if (pending && looksLikeEntryStart) {
      pushWarning(`roll ${pending.roll}: entry truncated by a page break, skipped`);
      pending = null;
    }

    if (pending) {
      pending.text += ` ${line}`;
      const opens = (pending.text.match(/[\({]/g) || []).length;
      const closes = (pending.text.match(/[}\)]/g) || []).length;
      if (closes >= opens) flushPending();
      continue;
    }

    // Entry start: "843906 { ..." / "226486 (..." — or a bare roll line
    // whose NEXT line opens the brackets (extractor line-split quirk).
    const entryStart = line.match(/^(\d{6})\s*([\({])/);
    const nextMeaningfulLine = !entryStart && /^\d{6}$/.test(line) ? nextMeaningful(i + 1) : null;
    const bareRollNextOpens = !!nextMeaningfulLine && /^[\({]/.test(nextMeaningfulLine.line);
    if (entryStart || bareRollNextOpens) {
      const startText = bareRollNextOpens && nextMeaningfulLine
        ? `${line} ${nextMeaningfulLine.line}`
        : line;
      if (bareRollNextOpens && nextMeaningfulLine) i = nextMeaningfulLine.index;
      // The section is the one in force when the entry STARTS — a
      // later intro must not re-attribute an entry already open.
      const entrySection = useSectionContext ? currentSection : undefined;
      const opens = (startText.match(/[\({]/g) || []).length;
      const closes = (startText.match(/[}\)]/g) || []).length;
      if (closes >= opens) {
        const entry = parseEntryText(startText, meta, institute, warnings, entrySection);
        if (entry && isBareListText(startText)) bareListCount += 1;
        recordEntry(entry);
      } else {
        pending = { roll: entryStart ? entryStart[1] : line, text: startText, section: entrySection };
      }
      continue;
    }

    // Orphan bare roll: a 6-digit line on its own whose next
    // meaningful line does not open brackets. Inside an expelled block
    // (see above) it is the stranded roll of a split "N Expelled:
    // (...) ROLL" line — an expelled student, status 'droppedOut'.
    // Outside one it is unaccountable — ignore it, never guess.
    if (/^\d{6}$/.test(line)) {
      if (expelledBlockSeen) {
        if (!institute) {
          pushWarning(`roll ${line}: orphan expelled roll with no institute header seen yet, skipped`);
        } else {
          recordEntry({
            roll: line,
            gpas: {},
            referred: [],
            instituteCode: institute.code,
            instituteName: institute.name,
            district: institute.district,
            status: 'droppedOut'
          });
        }
      } else {
        pushWarning(`roll ${line}: bare roll line with no entry body, skipped`);
      }
      continue;
    }

    // Anything else (section intros, "Note:" blocks, signatures,
    // memo lines) carries no roll data and is ignored. In particular
    // the "It is to be notified..." intros are deliberately NOT used
    // for status — see parseEntryText.
  }
  flushPending();

  return {
    entries,
    instituteCount: institutes.size,
    entryCount: entries.length,
    bareListCount,
    warnings: warnings.slice(0, MAX_WARNINGS),
    warningCount: warnings.length
  };
}
