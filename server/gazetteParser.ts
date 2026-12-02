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
}

export interface GazetteParseResult {
  entries: GazetteEntry[];
  instituteCount: number;
  entryCount: number;
  /** Non-fatal problems (malformed entries, missing institute, ...). Capped at 50. */
  warnings: string[];
  /** Total warning count, including ones beyond the cap. */
  warningCount: number;
}

const MAX_WARNINGS = 50;

/** Bangla digits -> ASCII (gazettes are ASCII, but be tolerant). */
function toAsciiDigits(input: string): string {
  return input.replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
}

function isValidGpa(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 4;
}

/**
 * A referred subject token: exactly 5 digits + (T), (P) or (T,P).
 * Returns the normalised token, e.g. "25921(T)", or null when malformed.
 */
export function parseReferredSubjectToken(token: string): string | null {
  const m = token.trim().match(/^(\d{5})\s*\(\s*(T|P|T\s*,\s*P|P\s*,\s*T)\s*\)$/);
  if (!m) return null;
  const component = m[2].replace(/\s+/g, '');
  return `${m[1]}(${component})`;
}

/**
 * Validate one parsed entry. Returns a list of problems; empty = valid.
 * GPA must be 0-4 or 'ref'; subject codes 5 digits + (T)/(P)/(T,P).
 */
