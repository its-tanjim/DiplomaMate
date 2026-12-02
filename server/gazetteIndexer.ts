/**
 * Gazette indexer — BTEB gazette-only results (v1.0.59).
 *
 * Downloads the board's public gazette PDFs from Google Drive (or
 * parses local PDFs from GAZETTE_SEED_DIR in tests), extracts text with
 * the in-repo pure-TS PDF extractor (Render has NO pdftotext binary),
 * parses them with server/gazetteParser.ts, and merges them into a
 * per-roll index.
 *
 * Merge rule: one record per roll; per semester the LATEST publication
 * wins; rescrutiny / correction files, when added later to the
 * manifest with a later publishedDate, override the earlier file for
 * that semester. Never compute a CGPA; never show marks (gazettes
 * have none); never fabricate a result.
 *
 * Persistence is Postgres-first (table `gazette_results`, created by
 * supabase-gazette-v1.0.59.sql) with a JSON fallback to
 * data/gazette-index.json — NEVER commit that file.
 *
 * v1.0.60 — Postgres-FIRST reads, no full index in memory. Lookups
 * read one roll at a time from Postgres (PK SELECT on
 * `gazette_results`); the in-memory Map / data/gazette-index.json is
 * only a fallback when Postgres is unreachable (local dev / tests).
 * v1.0.59 kept all ~159k records (~104 MB) in RAM forever and
 * rebuilt them from Drive on EVERY boot, which OOM-restarted the
 * Render free instance every few minutes. The Drive rebuild is now a
 * BACKFILL only: it runs at boot only when the Postgres table is
 * empty/missing, or when an admin triggers POST
 * /api/admin/gazette/backfill. After a successful Postgres persist
 * the in-memory map is released and no JSON file is written.
 *
 * If the table is missing (PGRST205 / 42P01 / "does not exist") the
 * indexer logs once and continues on JSON only; a missing table must
 * never crash boot.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractPdfContentInBatches } from '../src/services/serverDocumentIntelligence';
import { getSupabaseClient, isSupabaseConfigured } from './supabaseClient';
import { parseGazetteText, type GazetteEntry, type GazetteParseMeta } from './gazetteParser';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Repo-root data/ — the same directory server.ts uses for its JSON
// stores (academic-store.json, bteb-results.json). This module lives
// in server/, so __dirname alone would wrongly give server/data/.
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const INDEX_JSON_FILE = path.join(DATA_DIR, 'gazette-index.json');

const DRIVE_DOWNLOAD_TIMEOUT_MS = 20000;
const DRIVE_MAX_BYTES = 50 * 1024 * 1024;
const GAZETTE_TABLE = 'gazette_results';

export type GazetteCurriculum = 'diploma_in_engineering' | 'allied' | 'marine_trade' | 'tourism' | 'manual';

export interface GazetteManifestFile {
  fileName: string;
  /** Google Drive file ID; null when the file is local-only (no ID known). */
  driveFileId: string | null;
  semester: number;
  regulation: string;
  curriculum: GazetteCurriculum;
  examLabel: string;
  /** ISO date (YYYY-MM-DD) the gazette was published. */
  publishedDate: string;
}

const NOV_2026_EXAM_LABEL = 'Diploma in Engineering, Examination 2025 (Held Aug–Sep 2026)';
const NOV_2026_PUBLISHED = '2026-11-10';

/**
 * Manifest — the Nov 10 2026 exam folder (Drive folder
 * 1VBFhO5vvNp12HPHp9eAMSiZhP69B0omi, "Diploma-in-Engineering,
 * Diploma in Tourism & Hospitality and Certificate in Marine Trade
 * Examination-2025 (Held in August-September, 2026) Result") plus the
 * 7th-semester 2022-regulation proof file (exam 2024, local only —
 * its Drive file ID is not known yet).
 *
 * Only `diploma_in_engineering` files are merged into the index: the
 * Allied / Marine Trade / Tourism files are other curricula, and a
 * roll can exist in several of them — indexing them under the diploma
 * curriculum could show a wrong result. They stay listed here so a
 * later release can add them as separate curricula; they are logged
 * as skipped, never silently indexed.
 */
