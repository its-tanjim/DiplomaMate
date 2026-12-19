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
import { extractPdfLayoutText } from '../src/services/serverDocumentIntelligence';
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
  /**
   * Direct HTTPS URL of the official PDF (e.g. a BTEB notice on the
   * board's Oracle object storage). Used when there is no Drive file
   * ID. Host must be on the allowlist in downloadFromUrl.
   */
  sourceUrl?: string;
  /**
   * Opt-in for indexing a non-Diploma-in-Engineering file (e.g. an
   * Allied rescrutiny). Without this flag non-diploma files are
   * skipped. Indexed non-diploma entries are curriculum-tagged and
   * the merge guard never mixes curricula in one roll record.
   */
  indexNonDiploma?: boolean;
  semester: number;
  regulation: string;
  curriculum: GazetteCurriculum;
  examLabel: string;
  /** ISO date (YYYY-MM-DD) the gazette was published. */
  publishedDate: string;
  /**
   * True when the file was PROVEN (offline verifier) to parse
   * differently under the production TS extractor than under
   * layout-ordered text. The server skips such files rather than
   * risk a wrong result — they need a layout-aware server
   * extractor before they can be indexed.
   */
  requiresLayoutText?: boolean;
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
 * Only `diploma_in_engineering` files are merged into the index by
 * default: the Allied / Marine Trade / Tourism files are other
 * curricula, and a roll can exist in several of them — indexing them
 * under the diploma curriculum could show a wrong result. A
 * non-diploma file is indexed only when it opts in with
 * `indexNonDiploma: true` (parser proven on that file); its entries
 * are curriculum-tagged and the merge guard never mixes curricula in
 * one roll record. They stay listed here so a later release can add
 * them as separate curricula; they are logged as skipped, never
 * silently indexed. Files flagged
 * `requiresLayoutText` are likewise logged as skipped: the v2 offline
 * verifier proved the layout extractor parses them differently from
 * the pdftotext ground truth, and skipping them is the fail-closed choice.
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
  { fileName: 'RESULT_5th_2022_Regulation.pdf', driveFileId: '16sZxzsuBL6SSSDMZRcF7JIXFGNG4JCkj', semester: 5, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED, requiresLayoutText: true },
  { fileName: 'RESULT_6th_2022_Regulation.pdf', driveFileId: '1pajfH9S--ry59E-KQ9zlUPyZm6p3VnmS', semester: 6, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_7th_2016_Regulation.pdf', driveFileId: '1D9agfvW3Q0iB2LjajWWMsObSwnT415EQ', semester: 7, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_7th_2022_Regulation.pdf', driveFileId: '15lfE-gCcP3IxXWFSacKR_g0ktuHWRpm9', semester: 7, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_7th_Tourism.pdf', driveFileId: '1-O_xq-ms2XSSc2JVq5gGIK4I4H3PmC4P', semester: 7, regulation: '2022', curriculum: 'tourism', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_8th_irr_2016_Regulation.pdf', driveFileId: '1CjJKR-8Rhw5lR0FGpxpIoRfc7hpce-up', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },
  { fileName: 'RESULT_8th_irr_2022_Regulation.pdf', driveFileId: '1TSU6kfPJy-CKEarQNDWbuKtrgZqHsAAT', semester: 8, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED, requiresLayoutText: true },
  { fileName: 'Manual Result-2026.pdf', driveFileId: '1yQZQPLiqhZwxW57EW7uzT85WA1vZDBgo', semester: 0, regulation: '', curriculum: 'manual', examLabel: NOV_2026_EXAM_LABEL, publishedDate: NOV_2026_PUBLISHED },

  // 2026-12-15 rescrutiny (memo 57.17.0000.301.31.01.26.419): revised
  // 2nd-semester (2016 Regulation) results for DIPLOMA IN ENGINEERING
  // (ALLIED), Examination 2025 (held Aug-Sep 2026) — 6 rolls whose
  // results changed on re-scrutiny. Official PDF on BTEB's Oracle
  // object storage (no Drive copy). Parser proven on this file
  // 2026-12-19: production layout extractor and pdftotext text both
  // yield exactly the 6 published entries, identical. Indexed under
  // the allied curriculum with the merge guard (never mixed into a
  // diploma record); publishedDate 2026-12-15 makes it win over the
  // original Nov 2026 gazette for these rolls whenever that is
  // indexed.
  { fileName: 're_RESULT_2nd_2016_Allied_Rescrutiny_2026-12-15.pdf', driveFileId: null, sourceUrl: 'https://objectstorage.ap-dcc-gazipur-1.oraclecloud15.com/n/axvjbnqprylg/b/V2Ministry/o/office-bteb/2026/11/1667aac9-48f0-404c-80eb-022a2edefa18.pdf', indexNonDiploma: true, semester: 2, regulation: '2016', curriculum: 'allied', examLabel: 'Diploma in Engineering, Examination 2025 (Held Aug–Sep 2026) Rescrutiny & Correction', publishedDate: '2026-12-15' },

  // v1.0.63 backfill — Diploma in Engineering gazettes, 2021-2025
  // exams + the pre-Nov-2026 sessions (90 entries; the 91st, the
  // re_7th_2022 file, was already in this manifest — it now sits in
  // its own exam's rescrutiny group below, deduped by Drive file
  // ID). Newest exam first; within each exam the main gazettes come
  // first, rescrutiny / correction files after them. Only
  // diploma_in_engineering files: Naval, Tourism, Allied, Marine
  // Trade, manual/CGPA supplements, DIP_UNCHANGE, Army and
  // makeup-course files are NOT listed here (v1 scope).
  // Files flagged requiresLayoutText were PROVEN (by the offline
  // verifier, scripts/gazette-backfill-verify.mts, v2 run for v1.0.64)
  // to parse differently under the layout extractor than under the
  // pdftotext ground truth — the server skips them rather than risk a
  // wrong result. A file is unflagged only when the layout parse is
  // entry-identical to ground truth (missing 0, differing 0, extras
  // only if proven real against pdftotext -layout text).
  { fileName: 'RESULT_8th_2016_Regulation.pdf', driveFileId: '1svyosJxLr1WmJfdeFqiv6FpxLDWPtI7l', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026)', publishedDate: '2026-04-28' },
  { fileName: 'RESULT_8th_Irr_2010_Regulation.pdf', driveFileId: '1t48JMSGDeuunY5OpSQU8JVZi7x_-QLtN', semester: 8, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026)', publishedDate: '2026-04-28' },
  { fileName: 'RESULT_7th_2022_Regulation.pdf', driveFileId: '1USQsHUvPTk226cwEOAK7G6jUsgfT9A33', semester: 7, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026)', publishedDate: '2026-04-28' },
  { fileName: 'RESULT_6th_2022_Regulation.pdf', driveFileId: '1Mf6qwCDmri_wWqgUqviqDHY94sYNrgrP', semester: 6, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026)', publishedDate: '2026-04-28', requiresLayoutText: true },
  { fileName: 'RESULT_5th_2022_Regulation.pdf', driveFileId: '18EnUNYazenbO8Gl21LlvhMAKfpBLfbLH', semester: 5, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026)', publishedDate: '2026-04-28' },
  { fileName: 'RESULT_3rd_2022_Regulation.pdf', driveFileId: '1uq5Mz9H-t2dCmFJVZoxKzZQigG6bM8TR', semester: 3, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026)', publishedDate: '2026-04-28' },
  { fileName: 'RESULT_1st_2022_Regulation.pdf', driveFileId: '1pJ7Y0myJ8CYRh1ZkpGdrYmtx9NUryFft', semester: 1, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026)', publishedDate: '2026-04-28', requiresLayoutText: true },
  { fileName: 're_RESULT_8th_2022_Regulation.pdf', driveFileId: '1TzUtPAo5Qtz-a80Lads4CaGdeiKoRzPr', semester: 8, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026) Rescrutiny & Correction', publishedDate: '2026-05-23', requiresLayoutText: true },
  { fileName: 're_RESULT_7th_2022_Regulation.pdf', driveFileId: '1MjwdAdGdUlNBsm1g1YU6Kj6Rarf3ATtX', semester: 7, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026) Rescrutiny & Correction', publishedDate: '2026-05-23' },
  { fileName: 're_RESULT_6th_2016_Regulation.pdf', driveFileId: '1TUDdBLrMOaPic4nAX3w-gBU23v1hIQWO', semester: 6, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026) Rescrutiny & Correction', publishedDate: '2026-05-23' },
  { fileName: 're_RESULT_4th_2022_Regulation.pdf', driveFileId: '12-zd8aKhZ4REm7ivgtxTR-q2144LDsCS', semester: 4, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026) Rescrutiny & Correction', publishedDate: '2026-05-23', requiresLayoutText: true },
  { fileName: 're_RESULT_2nd_2022_Regulation.pdf', driveFileId: '1Yxrw1mCAfYbE3u35GyViDU4zaFtL0dtt', semester: 2, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026) Rescrutiny & Correction', publishedDate: '2026-05-23', requiresLayoutText: true },
  { fileName: 'RESULT_8th_Irr_2010_Regulation.pdf', driveFileId: '1mglCwfDobQ4rYYy-hoC6ycI4eM7jzInI', semester: 8, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Jul-Aug 2025)', publishedDate: '2025-10-26' },
  { fileName: 'RESULT_7th_2010_Regulation.pdf', driveFileId: '13Qc6nIZ5scy03GPTGfjNm-QbZjvua5Am', semester: 7, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Jul-Aug 2025)', publishedDate: '2025-10-26' },
  { fileName: 'RESULT_7th_2022_Regulation.pdf', driveFileId: '1e_1O269_ZQs-zPdNSsr3JqBRrv7yCJqI', semester: 7, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Jul-Aug 2025)', publishedDate: '2025-10-26', requiresLayoutText: true },
  { fileName: 'RESULT_5th_2022_Regulation.pdf', driveFileId: '1oBk9-9Ea6xEb1BmbUKAsobxaB4GlzC12', semester: 5, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Jul-Aug 2025)', publishedDate: '2025-10-26' },
  { fileName: 'RESULT_4th_2022_Regulation.pdf', driveFileId: '1j88Ya-Nz0-sTVcvQx--JUj3rN5po5ePP', semester: 4, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Jul-Aug 2025)', publishedDate: '2025-10-26' },
  { fileName: 're_RESULT_6th_2022_Regulation.pdf', driveFileId: '1lCG4KZAopV3lW8Sg6cVegOwDM8MIlCqr', semester: 6, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Jul-Aug 2025) Rescrutiny & Correction', publishedDate: '2025-11-24' },
  { fileName: 're_RESULT_5th_2016_Regulation.pdf', driveFileId: '1KPQ3S22JADUs_5flIMz4pTb07l8OKMex', semester: 5, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Jul-Aug 2025) Rescrutiny & Correction', publishedDate: '2025-11-24' },
  { fileName: 're_RESULT_3rd_2022_Regulation.pdf', driveFileId: '1aAGul_tSv-YbofwtFuc_7y3TLIdx9HD9', semester: 3, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Jul-Aug 2025) Rescrutiny & Correction', publishedDate: '2025-11-24' },
  { fileName: 're_RESULT_1st_2022_Regulation.pdf', driveFileId: '1rhz3-BLkrNaKCp_YgnfEW0Yfx6XPKYl9', semester: 1, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Jul-Aug 2025) Rescrutiny & Correction', publishedDate: '2025-11-24', requiresLayoutText: true },
  // re_7th_2022 — 7th-semester 2022-regulation re-exam, exam 2024
  // (memo 57.17.0000.301.31.001.25.211, dated 24-11-2025). Drive
  // file ID found in the Jul-Aug 2025 rescrutiny folder (v1.0.63
  // backfill research): the same file is also listed there as
  // 're_RESULT_7th_2022_Regulation.pdf' — deduped by Drive file ID,
  // it appears only once, here in its exam's rescrutiny group.
  { fileName: 're_7th_2022.pdf', driveFileId: '1T2eSZ69QVVog4d0AoTlSb3Gwm3te44FE', semester: 7, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Jul-Aug 2025) Rescrutiny & Correction', publishedDate: '2025-11-24' },
  { fileName: 'RESULT_8th_Irr_2010_Regulation.pdf', driveFileId: '1TX1EtL7CNCHZZNKBIevvZvM9mmu4OP83', semester: 8, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Dec 2024-Jan 2025)', publishedDate: '2025-03-11' },
  { fileName: 'RESULT_6th_2016_Regulation.pdf', driveFileId: '1JFyQC_lkZ9w6CU6DkbRCWnepyHFkQ59Z', semester: 6, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Dec 2024-Jan 2025)', publishedDate: '2025-03-11' },
  { fileName: 'RESULT_4th_2022_Regulation.pdf', driveFileId: '1BXe0v-OLvD7fUtDcihl-vpq_L5dF1chw', semester: 4, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Dec 2024-Jan 2025)', publishedDate: '2025-03-11', requiresLayoutText: true },
  { fileName: 'RESULT_3rd_2022_Regulation.pdf', driveFileId: '16Iz57sO756cEwfwL-fZVO-QwAb1COs1K', semester: 3, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Dec 2024-Jan 2025)', publishedDate: '2025-03-11' },
  { fileName: 'RESULT_2nd_2022_Regulation.pdf', driveFileId: '1848wiVkGmVMjz6hraIyakLtaD89ubxzX', semester: 2, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Dec 2024-Jan 2025)', publishedDate: '2025-03-11' },
  { fileName: 'RESULT_1st_2022_Regulation.pdf', driveFileId: '1B82JPRZHuTX1_2OAFVfV0GXtEop4foFz', semester: 1, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Dec 2024-Jan 2025)', publishedDate: '2025-03-11' },
  { fileName: 're_RESULT_8th_2016_Regulation.pdf', driveFileId: '1DjEJJtC-SiiG4vpPYHeGoKJuzOukk02l', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Dec 2024-Jan 2025) Rescrutiny & Correction', publishedDate: '2025-04-23' },
  { fileName: 're_RESULT_6th_2016_Regulation.pdf', driveFileId: '1rNAE4AH3UyoGHy4Kh8khhNYTVas9QVtJ', semester: 6, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Dec 2024-Jan 2025) Rescrutiny & Correction', publishedDate: '2025-04-23' },
  { fileName: 're_RESULT_4th_2016_Regulation.pdf', driveFileId: '1zevj-RYpcnyHgNfgPRAvPv7ipwqVrSx2', semester: 4, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Dec 2024-Jan 2025) Rescrutiny & Correction', publishedDate: '2025-04-23' },
  { fileName: 're_RESULT_2nd_2022_Regulation.pdf', driveFileId: '1g3LGlgbb6HOGKpQ5_wf2NAqjqvJcfq36', semester: 2, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2024 (Held Dec 2024-Jan 2025) Rescrutiny & Correction', publishedDate: '2025-04-23' },
  { fileName: 'Result_8th_Irr_2010_Regulation.pdf', driveFileId: '1aYeZ_7VGyzZ2IUGr4DG_6ko-FUwDDLCx', semester: 8, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held May-Jun 2024)', publishedDate: '2024-09-01' },
  { fileName: 'Result_7th_2010_Regulation.pdf', driveFileId: '1kb-85AitAuKtED2oqql5acm8VkLf9K7C', semester: 7, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held May-Jun 2024)', publishedDate: '2024-09-01' },
  { fileName: 'Result_5th_2016_Regulation.pdf', driveFileId: '1I-s9afxmQMeP8taIu7fEBE-0kQ97tt5E', semester: 5, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held May-Jun 2024)', publishedDate: '2024-09-01', requiresLayoutText: true },
  { fileName: 'Result_3rd_2022_Regulation.pdf', driveFileId: '11AmpU968NVf5v84oiiuFL4b3iTbzbK1C', semester: 3, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held May-Jun 2024)', publishedDate: '2024-09-01', requiresLayoutText: true },
  { fileName: 'Result_1st_2022_Regulation.pdf', driveFileId: '1Rs_EltyqJITViDPQV1DUX-0G5mvUQzAD', semester: 1, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held May-Jun 2024)', publishedDate: '2024-09-01', requiresLayoutText: true },
  { fileName: 're_Result_8th_Irr_2016_Regulation.pdf', driveFileId: '12ulTMfKX_QehEqCH4i7awVDX6t5CA0Kb', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held May-Jun 2024) Rescrutiny & Correction', publishedDate: '2024-10-01' },
  { fileName: 're_Result_5th_2022_Regulation.pdf', driveFileId: '1K_6whNZJhsLai9tMxK8fbF0wVGrxDwz4', semester: 5, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held May-Jun 2024) Rescrutiny & Correction', publishedDate: '2024-10-01' },
  { fileName: 're_Result_3rd_2022_Regulation.pdf', driveFileId: '1X6zDDyElCEaUlCYaR2zhciH1pKBA9U_O', semester: 3, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held May-Jun 2024) Rescrutiny & Correction', publishedDate: '2024-10-01' },
  { fileName: 're_Result_1st_2022_Regulation.pdf', driveFileId: '1l3roNa3U7uZpc1uATDaAz_54qpABn4i-', semester: 1, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held May-Jun 2024) Rescrutiny & Correction', publishedDate: '2024-10-01', requiresLayoutText: true },
  { fileName: 'Result_8th_2016_Regulation.PDF', driveFileId: '17SfAJtizevqr9qWOjxgLt1i10TdV63IY', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held Dec 2023)', publishedDate: '2024-03-03', requiresLayoutText: true },
  { fileName: 'Result_8th_IRR_2016_Regulation.PDF', driveFileId: '1DfdDrnK5-LeGvvCR2t22X7Spw6hQqGDV', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held Dec 2023)', publishedDate: '2024-03-03' },
  { fileName: 'Result_6th_2016_Regulation.PDF', driveFileId: '1UvRaQ7TQnXnReRud9sgxlzsZ9K__ELgl', semester: 6, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held Dec 2023)', publishedDate: '2024-03-03', requiresLayoutText: true },
  { fileName: 'Result_4th_2022_Regulation.PDF', driveFileId: '1v-3PvodmFps3mujkH9HDjy-8MjO8ZNwb', semester: 4, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held Dec 2023)', publishedDate: '2024-03-03', requiresLayoutText: true },
  { fileName: 'Result_3rd_2022_Regulation.PDF', driveFileId: '1daWYlfB098PtLaF-mfk_JpMC2UaQrjk0', semester: 3, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held Dec 2023)', publishedDate: '2024-03-03' },
  { fileName: 'Result_1st_2022_Regulation.pdf', driveFileId: '1jYSBShfnhQsbGyImq37Uq4E_DMWmoxWg', semester: 1, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held Dec 2023)', publishedDate: '2024-03-03' },
  { fileName: 'Result_8th_2016_Regulation_CORR.pdf', driveFileId: '1Mnd3BbLCF0sbo2huwORZ_I5G1Y7JQJ67', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held Dec 2023) Rescrutiny & Correction', publishedDate: '2024-03-26' },
  { fileName: 'Result_6th_2016_Regulation_CORR.pdf', driveFileId: '1TwiiqKkMGAYBzB0YuZj6m3_KcWsLsWoI', semester: 6, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held Dec 2023) Rescrutiny & Correction', publishedDate: '2024-03-26' },
  { fileName: 'Result_4th_2016_Regulation_CORR.pdf', driveFileId: '10MWoj0mQRSd7hUrq8w4fBTKOIW35c_mG', semester: 4, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held Dec 2023) Rescrutiny & Correction', publishedDate: '2024-03-26' },
  { fileName: 'Result_2nd_2022_Regulation_CORR.pdf', driveFileId: '1Z3ZZJz_A5nbJEJZclHGcUSjvdCx8_Wzp', semester: 2, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2023 (Held Dec 2023) Rescrutiny & Correction', publishedDate: '2024-03-26' },
  { fileName: 'Result_8th_Irr_2016_Regulation.PDF', driveFileId: '1okK-Np1xV9l8FhEZyW8H8pBDHlmwFMJN', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2022 (Held Jul-Aug 2023)', publishedDate: '2023-10-19', requiresLayoutText: true },
  { fileName: 'Result_7th_2016_Regulation.PDF', driveFileId: '1T-wF2ky1P9jGj-UNJZf4UNgHXud8xzaT', semester: 7, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2022 (Held Jul-Aug 2023)', publishedDate: '2023-10-19', requiresLayoutText: true },
  { fileName: 'Result_5th_2016_Regulation.PDF', driveFileId: '1t2kXl7TiTXhA-mvcPbx3sqCqoA8OiaPW', semester: 5, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2022 (Held Jul-Aug 2023)', publishedDate: '2023-10-19', requiresLayoutText: true },
  { fileName: 'Result_3rd_2022_Regulation.PDF', driveFileId: '1nHB9lKpAEFw3_JtI5z-KNv3PPqIg-1Tn', semester: 3, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2022 (Held Jul-Aug 2023)', publishedDate: '2023-10-19', requiresLayoutText: true },
  { fileName: 'Result_8th_irr_2016_Regulation_COR.pdf', driveFileId: '1x7g6m6_AievCQb9DaWqUcjJuEKb_ZZH-', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2022 (Held Jul-Aug 2023) Rescrutiny & Correction', publishedDate: '2023-11-14' },
  { fileName: 'Result_7th_2010_Regulation_COR.pdf', driveFileId: '1xW0Bd8EdM9vS0feWJ7Hy5SkyFrurYL3t', semester: 7, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2022 (Held Jul-Aug 2023) Rescrutiny & Correction', publishedDate: '2023-11-14' },
  { fileName: 'Result_3rd_2022_Regulation_COR.pdf', driveFileId: '1fnnpGarj4S05hY2GmGy_JRG3cXv2oU7n', semester: 3, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2022 (Held Jul-Aug 2023) Rescrutiny & Correction', publishedDate: '2023-11-14' },
  { fileName: 'result_8th_2010_Regulation.pdf', driveFileId: '1vEpBItq5K1iMYDlPl9UnISziAx26OCIr', semester: 8, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2022 (Held Jan-Mar 2023)', publishedDate: '2023-05-15', requiresLayoutText: true },
  { fileName: 'result_6th_2010_Regulation.pdf', driveFileId: '1F3OKoFuTWWUTmV5cQXYZomAFaeMDBMpG', semester: 6, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2022 (Held Jan-Mar 2023)', publishedDate: '2023-05-15' },
  { fileName: '8th_Sem_2016_Regulation.pdf', driveFileId: '18IYJXAoyNs6SRurcCq43-IH9rmT61t4E', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2022 (Held Jan-Mar 2023) Rescrutiny & Correction', publishedDate: '2023-06-13', requiresLayoutText: true },
  { fileName: '_4th_Sem_2016_Regulation.pdf', driveFileId: '1_mBg772nfZ4im9WboVSneiG2w_1T-mdZ', semester: 4, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2022 (Held Jan-Mar 2023) Rescrutiny & Correction', publishedDate: '2023-06-13' },
  { fileName: '8th_Sem_Irr_2016_Regulation.PDF', driveFileId: '1mUVyMQ8wGBcK1CpP0jvRNYVNhXTr_sR6', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2021 (Held Aug-Sep 2022)', publishedDate: '2022-12-05', requiresLayoutText: true },
  { fileName: '7th_Sem_2010_Regulation.PDF', driveFileId: '1Aw9jC9-yMXFW-ECAJ5KCBc1499x4mgq8', semester: 7, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2021 (Held Aug-Sep 2022)', publishedDate: '2022-12-05' },
  { fileName: '5th_Sem_2016_Regulation.PDF', driveFileId: '1JVdVulvyt4CGr2DwqIG_o6NKL-njNCP3', semester: 5, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2021 (Held Aug-Sep 2022)', publishedDate: '2022-12-05', requiresLayoutText: true },
  { fileName: '1st_Sem_2022_Regulation.PDF', driveFileId: '1ecTaqnatTHa-W1WhsXfhTT5JkoswGR0P', semester: 1, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2021 (Held Aug-Sep 2022)', publishedDate: '2022-12-05', requiresLayoutText: true },
  { fileName: '8th_Irr_result_2016.pdf', driveFileId: '1p4wsOhcItidxJmK7hIbNuevVKXe12A_N', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2021 (Held Aug-Sep 2022) Rescrutiny & Correction', publishedDate: '2023-01-03' },
  { fileName: '7th_result_2016.pdf', driveFileId: '1OvNT-Yjcv_ihzO9WuJ1SCBESZS-3w-1A', semester: 7, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2021 (Held Aug-Sep 2022) Rescrutiny & Correction', publishedDate: '2023-01-03' },
  { fileName: '1st_result_new.pdf', driveFileId: '1C8z7Qyn6uKwKG5NuLNt5FxBMgevyeeVD', semester: 1, regulation: '2022', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2021 (Held Aug-Sep 2022) Rescrutiny & Correction', publishedDate: '2023-01-03' },
  { fileName: '8th_Irr_result_2010.pdf', driveFileId: '1L2jDB24_HxOB3Wg37kNEtrWa9HF8CkoT', semester: 8, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2021 (Held Mar-Apr 2022)', publishedDate: '2022-07-04' },
  { fileName: '8th_result_2016.pdf', driveFileId: '1Oq-Mdesd3EHdnMrnJF9ggXwPU6Wz0mJ7', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2021 (Held Mar-Apr 2022)', publishedDate: '2022-07-04', requiresLayoutText: true },
  { fileName: '6th_result_2016.pdf', driveFileId: '1HaJKFnc4naaKvd6e2CxkhP_MkqbmVBM6', semester: 6, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2021 (Held Mar-Apr 2022)', publishedDate: '2022-07-04', requiresLayoutText: true },
  { fileName: '8th_2016_Irr_result.pdf', driveFileId: '1dYYJtSHr2IIgovS9stLUkVcUJQkabTlQ', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2021 (Held Mar-Apr 2022) Rescrutiny & Correction', publishedDate: '2022-08-07' },
  { fileName: '6th_2016_result.pdf', driveFileId: '1P4d6ZFNp1IfkClYJ9wSqdie-zqJiRow6', semester: 6, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2021 (Held Mar-Apr 2022) Rescrutiny & Correction', publishedDate: '2022-08-07' },
  { fileName: 'result_8th_2016_Regu.pdf', driveFileId: '1xplkv6WkfOiv07-Fx1fIzULBZM1YOKF6', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Nov-Dec 2021)', publishedDate: '2022-02-10' },
  { fileName: 'result_7th_2010_Regu.pdf', driveFileId: '1MuX6fE_wuiobIkLbTDQTORMiRzMK3kMf', semester: 7, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Nov-Dec 2021)', publishedDate: '2022-02-10', requiresLayoutText: true },
  { fileName: 'result_5th_2010_Regu.pdf', driveFileId: '1o9zEroCGOT04KWwS-G2t_5yHC36-_NAF', semester: 5, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Nov-Dec 2021)', publishedDate: '2022-02-10' },
  { fileName: 'result_8_IRR_2010_regulation.pdf', driveFileId: '1dkf6t7jgTkypIIbQF_joCsG6ygLjE1KA', semester: 8, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Nov-Dec 2021) Rescrutiny & Correction', publishedDate: '2022-03-08' },
  { fileName: 'result_8_IRR_2016_regulation.pdf', driveFileId: '12YzQcqK1aMVBMg3E2GEKDM44PsUG9cWR', semester: 8, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Nov-Dec 2021) Rescrutiny & Correction', publishedDate: '2022-03-08' },
  { fileName: 'result_7_2010_regulation.pdf', driveFileId: '1_t5t8rY6LolEhJ2iY57I3DVDioA6_Bmu', semester: 7, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Nov-Dec 2021) Rescrutiny & Correction', publishedDate: '2022-03-08' },
  { fileName: 'result_5_2010_regulation.pdf', driveFileId: '1A6Pnae_QXvFBRAmREDNXbvGkonWSTzDH', semester: 5, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Nov-Dec 2021) Rescrutiny & Correction', publishedDate: '2022-03-08' },
  { fileName: 'result_8th_2010_Regulation.pdf', driveFileId: '1IA3BT5JV2NjrGL9Z5qGFApMX_A2u_r0S', semester: 8, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Feb, Mar, Jul 2021)', publishedDate: '2021-08-31', requiresLayoutText: true },
  { fileName: 'result_8th_Irr_2010_Regulation.pdf', driveFileId: '1xTes3NiSISyji9N7pVRtM4JteJVgSfaW', semester: 8, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Feb, Mar, Jul 2021)', publishedDate: '2021-08-31' },
  { fileName: 'result_6th_2016_Regulation.pdf', driveFileId: '1v5MMW2AFbzH4ekc1Hh3IRsqNsspMrXab', semester: 6, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Feb, Mar, Jul 2021)', publishedDate: '2021-08-31', requiresLayoutText: true },
  { fileName: '8th_2010_result.PDF', driveFileId: '1CLK7hQyU5E9Y-9SMlO-hlEhnfQuDvClB', semester: 8, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Feb, Mar, Jul 2021) Rescrutiny & Correction', publishedDate: '2021-09-30' },
  { fileName: '8th_Irr_2010_result.PDF', driveFileId: '1A75fV0vIIfh5WCjH45BeKXhwMV28VCfn', semester: 8, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Feb, Mar, Jul 2021) Rescrutiny & Correction', publishedDate: '2021-09-30' },
  { fileName: '6th_2010_re.PDF', driveFileId: '1ksF7SSiJMP8vw3Iouz7FJT42evYRKALf', semester: 6, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Feb, Mar, Jul 2021) Rescrutiny & Correction', publishedDate: '2021-09-30' },
  { fileName: '6th_2016_re.PDF', driveFileId: '15xx6Jg6ywv-X1MPNufiooGcPdL1WQ1Ql', semester: 6, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Feb, Mar, Jul 2021) Rescrutiny & Correction', publishedDate: '2021-09-30' },
  { fileName: '6th_result_res.PDF', driveFileId: '1yIhhuIMZS0kBmxZZjpcLpiejdJsO5RRo', semester: 6, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Feb, Mar, Jul 2021) Rescrutiny & Correction', publishedDate: '2021-09-30' },
  { fileName: '4th_2016_re.PDF', driveFileId: '16Db9QQAJTtXJGDynxXhJT6V-0rM7imp7', semester: 4, regulation: '2016', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Feb, Mar, Jul 2021) Rescrutiny & Correction', publishedDate: '2021-09-30' },
  { fileName: 'Eigth_2010_Regulation_No_Ref_in_Prev_Exam.pdf', driveFileId: '1K6YGSyghy9IrJHWOMnhIsmsXymrgLbpx', semester: 8, regulation: '2010', curriculum: 'diploma_in_engineering', examLabel: 'Diploma in Engineering, Examination 2020 (Held Feb 2021, 8th sem, no referred in 7th)', publishedDate: '2021-03-15' },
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
  /**
   * Full GPA ladder as printed (semester -> GPA or 'ref' when that
   * semester was referred). Numeric values only in v1.0.59-62; v1.0.63
   * keeps 'ref' too, so the client can show a compact "Previous
   * semesters" summary (Sem 1: GPA 3.13 Passed; Sem 2: Referred) for
   * semesters with no full card. Never a guessed GPA: a semester
   * absent from the ladder is simply not shown.
   */
  gpaBySemester: { [semester: number]: number | 'ref' };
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
   * Curriculum the record's entries belong to. Absent on records
   * written before 2026-12-19 — those are all Diploma in
   * Engineering. The merge guard refuses to mix curricula in one
   * record, so an Allied entry can never land on a diploma roll
   * (or the reverse).
   */
  curriculum?: GazetteCurriculum;
  /**
   * Board-published CGPA from a manual CGPA publication (see
   * MANUAL_CGPA_PUBLICATIONS). Never computed from GPAs — set only
   * when BTEB itself published the number.
   */
  cgpa?: number;
  cgpaPublication?: { publishedDate: string; fileName: string; sourceUrl?: string };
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

// Cache-invalidation listeners (server.ts registers one to drop cached
// result responses). Notified after this module writes new roll data
// — a full build swap/persist, or a chunked backfill file write — so
// a cached result can never survive a gazette publish.
const gazetteIndexUpdatedListeners = new Set<() => void>();

export function onGazetteIndexUpdated(listener: () => void): void {
  gazetteIndexUpdatedListeners.add(listener);
}

function notifyGazetteIndexUpdated(): void {
  for (const listener of gazetteIndexUpdatedListeners) {
    try {
      listener();
    } catch (err: any) {
      console.warn(`[Gazette Index] update listener failed (${err?.message || String(err)}) — continuing.`);
    }
  }
}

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
  // JSON fallback: an absent roll is genuinely not_found once the
  // index is built and populated; before that (still building / never
  // built) it is not_indexed. (v1.0.63: this used to answer
  // not_indexed for every absent roll, so without Postgres an unknown
  // roll was indistinguishable from "index not built" — and the
  // harness could never observe not_found.)
  if (state.status === 'ready' && rolls.size > 0) return { status: 'not_found', record: null };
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

const PDF_DOWNLOAD_HOSTS = new Set([
  'drive.google.com',
  'objectstorage.ap-dcc-gazipur-1.oraclecloud15.com',
  'bteb.gov.bd',
  'www.bteb.gov.bd'
]);

async function downloadPdfBytes(url: string, fileName: string, sourceLabel: string): Promise<Buffer> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !PDF_DOWNLOAD_HOSTS.has(parsed.hostname)) {
    throw new Error(`refusing to download ${fileName} from non-allowlisted host ${parsed.hostname}`);
  }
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
      if (!res.ok) throw new Error(`${sourceLabel} HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) throw new Error(`${sourceLabel} returned an empty file`);
      if (buf.length > DRIVE_MAX_BYTES) throw new Error(`${sourceLabel} file too large (${buf.length} bytes)`);
      // A Drive virus-scan warning page is HTML, not a PDF.
      if (buf[0] === 0x3c) throw new Error(`${sourceLabel} returned an HTML page (download warning), not a PDF`);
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
  throw lastError || new Error(`${sourceLabel} download failed`);
}

async function downloadFromDrive(fileId: string, fileName: string): Promise<Buffer> {
  const url = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;
  return downloadPdfBytes(url, fileName, 'Drive');
}

async function downloadFromUrl(sourceUrl: string, fileName: string): Promise<Buffer> {
  return downloadPdfBytes(sourceUrl, fileName, 'Official source');
}

function splitSubjectToken(token: string): { subCode: string; type: string } {
  const m = token.match(/^(\d{5})\(([^)]+)\)$/);
  if (!m) return { subCode: token, type: 'T' };
  return { subCode: m[1], type: m[2].replace(/\s+/g, '') };
}

function entryToSemesterResult(entry: GazetteEntry, meta: GazetteParseMeta): GazetteSemesterResult {
  // The ladder is kept whole, 'ref' included: a 'ref' entry means
  // that semester was referred (the student carries failed subjects
  // from it). Dropping 'ref' would erase the only trace of earlier
  // referred semesters for rolls whose older gazettes are not indexed
  // yet (e.g. 843906's sem 2).
  const gpaBySemester: { [semester: number]: number | 'ref' } = {};
  for (const [sem, gpa] of Object.entries(entry.gpas)) {
    gpaBySemester[Number(sem)] = gpa;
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
): { added: number; updated: number; skipped: number } {
  let added = 0;
  let updated = 0;
  let skipped = 0;
  const incomingCurriculum = (meta.curriculum || 'diploma_in_engineering') as GazetteCurriculum;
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
        curriculum: incomingCurriculum,
        instituteSource: { publishedDate: meta.publishedDate, semester: meta.semester }
      });
      added += 1;
      continue;
    }
    // Curriculum guard: one record holds one curriculum. A roll
    // number can recur across curricula/exams — mixing an Allied
    // entry into a diploma record (or the reverse) could show a
    // student another curriculum's result. Fail closed: skip.
    const existingCurriculum = existing.curriculum || 'diploma_in_engineering';
    if (existingCurriculum !== incomingCurriculum) {
      skipped += 1;
      console.warn(
        `[Gazette Index] roll ${entry.roll}: ${meta.fileName} is ${incomingCurriculum} but the existing record is ${existingCurriculum} — entry skipped (curricula never mix).`
      );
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
  return { added, updated, skipped };
}

// ---------------------------------------------------------------------------
// Manual CGPA publications — BTEB notices that publish a CGPA for
// students whose CGPA was withheld at result time (institute GPA data
// missing). These are scanned Bangla notices, not gazette PDFs the
// parser can read, so each entry is transcribed here from the
// official notice and merged by mergeManualCgpaPublication.
//
// Representation rules (fail-closed):
// - The CGPA is stored on the record as `cgpa` with its publication
//   provenance — it is NEVER written into a semester's `gpa`.
// - A CGPA publication proves the diploma is complete (BTEB publishes
//   a CGPA only after the 8th semester), so a roll with no indexed
//   8th-semester entry gets a bare 8th-semester "passed" entry: no
//   GPA, no subjects, no ladder — nothing the notice did not say.
//   Its publishedDate is the ORIGINAL result memo date from the
//   notice, so a real 8th-semester gazette indexed later (same or
//   later date) replaces it with full detail.
// - A roll whose indexed 8th entry is referred/droppedOut conflicts
//   with a published CGPA: the entry is skipped with a warning
//   rather than overwriting either side.
// ---------------------------------------------------------------------------

export interface ManualCgpaEntry {
  roll: string;
  regulation: string;
  instituteCode: string;
  instituteName: string;
  district: string;
  cgpa: number;
  /** ISO date of the original result memo named in the notice. */
  resultPublishedDate: string;
  examLabel: string;
}

export interface ManualCgpaPublication {
  /** Chunk-backfill identifier (POST /api/admin/gazette/backfill files list). */
  id: string;
  /** ISO date the CGPA notice was published. */
  publishedDate: string;
  fileName: string;
  sourceUrl: string;
  entries: ManualCgpaEntry[];
}

export const MANUAL_CGPA_PUBLICATIONS: ManualCgpaPublication[] = [
  {
    id: 'manual-cgpa-2026-12-15',
    publishedDate: '2026-12-15',
    fileName: 'Manual CGPA Publication 2026-12-15 (Memo 57.17.0000.301.31.001.26.420)',
    sourceUrl:
      'https://objectstorage.ap-dcc-gazipur-1.oraclecloud15.com/n/axvjbnqprylg/b/V2Ministry/o/office-bteb/2026/11/99bac522-5f06-43bf-ac3c-a9f26a32d60a.pdf',
    entries: [
      {
        roll: '187869',
        regulation: '2016',
        instituteCode: '52041',
        instituteName: 'Narsingdi Govt. Polytechnic Institute, Narsingdi',
        district: 'Narsingdi',
        cgpa: 3.14,
        resultPublishedDate: '2026-04-28',
        examLabel: 'Diploma in Engineering, Examination 2025 (Held Jan-Mar 2026)'
      },
      {
        roll: '186432',
        regulation: '2016',
        instituteCode: '45024',
        instituteName: 'Gopalganj Biggan & Projukti Mohabiddaloy, Gopalganj',
        district: 'Gopalganj',
        cgpa: 3.58,
        resultPublishedDate: '2025-10-26',
        examLabel: 'Diploma in Engineering, Examination 2024 (Held Jul-Aug 2025)'
      },
      {
        roll: '403996',
        regulation: '2016',
        instituteCode: '13206',
        instituteName: 'Oriental Polytechnic Institute, Dinajpur',
        district: 'Dinajpur',
        cgpa: 3.44,
        resultPublishedDate: '2025-03-11',
        examLabel: 'Diploma in Engineering, Examination 2024 (Held Dec 2024-Jan 2025)'
      }
    ]
  }
];

function manualEighthSemesterResult(entry: ManualCgpaEntry, pub: ManualCgpaPublication): GazetteSemesterResult {
  return {
    semester: 8,
    regulation: entry.regulation,
    status: 'passed',
    promoted: false,
    gpaBySemester: {},
    referredSubjects: [],
    examLabel: entry.examLabel,
    publishedDate: entry.resultPublishedDate,
    fileName: pub.fileName
  };
}

export function mergeManualCgpaPublication(
  target: Map<string, GazetteRollRecord>,
  pub: ManualCgpaPublication
): { added: number; updated: number; skipped: number } {
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const entry of pub.entries) {
    const existing = target.get(entry.roll);
    if (!existing) {
      target.set(entry.roll, {
        roll: entry.roll,
        regulation: entry.regulation,
        instituteCode: entry.instituteCode,
        instituteName: entry.instituteName,
        district: entry.district,
        semesters: [manualEighthSemesterResult(entry, pub)],
        indexedAt: new Date().toISOString(),
        curriculum: 'diploma_in_engineering',
        cgpa: entry.cgpa,
        cgpaPublication: { publishedDate: pub.publishedDate, fileName: pub.fileName, sourceUrl: pub.sourceUrl },
        instituteSource: { publishedDate: entry.resultPublishedDate, semester: 8 }
      });
      added += 1;
      continue;
    }
    const existingCurriculum = existing.curriculum || 'diploma_in_engineering';
    if (existingCurriculum !== 'diploma_in_engineering') {
      skipped += 1;
      console.warn(
        `[Gazette Index] manual CGPA roll ${entry.roll}: existing record is ${existingCurriculum} — entry skipped (curricula never mix).`
      );
      continue;
    }
    const eighth = existing.semesters.find((s) => s.semester === 8);
    if (eighth && eighth.status !== 'passed') {
      skipped += 1;
      console.warn(
        `[Gazette Index] manual CGPA roll ${entry.roll}: indexed 8th semester is ${eighth.status} but the CGPA notice implies completion — entry skipped rather than overwrite either side.`
      );
      continue;
    }
    if (!eighth) {
      existing.semesters.push(manualEighthSemesterResult(entry, pub));
      existing.semesters.sort((a, b) => a.semester - b.semester);
      existing.regulation = existing.semesters[existing.semesters.length - 1].regulation;
    }
    const existingCgpaDate = existing.cgpaPublication?.publishedDate || '';
    if (typeof existing.cgpa !== 'number' || pub.publishedDate >= existingCgpaDate) {
      existing.cgpa = entry.cgpa;
      existing.cgpaPublication = { publishedDate: pub.publishedDate, fileName: pub.fileName, sourceUrl: pub.sourceUrl };
    }
    existing.indexedAt = new Date().toISOString();
    updated += 1;
  }
  return { added, updated, skipped };
}

export function findManualCgpaPublication(id: string): ManualCgpaPublication | undefined {
  return MANUAL_CGPA_PUBLICATIONS.find((p) => p.id === id || p.fileName === id);
}

async function persistToPostgres(records: GazetteRollRecord[]): Promise<{ written: number; skippedMissingTable: boolean }> {
  // Not configured means Postgres did NOT take the data — report it as
  // skipped so the caller falls back to the JSON store AND keeps the
  // in-memory index live. (v1.0.63 fix: this used to return
  // skippedMissingTable: false, so the caller released the in-memory
  // map after writing 0 rows and every lookup answered not_indexed on
  // any boot without Postgres — e.g. the local test server and the
  // test_v1059 phase-2 check. Production is unaffected: Supabase is
  // configured there, so this early return never fires.)
  if (!isSupabaseConfigured()) return { written: 0, skippedMissingTable: true };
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
  // Seed-dir builds read PDFs BY FILENAME, and fileNames repeat across
  // exams ("RESULT_3rd_2022_Regulation.pdf" is Nov 2026, Jan-Mar 2026
  // and Dec 2024). The seed dir holds ONE PDF per name — the newest
  // exam's — so the FIRST (newest) manifest entry with a name owns
  // that seed PDF, even if it is skipped (flagged / non-engineering):
  // an older entry must not re-parse the newer exam's bytes under its
  // own exam label (that misattributes every roll in the file). The
  // Drive path is unaffected — it downloads by Drive file ID, so two
  // entries with one name correctly get two different PDFs.
  const seedFileClaimed = new Set<string>();

  for (const file of GAZETTE_MANIFEST) {
    if (seedDir) {
      if (seedFileClaimed.has(file.fileName)) {
        log('skip', `${file.fileName} already handled from GAZETTE_SEED_DIR under a newer exam — skipped (seed dir holds one PDF per file name)`);
        continue;
      }
      seedFileClaimed.add(file.fileName);
    }
    if (file.curriculum !== 'diploma_in_engineering' && !file.indexNonDiploma) {
      log('skip', `${file.fileName} is ${file.curriculum}, not Diploma-in-Engineering — not indexed`);
      continue;
    }
    if (file.requiresLayoutText) {
      log('skip', `${file.fileName} needs layout-ordered text (TS extractor parses it differently) — not indexed until a layout-aware extractor exists`);
      continue;
    }
    const meta: GazetteParseMeta = {
      semester: file.semester,
      regulation: file.regulation,
      examLabel: file.examLabel,
      publishedDate: file.publishedDate,
      fileName: file.fileName,
      curriculum: file.curriculum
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
      } else if (file.driveFileId) {
        pdf = await downloadFromDrive(file.driveFileId, file.fileName);
      } else if (file.sourceUrl) {
        pdf = await downloadFromUrl(file.sourceUrl, file.fileName);
      } else {
        log('skip', `${file.fileName} has no Drive file ID, no sourceUrl and no GAZETTE_SEED_DIR — skipped`);
        continue;
      }
      // Layout-ordered extraction (pdf.js geometry, column-major):
      // the old raw-stream extractor hoists section intros above the
      // entries, which breaks section attribution. Section tracking
      // needs layout-ordered text.
      const extracted = await extractPdfLayoutText(pdf);
      if (!extracted.combinedText || extracted.combinedText.trim().length < 100) {
        throw new Error('PDF text extraction returned almost no text (scanned image PDF?)');
      }
      const parsed = parseGazetteText(extracted.combinedText, meta, { useSectionContext: true });
      if (parsed.entries.length === 0) {
        throw new Error('parsed 0 entries from the extracted text');
      }
      const merged = mergeGazetteEntries(next, parsed.entries, meta);
      filesIndexed += 1;
      entriesTotal += parsed.entries.length;
      log(
        'file',
        `${file.fileName}: ${parsed.entries.length} entries, ${parsed.instituteCount} institutes ` +
          `(added ${merged.added}, updated ${merged.updated}${merged.skipped > 0 ? `, skipped ${merged.skipped}` : ''})` +
          (parsed.warnings.length > 0 ? ` — ${parsed.warnings.length} warnings, first: ${parsed.warnings[0]}` : '')
      );
    } catch (err: any) {
      const msg = err?.message || String(err);
      failures.push(`${file.fileName}: ${msg}`);
      console.warn(`[Gazette Index] ${file.fileName} FAILED (${msg}) — continuing with the other files.`);
    }
  }

  // Manual CGPA publications merge after the gazette files, so a
  // CGPA attaches to the fullest record the build produced.
  for (const pub of MANUAL_CGPA_PUBLICATIONS) {
    const merged = mergeManualCgpaPublication(next, pub);
    entriesTotal += pub.entries.length;
    log(
      'manual-cgpa',
      `${pub.fileName}: ${pub.entries.length} entries (added ${merged.added}, updated ${merged.updated}${merged.skipped > 0 ? `, skipped ${merged.skipped}` : ''})`
    );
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
  // The swapped index is already serving lookups while persistence
  // runs below: drop cached results now, and again after persist.
  notifyGazetteIndexUpdated();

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
  // The new index is live (in memory and/or Postgres): drop any
  // cached result responses before further lookups are served.
  notifyGazetteIndexUpdated();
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
 * CHUNKED BACKFILL (v1.0.63) — index a SUBSET of the manifest, one
 * exam session at a time, without rebuilding the whole table.
 *
 * Why: the full build holds every roll in one Map (~159k rolls =
 * ~104 MB in v1.0.59; the 5-year backfill would be ~400-600k rolls).
 * On Render's free tier that OOM-restarts the server mid-build.
 * A chunk touches only its own rolls: parse its files, fetch the
 * EXISTING Postgres rows for exactly those rolls (batched .in(),
 * 500/batch), merge with the same latest-publishedDate-wins rule,
 * upsert only the touched rows. Untouched rolls are never read or
 * rewritten, so the live index keeps serving throughout.
 *
 * v1.0.65 — PER-FILE streaming: chunk 0 (11 files, 124,809 entries)
 * OOM'd at 20:26:34 on 2026-12-03 because the old code parsed ALL
 * files first, then merged + upserted everything at the end — the
 * whole chunk sat in memory on a 512 MB box (~256 MB Node heap) and
 * died before ANY row was written. Each file is now parsed, merged
 * and upserted on its own, then released, so peak memory is bounded
 * by the single largest file (~39k entries), not the chunk.
 *
 * Merge direction is safe for old exams: an older file's
 * publishedDate is earlier than the Nov 2026 slot for the same
 * semester, so it only FILLS semesters the roll does not have yet
 * (e.g. sem 1-2 for 843906); it never overwrites newer data. A
 * rescrutiny file (later publishedDate) still overrides its main
 * exam file for that semester, whichever order they run in.
 *
 * Files flagged requiresLayoutText are skipped (the TS extractor
 * cannot parse them correctly — see the parse-test report) and
 * reported, never silently indexed wrong. Non-engineering files
 * are skipped the same way. Caller caps the chunk at 12 files
 * (the largest single exam session) — a bigger list is rejected
 * by the endpoint so a caller cannot accidentally OOM the server.
 */
export interface GazetteBackfillChunkFileResult {
  fileName: string;
  semester: number;
  regulation: string;
  publishedDate: string;
  entries: number;
  added: number;
  updated: number;
  skipped?: string;
}

export interface GazetteBackfillChunkResult {
  files: GazetteBackfillChunkFileResult[];
  rollsTouched: number;
  written: number;
  skippedFiles: string[];
  failures: string[];
}

let subsetBuildInFlight: Promise<GazetteBackfillChunkResult> | null = null;

async function fetchExistingRollRecords(rollsToFetch: string[]): Promise<Map<string, GazetteRollRecord>> {
  const out = new Map<string, GazetteRollRecord>();
  if (rollsToFetch.length === 0) return out;
  if (isSupabaseConfigured()) {
    const client = getSupabaseClient();
    const BATCH = 500;
    for (let i = 0; i < rollsToFetch.length; i += BATCH) {
      const batch = rollsToFetch.slice(i, i + BATCH);
      const { data, error } = await client.from(GAZETTE_TABLE).select('roll, data').in('roll', batch);
      if (error) throw new Error(`Supabase fetch(${GAZETTE_TABLE}) failed: ${error.message || String(error)}`);
      for (const row of Array.isArray(data) ? data : []) {
        const rec = (row as { roll?: string; data?: unknown }).data;
        const roll = (row as { roll?: string }).roll;
        if (typeof roll === 'string' && isValidGazetteRecord(rec)) out.set(roll, rec);
        else if (typeof roll === 'string') {
          console.warn(`[Gazette Index] Postgres row for roll ${roll} is corrupt (bad shape) — treating as absent for this chunk.`);
        }
      }
    }
    return out;
  }
  // No Postgres (local dev / tests): seed from the in-memory map.
  for (const roll of rollsToFetch) {
    const rec = rolls.get(roll);
    if (rec) out.set(roll, rec);
  }
  return out;
}

/**
 * Resolve one chunk entry to a manifest file: by Drive file ID first
 * (unique), then by fileName. fileNames REPEAT across exams
 * ("RESULT_5th_2022_Regulation.pdf" exists in Nov 2026, Jan-Mar 2026,
 * Jul-Aug 2025, Dec 2024, …) — resolving an old exam's file by name
 * alone would silently pick the NEWEST manifest entry with that name
 * (the manifest is newest-first). Chunk plans for older exams must
 * pass Drive IDs. Exported for the harness.
 */
export function resolveGazetteSubsetFile(name: string): (typeof GAZETTE_MANIFEST)[number] | undefined {
  return (
    GAZETTE_MANIFEST.find((f) => f.driveFileId === name) ??
    GAZETTE_MANIFEST.find((f) => f.fileName === name)
  );
}

async function buildGazetteSubset(fileNames: string[]): Promise<GazetteBackfillChunkResult> {
  const seedDir = (process.env.GAZETTE_SEED_DIR || '').trim();
  const wanted = [...new Set(fileNames.map((f) => String(f).trim()).filter(Boolean))];
  const resolved: typeof GAZETTE_MANIFEST = [];
  const resolvedManual: ManualCgpaPublication[] = [];
  const skippedFiles: string[] = [];
  const failures: string[] = [];
  for (const name of wanted) {
    const manualPub = findManualCgpaPublication(name);
    if (manualPub) {
      resolvedManual.push(manualPub);
      continue;
    }
    const file = resolveGazetteSubsetFile(name);
    if (!file) {
      skippedFiles.push(`${name}: not in GAZETTE_MANIFEST`);
      continue;
    }
    if (file.curriculum !== 'diploma_in_engineering' && !file.indexNonDiploma) {
      skippedFiles.push(`${file.fileName}: ${file.curriculum}, not Diploma-in-Engineering`);
      continue;
    }
    if (file.requiresLayoutText) {
      skippedFiles.push(`${file.fileName}: needs layout-ordered text (TS extractor parses it differently) — deferred`);
      continue;
    }
    resolved.push(file);
  }

  // v1.0.65 — PER-FILE streaming (chunk-0 OOM fix): each file is
  // parsed, merged and upserted on its own, then released before the
  // next file starts. The old code parsed ALL files into a `perFile`
  // array, then fetched + merged + upserted everything at the end —
  // chunk 0 (124,809 entries) OOM'd the 512 MB free-tier box
  // (~256 MB Node heap there) during that final merge, before ANY
  // row was written. Peak memory is now bounded by the single
  // largest file (2nd-sem, ~39k entries), not the whole chunk.
  // Merge semantics are unchanged: each file re-reads current
  // Postgres state (which already includes earlier files of this
  // chunk), so a roll touched by two files in one chunk still
  // merges correctly. A file that fails mid-chunk (parse, fetch or
  // upsert) is recorded in `failures` and the chunk continues —
  // files already written stay written.
  const fileResults: GazetteBackfillChunkFileResult[] = [];
  const allTouched = new Set<string>();
  let totalAdded = 0;
  let totalUpdated = 0;
  let totalWritten = 0;
  let filesWritten = 0;
  let pgOk = false;
  for (const file of resolved) {
    const meta: GazetteParseMeta = {
      semester: file.semester,
      regulation: file.regulation,
      examLabel: file.examLabel,
      publishedDate: file.publishedDate,
      fileName: file.fileName,
      curriculum: file.curriculum
    };
    let fileWriteAttempted = false;
    try {
      let pdf: Buffer | null = null;
      if (seedDir) {
        const localPath = path.join(seedDir, file.fileName);
        if (!fs.existsSync(localPath)) {
          skippedFiles.push(`${file.fileName}: not present in GAZETTE_SEED_DIR`);
          continue;
        }
        pdf = fs.readFileSync(localPath);
      } else if (file.driveFileId) {
        pdf = await downloadFromDrive(file.driveFileId, file.fileName);
      } else if (file.sourceUrl) {
        pdf = await downloadFromUrl(file.sourceUrl, file.fileName);
      } else {
        skippedFiles.push(`${file.fileName}: no Drive file ID and no sourceUrl`);
        continue;
      }
      // Layout-ordered extraction (pdf.js geometry, column-major):
      // see buildGazetteIndex above — the raw-stream extractor
      // hoists section intros above the entries.
      const extracted = await extractPdfLayoutText(pdf);
      if (!extracted.combinedText || extracted.combinedText.trim().length < 100) {
        throw new Error('PDF text extraction returned almost no text (scanned image PDF?)');
      }
      const parsed = parseGazetteText(extracted.combinedText, meta, { useSectionContext: true });
      if (parsed.entries.length === 0) {
        throw new Error('parsed 0 entries from the extracted text');
      }
      // Merge + upsert THIS file now, then release it.
      const touched = new Set<string>();
      for (const e of parsed.entries) touched.add(e.roll);
      const next = await fetchExistingRollRecords([...touched]);
      const merged = mergeGazetteEntries(next, parsed.entries, meta);
      let written = 0;
      if (next.size > 0) {
        fileWriteAttempted = true;
        // Rows land batch by batch during the persist below: clear
        // cached results at write start so no pre-publish body can
        // be served once this file's rows start landing.
        notifyGazetteIndexUpdated();
        if (isSupabaseConfigured()) {
          const pg = await persistToPostgres([...next.values()]);
          written = pg.written;
          if (!pg.skippedMissingTable) pgOk = true;
        } else {
          // No Postgres: update the in-memory map and rewrite the JSON.
          for (const r of next.values()) rolls.set(r.roll, r);
          await persistToJson([...rolls.values()], state.filesIndexed + filesWritten + 1);
          written = next.size;
        }
      }
      for (const roll of touched) allTouched.add(roll);
      totalAdded += merged.added;
      totalUpdated += merged.updated;
      totalWritten += written;
      filesWritten += 1;
      fileResults.push({
        fileName: file.fileName,
        semester: file.semester,
        regulation: file.regulation,
        publishedDate: file.publishedDate,
        entries: parsed.entries.length,
        added: merged.added,
        updated: merged.updated
      });
      // This file's rolls are live now: cached results for them (and
      // every other roll) must not survive the publish.
      if (written > 0) notifyGazetteIndexUpdated();
      log('chunk-file', `${file.fileName}: ${parsed.entries.length} entries, ${parsed.instituteCount} institutes — ${merged.added} added, ${merged.updated} updated${merged.skipped > 0 ? `, ${merged.skipped} skipped` : ''}, ${written} upserted` +
        (parsed.warnings.length > 0 ? ` — ${parsed.warnings.length} warnings, first: ${parsed.warnings[0]}` : ''));
      // `parsed`, `next` and `pdf` go out of scope here; nothing from
      // this file is retained, so the next file starts with a clean heap.
    } catch (err: any) {
      // A write that failed midway may still have landed some rows:
      // invalidate cached results rather than risk serving stale data.
      if (fileWriteAttempted) notifyGazetteIndexUpdated();
      const msg = err?.message || String(err);
      failures.push(`${file.fileName}: ${msg}`);
      console.warn(`[Gazette Index] chunk ${file.fileName} FAILED (${msg}) — continuing with the other files.`);
    }
  }

  // Manual CGPA publications in this chunk: fetch the touched
  // rolls' current records, merge, persist — same per-file pattern.
  for (const pub of resolvedManual) {
    let fileWriteAttempted = false;
    try {
      const touched = new Set(pub.entries.map((e) => e.roll));
      const next = await fetchExistingRollRecords([...touched]);
      const merged = mergeManualCgpaPublication(next, pub);
      let written = 0;
      if (next.size > 0) {
        fileWriteAttempted = true;
        notifyGazetteIndexUpdated();
        if (isSupabaseConfigured()) {
          const pg = await persistToPostgres([...next.values()]);
          written = pg.written;
          if (!pg.skippedMissingTable) pgOk = true;
        } else {
          for (const r of next.values()) rolls.set(r.roll, r);
          await persistToJson([...rolls.values()], state.filesIndexed + filesWritten + 1);
          written = next.size;
        }
      }
      for (const roll of touched) allTouched.add(roll);
      totalAdded += merged.added;
      totalUpdated += merged.updated;
      totalWritten += written;
      filesWritten += 1;
      fileResults.push({
        fileName: pub.fileName,
        semester: 8,
        regulation: pub.entries[0]?.regulation || '',
        publishedDate: pub.publishedDate,
        entries: pub.entries.length,
        added: merged.added,
        updated: merged.updated
      });
      if (written > 0) notifyGazetteIndexUpdated();
      log('chunk-manual-cgpa', `${pub.fileName}: ${pub.entries.length} entries — ${merged.added} added, ${merged.updated} updated${merged.skipped > 0 ? `, ${merged.skipped} skipped` : ''}, ${written} upserted`);
    } catch (err: any) {
      if (fileWriteAttempted) notifyGazetteIndexUpdated();
      const msg = err?.message || String(err);
      failures.push(`${pub.fileName}: ${msg}`);
      console.warn(`[Gazette Index] chunk ${pub.fileName} FAILED (${msg}) — continuing.`);
    }
  }

  if (pgOk) {
    pgCountCache = null;
    state.postgresRollCount = await getGazettePostgresCountCached().then((n) => n ?? state.postgresRollCount);
  }
  log('chunk-done', `${fileResults.length} file(s), ${allTouched.size} rolls touched (${totalAdded} new, ${totalUpdated} updated), ${totalWritten} upserted` +
    (failures.length > 0 ? `; ${failures.length} file(s) failed: ${failures.join('; ')}` : ''));
  return { files: fileResults, rollsTouched: allTouched.size, written: totalWritten, skippedFiles, failures };
}

/**
 * Start a chunked backfill in the background. Idempotent — a chunk
 * already running is reused, and a full build already running blocks
 * a chunk (they would race on the same rows). Never throws; failures
 * are recorded on the returned result. The live index keeps serving
 * throughout — lookups are per-roll Postgres SELECTs.
 */
export function startGazetteSubsetBuild(fileNames: string[]): Promise<GazetteBackfillChunkResult> {
  if (subsetBuildInFlight) return subsetBuildInFlight;
  if (buildInFlight) {
    return Promise.resolve({
      files: [],
      rollsTouched: 0,
      written: 0,
      skippedFiles: [],
      failures: ['a full gazette build is already running — retry the chunk after it finishes']
    });
  }
  subsetBuildInFlight = buildGazetteSubset(fileNames)
    .catch((err: any) => ({
      files: [],
      rollsTouched: 0,
      written: 0,
      skippedFiles: [],
      failures: [err?.message || String(err)]
    }))
    .finally(() => {
      subsetBuildInFlight = null;
    });
  return subsetBuildInFlight;
}

/**
 * Cheap "does the table hold anything?" probe (v1.0.67). The boot
 * gate used to ask for an EXACT count (count=exact HEAD over the
 * whole table); on the live 260k-row table that query fails, and the
 * gate then started a full Drive rebuild — which holds every roll in
 * one Map and OOM-restarts the 512 MB Render box, every boot, in a
 * loop (2026-12-05: three OOM crashes in 12 minutes after the
 * v1.0.66 deploy). A limit-1 probe answers the only question the
 * gate needs — is there anything in the table? — in milliseconds.
 * Returns true when >= 1 row exists, false when the table is empty,
 * null when the probe itself throws (fail closed: NO rebuild — the
 * per-roll Postgres lookups keep working, and a blind rebuild is
 * what kills the server).
 */
async function gazettePostgresHasRows(): Promise<boolean | null> {
  if (!isSupabaseConfigured()) return null;
  try {
    const client = getSupabaseClient();
    const { data, error } = await client.from(GAZETTE_TABLE).select('roll').limit(1);
    if (error) throw error;
    return Array.isArray(data) && data.length > 0;
  } catch (err) {
    console.warn('[Gazette Index] boot probe failed, NOT starting a rebuild:', err);
    return null;
  }
}

/**
 * Boot gate (v1.0.60, probe v1.0.67): decide whether a backfill is
 * needed at all. Postgres holds the index — if the table already has
 * rows, NO rebuild runs, NO Drive download happens, NO 104 MB index
 * is held in memory, and boot RSS stays small. A rebuild starts only
 * when the table is genuinely EMPTY (first deploy / new publication
 * not yet backfilled), or when there is no Postgres at all (local
 * dev / tests — then the JSON file, if any, is the store, else the
 * build runs from GAZETTE_SEED_DIR / Drive as in v1.0.59). When the
 * probe itself fails the gate FAILS CLOSED (no rebuild): per-roll
 * Postgres lookups are PK SELECTs and keep working, while a blind
 * rebuild OOM-restarts the server in a loop.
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
  const hasRows = await gazettePostgresHasRows();
  if (hasRows === true) {
    state.postgresAvailable = true;
    // Best-effort count for the status display only — a failure here
    // must never trigger a rebuild (that is what the probe is for).
    const count = await getGazettePostgresCountCached();
    if (count !== null && count > 0) state.postgresRollCount = count;
    log('boot', `Postgres gazette index present${count !== null && count > 0 ? ` (${count} rolls)` : ''} — no rebuild, no Drive download (RSS ${rssMB} MB)`);
    return;
  }
  if (hasRows === false) {
    log('boot', 'Postgres gazette_results is EMPTY — starting backfill from Drive/seeds');
    void startGazetteIndexBuild();
    return;
  }
  // Probe failed: fail closed. An admin can trigger the backfill
  // manually once Postgres answers again.
  log('boot', 'Postgres gazette_results probe failed — NOT rebuilding (fail closed; per-roll lookups still read Postgres)');
}

// Load a previous JSON index at import time so lookups can be served
// before the background rebuild finishes (no-op when there is none).
loadGazetteIndexFromDisk();