export function validateGazetteEntry(entry: GazetteEntry): string[] {
  const problems: string[] = [];
  if (!/^\d{4,8}$/.test(entry.roll)) problems.push(`roll ${entry.roll} is not 4-8 digits`);
  if (!entry.instituteCode) problems.push(`roll ${entry.roll} has no institute code`);
  for (const [sem, gpa] of Object.entries(entry.gpas)) {
    const n = Number(sem);
    if (!Number.isInteger(n) || n < 1 || n > 8) problems.push(`roll ${entry.roll} has GPA for invalid semester ${sem}`);
    if (gpa !== 'ref' && !isValidGpa(gpa)) problems.push(`roll ${entry.roll} has out-of-range GPA ${gpa} for semester ${sem}`);
  }
  for (const token of entry.referred) {
    if (!parseReferredSubjectToken(token)) problems.push(`roll ${entry.roll} has malformed referred subject ${token}`);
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
}

function parseEntryText(
  text: string,
  meta: GazetteParseMeta,
  institute: { code: string; name: string; district: string } | null,
  warnings: string[]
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

  if (opener === '(') {
    // Expelled / continuous-fail: "( Expelled_sub - 25912;
    // reffered_sub 25913(T), 26431(T) )" or "( continuousfail_sub-
    // 28881; reffered_sub- 26474(T), 28881(P) )". An expelled student
    // is out of the exam (droppedOut); a continuous-fail student
    // still has subjects to clear (referred). The reffered_sub list
    // is the referred subjects; the expelled / continuous-fail
    // subject itself is not a subject to re-sit (and usually also
    // appears in reffered_sub).
    const specialBody = body.match(/(Expelled_sub|continuousfail_sub)\s*-\s*\d+\s*(?:;\s*reffered_sub\s*(.*))?$/i);
    if (specialBody) {
      for (const [, code, comp] of (specialBody[2] || '').matchAll(/(\d{5})\s*\(\s*([TP](?:\s*,\s*[TP])?)\s*\)/g)) {
        const token = parseReferredSubjectToken(`${code}(${comp})`);
        if (!token) {
          warnings.push(`roll ${roll}: malformed referred subject ${code}(${comp}), skipped`);
          malformed = true;
        } else {
          referred.push(token);
        }
      }
      if (malformed) return null;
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
        status: specialBody[1].toLowerCase().startsWith('expelled') ? 'droppedOut' : 'referred'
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
    // bare list, the whole body is the subject list.
    const subjectText = refSubIdx === -1 ? body : subjectPart;
    const tokens = [...subjectText.matchAll(/(\d{5})\s*\(\s*([TP](?:\s*,\s*[TP])?)\s*\)/g)];
    const leftover = subjectText.replace(/(\d{5})\s*\(\s*([TP](?:\s*,\s*[TP])?)\s*\)/g, '').replace(/[,\s]/g, '');
    // Reject only when the residue holds a roll-like (6-digit) or
    // subject-like (5-digit) number run — a mangled subject code may
    // hide in it, which would silently drop a failed subject. Pure
    // word residue is page furniture the extractor merged into the
    // entry ("BangladeshTechnicalEducationBoard...Phone:02-55006525")
    // — the phone's 8-digit run is neither a roll nor a subject.
    if (/(?:^|[^\d])\d{5,6}(?:[^\d]|$)/.test(leftover) && gpaPairs.length === 0) {
      warnings.push(`roll ${roll}: unparseable subject list residue ${JSON.stringify(leftover.slice(0, 40))}, skipped`);
      malformed = true;
    }
    for (const [, code, comp] of tokens) {
      const token = parseReferredSubjectToken(`${code}(${comp})`);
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
  // intro: the TS extractor interleaves multi-column pages, so a
  // passed intro and a promoted intro can both appear before the
  // passed entries in stream order — the section is unreliable there.
  // The shapes are unambiguous:
  // - "(gpaN: x, ...)" all numeric, or single "( 3.59 )" -> passed
  // - "{ gpaN: ref, ..., ref_sub: ... }" (or any 'ref' GPA) -> referred
  // - "{ 25911(T), ... }" bare subject list, no gpa keys -> droppedOut
  // - "( Expelled_sub ... )" -> droppedOut (early return above)
  // A referred entry can carry a NUMERIC current-semester GPA (passed
  // the semester, still carrying older referred subjects) — it is
  // still 'referred' here; promotion is derived separately (see the
  // indexer's `promoted` flag).
  let status: GazetteEntryStatus;
  if (opener === '{' && Object.keys(gpas).length === 0 && referred.length > 0) status = 'droppedOut';
  else if (anyRef || referred.length > 0) status = 'referred';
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
  const problems = validateGazetteEntry(entry);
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
 * and the intros can arrive out of order in stream text.
 */
export function parseGazetteText(text: string, meta: GazetteParseMeta): GazetteParseResult {
  const warnings: string[] = [];
  const pushWarning = (w: string) => {
    if (warnings.length < MAX_WARNINGS) warnings.push(w);
  };
  const entries: GazetteEntry[] = [];
  const institutes = new Set<string>();
  const seenRolls = new Set<string>();

  const lines = toAsciiDigits(String(text || '')).split(/\r?\n/);
  let institute: { code: string; name: string; district: string } | null = null;
  let pending: PendingEntry | null = null;

  // One printed line can hold two entries side by side (multi-column
  // pages): split a line at any mid-line entry start so each entry is
  // walked on its own. A roll + bracket mid-line is always an entry
  // start — subject codes are 5 digits, GPAs have no brackets.
  const logicalLines: string[] = [];
  for (const raw of lines) {
    const split = raw.replace(/(\s)(\d{6}\s*[\({])/g, '$1\n$2');
    logicalLines.push(...split.split('\n'));
  }

  const flushPending = () => {
    if (!pending) return;
    const entry = parseEntryText(pending.text, meta, institute, warnings);
    if (entry) {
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
    const line = rawLine.trim();
    if (isSkippableLine(line)) continue;
    if (/Expelled:/i.test(line)) expelledBlockSeen = true;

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
      continue;
    }

    // Expelled students: "4 Expelled: (Combined Disciplinary Rule 1.2)
    // 209018 ( Expelled_sub - 25722; reffered_sub 25931(T), 27231(T))"
    // or a bare "5 Expelled: (Combined Disciplinary Rule 1.3) 201759".
    // An expelled student is out of the exam — status 'droppedOut',
    // with the reffered_sub list as the referred subjects (the
    // expelled subject itself is not a subject to re-sit).
    const expelled = line.match(/^\d+\s+Expelled:\s*\([^)]*\)\s*(\d{6})\s*(?:\((.*)\))?\s*$/i);
    if (expelled) {
      flushPending();
      const roll = expelled[1];
      const body = expelled[2] || '';
      const referred: string[] = [];
      const refPart = body.match(/reffered_sub\s*(.*)/i);
      if (refPart) {
        for (const [, code, comp] of refPart[1].matchAll(/(\d{5})\s*\(\s*([TP](?:\s*,\s*[TP])?)\s*\)/g)) {
          const token = parseReferredSubjectToken(`${code}(${comp})`);
          if (token) referred.push(token);
        }
      }
      if (!institute) {
        pushWarning(`roll ${roll}: expelled entry with no institute header seen yet, skipped`);
        continue;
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
      const opens = (startText.match(/[\({]/g) || []).length;
      const closes = (startText.match(/[}\)]/g) || []).length;
      if (closes >= opens) {
        recordEntry(parseEntryText(startText, meta, institute, warnings));
      } else {
        pending = { roll: entryStart ? entryStart[1] : line, text: startText };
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
    warnings: warnings.slice(0, MAX_WARNINGS),
    warningCount: warnings.length
  };
}
