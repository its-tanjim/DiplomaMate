// Gazette backfill verifier — v2 (v1.0.64).
//
// For every diploma_in_engineering file in GAZETTE_MANIFEST with a Drive
// file ID, proves (or disproves) that the SERVER's parse of the file is
// correct, without touching Postgres or the live index:
//
//  1. Downloads the PDF from Drive.
//  2. Extracts pdftotext -layout AND no-layout texts; parses each with
//     section context ON. The parse that reconciles EXACTLY against the
//     section ground truth (0 mismatches, 0 missing, 0 unattributed) is
//     the ground truth. (Layout text interleaves multi-column entries
//     and loses some; no-layout keeps entry order. Either may win.)
//  3. Parses the layout-ordered pdf.js text (extractPdfLayoutText) with
//     section context ON — exactly what the server does now
//     (gazetteIndexer: extractPdfLayoutText + parseGazetteText(...,
//     { useSectionContext: true })) — and compares entry-by-entry
//     with the ground truth: identical => server-safe, else the file
//     is DEFERRED (fail-closed).
//     EXCEPTION — proven-real extras: the layout extractor can recover
//     entries pdftotext truncates across page breaks, so the ground
//     truth parse lacks them. An extra roll counts as PROVEN REAL (not
//     a failure) only when the INDEPENDENT pdftotext -layout text
//     contains the roll token with all of the entry's result tokens
//     nearby AND its own section attribution does not contradict the
//     entry's status (see proveExtraRoll). An unproven extra still
//     defers the file.
//  4. Checks the file's semester from the "passed in all subjects in
//     the Nth Semester" intro against the manifest semester.
//  5. Records per-file extraction time (extractSecs) so chunk runtime
//     on Render can be estimated.
//
// Usage:
//   npx tsx scripts/gazette-backfill-verify.mts [--only <substring>] [--force] [--limit N]
// Resumable: results append to the report JSON; files already in it
// are skipped unless --force. Work dir:
// ~/workspace/scratch-gazette-test/backfill-verify/ (PDFs + texts +
// report.json). Prints one summary line per file + a final tally.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GAZETTE_MANIFEST, type GazetteManifestFile } from '../server/gazetteIndexer';
import { parseGazetteText, type GazetteEntry, type GazetteParseMeta } from '../server/gazetteParser';
import { extractPdfLayoutText } from '../src/services/serverDocumentIntelligence';

const WORK_DIR = path.join(process.env.HOME || '', 'workspace', 'scratch-gazette-test', 'backfill-verify');
const REPORT_FILE = path.join(WORK_DIR, 'report.json');
mkdirSync(WORK_DIR, { recursive: true });

const args = process.argv.slice(2);
const onlySub = (() => {
  const i = args.indexOf('--only');
  return i === -1 ? null : args[i + 1] || '';
})();
const force = args.includes('--force');
const limitIdx = args.indexOf('--limit');
const limit = limitIdx === -1 ? Infinity : Number(args[limitIdx + 1] || '0') || Infinity;

type Section = 'passed' | 'referred' | 'droppedOut' | 'continuous' | 'withheld' | 'expelled' | 'unknown';

interface FileReport {
  fileName: string;
  driveFileId: string;
  manifestSemester: number;
  regulation: string;
  examLabel: string;
  publishedDate: string;
  pdfBytes: number;
  detectedSemester: number | null;
  semesterMatch: boolean | null;
  groundTruthText: 'layout' | 'nolayout' | null;
  groundTruth: { entries: number; institutes: number; bareList: number; warnings: number; expectedSkipped: number; byStatus: Record<string, number> } | null;
  serverSafe: boolean | null;
  serverDiff: { missing: number; extra: number; differing: number; instituteDiff: number; examples: string[] } | null;
  serverEntries: number | null;
  /** Seconds spent in extractPdfLayoutText (the per-file cost the backfill pays on Render). */
  extractSecs: number | null;
  /** Seconds spent in parseGazetteText on the layout text. */
  parseSecs: number | null;
  /** Extra rolls proven real against pdftotext -layout text (see proveExtraRoll) — not failures. */
  provenExtras: string[];
  reason: string;
}