export const GAZETTE_MANIFEST: GazetteManifestFile[] = [
  { fileName: 'RESULT_1st_2022_Regulation.pdf', driveFileId: '1XqSFilA9sqHI9eU3CHETIuXUdHVCOEN1', semester: 1, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_1st_Allied.pdf', driveFileId: '1noROrH_696TWFIMoovSWeEmjXqW7hnsg', semester: 1, regulation: '2022', curriculum: 'allied', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_2nd_2022_Regulation.pdf', driveFileId: '1qV4X7lCoJ3u3sCuysnB8OAugC8VOW8Um', semester: 2, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_2nd_Allied.pdf', driveFileId: '1XCQEGCEH5MSvvVRGTelxxr2PzDBTGhJz', semester: 2, regulation: '2022', curriculum: 'allied', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_2nd_Marine_Trade.pdf', driveFileId: '1uogKP2didlvtcANPKzjsQPs4BzNmda5N', semester: 2, regulation: '2022', curriculum: 'marine_trade', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_3rd_2022_Regulation.pdf', driveFileId: '1uY2UK2Xpy3qL5__u2-m7dYB9Pxp4CQ93', semester: 3, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_3rd_Marine_Trade.pdf', driveFileId: '1UIkPiqmqdrWVJ4rsN0lLUZcgoKKF8uzN', semester: 3, regulation: '2022', curriculum: 'marine_trade', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_4th_2022_Regulation.pdf', driveFileId: '1j5gZL_28zkJGyl9A6T2e37KfC_1yUh4V', semester: 4, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_4th_Marine_Trade.pdf', driveFileId: '1hfDdPjWTleQ1gZsTyo4ttQfB7WZA4jVn', semester: 4, regulation: '2022', curriculum: 'marine_trade', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_5th_2016_Regulation.pdf', driveFileId: '1BAuAYpineW_aeksgTV707fsDLPCcCUx5', semester: 5, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_5th_2022_Regulation.pdf', driveFileId: '16sZxzsuBL6SSSDMZRcF7JIXFGNG4JCkj', semester: 5, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_6th_2022_Regulation.pdf', driveFileId: '1pajfH9S--ry59E-KQ9zlUPyZm6p3VnmS', semester: 6, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_7th_2016_Regulation.pdf', driveFileId: '1D9agfvW3Q0iB2LjajWWMsObSwnT415EQ', semester: 7, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_7th_2022_Regulation.pdf', driveFileId: '15lfE-gCcP3IxXWFSacKR_g0ktuHWRpm9', semester: 7, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_7th_Tourism.pdf', driveFileId: '1-O_xq-ms2XSSc2JVq5gGIK4I4H3PmC4P', semester: 7, regulation: '2022', curriculum: 'tourism', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_8th_irr_2016_Regulation.pdf', driveFileId: '1CjJKR-8Rhw5lR0FGpxpIoRfc7hpce-up', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_8th_irr_2022_Regulation.pdf', driveFileId: '1TSU6kfPJy-CKEarQNDWbuKtrgZqHsAAT', semester: 8, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'Manual Result-2026.pdf', driveFileId: '1yQZQPLiqhZwxW57EW7uzT85WA1vZDBgo', semester: 0, regulation: '', curriculum: 'manual', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  // Proof file: 7th-semester 2022-regulation, exam 2024 (memo
  // 57.17.0000.301.31.001.25.211, dated 24-11-2025). No Drive file ID
  // known — it only ever comes from GAZETTE_SEED_DIR.
  { fileName: 're_7th_2022.pdf', driveFileId: null, semester: 7, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Jul–Aug 2025)', publishedDate: '2025-11-24' }
];

export interface GazetteSemesterResult {
  semester: number;
  regulation: string;
  status: 'passed' | 'referred' | 'droppedOut';
  /**
   * Promoted to the next semester. True for semesters 1-7 unless the
   * roll appeared in a "dropped out" section of that gazette (status
   * 'droppedOut') — dropped-out rolls are NOT promoted. Semester 8
   * is the final semester, so it is never promoted. The client shows
   * its "Promoted to the next semester" badge from this flag.
   */
  promoted: boolean;
  /** This semester's own GPA, when the gazette gives a number for it. */
  gpa?: number;
  /** Full GPA ladder as printed (semester -> GPA), numeric values only. */
  gpaBySemester: { [semester: number]: number };
  referredSubjects: { subCode: string; type: string }[];
  examLabel: string;
  publishedDate: string;
  fileName: string;
}

export interface GazetteRollRecord {
  roll: string;
  regulation: string;
  instituteCode: string;
  instituteName: string;
  district: string;
  semesters: GazetteSemesterResult[];
  indexedAt: string;
  /**
   * Which entry the roll-level institute came from (latest
   * publishedDate wins, ties break to the higher semester) — so an
   * older file processed later in the manifest never overwrites a
   * newer institute.
   */
  instituteSource?: { publishedDate: string; semester: number };
}

export type GazetteBuildStatus = 'idle' | 'building' | 'ready' | 'failed' | 'disabled';

interface GazetteIndexState {
  status: GazetteBuildStatus;
  builtAt: string | null;
  rollCount: number;
  filesIndexed: number;
  lastError: string | null;
  postgresAvailable: boolean | null;
  /** Last known Postgres row count (from the cached head-count query); null until checked. */
  postgresRollCount: number | null;
}

const state: GazetteIndexState = {
  status: 'idle',
  builtAt: null,
  rollCount: 0,
  filesIndexed: 0,
  lastError: null,
  postgresAvailable: null,
  postgresRollCount: null
};

const rolls = new Map<string, GazetteRollRecord>();
let buildInFlight: Promise<void> | null = null;
let postgresMissingLogged = false;

export function getGazetteBuildState(): GazetteIndexState {
  return { ...state };
}

/** True when a lookup has a store to read: a JSON index loaded in memory, or Postgres known to hold rows. */
export function isGazetteIndexReady(): boolean {
  if (rolls.size > 0) return true;
  return state.postgresAvailable === true;
}

export function getGazetteResult(roll: string): GazetteRollRecord | null {
  return rolls.get(roll) || null;
}

// ---------------------------------------------------------------------------
// v1.0.60 — Postgres-first per-roll reads (no full index in memory)
// ---------------------------------------------------------------------------

/** Cached Postgres row count (head query) so every lookup does not re-count the table. */
let pgCountCache: { count: number; at: number } | null = null;
const PG_COUNT_TTL_MS = 10 * 60 * 1000;

/** Head-count the gazette_results table. Null when Postgres is unconfigured, the table is missing, or the query fails. */
export async function getGazettePostgresCountCached(): Promise<number | null> {
  if (pgCountCache && Date.now() - pgCountCache.at < PG_COUNT_TTL_MS) return pgCountCache.count;
  if (!isSupabaseConfigured()) return null;
  try {
    const client = getSupabaseClient();
    const { count, error } = await client.from(GAZETTE_TABLE).select('roll', { count: 'exact', head: true });
    if (error) throw error;
    const n = typeof count === 'number' ? count : 0;
    pgCountCache = { count: n, at: Date.now() };
    state.postgresRollCount = n;
    return n;
  } catch {
    return null;
  }
}

/** Minimal shape check for a gazette_results.data payload — a corrupt row must fail closed, never render. */
function isValidGazetteRecord(data: unknown): data is GazetteRollRecord {
  if (!data || typeof data !== 'object') return false;
  const r = data as Partial<GazetteRollRecord>;
  return typeof r.roll === 'string' && typeof r.instituteCode === 'string' && Array.isArray(r.semesters) && r.semesters.length > 0;
}

export type GazetteLookupStatus = 'found' | 'not_found' | 'not_indexed' | 'upstream_unavailable';
export interface GazetteLookupResult {
  status: GazetteLookupStatus;
  record: GazetteRollRecord | null;
}

function indexUnavailableStatus(): 'not_indexed' | 'upstream_unavailable' {
  return state.status === 'failed' ? 'upstream_unavailable' : 'not_indexed';
}

/**
 * Look up ONE roll, Postgres-first (PK SELECT, milliseconds, no full
 * index load). Falls back to the in-memory Map (data/gazette-index.json,
 * local dev / tests) only when Postgres is unreachable or the table is
 * missing. Never throws — every failure mode maps to a fail-closed
 * status the endpoint can answer 200 with.
 */
export async function lookupGazetteRoll(roll: string): Promise<GazetteLookupResult> {
  if (isSupabaseConfigured()) {
    try {
      const client = getSupabaseClient();
      const { data, error } = await client
        .from(GAZETTE_TABLE)
        .select('data')
        .eq('roll', roll)
        .limit(1);
      if (error) throw error;
      const row = Array.isArray(data) ? data[0] : null;
      const record = (row as { data?: unknown } | null)?.data;
      if (record !== undefined && record !== null) {
        if (!isValidGazetteRecord(record)) {
          console.warn(`[Gazette Index] Postgres row for roll ${roll} is corrupt (bad shape) — failing closed.`);
          return { status: 'upstream_unavailable', record: null };
        }
        state.postgresAvailable = true;
        return { status: 'found', record };
      }
      // Row absent: is the table populated at all? A populated table
      // means the roll genuinely has no gazette result; an empty
      // table means the index was never built.
      const count = await getGazettePostgresCountCached();
      if (count !== null) {
        state.postgresAvailable = true;
        return count > 0
          ? { status: 'not_found', record: null }
          : { status: indexUnavailableStatus(), record: null };
      }
      // Count query failed too — Postgres is effectively unreachable;
      // fall through to the JSON fallback below.
    } catch (err: any) {
      console.warn(`[Gazette Index] Postgres lookup failed (${err?.message || String(err)}) — trying the JSON fallback.`);
    }
  }
  const fromJson = rolls.get(roll);
  if (fromJson) return { status: 'found', record: fromJson };
  return { status: indexUnavailableStatus(), record: null };
}

function log(tag: string, msg: string): void {
  console.log(`[Gazette Index] ${tag}: ${msg}`);
}

function isMissingTableError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'PGRST205' || code === '42P01') return true;
  const message = error instanceof Error ? error.message : String(error || '');
  return /relation .* does not exist|Could not find the table/i.test(message);
}

async function downloadFromDrive(fileId: string, fileName: string): Promise<Buffer> {
  const url = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/pdf, */*',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
        },
        signal: AbortSignal.timeout(DRIVE_DOWNLOAD_TIMEOUT_MS)
      });
      if (!res.ok) throw new Error(`Drive HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new Error('Drive returned an empty file');
      if (buf.length > DRIVE_MAX_BYTES) throw new Error(`Drive file too large (${buf.length} bytes)`);
      // A Drive virus-scan warning page is HTML, not a PDF.
      if (buf[0] === 0x3c) throw new Error('Drive returned an HTML page (download warning), not a PDF');
      if (buf.subarray(0, 4).toString('latin1') !== '%PDF') {
        throw new Error('Downloaded file is not a PDF');
      }
      return buf;
    } catch (err: any) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt === 0) {
        console.warn(`[Gazette Index] ${fileName} download failed (${lastError.message}) — retrying once.`);
      }
    }
  }
  throw lastError || new Error('Drive download failed');
}

function splitSubjectToken(token: string): { subCode: string; type: string } {
  const m = token.match(/^(\d{5})\(([^)]+)\)$/);
  if (!m) return { subCode: token, type: 'T' };
  return { subCode: m[1], type: m[2].replace(/\s+/g, '') };
}

function entryToSemesterResult(entry: GazetteEntry, meta: GazetteParseMeta): GazetteSemesterResult {
  const gpaBySemester: { [semester: number]: number } = {};
  for (const [sem, gpa] of Object.entries(entry.gpas)) {
    if (typeof gpa === 'number') gpaBySemester[Number(sem)] = gpa;
  }
  const out: GazetteSemesterResult = {
    semester: meta.semester,
    regulation: meta.regulation,
    status: entry.status,
    promoted: meta.semester >= 1 && meta.semester <= 7 && entry.status !== 'droppedOut',
    gpaBySemester,
    referredSubjects: entry.referred.map(splitSubjectToken),
    examLabel: meta.examLabel,
    publishedDate: meta.publishedDate,
    fileName: meta.fileName
  };
  const ownGpa = entry.gpas[meta.semester];
  if (typeof ownGpa === 'number') out.gpa = ownGpa;
  return out;
}

/**
 * Merge one file's entries into the per-roll map. Per semester the
 * latest publication wins; a rescrutiny/correction file with a later
 * publishedDate overrides the earlier file for that semester.
 */
export function mergeGazetteEntries(
  target: Map<string, GazetteRollRecord>,
  entries: GazetteEntry[],
  meta: GazetteParseMeta
): { added: number; updated: number } {
  let added = 0;
  let updated = 0;
  for (const entry of entries) {
    const semesterResult = entryToSemesterResult(entry, meta);
    const existing = target.get(entry.roll);
    if (!existing) {
      target.set(entry.roll, {
        roll: entry.roll,
        regulation: meta.regulation,
        instituteCode: entry.instituteCode,
        instituteName: entry.instituteName,
        district: entry.district,
        semesters: [semesterResult],
        indexedAt: new Date().toISOString(),
        instituteSource: { publishedDate: meta.publishedDate, semester: meta.semester }
      });
      added += 1;
      continue;
    }
    const slot = existing.semesters.find((s) => s.semester === meta.semester);
    if (!slot) {
      existing.semesters.push(semesterResult);
      existing.semesters.sort((a, b) => a.semester - b.semester);
      updated += 1;
    } else if (meta.publishedDate >= slot.publishedDate) {
      // Latest publication wins for this semester (a correction file
      // has a later publishedDate and replaces the earlier gazette).
      const idx = existing.semesters.indexOf(slot);
      existing.semesters[idx] = semesterResult;
      updated += 1;
    }
    // Roll-level regulation follows the highest semester (a student
    // sits under one regulation; per-semester regulation stays on the
    // semester object). The institute follows the latest publication
    // (ties break to the higher semester).
    const latest = existing.semesters[existing.semesters.length - 1];
    existing.regulation = latest.regulation;
    const sourceKey = `${meta.publishedDate}:${String(meta.semester).padStart(2, '0')}`;
    const existingKey = existing.instituteSource
      ? `${existing.instituteSource.publishedDate}:${String(existing.instituteSource.semester).padStart(2, '0')}`
      : '';
    if (sourceKey >= existingKey) {
      existing.instituteCode = entry.instituteCode;
      existing.instituteName = entry.instituteName;
      existing.district = entry.district;
      existing.instituteSource = { publishedDate: meta.publishedDate, semester: meta.semester };
    }
    existing.indexedAt = new Date().toISOString();
  }
  return { added, updated };
}

async function persistToPostgres(records: GazetteRollRecord[]): Promise<{ written: number; skippedMissingTable: boolean }> {
  if (!isSupabaseConfigured()) return { written: 0, skippedMissingTable: false };
  const client = getSupabaseClient();
  let written = 0;
  const BATCH = 500;
  for (let i = 0; i < records.length; i += BATCH) {
    const batch = records.slice(i, i + BATCH).map((r) => ({
      roll: r.roll,
      data: r,
      updated_at: new Date().toISOString()
    }));
    const { error } = await client.from(GAZETTE_TABLE).upsert(batch, { onConflict: 'roll' });
    if (error) {
      if (isMissingTableError(error)) {
        if (!postgresMissingLogged) {
          postgresMissingLogged = true;
          console.warn(
            `[Gazette Index] Postgres table ${GAZETTE_TABLE} is missing — run supabase-gazette-v1.0.59.sql, ` +
              'continuing on the JSON index only.'
          );
        }
        state.postgresAvailable = false;
        return { written, skippedMissingTable: true };
      }
      throw new Error(`Supabase upsert(${GAZETTE_TABLE}) failed: ${error.message || String(error)}`);
    }
    written += batch.length;
  }
  state.postgresAvailable = true;
  return { written, skippedMissingTable: false };
}

async function persistToJson(records: GazetteRollRecord[], filesIndexed: number): Promise<void> {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const payload = {
    version: 1,
    builtAt: new Date().toISOString(),
    filesIndexed,
    rollCount: records.length,
    rolls: Object.fromEntries(records.map((r) => [r.roll, r]))
  };
  const tmpFile = `${INDEX_JSON_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload));
  fs.renameSync(tmpFile, INDEX_JSON_FILE);
}

interface LoadedJsonIndex {
  builtAt: string;
  filesIndexed: number;
  rolls: Record<string, GazetteRollRecord>;
}

function loadJsonIndex(): LoadedJsonIndex | null {
  try {
    if (!fs.existsSync(INDEX_JSON_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(INDEX_JSON_FILE, 'utf-8')) as LoadedJsonIndex;
    if (!parsed || typeof parsed !== 'object' || !parsed.rolls || typeof parsed.rolls !== 'object') return null;
    return parsed;
  } catch (err: any) {
    console.warn(`[Gazette Index] Previous ${path.basename(INDEX_JSON_FILE)} is unreadable (${err?.message || 'parse error'}) — rebuilding from sources.`);
    return null;
  }
}

/** Load a previous JSON index into memory at boot so lookups work before the background rebuild finishes. */
export function loadGazetteIndexFromDisk(): boolean {
  const loaded = loadJsonIndex();
  if (!loaded) return false;
  rolls.clear();
  for (const [roll, record] of Object.entries(loaded.rolls)) {
    if (record && typeof record === 'object' && Array.isArray(record.semesters)) {
      rolls.set(roll, record);
    }
  }
  if (rolls.size === 0) return false;
  state.status = 'ready';
  state.builtAt = loaded.builtAt || null;
  state.rollCount = rolls.size;
  state.filesIndexed = loaded.filesIndexed || 0;
  log('boot', `loaded ${rolls.size} rolls from previous ${path.basename(INDEX_JSON_FILE)} (built ${state.builtAt || 'unknown'})`);
  return true;
}

async function buildGazetteIndex(): Promise<void> {
  const seedDir = (process.env.GAZETTE_SEED_DIR || '').trim();
  const next = new Map<string, GazetteRollRecord>();
  let filesIndexed = 0;
  let entriesTotal = 0;
  const failures: string[] = [];

  for (const file of GAZETTE_MANIFEST) {
    if (file.curriculum !== 'diploma_in_engineering') {
      log('skip', `${file.fileName} is ${file.curriculum}, not Diploma-in-Engineering — not indexed`);
      continue;
    }
    const meta: GazetteParseMeta = {
      semester: file.semester,
      regulation: file.regulation,
      examLabel: file.examLabel,
      publishedDate: file.publishedDate,
      fileName: file.fileName
    };
    let pdf: Buffer | null = null;
    try {
      if (seedDir) {
        const localPath = path.join(seedDir, file.fileName);
        if (!fs.existsSync(localPath)) {
          log('skip', `${file.fileName} not present in GAZETTE_SEED_DIR — skipped`);
          continue;
        }
        pdf = fs.readFileSync(localPath);
      } else {
        if (!file.driveFileId) {
          log('skip', `${file.fileName} has no Drive file ID and no GAZETTE_SEED_DIR — skipped`);
          continue;
        }
        pdf = await downloadFromDrive(file.driveFileId, file.fileName);
      }
      const extracted = extractPdfContentInBatches(pdf);
      if (!extracted.combinedText || extracted.combinedText.trim().length < 100) {
        throw new Error('PDF text extraction returned almost no text (scanned image PDF?)');
      }
      const parsed = parseGazetteText(extracted.combinedText, meta);
      if (parsed.entries.length === 0) {
        throw new Error('parsed 0 entries from the extracted text');
      }
      const merged = mergeGazetteEntries(next, parsed.entries, meta);
      filesIndexed += 1;
      entriesTotal += parsed.entries.length;
      log(
        'file',
        `${file.fileName}: ${parsed.entries.length} entries, ${parsed.instituteCount} institutes ` +
          `(added ${merged.added}, updated ${merged.updated})` +
          (parsed.warnings.length > 0 ? ` — ${parsed.warnings.length} warnings, first: ${parsed.warnings[0]}` : '')
      );
    } catch (err: any) {
      const msg = err?.message || String(err);
      failures.push(`${file.fileName}: ${msg}`);
      console.warn(`[Gazette Index] ${file.fileName} FAILED (${msg}) — continuing with the other files.`);
    }
  }

  if (filesIndexed === 0) {
    throw new Error(`no gazette files indexed (${failures.join('; ') || 'all files skipped'})`);
  }
  if (next.size === 0) {
    throw new Error('index build produced 0 rolls');
  }

  const records = [...next.values()];
  // Swap in the new index only once the whole build succeeded.
  rolls.clear();
  for (const r of records) rolls.set(r.roll, r);
  state.status = 'ready';
  state.builtAt = new Date().toISOString();
  state.rollCount = rolls.size;
  state.filesIndexed = filesIndexed;
  state.lastError = failures.length > 0 ? failures.join('; ') : null;

  // Persist: Postgres-first. When Postgres takes the data, the
  // in-memory map is released immediately and NO JSON file is written
  // — v1.0.59 kept the ~104 MB map in RAM forever and rewrote the
  // 104 MB JSON on every boot, which OOM-restarted Render's free
  // instance. The JSON file is only the fallback store, written when
  // Postgres did NOT take the data (table missing / unconfigured).
  // A Postgres failure must never lose the in-memory index or crash
  // the build — the map stays live in that case.
  let pgPersisted = false;
  try {
    const pg = await persistToPostgres(records);
    pgPersisted = !pg.skippedMissingTable;
    log('persist', `Postgres: ${pg.written} rows written${pg.skippedMissingTable ? ' (table missing, JSON only)' : ''}`);
  } catch (err: any) {
    console.warn(`[Gazette Index] Postgres persist failed (${err?.message || String(err)}) — JSON index still live.`);
  }
  if (pgPersisted) {
    // Lookups read Postgres per roll from here on; refresh the cached
    // row count so absent rolls answer not_found (not not_indexed).
    pgCountCache = { count: records.length, at: Date.now() };
    state.postgresRollCount = records.length;
    const memMB = (process.memoryUsage().rss / 1048576).toFixed(1);
    rolls.clear();
    log('memory', `Postgres persist complete — released the ${records.length}-roll in-memory index (RSS ${memMB} MB at release; lookups read Postgres per roll now)`);
  } else {
    try {
      await persistToJson(records, filesIndexed);
      log('persist', `JSON: ${records.length} rolls written to data/gazette-index.json`);
    } catch (err: any) {
      console.warn(`[Gazette Index] JSON persist failed (${err?.message || String(err)}) — in-memory index still live.`);
    }
  }
  log('done', `${rolls.size} rolls from ${filesIndexed} files (${entriesTotal} entries)` +
    (failures.length > 0 ? `; ${failures.length} file(s) failed: ${failures.join('; ')}` : ''));
}

/**
 * Run the Drive rebuild as a BACKFILL (v1.0.60). Boot no longer calls
 * this unconditionally — ensureGazetteStoreReady() decides, and only
 * runs it when the Postgres table is empty/missing; the admin
 * backfill endpoint calls it directly for a new publication.
 * Idempotent — a build already running is reused. Never throws; a
 * failed build only marks the state 'failed' and logs, so boot is
 * never crashed by it. A previously loaded index (from
 * data/gazette-index.json) keeps serving while a rebuild runs, and
 * survives a failed rebuild — only a build with NO index at all
 * leaves lookups not_indexed / upstream_unavailable.
 */
export function startGazetteIndexBuild(): Promise<void> {
  if (process.env.GAZETTE_INDEX_ENABLED === 'false') {
    if (state.status !== 'ready') {
      state.status = 'disabled';
      log('disabled', 'GAZETTE_INDEX_ENABLED=false — gazette lookups will answer not_indexed');
    } else {
      log('disabled', 'GAZETTE_INDEX_ENABLED=false — serving the previously built index, no rebuild');
    }
    return Promise.resolve();
  }
  if (buildInFlight) return buildInFlight;
  const hadReadyIndex = state.status === 'ready' && rolls.size > 0;
  if (!hadReadyIndex) state.status = 'building';
  buildInFlight = buildGazetteIndex()
    .catch((err: any) => {
      state.lastError = err?.message || String(err);
      if (hadReadyIndex && rolls.size > 0) {
        // The build swaps the in-memory map only on success, so the
        // previous index is intact — keep serving it.
        state.status = 'ready';
        console.warn(`[Gazette Index] Rebuild FAILED: ${state.lastError} — still serving the previous index.`);
      } else {
        state.status = 'failed';
        console.error(`[Gazette Index] Build FAILED: ${state.lastError} — gazette lookups will answer upstream_unavailable until a rebuild succeeds.`);
      }
    })
    .finally(() => {
      buildInFlight = null;
    });
  return buildInFlight;
}

/**
 * Boot gate (v1.0.60): decide whether a backfill is needed at all.
 * Postgres holds the index — if the table already has rows, NO
 * rebuild runs, NO Drive download happens, NO 104 MB index is held
 * in memory, and boot RSS stays small. A rebuild starts only when
 * the table is empty or unreachable (first deploy / new publication
 * not yet backfilled), or when there is no Postgres at all (local
 * dev / tests — then the JSON file, if any, is the store, else the
 * build runs from GAZETTE_SEED_DIR / Drive as in v1.0.59).
 */
export async function ensureGazetteStoreReady(): Promise<void> {
  const rssMB = (process.memoryUsage().rss / 1048576).toFixed(1);
  if (!isSupabaseConfigured()) {
    if (state.status === 'ready' && rolls.size > 0) {
      log('boot', `no Postgres configured — serving ${rolls.size} rolls from the local JSON index (RSS ${rssMB} MB)`);
      return;
    }
    log('boot', `no Postgres configured — building the gazette index from local sources (RSS ${rssMB} MB)`);
    void startGazetteIndexBuild();
    return;
  }
  const count = await getGazettePostgresCountCached();
  if (count !== null && count > 0) {
    state.postgresAvailable = true;
    state.postgresRollCount = count;
    log('boot', `Postgres gazette index present (${count} rolls) — no rebuild, no Drive download (RSS ${rssMB} MB)`);
    return;
  }
  if (count === 0) {
    log('boot', 'Postgres gazette_results is EMPTY — starting backfill from Drive/seeds');
  } else {
    log('boot', 'Postgres gazette_results unreachable or table missing — starting backfill (JSON fallback if Postgres persist fails)');
  }
  void startGazetteIndexBuild();
}

// Load a previous JSON index at import time so lookups can be served
// before the background rebuild finishes (no-op when there is none).
loadGazetteIndexFromDisk();