function loadReport(): FileReport[] {
  try {
    if (!existsSync(REPORT_FILE)) return [];
    const parsed = JSON.parse(readFileSync(REPORT_FILE, 'utf-8')) as FileReport[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveReport(rows: FileReport[]): void {
  writeFileSync(REPORT_FILE, JSON.stringify(rows, null, 1));
}

/** Mirror of the parser's section detection (same patterns, same order). */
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
  // True while the lines after a disciplinary "N Expelled: (…)" marker
  // are still that list's rolls: the board prints the first roll on the
  // marker line and the rest as bare roll lines ("302037" on its own
  // line, sometimes across a page break). The parser records those as
  // droppedOut (its orphan-roll rule), so the attribution must too —
  // otherwise they show up as "unattributed" parser entries. Cleared
  // by the next institute header or the next intro.
  let expelledListActive = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    // Entry starts on this line are attributed with the section in
    // force — but first update the section if this line ALSO carries
    // an intro phrase (an intro can share a line with the first entry
    // in no-layout text). The two-line window (for intros split
    // across a line break, "have been declared" / "dropped out") is
    // NOT applied to entry lines: after an intro line, `prev` still
    // holds the intro, and re-matching it against the following entry
    // line would swallow that entry as an "intro" and never attribute
    // it — the bug that hid 402 first-entries (one per institute
    // block) in the Dec 2024 4th-sem file.
    const hasEntry = /(\d{6})\s*([\({]|cgpa:)/.test(line);
    const s = detectSection(line) ?? (hasEntry ? null : detectSection(`${prev} ${line}`));
    if (s) {
      section = s;
      expelledListActive = false;
    }
    prev = line;
    if (/^\d{4,6}\s*-\s*.+/.test(line)) {
      section = 'unknown';
      expelledListActive = false;
    }
    const exp = line.match(/^\d+\s+Expelled:\s*\([^)]*\)\s*(\d{6})/i);
    if (exp) {
      out.set(exp[1], { section: 'expelled', startLine: line.slice(0, 80) });
      expelledListActive = true;
    } else if (/^\d+\s+Expelled:\s*\([^)]*\)/i.test(line)) {
      // Marker line whose roll was pushed to the next line by a page
      // break ("5 Expelled: (Combined Disciplinary Rule 1.3) Page 100
      // of 1181") — the following bare roll is still the expelled
      // roll, so the list stays active even though no roll was
      // attributed from this line.
      expelledListActive = true;
    }
    // A bare roll on its own line: either an expelled-list
    // continuation (above) or a roll whose bracket opens on the next
    // line (the parser joins those). Attribute it with the section in
    // force — 'unknown' when no intro has been seen yet (the
    // reconcile then skips the status check for it, but the roll is
    // accounted for instead of "unattributed").
    if (/^\d{6}$/.test(line) && !out.has(line)) {
      out.set(line, { section: expelledListActive ? 'expelled' : section, startLine: line });
    }
    // Entry starts can appear MID-LINE in no-layout text (two
    // entries on one row, e.g. "300116 ( 3.25 )  300135 ( 3.27 )")
    // — the parser splits those, so the attribution must too.
    for (const m of line.matchAll(/(\d{6})\s*([\({]|cgpa:)/g)) {
      if (!out.has(m[1])) {
        out.set(m[1], { section, startLine: line.slice(0, 100) });
      }
    }
  }
  return out;
}

interface Reconcile {
  mismatches: number;
  /** Missing entries that are NOT excused (see below). */
  missing: number;
  /** Missing entries excused: the parser skipped them with a warning naming the roll (page-break truncation, Canceled_sub, malformed entry) or they sit in the continuous-assessment section (Canceled_sub has no clean representation — documented gap, fail-closed). */
  expectedSkipped: number;
  unattributed: number;
  mismatchExamples: string[];
  missingExamples: string[];
}

function reconcile(
  parsed: { entries: GazetteEntry[]; warnings: string[] },
  truth: Map<string, { section: Section }>
): Reconcile {
  const warnedRolls = new Set<string>();
  for (const w of parsed.warnings) {
    const m = w.match(/roll (\d{6})/);
    if (m) warnedRolls.add(m[1]);
  }
  let mismatches = 0;
  const mismatchExamples: string[] = [];
  let missing = 0;
  let expectedSkipped = 0;
  const missingExamples: string[] = [];
  for (const [roll, t] of truth) {
    const p = parsed.entries.find((e) => e.roll === roll);
    if (!p) {
      if (t.section === 'continuous' || warnedRolls.has(roll)) {
        expectedSkipped += 1;
      } else {
        missing += 1;
        if (missingExamples.length < 3) missingExamples.push(`${roll} [${t.section}]`);
      }
      continue;
    }
    const want = t.section === 'expelled' ? 'droppedOut' : t.section === 'continuous' || t.section === 'withheld' || t.section === 'unknown' ? null : t.section;
    if (want && p.status !== want) {
      mismatches += 1;
      if (mismatchExamples.length < 3) mismatchExamples.push(`${roll} [${t.section}] -> ${p.status}`);
    }
  }
  const unattributed = parsed.entries.filter((e) => !truth.has(e.roll)).length;
  return { mismatches, missing, expectedSkipped, unattributed, mismatchExamples, missingExamples };
}

function entryKey(e: GazetteEntry): string {
  // RESULT key only (status + GPAs + referred subjects). The institute
  // is display metadata, compared separately: the TS extractor
  // interleaves institute headers, so a few rolls per file can carry
  // a neighbouring institute's code while their RESULT is exactly
  // right. That is a known, counted caveat — not a wrong result.
  const gpas = Object.entries(e.gpas).sort(([a], [b]) => Number(a) - Number(b));
  return JSON.stringify({ s: e.status, g: gpas, r: [...e.referred].sort() });
}

function detectSemester(text: string): number | null {
  // The passed-section intro names exactly one semester.
  const m = text.match(/passed in all subjects in the (\d)(?:st|nd|rd|th) Semester/i);
  if (m) return Number(m[1]);
  return null;
}

/**
 * Prove that an "extra" roll (in the server parse, absent from the
 * pdftotext ground-truth parse) is a REAL gazette entry that pdftotext
 * truncated across a page break — using the INDEPENDENT pdftotext
 * -layout text, never the server's own text.
 *
 * Returns null when proven, else the reason it could not be proven
 * (the file then stays deferred — fail-closed).
 *
 * Proof bar:
 *  (a) the roll token appears in the -layout text;
 *  (b) every checkable result token of the entry appears near the roll
 *      in that text (referred subject codes; GPA values for a passed
 *      entry; window ±5,000 chars, whitespace-insensitive, so a split
 *      across a page break still matches);
 *  (c) the -layout text's own section attribution for the roll does
 *      not contradict the entry's status.
 * A bare droppedOut entry has no result tokens, so (b) is vacuous and
 * (c) must positively match (attributed section droppedOut/expelled).
 */
function proveExtraRoll(
  roll: string,
  entry: GazetteEntry,
  layoutText: string,
  layoutAttr: Map<string, { section: Section; startLine: string }>
): string | null {
  const idx = layoutText.indexOf(roll);
  if (idx === -1) return 'roll token absent from pdftotext -layout text';
  const tokens: string[] = [...entry.referred];
  if (entry.status === 'passed') {
    for (const [, g] of Object.entries(entry.gpas)) tokens.push(String(g));
  }
  const squash = (s: string): string => s.replace(/\s+/g, '');
  const window = squash(layoutText.slice(Math.max(0, idx - 500), idx + 5000));
  const missingTokens = tokens.filter((t) => !window.includes(squash(t)));
  if (missingTokens.length > 0) {
    return `result tokens missing from -layout text near roll: ${missingTokens.slice(0, 3).join(', ')}`;
  }
  const attr = layoutAttr.get(roll);
  const want =
    !attr ? null
    : attr.section === 'expelled' ? 'droppedOut'
    : attr.section === 'continuous' || attr.section === 'withheld' || attr.section === 'unknown' ? null
    : attr.section;
  if (want && want !== entry.status) {
    return `-layout attribution says ${attr!.section}, entry is ${entry.status}`;
  }
  if (tokens.length === 0 && !want) {
    return 'bare entry with no section attribution in -layout text';
  }
  return null;
}

async function downloadFromDrive(fileId: string, fileName: string, dest: string): Promise<number> {
  if (existsSync(dest)) {
    const buf = readFileSync(dest);
    if (buf.length > 0 && buf.subarray(0, 4).toString('latin1') === '%PDF') return buf.length;
  }
  const url = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/pdf, */*',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
        },
        signal: AbortSignal.timeout(60000)
      });
      if (!res.ok) throw new Error(`Drive HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new Error('Drive returned an empty file');
      if (buf.length > 50 * 1024 * 1024) throw new Error(`Drive file too large (${buf.length} bytes)`);
      if (buf[0] === 0x3c) throw new Error('Drive returned an HTML page (download warning), not a PDF');
      if (buf.subarray(0, 4).toString('latin1') !== '%PDF') throw new Error('Downloaded file is not a PDF');
      writeFileSync(dest, buf);
      return buf.length;
    } catch (err: any) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastError || new Error('Drive download failed');
}

function pdftotext(pdf: string, out: string, layout: boolean): boolean {
  try {
    execFileSync('pdftotext', layout ? ['-layout', pdf, out] : [pdf, out], { stdio: 'ignore', timeout: 120000 });
    return existsSync(out) && readFileSync(out, 'utf-8').trim().length > 100;
  } catch {
    return false;
  }
}

async function verifyFile(file: GazetteManifestFile): Promise<FileReport> {
  const meta: GazetteParseMeta = {
    semester: file.semester,
    regulation: file.regulation,
    examLabel: file.examLabel,
    publishedDate: file.publishedDate,
    fileName: file.fileName
  };
  const base: FileReport = {
    fileName: file.fileName,
    driveFileId: file.driveFileId || '',
    manifestSemester: file.semester,
    regulation: file.regulation,
    examLabel: file.examLabel,
    publishedDate: file.publishedDate,
    pdfBytes: 0,
    detectedSemester: null,
    semesterMatch: null,
    groundTruthText: null,
    groundTruth: null,
    serverSafe: null,
    serverDiff: null,
    serverEntries: null,
    extractSecs: null,
    parseSecs: null,
    provenExtras: [],
    reason: ''
  };
  // Work files are keyed by Drive file ID: several exams reuse the
  // same fileName (e.g. RESULT_1st_2022_Regulation.pdf), and keying
  // by name alone would silently verify the same PDF twice.
  const safeName = `${file.driveFileId}_${file.fileName}`.replace(/[^A-Za-z0-9._-]+/g, '_');
  const pdfPath = path.join(WORK_DIR, safeName);
  const layoutPath = path.join(WORK_DIR, `${safeName}.layout.txt`);
  const nolayoutPath = path.join(WORK_DIR, `${safeName}.nolayout.txt`);
  try {
    base.pdfBytes = await downloadFromDrive(file.driveFileId || '', file.fileName, pdfPath);
  } catch (err: any) {
    base.reason = `download failed: ${err?.message || String(err)}`;
    return base;
  }
  const layoutOk = pdftotext(pdfPath, layoutPath, true);
  const nolayoutOk = pdftotext(pdfPath, nolayoutPath, false);
  if (!layoutOk && !nolayoutOk) {
    base.reason = 'pdftotext produced no text from this PDF';
    return base;
  }
  // Ground truth: parse each pdftotext variant with section context and
  // keep the one that reconciles exactly. Prefer layout on ties.
  let groundTruth: { entries: GazetteEntry[] } | null = null;
  let groundTruthText: 'layout' | 'nolayout' | null = null;
  let groundTruthStats: FileReport['groundTruth'] = null;
  let groundTruthReason = '';
  let groundTruthNote = '';
  for (const [which, txtPath, ok] of [
    ['layout', layoutPath, layoutOk],
    ['nolayout', nolayoutPath, nolayoutOk]
  ] as const) {
    if (!ok) continue;
    const text = readFileSync(txtPath, 'utf-8');
    const parsed = parseGazetteText(text, meta, { useSectionContext: true });
    const truth = attributeSections(text);
    const rec = reconcile(parsed, truth);
    const clean = rec.mismatches === 0 && rec.missing === 0 && rec.unattributed === 0;
    if (clean) {
      // A clean reconcile on this text wins. If both clean, they must
      // agree entry-by-entry; layout wins ties only when they agree.
      if (!groundTruth) {
        groundTruth = parsed;
        groundTruthText = which;
        const byStatus: Record<string, number> = {};
        for (const e of parsed.entries) byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
        groundTruthStats = { entries: parsed.entryCount, institutes: parsed.instituteCount, bareList: parsed.bareListCount, warnings: parsed.warningCount, expectedSkipped: rec.expectedSkipped, byStatus };
        base.detectedSemester = detectSemester(text);
      } else {
        const prevKeys = new Map(groundTruth.entries.map((e) => [e.roll, entryKey(e)]));
        let diff = 0;
        for (const e of parsed.entries) if (prevKeys.get(e.roll) !== entryKey(e)) diff += 1;
        diff += [...prevKeys.keys()].filter((r) => !parsed.entries.some((e) => e.roll === r)).length;
        if (diff > 0) {
          // Both texts reconcile on STATUS but disagree on subjects /
          // GPAs. Prefer the cleaner parse: a duplicated subject token
          // inside one entry's referred list is a certain corruption
          // signal (layout text interleaves columns and merges a
          // neighbour's subjects into the entry); fewer entries means
          // truncation losses. Nolayout wins the final tie — layout is
          // the known-corrupting variant. (7th Sem 2010: layout has
          // duplicated subjects and 36 fewer entries than nolayout.)
          const dupTokens = (p: { entries: GazetteEntry[] }): number => {
            let n = 0;
            for (const e of p.entries) {
              if (new Set(e.referred).size !== e.referred.length) n += 1;
            }
            return n;
          };
          const prevDup = dupTokens(groundTruth);
          const curDup = dupTokens(parsed);
          const prevCount = groundTruth.entries.length;
          const curCount = parsed.entries.length;
          // groundTruth holds the FIRST reconciling text (layout);
          // parsed is the second (nolayout). Keep layout only when
          // strictly cleaner — otherwise nolayout wins.
          const keepPrev = prevDup < curDup || (prevDup === curDup && prevCount > curCount);
          if (keepPrev) {
            groundTruthNote = `layout and nolayout both reconcile but differ on ${diff} entries — kept layout (duplicate-subject entries ${prevDup} vs ${curDup}; ${prevCount} vs ${curCount} entries)`;
          } else {
            groundTruth = parsed;
            groundTruthText = which;
            const byStatus: Record<string, number> = {};
            for (const e of parsed.entries) byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
            groundTruthStats = { entries: parsed.entryCount, institutes: parsed.instituteCount, bareList: parsed.bareListCount, warnings: parsed.warningCount, expectedSkipped: rec.expectedSkipped, byStatus };
            base.detectedSemester = detectSemester(readFileSync(txtPath, 'utf-8'));
            groundTruthNote = `layout and nolayout both reconcile but differ on ${diff} entries — kept nolayout (duplicate-subject entries ${curDup} vs ${prevDup}; ${curCount} vs ${prevCount} entries)`;
          }
        }
      }
    } else if (!groundTruth) {
      const r = `${which}: reconcile mismatches=${rec.mismatches} missing=${rec.missing} (expected-skipped ${rec.expectedSkipped}) unattributed=${rec.unattributed}` +
        (rec.mismatchExamples.length ? ` e.g. ${rec.mismatchExamples[0]}` : '') +
        (rec.missingExamples.length ? ` missing e.g. ${rec.missingExamples[0]}` : '');
      groundTruthReason = groundTruthReason ? `${groundTruthReason} | ${r}` : r;
    }
  }
  if (!groundTruth || !groundTruthStats) {
    base.reason = groundTruthReason || 'no pdftotext variant reconciled exactly';
    return base;
  }
  base.groundTruthText = groundTruthText;
  base.groundTruth = groundTruthStats;
  if (base.detectedSemester !== null) base.semesterMatch = base.detectedSemester === file.semester;
  // Server parse (v2): layout-ordered pdf.js extraction + section
  // context ON — exactly what the server does now (gazetteIndexer).
  const pdfBuf = readFileSync(pdfPath);
  let layoutExtracted = '';
  const tExtract0 = Date.now();
  try {
    layoutExtracted = (await extractPdfLayoutText(pdfBuf)).combinedText || '';
  } catch (err: any) {
    base.reason = `layout extractor failed: ${err?.message || String(err)}`;
    return base;
  }
  base.extractSecs = +((Date.now() - tExtract0) / 1000).toFixed(1);
  if (layoutExtracted.trim().length < 100) {
    base.reason = 'layout extractor returned almost no text';
    return base;
  }
  const tParse0 = Date.now();
  const serverParsed = parseGazetteText(layoutExtracted, meta, { useSectionContext: true });
  base.parseSecs = +((Date.now() - tParse0) / 1000).toFixed(2);
  base.serverEntries = serverParsed.entryCount;
  const truthMap = new Map(groundTruth.entries.map((e) => [e.roll, entryKey(e)]));
  const serverMap = new Map(serverParsed.entries.map((e) => [e.roll, entryKey(e)]));
  const truthInst = new Map(groundTruth.entries.map((e) => [e.roll, e.instituteCode]));
  const serverInst = new Map(serverParsed.entries.map((e) => [e.roll, e.instituteCode]));
  let missing = 0;
  let extra = 0;
  let differing = 0;
  let instituteDiff = 0;
  const examples: string[] = [];
  for (const [roll, key] of truthMap) {
    const s = serverMap.get(roll);
    if (s === undefined) {
      missing += 1;
      if (examples.length < 5) examples.push(`missing in server parse: ${roll}`);
    } else if (s !== key) {
      differing += 1;
      if (examples.length < 5) examples.push(`differs: ${roll}`);
    } else if (serverInst.get(roll) !== truthInst.get(roll)) {
      instituteDiff += 1;
      if (examples.length < 5) examples.push(`institute differs: ${roll} (server ${serverInst.get(roll)} vs truth ${truthInst.get(roll)})`);
    }
  }
  const extraRolls: string[] = [];
  for (const roll of serverMap.keys()) {
    if (!truthMap.has(roll)) {
      extra += 1;
      extraRolls.push(roll);
      if (examples.length < 5) examples.push(`extra in server parse: ${roll}`);
    }
  }
  // Proven-real extras (see header): each extra roll is checked
  // against the independent pdftotext -layout text. Only a proven
  // extra stops counting as a failure; anything unproven keeps the
  // file deferred.
  let unprovenExtra = 0;
  const unprovenReasons: string[] = [];
  if (extraRolls.length > 0) {
    const layoutText = layoutOk ? readFileSync(layoutPath, 'utf-8') : '';
    const layoutAttr = layoutOk ? attributeSections(layoutText) : new Map();
    const serverByRoll = new Map(serverParsed.entries.map((e) => [e.roll, e]));
    for (const roll of extraRolls) {
      const entry = serverByRoll.get(roll);
      const fail = !entry
        ? 'no server entry (internal error)'
        : !layoutOk
          ? 'no pdftotext -layout text to prove against'
          : proveExtraRoll(roll, entry, layoutText, layoutAttr);
      if (fail === null) {
        base.provenExtras.push(roll);
      } else {
        unprovenExtra += 1;
        unprovenReasons.push(`${roll}: ${fail}`);
      }
    }
    // Proven extras are real entries, not errors — drop them from the
    // examples so the reason line is not misleading.
    if (base.provenExtras.length > 0) {
      const provenSet = new Set(base.provenExtras);
      for (let i = examples.length - 1; i >= 0; i -= 1) {
        const m = examples[i].match(/extra in server parse: (\d{6})/);
        if (m && provenSet.has(m[1])) examples.splice(i, 1);
      }
    }
  }
  base.serverDiff = { missing, extra, differing, instituteDiff, examples };
  base.serverSafe = missing === 0 && unprovenExtra === 0 && differing === 0;
  const noteSuffix = groundTruthNote ? ` — ${groundTruthNote}` : '';
  const provenSuffix =
    base.provenExtras.length > 0
      ? ` — ${base.provenExtras.length} extra roll(s) proven real vs pdftotext -layout text: ${base.provenExtras.join(', ')}`
      : '';
  const unprovenSuffix = unprovenExtra > 0 ? ` — unproven extras: ${unprovenReasons.slice(0, 3).join('; ')}` : '';
  if (!base.serverSafe) {
    base.reason = `server parse differs from ground truth (missing ${missing}, extra ${extra} (${base.provenExtras.length} proven real, ${unprovenExtra} unproven), differing ${differing}, institute-only ${instituteDiff})${unprovenSuffix}${noteSuffix}`;
  } else if (base.semesterMatch === false) {
    base.serverSafe = false;
    base.reason = `semester mismatch: manifest says ${file.semester}, PDF intro says ${base.detectedSemester}${noteSuffix}`;
  } else {
    base.reason =
      instituteDiff > 0
        ? `server-safe (result identical; institute differs for ${instituteDiff} rolls — extractor header interleave)${provenSuffix}${noteSuffix}`
        : `server-safe${provenSuffix}${noteSuffix}`;
  }
  return base;
}

async function main(): Promise<void> {
  const rows = loadReport();
  const done = new Set(rows.map((r) => `${r.driveFileId}|${r.fileName}`));
  const files = GAZETTE_MANIFEST.filter(
    (f) => f.curriculum === 'diploma_in_engineering' && !!f.driveFileId && (!onlySub || f.fileName.includes(onlySub))
  );
  console.log(`manifest engineering files with Drive IDs: ${files.length} (already verified: ${rows.length})`);
  let processed = 0;
  for (const file of files) {
    if (processed >= limit) break;
    const key = `${file.driveFileId}|${file.fileName}`;
    if (!force && done.has(key)) continue;
    const started = Date.now();
    const row = await verifyFile(file);
    const idx = rows.findIndex((r) => `${r.driveFileId}|${r.fileName}` === key);
    if (idx === -1) rows.push(row);
    else rows[idx] = row;
    saveReport(rows);
    processed += 1;
    const secs = ((Date.now() - started) / 1000).toFixed(0);
    console.log(
      `[${processed}] ${row.fileName} (${row.regulation}, sem ${row.manifestSemester}): ` +
        (row.groundTruth
          ? `${row.groundTruth.entries} entries, bare=${row.groundTruth.bareList}, byStatus=${JSON.stringify(row.groundTruth.byStatus)}, ` +
            `serverSafe=${row.serverSafe}, serverEntries=${row.serverEntries}, ` +
            `diff=${JSON.stringify(row.serverDiff)}, semMatch=${row.semesterMatch}, ` +
            `extract=${row.extractSecs ?? '?'}s parse=${row.parseSecs ?? '?'}s` +
            (row.provenExtras.length > 0 ? ` provenExtras=[${row.provenExtras.join(',')}]` : '')
          : `FAILED — ${row.reason}`) +
        ` [${secs}s]`
    );
  }
  const safe = rows.filter((r) => r.serverSafe === true).length;
  const deferred = rows.filter((r) => r.serverSafe === false).length;
  const failed = rows.filter((r) => r.serverSafe === null).length;
  console.log(`\nTOTAL: ${rows.length} files — server-safe ${safe}, deferred ${deferred}, failed-to-verify ${failed}`);
  console.log(`report: ${REPORT_FILE}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
