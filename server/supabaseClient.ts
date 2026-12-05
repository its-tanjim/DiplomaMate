/**
 * Supabase data layer for DiplomaMate — Phase 4 prep.
 *
 * Gradual replacement for the JSON store in `server.ts`
 * (`loadAcademicStore()` / `saveAcademicStore()` on
 * `data/academic-store.json`, 13,500 lines / 77 whole-file saves).
 *
 * DESIGN
 * - Server-side only. Uses the SERVICE ROLE key, which bypasses Row Level
 *   Security. Never import this file from frontend code, and never put
 *   SUPABASE_SERVICE_ROLE_KEY in a VITE_ variable or in the APK build.
 * - Lazy singleton: the client is created on first use, NOT at import time,
 *   so `server.ts` still boots when Supabase is not configured yet. Every
 *   helper throws a clear error naming the missing env var instead of
 *   failing with an opaque Supabase error.
 * - Env must already be loaded before the first call. `server.ts` calls
 *   `dotenv.config()` at startup; a standalone tsx script using this file
 *   must call `dotenv.config()` itself first.
 * - Postgres uses snake_case, the app uses camelCase. Every helper maps a
 *   `*Row` (exact Postgres columns, see
 *   `supabase-schema-phase1.sql` / `supabase-migration-phase2.sql`) to the
 *   app's existing domain types (`EnrolledStudent`, `CaptainRecord`,
 *   `AcademicCommunity`, …) so callers in `server.ts` do not change shape.
 * - Cohort filters match on the STORED display names (`college`,
 *   `department` as written in Postgres, e.g.
 *   "Dhaka Polytechnic Institute (DPI), Tejgaon"), NOT on canonical ids.
 *   Callers must resolve names first with the existing
 *   `normalizeCollege()` / `normalizeTechnology()` / `resolveStrict*()`
 *   helpers in `server.ts` / `src/data/directoryData`, exactly as
 *   `getCohortRoster()` does today. Postgres has no name-normalisation.
 *
 * KNOWN GAPS (fix in the route-migration step, not here)
 * - `pin_hash_version`: the column is added by
 *   `supabase-schema-phase4.sql`, which the user ran in the SQL Editor
 *   on 2026-11-24, so the column now exists. `toStudent()` /
 *   `toTeacher()` map it when present and return `undefined`
 *   otherwise (`select('*')` simply does not return a missing column),
 *   which the verifiers treat as a legacy hash:
 *   `verifyTeacherPin()` uses PBKDF2-1000 for `undefined`/1 and
 *   PBKDF2-100000 for 2, and `verifyStudentPin()` always uses the v2
 *   count for students, so a missing value changes nothing for
 *   students. The write helpers (`insertStudent`,
 *   `updateStudentById`, `updateTeacherById`) include the column in
 *   the payload and retry once without it on a PostgREST PGRST204
 *   (unknown-column) error, so a write still lands in Postgres even
 *   if the ALTER is ever missing — the retry is kept as a guard.
 * - Student lockout is in-memory only in `server.ts`
 *   (`studentLoginFailures` Map, line ~612); the Postgres columns
 *   `failed_pin_attempts` / `lockout_until` exist but `EnrolledStudent`
 *   has no such fields, so they are only exposed via the raw-row helpers.
 * - `pendingTeacherEndorsements` (a `Record<string, …>` inside the JSON
 *   store) now has a Postgres table, also from
 *   `supabase-schema-phase4.sql` (run 2026-11-24) — see
 *   `getPendingTeacherEndorsement()` /
 *   `upsertPendingTeacherEndorsement()` below, used by
 *   POST /api/captains/sync and POST /api/verification/teacher-approve.
 *   The sync route trusts a server-side endorsement from Postgres alone;
 *   the JSON registry is consulted only when Supabase is unconfigured or
 *   the Postgres lookup throws.
 * - `attendance_rate` is a string like "98%" in the app and `numeric`
 *   in Postgres; the mapper converts numeric -> "98%".
 * - Teacher `lockout_until` is epoch-ms `number | null` in the app and
 *   `timestamptz` in Postgres; the mapper converts both ways.
 *
 * NOTHING in this file is wired into `server.ts` yet. Routes keep reading
 * the JSON store until they are migrated one at a time (see
 * `supabase-backend-prep.md`).
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { normalizeCollege, normalizeTechnology } from '../src/data/directoryData';
import type { EnrolledStudent } from '../src/data/mockData';
import type {
  AcademicCommunity,
  AttendanceAuditEntry,
  AttendanceRecordEntry,
  AttendanceSheet,
  CampusNoticeItem,
  CaptainRecord,
  CommunityMembershipRecord,
  CommunityMessageRecord,
  NotificationPreferences,
  RoutinePeriod,
} from '../src/types';

// ---------------------------------------------------------------------------
// Client (lazy singleton)
// ---------------------------------------------------------------------------

export function isSupabaseConfigured(): boolean {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

export function getSupabaseConfig(): { url: string; serviceRoleKey: string } {
  const url = (process.env.SUPABASE_URL || '').trim();
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const missing: string[] = [];
  if (!url) missing.push('SUPABASE_URL');
  if (!serviceRoleKey) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  if (missing.length > 0) {
    throw new Error(
      `Supabase is not configured: missing ${missing.join(' and ')} in the environment (.env). ` +
        `Set SUPABASE_URL to the project URL (https://<project-ref>.supabase.co) and ` +
        `SUPABASE_SERVICE_ROLE_KEY to the secret key from Supabase Dashboard → Settings → API Keys. ` +
        `The service_role key is server-only — never put it in the frontend or commit it.`,
    );
  }
  return { url, serviceRoleKey };
}

let cachedClient: SupabaseClient | null = null;

/** Create (once) and return the server-side Supabase client. Throws if env is missing. */
export function getSupabaseClient(): SupabaseClient {
  if (cachedClient) return cachedClient;
  const { url, serviceRoleKey } = getSupabaseConfig();
  cachedClient = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    // Stage 1 data cutover: bound every Supabase fetch. supabase-js
    // has no default timeout, so an unreachable-but-not-refusing host
    // (DNS/connect hang) stalled PG-first reads forever and the JSON
    // fallback never triggered — verified in the sandbox against a
    // bogus SUPABASE_URL, where /api/app-config hung past 60s while
    // non-Supabase routes answered in ~50ms. A 10s cap turns that
    // stall into a normal query error, which every caller already
    // handles by falling back to the JSON store. Overridable via
    // SUPABASE_FETCH_TIMEOUT_MS; normal Supabase queries answer in
    // well under a second, so 10s is generous, not tight.
    global: {
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        fetch(input, {
          ...init,
          signal: AbortSignal.timeout(
            Number(process.env.SUPABASE_FETCH_TIMEOUT_MS || 10000) || 10000
          )
        })
    }
  });
  return cachedClient;
}

/** Cheap liveness check: true when Postgres answers, false on any error. Never throws. */
export async function checkSupabaseConnection(): Promise<boolean> {
  try {
    const client = getSupabaseClient();
    const { error } = await client.from('students').select('id', { count: 'exact', head: true });
    return !error;
  } catch {
    return false;
  }
}

function throwIfError(error: unknown, context: string): void {
  if (error) {
    // PostgREST errors are plain objects ({ code, message, details,
    // hint }), not Error instances — String(error) would only give
    // "[object Object]" and hide the real message (e.g. a PGRST204
    // unknown-column error). Prefer the object's message when present.
    const message =
      error instanceof Error
        ? error.message
        : typeof error === 'object' && error !== null && 'message' in error
          ? String((error as { message: unknown }).message)
          : String(error);
    const thrown = new Error(`Supabase ${context} failed: ${message}`);
    // Keep the PostgREST code (e.g. '23505' unique violation) on the
    // thrown error so callers can tell a duplicate-key failure apart
    // from a transient one without parsing the message.
    if (typeof error === 'object' && error !== null && 'code' in error) {
      (thrown as Error & { code?: unknown }).code = (error as { code?: unknown }).code;
    }
    throw thrown;
  }
}

/**
 * True when a Supabase error is a Postgres unique-violation (23505) —
 * e.g. inserting a `students` row whose `board_roll` already exists
 * (`board_roll` is unique in supabase-schema-phase1.sql). Callers use
 * this to turn a lost registration race into a clear 409 duplicate
 * response instead of a generic write failure.
 */
export function isUniqueViolationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; message?: unknown };
  if (err.code === '23505') return true;
  return (
    typeof err.message === 'string' &&
    err.message.includes('duplicate key value violates unique constraint')
  );
}

/**
 * PostgREST PGRST204: the payload names a column that does not exist in
 * the table yet (e.g. `pin_hash_version` before
 * `supabase-schema-phase4.sql` has been run in the SQL Editor). The
 * student / teacher write helpers below retry once without that column
 * instead of failing the whole write. Exported for the profile-photo
 * endpoints (server.ts), which must NOT retry silently — a missing
 * `photo_url` column is a setup error answered 503 with the ALTER.
 */
export function isMissingColumnError(error: unknown, column: string): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; message?: unknown };
  return (
    err.code === 'PGRST204' && typeof err.message === 'string' && err.message.includes(column)
  );
}

/**
 * D4 (audit 2026-11-27) — canonical cohort ids for one stored display
 * name pair. `normalizeCollege('')` defaults to DPI and
 * `normalizeTechnology('')` to CST, so an empty / missing name maps to
 * NULL, never to a default college — a wrong id would silently move a
 * row into another cohort's SQL slice. Callers use this one helper so
 * the stored-name -> canonical-id mapping cannot drift per route.
 */
export function canonicalCohortIds(
  college: string | null | undefined,
  department: string | null | undefined,
): { college_id: string | null; department_id: string | null } {
  return {
    college_id: college && String(college).trim() ? normalizeCollege(String(college)).id : null,
    department_id:
      department && String(department).trim() ? normalizeTechnology(String(department)).id : null,
  };
}

/** D4 — when a patch sets `college` / `department` (display names), fill in the matching canonical ids so the row stays SQL-filterable. Only the side present in the patch is derived; an explicitly supplied id is never overwritten. */
function withCanonicalCohortIds<
  T extends Partial<
    Record<'college' | 'department' | 'college_id' | 'department_id', string | null>
  >,
>(patch: T): T {
  const out = { ...patch } as T & Record<string, unknown>;
  if ('college' in patch && !('college_id' in patch)) {
    out.college_id =
      patch.college && String(patch.college).trim()
        ? normalizeCollege(String(patch.college)).id
        : null;
  }
  if ('department' in patch && !('department_id' in patch)) {
    out.department_id =
      patch.department && String(patch.department).trim()
        ? normalizeTechnology(String(patch.department)).id
        : null;
  }
  return out as T;
}

/** True when a value is safe to interpolate into a PostgREST `.or()` filter (canonical ids only). */
function isSafeFilterId(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value);
}

/**
 * D4 — null-inclusive SQL narrowing on a canonical-id column. Rows
 * written before the backfill (or before
 * supabase-rls-enable-v1.0.30.sql runs) carry NULL ids, so an exact
 * `.eq()` would silently drop them from the result. `id = X OR id IS
 * NULL` narrows the over-fetch without dropping legacy rows; the
 * caller's in-memory canonical-id filter stays the authority.
 */
function narrowByCanonicalId(
  query: { or: (filters: string, opts?: { foreignTable?: string }) => unknown },
  column: string,
  id: string | undefined,
): void {
  if (id && isSafeFilterId(id)) {
    query.or(`${column}.eq.${id},${column}.is.null`);
  }
}

/**
 * D6 (audit 2026-11-27) — generic erasure helpers. Delete every row in
 * `table` whose `column` equals `value`, returning how many rows were
 * removed. Throws on any query error — callers catch and continue with
 * the JSON erasure, so a Postgres outage never blocks an approved
 * deletion. Table/column names come from the server's own erasure
 * table map in server.ts, never from request input.
 */
export async function deleteRecordsByColumnToSupabase(
  table: string,
  column: string,
  value: string,
): Promise<number> {
  const client = getSupabaseClient();
  const { data, error } = await client.from(table).delete().eq(column, value).select('id');
  throwIfError(error, `deleteRecordsByColumn(${table}.${column})`);
  return data?.length ?? 0;
}

/** D6 — anonymise one column to 'deleted' on every row matching `column = value`. Returns rows touched. */
export async function anonymizeRecordsByColumnToSupabase(
  table: string,
  column: string,
  value: string,
  patch: Record<string, unknown>,
): Promise<number> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from(table)
    .update(patch)
    .eq(column, value)
    .select('id');
  throwIfError(error, `anonymizeRecordsByColumn(${table}.${column})`);
  return data?.length ?? 0;
}

/**
 * Generic record helpers (audit batch v1.0.29, B19). The record stores
 * that had no typed helper yet (notes, assignments, submissions, jobs,
 * semester records, support tickets, deletion requests, announcements,
 * reminders, routine documents, community memberships/reports/messages)
 * share one contract: insert / upsert / update-by-id / delete-by-id
 * against a named table, throwing on any query error so the server.ts
 * persist wrappers can catch, warn, and keep the JSON-store write.
 * RLS is enabled on these tables by supabase-rls-enable-v1.0.30.sql
 * (D1, deny-by-default for anon/authenticated); the server uses the
 * service_role key, which bypasses RLS, so these calls are not blocked
 * by row policies. Tables that do not exist yet (announcements,
 * reminders, support_tickets, account_deletion_requests,
 * routine_documents) are created by
 * supabase-audit-batch-v1.0.29.sql; until that SQL runs these helpers
 * throw "relation does not exist" and the JSON path carries the write.
 */
export async function insertRecordToSupabase(
  table: string,
  row: Record<string, unknown>,
): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client.from(table).insert(row);
  throwIfError(error, `insertRecord(${table})`);
}

export async function upsertRecordToSupabase(
  table: string,
  row: Record<string, unknown>,
): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client.from(table).upsert(row, { onConflict: 'id' });
  throwIfError(error, `upsertRecord(${table})`);
}

export async function updateRecordByIdToSupabase(
  table: string,
  id: string,
  patch: Record<string, unknown>,
): Promise<void> {
  // No automatic updated_at: not every table has one
  // (community_messages does not), and an unknown column fails the
  // whole update. Callers that target a table with updated_at pass it
  // in the patch themselves.
  const client = getSupabaseClient();
  const { error } = await client.from(table).update(patch).eq('id', id);
  throwIfError(error, `updateRecord(${table})`);
}

export async function deleteRecordByIdToSupabase(table: string, id: string): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client.from(table).delete().eq('id', id);
  throwIfError(error, `deleteRecord(${table})`);
}

// ---------------------------------------------------------------------------
// Postgres row types (exact columns in supabase-schema-phase1.sql,
// plus `students.email`, added by supabase-migration-phase2.sql)
// ---------------------------------------------------------------------------

export interface StudentRow {
  id: string;
  name: string;
  class_roll: string | null;
  board_roll: string | null;
  reg_number: string | null;
  college: string | null;
  department: string | null;
  // Added by supabase-rls-enable-v1.0.30.sql (D4): canonical ids for the
  // stored display names above, written by insert/update helpers via
  // canonicalCohortIds(). NULL until that SQL runs / the row is rewritten.
  college_id: string | null;
  department_id: string | null;
  semester: number | null;
  shift: string | null;
  section: string | null;
  phone: string | null;
  email: string | null;
  account_type: string | null;
  captain_verification_status: string | null;
  attendance_rate: number | null;
  pin_hash: string | null;
  pin_salt: string | null;
  // Added by supabase-schema-phase4.sql; null until that ALTER is run.
  pin_hash_version: number | null;
  // Added by supabase-password-v1.0.52.sql; null until that ALTER is
  // run. PBKDF2-SHA256 600,000-iteration account password (v1.0.52
  // login) — the PIN replacement.
  password_hash: string | null;
  password_salt: string | null;
  password_hash_version: number | null;
  // Added by supabase-consent-columns-phase5.sql (D7); null until that ALTER is run.
  consent_accepted: boolean | null;
  consent_version: string | null;
  consent_at: string | null;
  // Added by supabase-enrolled-subjects.sql; null until that ALTER is run.
  // JSONB array of { code, name } — the subjects a student enrolled in
  // for the current semester. Read by toStudent(); written by
  // updateStudentById() via persistEnrolledSubjectsToSupabase in server.ts.
  enrolled_subjects: unknown | null;
  // Added by supabase-audit-batch-v1.0.29.sql; null until that ALTER is
  // run. Academic session (e.g. '2024-2025', from the app's SESSIONS
  // list), BTEB regulation ('2016' | '2022'), and the notification
  // preferences object — all written by PATCH /api/me/profile.
  academic_session: string | null;
  regulation: string | null;
  // Added by supabase-identity-edit-count-v1.0.49.sql; null until that
  // ALTER is run. How many of the 3 shared identity edits (reg
  // number, board roll, section, shift) the student has used.
  identity_edit_count: number | null;
  // Added by supabase-email-verified-v1.0.50.sql; null until that ALTER
  // is run. Whether the student's email was proved with a Resend
  // verification code (or a Google sign-in to the same address).
  email_verified: boolean | null;
  // Added by `alter table students add column if not exists photo_url
  // text;` (v1.0.72 — run in the SQL Editor; already run 2026-12-05).
  // Public URL of the student's profile photo in the `profile-photos`
  // Storage bucket. Null until a photo is uploaded.
  photo_url: string | null;
  notification_preferences: unknown | null;
  failed_pin_attempts: number | null;
  lockout_until: string | null;
  is_registered_account: boolean | null;
  auth_user_id: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface TeacherRow {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  college: string | null;
  department: string | null;
  // Added by supabase-rls-enable-v1.0.30.sql (D4); see StudentRow.
  college_id: string | null;
  department_id: string | null;
  designation: string | null;
  teaching_subjects: string[] | null;
  semesters_taught: number[] | null;
  shift: string | null;
  sections_taught: string[] | null;
  verification_status: string | null;
  pin_salt: string | null;
  pin_hash: string | null;
  // Added by supabase-schema-phase4.sql; null until that ALTER is run.
  pin_hash_version: number | null;
  // Added by supabase-password-v1.0.52.sql; null until that ALTER is
  // run. PBKDF2-SHA256 600,000-iteration account password (v1.0.52
  // login) — the PIN replacement.
  password_hash: string | null;
  password_salt: string | null;
  password_hash_version: number | null;
  // Added by supabase-consent-columns-phase5.sql (D7); null until that ALTER is run.
  consent_accepted: boolean | null;
  consent_version: string | null;
  consent_at: string | null;
  // Added by supabase-audit-batch-v1.0.29.sql; null until that ALTER is
  // run. Guide-teacher flag + the cohort the teacher guides
  // ({ semester, shift } since v1.0.41 — never one section) — written by
  // PUT /api/teachers/profile and PATCH /api/admin/teachers/:id/scope.
  is_guide_teacher: boolean | null;
  guide_teacher_cohort: unknown | null;
  failed_pin_attempts: number | null;
  lockout_until: string | null;
  admin_notes: string | null;
  auth_user_id: string | null;
  created_at: string | null;
  updated_at: string | null;
}

/** ServerTeacher shape as defined in server.ts (pinHashVersion maps to the pin_hash_version column added by supabase-schema-phase4.sql; undefined until that ALTER runs). */
export interface TeacherAccount {
  id: string;
  name: string;
  email: string;
  phone: string;
  college: string;
  department: string;
  designation: string;
  teachingSubjects: string[];
  semestersTaught: number[];
  shift: 'Morning' | 'Day' | 'Both';
  sectionsTaught?: string[];
  verificationStatus: 'Pending' | 'Verified' | 'Rejected';
  pinHash: string;
  pinSalt: string;
  pinHashVersion?: number;
  // v1.0.52 account password (PBKDF2-SHA256 600k); undefined until
  // supabase-password-v1.0.52.sql runs.
  passwordHash?: string;
  passwordSalt?: string;
  passwordHashVersion?: number;
  // Consent (D7): added by supabase-consent-columns-phase5.sql; undefined until that ALTER runs.
  consentAccepted?: boolean;
  consentVersion?: string;
  consentAt?: string;
  failedPinAttempts: number;
  lockoutUntil: number | null;
  createdAt: string;
  adminNotes?: string;
  isRegisteredAccount?: boolean;
  // Guide-teacher flag + cohort ({ semester, shift, section }); added by
  // supabase-audit-batch-v1.0.29.sql, undefined until that ALTER runs.
  isGuideTeacher?: boolean;
  guideTeacherCohort?: {
    semester: number;
    shift: string;
  };
}

export interface CaptainRow {
  id: string;
  student_id: string | null;
  student_name: string | null;
  college: string | null;
  department: string | null;
  // Added by supabase-rls-enable-v1.0.30.sql (D4); see StudentRow.
  college_id: string | null;
  department_id: string | null;
  semester: number | null;
  shift: string | null;
  section: string | null;
  board_roll: string | null;
  reg_number: string | null;
  phone: string | null;
  session: string | null;
  status: string | null;
  applied_at: string | null;
  verification_form_url: string | null;
  verification_form_name: string | null;
  teacher_endorsement: unknown;
  admin_decision: unknown;
  rejection_reason: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface CommunityRow {
  id: string;
  name: string;
  description: string | null;
  college_id: string | null;
  college: string | null;
  department_id: string | null;
  department: string | null;
  semester: number | null;
  regulation: string | null;
  shift: string | null;
  section: string | null;
  visibility: string | null;
  created_by: string | null;
  created_by_name: string | null;
  created_by_role: string | null;
  moderators: string[] | null;
  member_count: number | null;
  is_active: boolean | null;
  avatar_emoji: string | null;
  // Added by supabase-cutover-data-stage1.sql (Stage 1 data cutover):
  // the admin panel sets both, but phase-1 had no columns for them.
  // NULL until that SQL runs / the row is rewritten.
  image_url: string | null;
  deleted_at: string | null;
  pinned_notice_id: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface MembershipRow {
  id: string;
  community_id: string;
  user_id: string;
  user_name: string | null;
  user_role: string | null;
  college_id: string | null;
  department_id: string | null;
  semester: number | null;
  shift: string | null;
  section: string | null;
  membership_role: string | null;
  status: string | null;
  is_muted: boolean | null;
  joined_at: string | null;
  updated_at: string | null;
}

export interface MessageRow {
  id: string;
  community_id: string;
  sender_id: string | null;
  sender_name: string | null;
  sender_role: string | null;
  sender_designation: string | null;
  is_moderator: boolean | null;
  content: string | null;
  attachments: unknown;
  is_pinned: boolean | null;
  pinned_by: string | null;
  pinned_at: string | null;
  is_deleted: boolean | null;
  reports_count: number | null;
  created_at: string | null;
}

export interface RoutineRow {
  id: string;
  day: string | null;
  period_number: number | null;
  start_time: string | null;
  end_time: string | null;
  subject_code: string | null;
  subject_name: string | null;
  teacher_name: string | null;
  room: string | null;
  type: string | null;
  shift: string | null;
  section: string | null;
  college_id: string | null;
  college: string | null;
  department_id: string | null;
  technology_id: string | null;
  department: string | null;
  regulation: string | null;
  semester: number | null;
  created_by: string | null;
  created_by_name: string | null;
  created_by_role: string | null;
  publication_status: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface CampusNoticeRow {
  id: string;
  title: string | null;
  description: string | null;
  publisher_id: string | null;
  publisher_name: string | null;
  publisher_role: string | null;
  publisher_designation: string | null;
  college_id: string | null;
  college: string | null;
  department_id: string | null;
  department: string | null;
  semester: number | null;
  shift: string | null;
  section: string | null;
  target_scope: string | null;
  priority: string | null;
  is_pinned: boolean | null;
  attachment_name: string | null;
  attachment_url: string | null;
  attachment_type: string | null;
  expiry_date: string | null;
  reports_count: number | null;
  published_at: string | null;
  updated_at: string | null;
}

// ---------------------------------------------------------------------------
// Row -> domain mappers (snake_case -> the app's camelCase types)
// ---------------------------------------------------------------------------

export function toStudent(row: StudentRow): EnrolledStudent {
  const parsedNotifications = parseNotificationPreferences(row.notification_preferences);
  return {
    id: row.id,
    name: row.name,
    email: row.email ?? undefined,
    classRoll: row.class_roll ?? '',
    boardRoll: row.board_roll ?? '',
    regNumber: row.reg_number ?? '',
    college: row.college ?? '',
    department: row.department ?? '',
    semester: row.semester ?? 1,
    shift: row.shift === 'Day' ? 'Day' : 'Morning',
    section: (['A1', 'A2', 'B1', 'B2'].includes(String(row.section)) ? row.section : 'A1') as EnrolledStudent['section'],
    phone: row.phone ?? '',
    accountType: row.account_type === 'class_captain' ? 'class_captain' : 'student',
    captainVerificationStatus: (row.captain_verification_status ?? 'NotApplied') as EnrolledStudent['captainVerificationStatus'],
    attendanceRate: row.attendance_rate === null ? '' : `${row.attendance_rate}%`,
    createdAt: row.created_at ?? undefined,
    isRegisteredAccount: row.is_registered_account ?? false,
    pinHash: row.pin_hash ?? undefined,
    pinSalt: row.pin_salt ?? undefined,
    // pin_hash_version is added by supabase-schema-phase4.sql. Until
    // that ALTER runs, select('*') does not return the column and this
    // is undefined (= legacy hash). verifyStudentPin() always uses the
    // v2 iteration count for students, so a missing value changes
    // nothing for students.
    pinHashVersion: row.pin_hash_version ?? undefined,
    // password_hash / password_salt / password_hash_version are added
    // by supabase-password-v1.0.52.sql. Until that ALTER runs they are
    // undefined (= no password set); the JSON store stays the record
    // of the password until then.
    passwordHash: row.password_hash ?? undefined,
    passwordSalt: row.password_salt ?? undefined,
    passwordHashVersion: row.password_hash_version ?? undefined,
    // enrolled_subjects is added by supabase-enrolled-subjects.sql.
    // Until that ALTER runs the column is absent and this is undefined,
    // which applyStudentSession treats as "no server value" and keeps
    // the saved local selection instead of wiping it.
    enrolledSubjects: parseEnrolledSubjects(row.enrolled_subjects),
    // identity_edit_count is added by
    // supabase-identity-edit-count-v1.0.49.sql. Until that ALTER runs
    // the column is absent and this is undefined (= 0 edits used);
    // the JSON store stays the record of the count until then.
    identityEditCount: row.identity_edit_count ?? undefined,
    // email_verified is added by supabase-email-verified-v1.0.50.sql.
    // Until that ALTER runs the column is absent and this is
    // undefined (= unverified); the JSON store stays the record of
    // verification until then.
    emailVerified: row.email_verified ?? undefined,
    // photo_url is added by the v1.0.72 ALTER (see StudentRow). Until
    // that ALTER runs the column is absent and this is null (= no
    // photo); the client shows initials instead.
    photoUrl: row.photo_url ?? null,
    // academic_session / regulation / notification_preferences are
    // added by supabase-audit-batch-v1.0.29.sql. EnrolledStudent (src)
    // carries no such fields, so they ride as an extension (same
    // pattern as the consent fields in server.ts) — spread, never a
    // type change in src/.
    ...(row.academic_session ? { session: row.academic_session } : {}),
    ...(row.regulation === '2016' || row.regulation === '2022'
      ? { regulation: row.regulation }
      : {}),
    ...(parsedNotifications ? { notifications: parsedNotifications } : {}),
    // consent_accepted / consent_version / consent_at are added by
    // supabase-consent-columns-phase5.sql (D7). EnrolledStudent (src)
    // carries no such fields, so they ride as an extension (same
    // pattern as the profile fields above) — spread, never a type
    // change in src/. Absent column -> undefined -> the JSON-store
    // consent stays the record of consent.
    ...(row.consent_accepted === null || row.consent_accepted === undefined
      ? {}
      : {
          consentAccepted: row.consent_accepted,
          ...(row.consent_version ? { consentVersion: row.consent_version } : {}),
          ...(row.consent_at ? { consentAt: row.consent_at } : {}),
        }),
  };
}

/** Parse the `notification_preferences` JSONB value into a validated NotificationPreferences object. */
function parseNotificationPreferences(value: unknown): NotificationPreferences | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const boolKeys = ['routineAlerts', 'assignmentAlerts', 'crAnnouncements', 'btebNotices', 'soundVibration'] as const;
  for (const k of boolKeys) {
    if (typeof v[k] !== 'boolean') return undefined;
  }
  if (typeof v.routineLeadMinutes !== 'number' || !Number.isFinite(v.routineLeadMinutes)) return undefined;
  return {
    routineAlerts: v.routineAlerts as boolean,
    routineLeadMinutes: v.routineLeadMinutes as number,
    assignmentAlerts: v.assignmentAlerts as boolean,
    crAnnouncements: v.crAnnouncements as boolean,
    btebNotices: v.btebNotices as boolean,
    soundVibration: v.soundVibration as boolean,
  };
}

/** Parse the `enrolled_subjects` JSONB value into validated { code, name } pairs. */
function parseEnrolledSubjects(value: unknown): { code: string; name: string }[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed = value
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    .map((item) => ({
      code: String(item.code || '').trim(),
      name: String(item.name || '').trim(),
    }))
    .filter((s) => /^\d{4,6}$/.test(s.code) && s.name.length > 0 && s.name.length <= 120);
  return parsed.slice(0, 15);
}

export function toTeacher(row: TeacherRow): TeacherAccount {
  return {
    id: row.id,
    name: row.name,
    email: row.email ?? '',
    phone: row.phone ?? '',
    college: row.college ?? '',
    department: row.department ?? '',
    designation: row.designation ?? '',
    teachingSubjects: Array.isArray(row.teaching_subjects) ? row.teaching_subjects : [],
    semestersTaught: Array.isArray(row.semesters_taught) ? row.semesters_taught : [],
    shift: row.shift === 'Day' ? 'Day' : row.shift === 'Both' ? 'Both' : 'Morning',
    sectionsTaught: Array.isArray(row.sections_taught) ? row.sections_taught : undefined,
    verificationStatus: (row.verification_status ?? 'Pending') as TeacherAccount['verificationStatus'],
    pinHash: row.pin_hash ?? '',
    pinSalt: row.pin_salt ?? '',
    // pin_hash_version is added by supabase-schema-phase4.sql. Until
    // that ALTER runs, select('*') does not return the column and this
    // is undefined, which verifyTeacherPin() treats as legacy
    // PBKDF2-1000 (v1) — correct for the migrated hashes.
    pinHashVersion: row.pin_hash_version ?? undefined,
    // password_hash / password_salt / password_hash_version are added
    // by supabase-password-v1.0.52.sql. Until that ALTER runs they are
    // undefined (= no password set); the JSON store stays the record
    // of the password until then.
    passwordHash: row.password_hash ?? undefined,
    passwordSalt: row.password_salt ?? undefined,
    passwordHashVersion: row.password_hash_version ?? undefined,
    failedPinAttempts: row.failed_pin_attempts ?? 0,
    lockoutUntil: row.lockout_until ? Date.parse(row.lockout_until) : null,
    createdAt: row.created_at ?? '',
    adminNotes: row.admin_notes ?? undefined,
    // is_guide_teacher / guide_teacher_cohort are added by
    // supabase-audit-batch-v1.0.29.sql; undefined until that ALTER runs.
    isGuideTeacher: row.is_guide_teacher ?? undefined,
    guideTeacherCohort: parseGuideTeacherCohort(row.guide_teacher_cohort),
    // consent_accepted / consent_version / consent_at are added by
    // supabase-consent-columns-phase5.sql (D7); undefined until that ALTER runs.
    consentAccepted: row.consent_accepted ?? undefined,
    consentVersion: row.consent_version ?? undefined,
    consentAt: row.consent_at ?? undefined,
  };
}

/** Parse the `guide_teacher_cohort` JSONB value ({ semester, shift }).
 * v1.0.41: the cohort is one semester + one shift — never one section.
 * Rows written before v1.0.41 still carry a `section` key; it is ignored
 * (the teacher covers both sections of the shift). */
function parseGuideTeacherCohort(
  value: unknown,
): TeacherAccount['guideTeacherCohort'] {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const semester = Number(v.semester);
  if (!Number.isInteger(semester) || semester < 1 || semester > 8) return undefined;
  if (v.shift !== 'Morning' && v.shift !== 'Day') return undefined;
  return { semester, shift: String(v.shift) };
}

export function toCaptain(row: CaptainRow): CaptainRecord {
  return {
    id: row.id,
    studentId: row.student_id ?? '',
    studentName: row.student_name ?? '',
    college: row.college ?? '',
    department: row.department ?? '',
    semester: (row.semester ?? 1) as CaptainRecord['semester'],
    shift: row.shift === 'Day' ? 'Day' : 'Morning',
    section: (row.section ?? 'A1') as CaptainRecord['section'],
    boardRoll: row.board_roll ?? undefined,
    regNumber: row.reg_number ?? undefined,
    phone: row.phone ?? undefined,
    session: row.session ?? undefined,
    status: row.status ?? 'Pending',
    appliedAt: row.applied_at ?? '',
    verificationFormUrl: row.verification_form_url ?? undefined,
    verificationFormName: row.verification_form_name ?? undefined,
    teacherEndorsement: (row.teacher_endorsement ?? undefined) as CaptainRecord['teacherEndorsement'],
    adminDecision: (row.admin_decision ?? undefined) as CaptainRecord['adminDecision'],
    rejectionReason: row.rejection_reason ?? undefined,
  };
}

export function toCommunity(row: CommunityRow): AcademicCommunity {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    college_id: row.college_id ?? '',
    college: row.college ?? '',
    department_id: row.department_id ?? '',
    department: row.department ?? '',
    semester: (row.semester ?? 1) as AcademicCommunity['semester'],
    regulation: row.regulation ?? '',
    shift: (row.shift ?? 'Morning') as AcademicCommunity['shift'],
    section: (row.section ?? 'All') as AcademicCommunity['section'],
    visibility: row.visibility === 'private' ? 'private' : 'public',
    created_by: row.created_by ?? '',
    created_by_name: row.created_by_name ?? '',
    created_by_role: (row.created_by_role ?? 'class_captain') as AcademicCommunity['created_by_role'],
    moderators: Array.isArray(row.moderators) ? row.moderators : [],
    member_count: row.member_count ?? 0,
    is_active: row.is_active ?? true,
    pinned_notice_id: row.pinned_notice_id ?? undefined,
    avatar_emoji: row.avatar_emoji ?? undefined,
    // image_url / deleted_at ride as extensions (same pattern as the
    // consent fields on toStudent): the shared AcademicCommunity type
    // carries them, and an absent column maps to undefined.
    ...(row.image_url ? { image_url: row.image_url } : {}),
    ...(row.deleted_at ? { deleted_at: row.deleted_at } : {}),
    created_at: row.created_at ?? '',
    updated_at: row.updated_at ?? '',
  };
}

/** AcademicCommunity -> CommunityRow (camelCase -> snake_case). */
export function toCommunityRow(community: AcademicCommunity): CommunityRow {
  return {
    id: community.id,
    name: community.name,
    description: community.description ?? null,
    college_id: community.college_id ?? null,
    college: community.college ?? null,
    department_id: community.department_id ?? null,
    department: community.department ?? null,
    semester: community.semester ?? null,
    regulation: community.regulation ?? null,
    shift: community.shift ?? null,
    section: community.section ?? null,
    visibility: community.visibility ?? 'public',
    created_by: community.created_by ?? null,
    created_by_name: community.created_by_name ?? null,
    created_by_role: community.created_by_role ?? null,
    moderators: community.moderators ?? [],
    member_count: community.member_count ?? 0,
    is_active: community.is_active ?? true,
    avatar_emoji: community.avatar_emoji ?? null,
    image_url: community.image_url ?? null,
    deleted_at: community.deleted_at ?? null,
    pinned_notice_id: community.pinned_notice_id ?? null,
    created_at: community.created_at ?? null,
    updated_at: community.updated_at ?? null,
  };
}

/** CommunityMembershipRecord -> MembershipRow (camelCase -> snake_case). */
export function toMembershipRow(membership: CommunityMembershipRecord): MembershipRow {
  return {
    id: membership.id,
    community_id: membership.community_id,
    user_id: membership.user_id,
    user_name: membership.user_name ?? null,
    user_role: membership.user_role ?? null,
    college_id: membership.college_id ?? null,
    department_id: membership.department_id ?? null,
    semester: membership.semester ?? null,
    shift: membership.shift ?? null,
    section: membership.section ?? null,
    membership_role: membership.membership_role ?? 'member',
    status: membership.status ?? 'active',
    is_muted: membership.is_muted ?? false,
    joined_at: membership.joined_at ?? null,
    updated_at: membership.updated_at ?? null,
  };
}

/** Upsert one membership (insert, or replace on id conflict) — the admin member-add path re-activates a previously banned membership under the same id. */
export async function upsertCommunityMembership(
  membership: CommunityMembershipRecord,
): Promise<CommunityMembershipRecord> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('community_memberships')
    .upsert(toMembershipRow(membership), { onConflict: 'id' })
    .select('*')
    .single();
  throwIfError(error, 'upsertCommunityMembership');
  return toMembership(data as MembershipRow);
}

/** Partial update of one community (admin edit / toggle-active / soft-delete / member-count). Only columns present in CommunityRow may be patched. */
export async function updateCommunityById(
  id: string,
  patch: Partial<Omit<CommunityRow, 'id' | 'created_at'>>,
): Promise<AcademicCommunity | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('communities')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select('*')
    .maybeSingle();
  throwIfError(error, 'updateCommunityById');
  return data ? toCommunity(data as CommunityRow) : null;
}

export function toMembership(row: MembershipRow): CommunityMembershipRecord {
  return {
    id: row.id,
    community_id: row.community_id,
    user_id: row.user_id,
    user_name: row.user_name ?? '',
    user_role: (row.user_role ?? 'student') as CommunityMembershipRecord['user_role'],
    college_id: row.college_id ?? '',
    department_id: row.department_id ?? '',
    semester: (row.semester ?? 1) as CommunityMembershipRecord['semester'],
    shift: (row.shift ?? undefined) as CommunityMembershipRecord['shift'],
    section: (row.section ?? undefined) as CommunityMembershipRecord['section'],
    membership_role: (row.membership_role ?? 'member') as CommunityMembershipRecord['membership_role'],
    status: (row.status ?? 'active') as CommunityMembershipRecord['status'],
    is_muted: row.is_muted ?? false,
    joined_at: row.joined_at ?? '',
    updated_at: row.updated_at ?? '',
  };
}

export function toMessage(row: MessageRow): CommunityMessageRecord {
  return {
    id: row.id,
    community_id: row.community_id,
    sender_id: row.sender_id ?? '',
    sender_name: row.sender_name ?? '',
    sender_role: (row.sender_role ?? 'student') as CommunityMessageRecord['sender_role'],
    sender_designation: row.sender_designation ?? undefined,
    is_moderator: row.is_moderator ?? false,
    content: row.content ?? '',
    attachments: (Array.isArray(row.attachments) ? row.attachments : []) as CommunityMessageRecord['attachments'],
    is_pinned: row.is_pinned ?? false,
    pinned_by: row.pinned_by ?? undefined,
    pinned_at: row.pinned_at ?? undefined,
    is_deleted: row.is_deleted ?? false,
    reports_count: row.reports_count ?? 0,
    created_at: row.created_at ?? '',
  };
}

/**
 * Routine row -> RoutinePeriod. Same scalar cleaning as
 * migrateAndValidateRoutineRecord() in server.ts (day / shift / section /
 * type fallbacks, regulation default '2022'), but NO re-resolution of
 * college/department and NO quarantine: the Postgres rows are verbatim
 * copies of already-migrated store records, and the route's own filter
 * (college_id / department_id / semester / publication_status) decides
 * visibility exactly as it does for the JSON store. A row with an invalid
 * semester maps to `semester: null`, which the route filter excludes.
 */
export function toRoutine(row: RoutineRow): RoutinePeriod {
  const day = (
    ['Saturday', 'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday'].includes(String(row.day))
      ? String(row.day)
      : 'Saturday'
  ) as RoutinePeriod['day'];
  const publicationStatus = (
    ['published', 'draft', 'needs_admin_review', 'archived'].includes(String(row.publication_status))
      ? String(row.publication_status)
      : 'published'
  ) as RoutinePeriod['publication_status'];
  return {
    id: row.id,
    day,
    periodNumber: Number(row.period_number) || 1,
    startTime: String(row.start_time || '08:00 AM'),
    endTime: String(row.end_time || '08:45 AM'),
    subjectCode: String(row.subject_code || '').trim(),
    subjectName: String(row.subject_name || '').trim(),
    teacherName: String(row.teacher_name || 'Department Instructor').trim(),
    room: String(row.room || 'TBA').trim(),
    type: row.type === 'Practical / Lab' ? 'Practical / Lab' : 'Theory',
    shift: row.shift === 'Day' ? 'Day' : 'Morning',
    section: (
      ['A1', 'A2', 'B1', 'B2'].includes(String(row.section)) ? String(row.section) : 'A1'
    ) as RoutinePeriod['section'],
    college_id: row.college_id ?? null,
    college: row.college ?? undefined,
    department_id: row.department_id ?? null,
    technology_id: row.technology_id ?? null,
    department: row.department ?? undefined,
    regulation: (
      row.regulation === '2016' || row.regulation === '2022' ? row.regulation : '2022'
    ) as RoutinePeriod['regulation'],
    semester: (
      row.semester !== null && Number.isInteger(row.semester) && row.semester >= 1 && row.semester <= 8
        ? row.semester
        : null
    ) as RoutinePeriod['semester'],
    created_by: row.created_by ?? undefined,
    created_by_name: row.created_by_name ?? undefined,
    created_by_role: (row.created_by_role ?? undefined) as RoutinePeriod['created_by_role'],
    publication_status: publicationStatus,
    created_at: row.created_at ?? undefined,
    updated_at: row.updated_at ?? undefined,
  };
}

/**
 * Campus-notice row -> CampusNoticeItem. Same scalar cleaning as the
 * seed records in `INITIAL_CAMPUS_NOTICES` (src/data/mockData.ts):
 * enum fields fall back to their safe defaults, an invalid semester
 * maps to `null` (college-wide notice). Two date normalisations keep
 * the route's comparisons identical to the JSON path:
 * - `expiry_date` is `timestamptz` in Postgres but a date-only
 *   'YYYY-MM-DD' string in the store, and the route compares it with
 *   `< todayIso` as a string — so it is reduced to its date part.
 * - `published_at` / `updated_at` are normalised to `.000Z` ISO
 *   strings, the store's format (the route sorts on them via
 *   `new Date(...).getTime()`, so either format would sort the same,
 *   but the response shape stays identical).
 * NO re-resolution of college/department and NO cohort filtering here:
 * the Postgres rows are verbatim copies of already-migrated store
 * records, and the route's own filter (college/department ids,
 * semester/shift/section, targetScope, search, expiry) decides
 * visibility exactly as it does for the JSON store.
 */
export function toCampusNotice(row: CampusNoticeRow): CampusNoticeItem {
  const toIso = (value: string | null | undefined): string | undefined => {
    if (!value) return undefined;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
  };
  const publisherRole = (
    ['teacher', 'class_captain', 'system_admin'].includes(String(row.publisher_role))
      ? String(row.publisher_role)
      : 'teacher'
  ) as CampusNoticeItem['publisherRole'];
  const targetScope = (
    ['college', 'department', 'cohort'].includes(String(row.target_scope))
      ? String(row.target_scope)
      : 'college'
  ) as CampusNoticeItem['targetScope'];
  return {
    id: row.id,
    title: String(row.title ?? '').trim(),
    description: String(row.description ?? '').trim(),
    publisherId: String(row.publisher_id ?? ''),
    publisherName: String(row.publisher_name ?? '').trim(),
    publisherRole,
    publisherDesignation: row.publisher_designation ?? undefined,
    college_id: String(row.college_id ?? ''),
    college: String(row.college ?? ''),
    department_id: String(row.department_id ?? ''),
    department: String(row.department ?? ''),
    semester: (
      row.semester !== null && Number.isInteger(row.semester) && row.semester >= 1 && row.semester <= 8
        ? row.semester
        : null
    ) as CampusNoticeItem['semester'],
    shift: (
      ['Morning', 'Day', 'Both'].includes(String(row.shift)) ? String(row.shift) : null
    ) as CampusNoticeItem['shift'],
    section: (
      ['A1', 'A2', 'B1', 'B2', 'All'].includes(String(row.section)) ? String(row.section) : null
    ) as CampusNoticeItem['section'],
    targetScope,
    priority: (row.priority === 'Important' ? 'Important' : 'Normal') as CampusNoticeItem['priority'],
    isPinned: row.is_pinned ?? false,
    attachmentUrl: row.attachment_url ?? undefined,
    attachmentName: row.attachment_name ?? undefined,
    attachmentType: (
      ['PDF', 'IMAGE', 'DOCX'].includes(String(row.attachment_type)) ? String(row.attachment_type) : undefined
    ) as CampusNoticeItem['attachmentType'],
    expiryDate: row.expiry_date ? String(row.expiry_date).slice(0, 10) : undefined,
    publishedAt: toIso(row.published_at) ?? '',
    updatedAt: toIso(row.updated_at),
    reportsCount: row.reports_count ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Shared filter types
// ---------------------------------------------------------------------------

export interface CohortFilter {
  college?: string;
  department?: string;
  // D4: canonical ids (from normalizeCollege()/normalizeTechnology()).
  // When supplied, the SQL narrows null-inclusively on college_id /
  // department_id (legacy NULL-id rows are kept); the caller's
  // in-memory canonical-id filter stays the authority.
  collegeId?: string;
  departmentId?: string;
  semester?: number;
  shift?: string;
  section?: string;
}

// ---------------------------------------------------------------------------
// Students — replaces `academicStore.students.find/filter` + `getCohortRoster()`
// ---------------------------------------------------------------------------

/** Raw row (includes pin_hash/pin_salt and lockout columns) — for login/PIN code only. */
export async function getStudentRowByBoardRoll(boardRoll: string): Promise<StudentRow | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('students')
    .select('*')
    .eq('board_roll', boardRoll.trim())
    .maybeSingle();
  throwIfError(error, 'getStudentRowByBoardRoll');
  return (data as StudentRow | null) ?? null;
}

/** Mapped student by board roll. `registeredOnly` mirrors the login lookup (`isRegisteredAccount === true`). */
export async function getStudentByBoardRoll(
  boardRoll: string,
  options?: { registeredOnly?: boolean },
): Promise<EnrolledStudent | null> {
  const client = getSupabaseClient();
  let query = client.from('students').select('*').eq('board_roll', boardRoll.trim());
  if (options?.registeredOnly) query = query.eq('is_registered_account', true);
  const { data, error } = await query.maybeSingle();
  throwIfError(error, 'getStudentByBoardRoll');
  return data ? toStudent(data as StudentRow) : null;
}

export async function getStudentById(id: string): Promise<EnrolledStudent | null> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('students').select('*').eq('id', id).maybeSingle();
  throwIfError(error, 'getStudentById');
  return data ? toStudent(data as StudentRow) : null;
}

export async function getStudentRowById(id: string): Promise<StudentRow | null> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('students').select('*').eq('id', id).maybeSingle();
  throwIfError(error, 'getStudentRowById');
  return (data as StudentRow | null) ?? null;
}

export async function getStudentByRegNumber(regNumber: string): Promise<EnrolledStudent | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('students')
    .select('*')
    .eq('reg_number', regNumber.trim())
    .maybeSingle();
  throwIfError(error, 'getStudentByRegNumber');
  return data ? toStudent(data as StudentRow) : null;
}

/**
 * Cohort roster — replaces `getCohortRoster()` in server.ts.
 * Pass the EXACT stored college/department display names (resolve them
 * first with normalizeCollege()/normalizeTechnology()). NOTE: the stored
 * names do not always equal the canonical ones (e.g. stored
 * "Dhaka Polytechnic Institute (DPI), Tejgaon" vs canonical
 * "Dhaka Polytechnic Institute"), so callers that need canonical-id
 * matching must filter the returned rows in memory with
 * filterStudentsByCohort() instead of passing college/department here —
 * see GET /api/roster. Sorted by class roll numeric, then board roll, like
 * the JSON version (class_roll is text in Postgres, so the numeric sort
 * happens in memory, not in SQL).
 */
export async function listStudentsByCohort(filter: CohortFilter): Promise<EnrolledStudent[]> {
  const client = getSupabaseClient();
  let query = client.from('students').select('*');
  if (filter.college) query = query.eq('college', filter.college);
  if (filter.department) query = query.eq('department', filter.department);
  // D4: canonical-id narrowing is null-inclusive (see
  // narrowByCanonicalId) — legacy rows with NULL ids are kept, and the
  // caller's filterStudentsByCohort() still decides membership.
  narrowByCanonicalId(query, 'college_id', filter.collegeId);
  narrowByCanonicalId(query, 'department_id', filter.departmentId);
  if (filter.semester !== undefined) query = query.eq('semester', filter.semester);
  if (filter.shift) query = query.eq('shift', filter.shift);
  if (filter.section) query = query.eq('section', filter.section);
  const { data, error } = await query;
  throwIfError(error, 'listStudentsByCohort');
  // class_roll is text in Postgres, so a SQL ORDER BY would sort it
  // lexicographically ("10" before "2"). Sort numerically in memory,
  // exactly like getCohortRoster() does in server.ts.
  return ((data ?? []) as StudentRow[])
    .map(toStudent)
    .sort((a, b) => {
      const crA = parseInt(a.classRoll, 10) || 999;
      const crB = parseInt(b.classRoll, 10) || 999;
      if (crA !== crB) return crA - crB;
      return a.boardRoll.localeCompare(b.boardRoll);
    });
}

/**
 * Partial update of one student (PIN setup, lockout persistence, profile
 * changes). Sets `updated_at`. Returns the mapped student, or null if the id
 * does not exist. Only columns present in `StudentRow` may be patched.
 * If the patch includes `pin_hash_version` and Postgres does not have
 * that column yet (supabase-schema-phase4.sql not run), the update is
 * retried once without it instead of failing — the PIN still lands.
 */
export async function updateStudentById(
  id: string,
  patch: Partial<Omit<StudentRow, 'id' | 'created_at'>>,
): Promise<EnrolledStudent | null> {
  const client = getSupabaseClient();
  // D4: derive canonical cohort ids from any college/department in the patch.
  patch = withCanonicalCohortIds(patch);
  const runUpdate = (p: Partial<Omit<StudentRow, 'id' | 'created_at'>>) =>
    client
      .from('students')
      .update({ ...p, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select('*')
      .maybeSingle();
  let { data, error } = await runUpdate(patch);
  // Retries chain: each retry drops columns from the patch the previous
  // attempt actually sent, so a DB missing several new columns still
  // applies the rest of the patch instead of failing outright.
  let currentPatch = patch;
  if (error && 'pin_hash_version' in currentPatch && isMissingColumnError(error, 'pin_hash_version')) {
    const { pin_hash_version: _dropped, ...patchWithoutVersion } = currentPatch;
    currentPatch = patchWithoutVersion;
    ({ data, error } = await runUpdate(currentPatch));
  }
  if (error && 'enrolled_subjects' in currentPatch && isMissingColumnError(error, 'enrolled_subjects')) {
    // The supabase-enrolled-subjects.sql ALTER has not been run yet:
    // retry without the column so the rest of the patch still applies,
    // and the caller (persistStudentProfileToSupabase) warns that
    // subjects are JSON-store only until the ALTER runs.
    const { enrolled_subjects: _droppedSubjects, ...patchWithoutSubjects } = currentPatch;
    currentPatch = patchWithoutSubjects;
    ({ data, error } = await runUpdate(currentPatch));
  }
  if (
    error &&
    ('academic_session' in currentPatch || 'regulation' in currentPatch || 'notification_preferences' in currentPatch) &&
    (isMissingColumnError(error, 'academic_session') ||
      isMissingColumnError(error, 'regulation') ||
      isMissingColumnError(error, 'notification_preferences'))
  ) {
    // The supabase-audit-batch-v1.0.29.sql ALTERs have not been run
    // yet: retry without the new profile columns so the rest of the
    // patch still applies, and the caller warns that the profile
    // fields are JSON-store only until the ALTERs run.
    const {
      academic_session: _droppedSession,
      regulation: _droppedRegulation,
      notification_preferences: _droppedNotifications,
      ...patchWithoutProfile
    } = currentPatch;
    currentPatch = patchWithoutProfile;
    ({ data, error } = await runUpdate(currentPatch));
  }
  if (
    error &&
    ('consent_accepted' in currentPatch ||
      'consent_version' in currentPatch ||
      'consent_at' in currentPatch ||
      'college_id' in currentPatch ||
      'department_id' in currentPatch) &&
    (isMissingColumnError(error, 'consent_accepted') ||
      isMissingColumnError(error, 'consent_version') ||
      isMissingColumnError(error, 'consent_at') ||
      isMissingColumnError(error, 'college_id') ||
      isMissingColumnError(error, 'department_id'))
  ) {
    // The supabase-consent-columns-phase5.sql ALTERs / the
    // supabase-rls-enable-v1.0.30.sql cohort-id columns have not been
    // run yet: retry without them so the rest of the patch still
    // applies. Consent then stays JSON-store only until the phase-5
    // SQL runs (D7); cohort ids are re-derived on the next write.
    const {
      consent_accepted: _droppedConsent,
      consent_version: _droppedConsentVersion,
      consent_at: _droppedConsentAt,
      college_id: _droppedCollegeId,
      department_id: _droppedDepartmentId,
      ...patchWithoutConsent
    } = currentPatch;
    currentPatch = patchWithoutConsent;
    ({ data, error } = await runUpdate(currentPatch));
  }
  if (error && 'identity_edit_count' in currentPatch && isMissingColumnError(error, 'identity_edit_count')) {
    // The supabase-identity-edit-count-v1.0.49.sql ALTER has not been
    // run yet: retry without the column so the rest of the patch still
    // applies; the edit count then stays JSON-store only until the
    // ALTER runs (the lock still works from the JSON store).
    const { identity_edit_count: _droppedEditCount, ...patchWithoutEditCount } = currentPatch;
    currentPatch = patchWithoutEditCount;
    ({ data, error } = await runUpdate(currentPatch));
  }
  if (error && 'email_verified' in currentPatch && isMissingColumnError(error, 'email_verified')) {
    // The supabase-email-verified-v1.0.50.sql ALTER has not been run
    // yet: retry without the column so the rest of the patch still
    // applies; verification then stays JSON-store only until the ALTER
    // runs (signup still works from the JSON store).
    const { email_verified: _droppedEmailVerified, ...patchWithoutEmailVerified } = currentPatch;
    currentPatch = patchWithoutEmailVerified;
    ({ data, error } = await runUpdate(currentPatch));
  }
  if (
    error &&
    ('password_hash' in currentPatch ||
      'password_salt' in currentPatch ||
      'password_hash_version' in currentPatch) &&
    (isMissingColumnError(error, 'password_hash') ||
      isMissingColumnError(error, 'password_salt') ||
      isMissingColumnError(error, 'password_hash_version'))
  ) {
    // The supabase-password-v1.0.52.sql ALTERs have not been run yet:
    // retry without the password columns so the rest of the patch still
    // applies; the password then stays JSON-store only until the ALTERs
    // run (login still works from the JSON store).
    const {
      password_hash: _droppedPasswordHash,
      password_salt: _droppedPasswordSalt,
      password_hash_version: _droppedPasswordVersion,
      ...patchWithoutPassword
    } = currentPatch;
    currentPatch = patchWithoutPassword;
    ({ data, error } = await runUpdate(currentPatch));
  }
  throwIfError(error, 'updateStudentById');
  return data ? toStudent(data as StudentRow) : null;
}

/**
 * v1.0.72 — write ONLY the students.photo_url column (plus
 * updated_at). Unlike updateStudentById(), this does NOT retry
 * without the column on PGRST204: a missing photo_url column is a
 * setup error the caller must surface (503 + the ALTER), never a
 * silent no-op — otherwise the upload would "succeed" while the
 * photo URL was never stored.
 */
export async function updateStudentPhotoUrl(id: string, photoUrl: string | null): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client
    .from('students')
    .update({ photo_url: photoUrl, updated_at: new Date().toISOString() })
    .eq('id', id);
  throwIfError(error, 'updateStudentPhotoUrl');
}

/**
 * Insert helper for write route 3 (student register). Inserts one row
 * into `students` and returns the mapped student. Throws on any query
 * error (callers catch and fall back to JSON-only), following the same
 * contract as `updateCaptainRecordById` / `insertCommunity`.
 *
 * Column notes: `email` was added by supabase-migration-phase2.sql.
 * `pin_hash_version` is added by supabase-schema-phase4.sql — until
 * that ALTER runs, the insert is retried once without it on a
 * PGRST204 error, so the registration still lands in Postgres (the
 * column just stays unset). `attendance_rate` is numeric in Postgres
 * and a "98%" string in the app; an empty rate inserts as NULL.
 * `board_roll` is unique in Postgres: re-registering a roll that
 * already has a Postgres row fails here and the caller keeps the
 * JSON-store write (the register route's own duplicate check runs on
 * the JSON store first, so this only fires on a JSON/Postgres skew).
 */
export async function insertStudent(student: EnrolledStudent): Promise<EnrolledStudent> {
  const client = getSupabaseClient();
  const rate = parseFloat(String(student.attendanceRate || '').replace('%', ''));
  const row: StudentRow = {
    id: student.id,
    name: student.name,
    class_roll: student.classRoll || null,
    board_roll: student.boardRoll || null,
    reg_number: student.regNumber || null,
    college: student.college || null,
    department: student.department || null,
    // D4: canonical ids for the stored display names above.
    ...canonicalCohortIds(student.college, student.department),
    semester: student.semester ?? null,
    shift: student.shift ?? null,
    section: student.section ?? null,
    phone: student.phone || null,
    email: student.email?.trim() ? student.email.trim() : null,
    account_type: student.accountType ?? 'student',
    captain_verification_status: student.captainVerificationStatus ?? 'NotApplied',
    attendance_rate: Number.isFinite(rate) ? rate : null,
    pin_hash: student.pinHash ?? null,
    pin_salt: student.pinSalt ?? null,
    pin_hash_version: student.pinHashVersion ?? null,
    // v1.0.52 account password: new registrations always carry one
    // (the register handler requires it). Added by
    // supabase-password-v1.0.52.sql; the retry below drops the columns
    // when that ALTER has not been run yet.
    password_hash: student.passwordHash ?? null,
    password_salt: student.passwordSalt ?? null,
    password_hash_version: student.passwordHashVersion ?? null,
    // D7: consent rides on the account record (extension fields, same
    // pattern as the profile fields in toStudent()). Absent when the
    // caller did not record consent.
    consent_accepted:
      (student as EnrolledStudent & { consentAccepted?: boolean }).consentAccepted ?? null,
    consent_version:
      (student as EnrolledStudent & { consentVersion?: string }).consentVersion ?? null,
    consent_at: (student as EnrolledStudent & { consentAt?: string }).consentAt ?? null,
    // New registrations carry no subjects (they are chosen later in
    // Profile → Edit Profile); null until PATCH /api/me/profile writes.
    enrolled_subjects: student.enrolledSubjects?.length ? student.enrolledSubjects : null,
    // Profile-extension fields ride on the record (same pattern as
    // consent above). New registrations carry none, but the backfill
    // re-inserts existing accounts — hardcoding null here would wipe a
    // saved session/regulation from Postgres on every backfill
    // (profile-reset bug, v1.0.33).
    academic_session:
      (student as EnrolledStudent & { session?: string }).session ?? null,
    regulation:
      (student as EnrolledStudent & { regulation?: '2016' | '2022' }).regulation ?? null,
    notification_preferences:
      (student as EnrolledStudent & { notifications?: Record<string, unknown> }).notifications ??
      null,
    failed_pin_attempts: 0,
    lockout_until: null,
    is_registered_account: student.isRegisteredAccount ?? false,
    // v1.0.49 identity-edit budget: new registrations start at 0.
    // Added by supabase-identity-edit-count-v1.0.49.sql; the retry
    // below drops it when that ALTER has not been run yet.
    identity_edit_count: student.identityEditCount ?? 0,
    // v1.0.50 email verification: new registrations are always
    // verified (the register handler requires it). Added by
    // supabase-email-verified-v1.0.50.sql; the retry below drops it
    // when that ALTER has not been run yet.
    email_verified: student.emailVerified ?? false,
    // v1.0.72 profile photo: new registrations carry no photo (it is
    // chosen later from the home hero). Null until POST
    // /api/profile/photo writes one.
    photo_url: student.photoUrl ?? null,
    auth_user_id: null,
    created_at: student.createdAt ?? new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  // Retries chain: each retry drops columns from the row the previous
  // attempt actually sent, so a DB missing several new columns still
  // lands the registration (consent / cohort ids just stay unset).
  let insertRow: Partial<StudentRow> = row;
  let { data, error } = await client.from('students').insert(insertRow).select('*').single();
  if (error && isMissingColumnError(error, 'pin_hash_version')) {
    const { pin_hash_version: _dropped, ...rowWithoutVersion } = insertRow;
    insertRow = rowWithoutVersion;
    ({ data, error } = await client.from('students').insert(insertRow).select('*').single());
  }
  if (
    error &&
    (isMissingColumnError(error, 'password_hash') ||
      isMissingColumnError(error, 'password_salt') ||
      isMissingColumnError(error, 'password_hash_version'))
  ) {
    const {
      password_hash: _droppedPasswordHash,
      password_salt: _droppedPasswordSalt,
      password_hash_version: _droppedPasswordVersion,
      ...rowWithoutPassword
    } = insertRow;
    insertRow = rowWithoutPassword;
    ({ data, error } = await client.from('students').insert(insertRow).select('*').single());
  }
  if (
    error &&
    (isMissingColumnError(error, 'consent_accepted') ||
      isMissingColumnError(error, 'consent_version') ||
      isMissingColumnError(error, 'consent_at') ||
      isMissingColumnError(error, 'college_id') ||
      isMissingColumnError(error, 'department_id'))
  ) {
    // Phase-5 consent columns / v1.0.30 cohort-id columns not run yet:
    // retry without them so the registration still lands in Postgres;
    // consent then stays JSON-store only until the phase-5 SQL runs (D7).
    const {
      consent_accepted: _droppedConsent,
      consent_version: _droppedConsentVersion,
      consent_at: _droppedConsentAt,
      college_id: _droppedCollegeId,
      department_id: _droppedDepartmentId,
      ...rowWithoutConsent
    } = insertRow;
    insertRow = rowWithoutConsent;
    ({ data, error } = await client.from('students').insert(insertRow).select('*').single());
  }
  if (
    error &&
    (isMissingColumnError(error, 'academic_session') ||
      isMissingColumnError(error, 'regulation') ||
      isMissingColumnError(error, 'notification_preferences') ||
      isMissingColumnError(error, 'enrolled_subjects'))
  ) {
    // Audit-batch / enrolled-subjects ALTERs not run yet: retry without
    // the profile-extension columns so the insert still lands; the
    // values then stay JSON-store only until the SQL runs (v1.0.33).
    const {
      academic_session: _droppedSession,
      regulation: _droppedRegulation,
      notification_preferences: _droppedNotifications,
      enrolled_subjects: _droppedSubjects,
      ...rowWithoutProfile
    } = insertRow;
    insertRow = rowWithoutProfile;
    ({ data, error } = await client.from('students').insert(insertRow).select('*').single());
  }
  if (error && isMissingColumnError(error, 'identity_edit_count')) {
    // The supabase-identity-edit-count-v1.0.49.sql ALTER has not been
    // run yet: retry without the column so the registration still
    // lands; the count then starts JSON-store only (0) until the SQL
    // runs.
    const { identity_edit_count: _droppedEditCount, ...rowWithoutEditCount } = insertRow;
    insertRow = rowWithoutEditCount;
    ({ data, error } = await client.from('students').insert(insertRow).select('*').single());
  }
  if (error && isMissingColumnError(error, 'email_verified')) {
    // The supabase-email-verified-v1.0.50.sql ALTER has not been run
    // yet: retry without the column so the registration still lands;
    // verification then stays JSON-store only until the SQL runs.
    const { email_verified: _droppedEmailVerified, ...rowWithoutEmailVerified } = insertRow;
    insertRow = rowWithoutEmailVerified;
    ({ data, error } = await client.from('students').insert(insertRow).select('*').single());
  }
  if (error && isMissingColumnError(error, 'photo_url')) {
    // The v1.0.72 photo_url ALTER has not been run yet: retry without
    // the column so the registration still lands; the photo is chosen
    // later from the home hero once the SQL runs.
    const { photo_url: _droppedPhotoUrl, ...rowWithoutPhotoUrl } = insertRow;
    insertRow = rowWithoutPhotoUrl;
    ({ data, error } = await client.from('students').insert(insertRow).select('*').single());
  }
  throwIfError(error, 'insertStudent');
  return toStudent(data as StudentRow);
}

/**
 * Delete helper for account data-deletion (compliance audit §7).
 * Hard-deletes the student's row from `students`. Returns true when a
 * Postgres row was deleted, false when Postgres had no row for the id.
 * Throws on any query error — callers catch and continue with the JSON
 * erasure, so a Postgres outage never blocks an approved deletion.
 */
export async function deleteStudentById(id: string): Promise<boolean> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('students').delete().eq('id', id).select('id');
  throwIfError(error, 'deleteStudentById');
  return (data?.length ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Teachers — replaces `serverTeachers` / `legacyUnregisteredTeachers` Maps.
// NOTE: those Maps are the live source of truth in server.ts today; a route
// migrated to these helpers must stop reading the Maps for that lookup, or
// the two sources will disagree. There is no sync between them yet.
// ---------------------------------------------------------------------------

export async function getTeacherRowByEmail(email: string): Promise<TeacherRow | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('teacher_accounts')
    .select('*')
    .eq('email', email.trim())
    .maybeSingle();
  throwIfError(error, 'getTeacherRowByEmail');
  return (data as TeacherRow | null) ?? null;
}

export async function getTeacherByEmail(email: string): Promise<TeacherAccount | null> {
  const row = await getTeacherRowByEmail(email);
  return row ? toTeacher(row) : null;
}

export async function getTeacherRowByPhone(phone: string): Promise<TeacherRow | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('teacher_accounts')
    .select('*')
    .eq('phone', phone.trim())
    .maybeSingle();
  throwIfError(error, 'getTeacherRowByPhone');
  return (data as TeacherRow | null) ?? null;
}

export async function getTeacherByPhone(phone: string): Promise<TeacherAccount | null> {
  const row = await getTeacherRowByPhone(phone);
  return row ? toTeacher(row) : null;
}

export async function getTeacherById(id: string): Promise<TeacherAccount | null> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('teacher_accounts').select('*').eq('id', id).maybeSingle();
  throwIfError(error, 'getTeacherById');
  return data ? toTeacher(data as TeacherRow) : null;
}

export async function updateTeacherById(
  id: string,
  patch: Partial<Omit<TeacherRow, 'id' | 'created_at'>>,
): Promise<TeacherAccount | null> {
  const client = getSupabaseClient();
  // D4: derive canonical cohort ids from any college/department in the patch.
  patch = withCanonicalCohortIds(patch);
  const runUpdate = (p: Partial<Omit<TeacherRow, 'id' | 'created_at'>>) =>
    client
      .from('teacher_accounts')
      .update({ ...p, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select('*')
      .maybeSingle();
  let { data, error } = await runUpdate(patch);
  // Retries chain from the patch the previous attempt actually sent (see updateStudentById).
  let currentPatch = patch;
  // Same pin_hash_version grace as updateStudentById (see above): the
  // column is added by supabase-schema-phase4.sql; retry without it.
  if (error && 'pin_hash_version' in currentPatch && isMissingColumnError(error, 'pin_hash_version')) {
    const { pin_hash_version: _dropped, ...patchWithoutVersion } = currentPatch;
    currentPatch = patchWithoutVersion;
    ({ data, error } = await runUpdate(currentPatch));
  }
  if (
    error &&
    ('password_hash' in currentPatch ||
      'password_salt' in currentPatch ||
      'password_hash_version' in currentPatch) &&
    (isMissingColumnError(error, 'password_hash') ||
      isMissingColumnError(error, 'password_salt') ||
      isMissingColumnError(error, 'password_hash_version'))
  ) {
    // The supabase-password-v1.0.52.sql ALTERs have not been run yet:
    // retry without the password columns so the rest of the patch still
    // applies; the password then stays JSON-store only until the ALTERs
    // run (login still works from the JSON store).
    const {
      password_hash: _droppedPasswordHash,
      password_salt: _droppedPasswordSalt,
      password_hash_version: _droppedPasswordVersion,
      ...patchWithoutPassword
    } = currentPatch;
    currentPatch = patchWithoutPassword;
    ({ data, error } = await runUpdate(currentPatch));
  }
  if (
    error &&
    ('is_guide_teacher' in currentPatch || 'guide_teacher_cohort' in currentPatch) &&
    (isMissingColumnError(error, 'is_guide_teacher') ||
      isMissingColumnError(error, 'guide_teacher_cohort'))
  ) {
    // The supabase-audit-batch-v1.0.29.sql ALTERs have not been run
    // yet: retry without the guide-teacher columns so the rest of the
    // patch still applies.
    const {
      is_guide_teacher: _droppedGuide,
      guide_teacher_cohort: _droppedCohort,
      ...patchWithoutGuide
    } = currentPatch;
    currentPatch = patchWithoutGuide;
    ({ data, error } = await runUpdate(currentPatch));
  }
  if (
    error &&
    ('consent_accepted' in currentPatch ||
      'consent_version' in currentPatch ||
      'consent_at' in currentPatch ||
      'college_id' in currentPatch ||
      'department_id' in currentPatch) &&
    (isMissingColumnError(error, 'consent_accepted') ||
      isMissingColumnError(error, 'consent_version') ||
      isMissingColumnError(error, 'consent_at') ||
      isMissingColumnError(error, 'college_id') ||
      isMissingColumnError(error, 'department_id'))
  ) {
    // Phase-5 consent columns / v1.0.30 cohort-id columns not run yet:
    // retry without them so the rest of the patch still applies (D7).
    const {
      consent_accepted: _droppedConsent,
      consent_version: _droppedConsentVersion,
      consent_at: _droppedConsentAt,
      college_id: _droppedCollegeId,
      department_id: _droppedDepartmentId,
      ...patchWithoutConsent
    } = currentPatch;
    currentPatch = patchWithoutConsent;
    ({ data, error } = await runUpdate(currentPatch));
  }
  throwIfError(error, 'updateTeacherById');
  return data ? toTeacher(data as TeacherRow) : null;
}

/**
 * D7 — insert helper for POST /api/teachers/register. Teacher
 * registration was JSON-only until now (no insert helper existed), so
 * teacher consent had no Postgres path at all. Same contract as
 * insertStudent: throws on any query error, callers catch and fall
 * back to JSON-only. Includes consent + canonical cohort ids, with the
 * same retry-without-columns grace when the phase-5 / v1.0.30 ALTERs
 * have not been run yet. `email` is unique in Postgres: a duplicate
 * fails here and the caller keeps the JSON-store write.
 */
export interface InsertTeacherInput {
  id: string;
  name: string;
  email?: string | null;
  phone?: string | null;
  college?: string | null;
  department?: string | null;
  designation?: string | null;
  teachingSubjects?: string[];
  semestersTaught?: number[];
  shift?: string;
  sectionsTaught?: string[];
  verificationStatus?: string;
  // v1.0.52: optional — a password-having teacher has no PIN hash any
  // more; new accounts never get one.
  pinHash?: string;
  pinSalt?: string;
  pinHashVersion?: number;
  // v1.0.52 account password (PBKDF2-SHA256 600k); undefined until
  // supabase-password-v1.0.52.sql runs.
  passwordHash?: string;
  passwordSalt?: string;
  passwordHashVersion?: number;
  consentAccepted?: boolean;
  consentVersion?: string;
  consentAt?: string;
  isGuideTeacher?: boolean;
  guideTeacherCohort?: { semester: number; shift: string };
  failedPinAttempts?: number;
  createdAt?: string;
  adminNotes?: string;
}
export async function insertTeacher(teacher: InsertTeacherInput): Promise<TeacherAccount> {
  const client = getSupabaseClient();
  const row: TeacherRow = {
    id: teacher.id,
    name: teacher.name,
    email: teacher.email?.trim() ? teacher.email.trim() : null,
    phone: teacher.phone?.trim() ? teacher.phone.trim() : null,
    college: teacher.college || null,
    department: teacher.department || null,
    ...canonicalCohortIds(teacher.college, teacher.department),
    designation: teacher.designation || null,
    teaching_subjects: teacher.teachingSubjects?.length ? teacher.teachingSubjects : [],
    semesters_taught: teacher.semestersTaught?.length ? teacher.semestersTaught : [],
    shift: teacher.shift ?? 'Morning',
    sections_taught: teacher.sectionsTaught ?? [],
    verification_status: teacher.verificationStatus ?? 'Pending',
    pin_salt: teacher.pinSalt ?? null,
    pin_hash: teacher.pinHash ?? null,
    pin_hash_version: teacher.pinHashVersion ?? null,
    // v1.0.52 account password: new teacher registrations always carry
    // one. Added by supabase-password-v1.0.52.sql; the retry below
    // drops the columns when that ALTER has not been run yet.
    password_hash: teacher.passwordHash ?? null,
    password_salt: teacher.passwordSalt ?? null,
    password_hash_version: teacher.passwordHashVersion ?? null,
    consent_accepted: teacher.consentAccepted ?? null,
    consent_version: teacher.consentVersion ?? null,
    consent_at: teacher.consentAt ?? null,
    is_guide_teacher: teacher.isGuideTeacher ?? null,
    guide_teacher_cohort: teacher.guideTeacherCohort ?? null,
    failed_pin_attempts: teacher.failedPinAttempts ?? 0,
    lockout_until: null,
    admin_notes: teacher.adminNotes ?? null,
    auth_user_id: null,
    created_at: teacher.createdAt ?? new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  let insertRow: Partial<TeacherRow> = row;
  let { data, error } = await client.from('teacher_accounts').insert(insertRow).select('*').single();
  if (error && isMissingColumnError(error, 'pin_hash_version')) {
    const { pin_hash_version: _dropped, ...rest } = insertRow;
    insertRow = rest;
    ({ data, error } = await client.from('teacher_accounts').insert(insertRow).select('*').single());
  }
  if (
    error &&
    (isMissingColumnError(error, 'password_hash') ||
      isMissingColumnError(error, 'password_salt') ||
      isMissingColumnError(error, 'password_hash_version'))
  ) {
    const {
      password_hash: _droppedPasswordHash,
      password_salt: _droppedPasswordSalt,
      password_hash_version: _droppedPasswordVersion,
      ...rowWithoutPassword
    } = insertRow;
    insertRow = rowWithoutPassword;
    ({ data, error } = await client.from('teacher_accounts').insert(insertRow).select('*').single());
  }
  if (
    error &&
    (isMissingColumnError(error, 'consent_accepted') ||
      isMissingColumnError(error, 'consent_version') ||
      isMissingColumnError(error, 'consent_at') ||
      isMissingColumnError(error, 'college_id') ||
      isMissingColumnError(error, 'department_id') ||
      isMissingColumnError(error, 'is_guide_teacher') ||
      isMissingColumnError(error, 'guide_teacher_cohort'))
  ) {
    const {
      consent_accepted: _droppedConsent,
      consent_version: _droppedConsentVersion,
      consent_at: _droppedConsentAt,
      college_id: _droppedCollegeId,
      department_id: _droppedDepartmentId,
      is_guide_teacher: _droppedGuide,
      guide_teacher_cohort: _droppedCohort,
      ...rest
    } = insertRow;
    insertRow = rest;
    ({ data, error } = await client.from('teacher_accounts').insert(insertRow).select('*').single());
  }
  throwIfError(error, 'insertTeacher');
  return toTeacher(data as TeacherRow);
}

/**
 * Delete helper for account data-deletion (compliance audit §7).
 * Hard-deletes the teacher's row from `teacher_accounts`. Returns true
 * when a Postgres row was deleted, false when Postgres had no row for
 * the id. Throws on any query error — callers catch and continue with
 * the JSON erasure.
 */
export async function deleteTeacherById(id: string): Promise<boolean> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('teacher_accounts').delete().eq('id', id).select('id');
  throwIfError(error, 'deleteTeacherById');
  return (data?.length ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Auth cutover (Stage 1, v1.0.31) — founder + sub-admins + PIN lockout
// ---------------------------------------------------------------------------
// `public.system_admins` was deliberately unwired until now (the S1
// "Secrets-owned decision" comment in server.ts) and still holds its
// stale phase-2 seed row; `public.admin_accounts` and
// `public.admin_pin_lockout` are new tables from
// supabase-auth-cutover-v1.0.31.sql. The server reads these tables
// Postgres-first for credential decisions: when a lookup SUCCEEDS,
// an absent row means "no such account" (no JSON fallback); the JSON
// store is consulted only when Supabase is unconfigured or the query
// throws. All helpers throw on query error — callers decide fallback.
//
// `password_hash_version` is added by the same SQL file; until it runs,
// upsert/update retry once without the column (same PGRST204 grace as
// updateStudentById / updateTeacherById), so the credential still
// lands and verification treats a NULL version as legacy v1 — which
// is exactly what the repo-copy founder hash is.

export interface SystemAdminRow {
  id: string;
  name: string | null;
  email: string;
  password_hash: string | null;
  password_salt: string | null;
  // Added by supabase-auth-cutover-v1.0.31.sql; null until that ALTER runs.
  password_hash_version: number | null;
  role: string | null;
  failed_attempts: number | null;
  lockout_until: string | null;
  auth_user_id: string | null;
  created_at: string | null;
  last_login_at: string | null;
}

/** Founder shape as defined in server.ts (StoredSystemAdmin). */
export interface SystemAdminAccount {
  id: string;
  name: string;
  email: string;
  passwordHash: string;
  passwordSalt: string;
  passwordHashVersion?: number;
  role: 'system_admin';
  failedAttempts: number;
  lockoutUntil: number | null;
  createdAt: string;
  lastLoginAt?: string;
}

export function toSystemAdmin(row: SystemAdminRow): SystemAdminAccount {
  return {
    id: row.id,
    name: row.name ?? '',
    email: row.email,
    passwordHash: row.password_hash ?? '',
    passwordSalt: row.password_salt ?? '',
    // NULL version = legacy v1 (PBKDF2 10k). The repo-copy founder hash
    // is v1, so a missing column/version must NEVER be read as v2.
    passwordHashVersion: row.password_hash_version ?? undefined,
    role: 'system_admin',
    failedAttempts: row.failed_attempts ?? 0,
    lockoutUntil: row.lockout_until ? Date.parse(row.lockout_until) : null,
    createdAt: row.created_at ?? '',
    lastLoginAt: row.last_login_at ?? undefined,
  };
}

function toSystemAdminRow(admin: SystemAdminAccount): SystemAdminRow {
  return {
    id: admin.id,
    name: admin.name,
    email: admin.email,
    password_hash: admin.passwordHash,
    password_salt: admin.passwordSalt,
    // Explicit 1 for a legacy hash (never 2 unless the hash really is
    // v2 — see the version warning in supabase-auth-cutover-v1.0.31.sql).
    password_hash_version: admin.passwordHashVersion ?? 1,
    role: 'system_admin',
    failed_attempts: admin.failedAttempts ?? 0,
    lockout_until: admin.lockoutUntil ? new Date(admin.lockoutUntil).toISOString() : null,
    auth_user_id: null,
    created_at: admin.createdAt,
    last_login_at: admin.lastLoginAt ?? null,
  };
}

export async function getSystemAdminByEmail(email: string): Promise<SystemAdminAccount | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('system_admins')
    .select('*')
    .eq('email', email.trim().toLowerCase())
    .maybeSingle();
  throwIfError(error, 'getSystemAdminByEmail');
  return data ? toSystemAdmin(data as SystemAdminRow) : null;
}

export async function getSystemAdminById(id: string): Promise<SystemAdminAccount | null> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('system_admins').select('*').eq('id', id).maybeSingle();
  throwIfError(error, 'getSystemAdminById');
  return data ? toSystemAdmin(data as SystemAdminRow) : null;
}

export async function listSystemAdmins(): Promise<SystemAdminAccount[]> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('system_admins').select('*');
  throwIfError(error, 'listSystemAdmins');
  return ((data ?? []) as SystemAdminRow[]).map(toSystemAdmin);
}

/**
 * Insert-or-replace one founder row by id. This is the backfill write:
 * the phase-2 seed row carries the SAME id as the repo-copy founder, so
 * an upsert on `id` replaces the stale seed in place instead of
 * duplicating it. Throws on query error (callers catch / warn).
 */
export async function upsertSystemAdmin(admin: SystemAdminAccount): Promise<SystemAdminAccount> {
  const client = getSupabaseClient();
  let insertRow: Partial<SystemAdminRow> = toSystemAdminRow(admin);
  let { data, error } = await client
    .from('system_admins')
    .upsert(insertRow, { onConflict: 'id' })
    .select('*')
    .single();
  if (error && isMissingColumnError(error, 'password_hash_version')) {
    const { password_hash_version: _dropped, ...rest } = insertRow;
    insertRow = rest;
    ({ data, error } = await client
      .from('system_admins')
      .upsert(insertRow, { onConflict: 'id' })
      .select('*')
      .single());
  }
  throwIfError(error, 'upsertSystemAdmin');
  return toSystemAdmin(data as SystemAdminRow);
}

export async function updateSystemAdminById(
  id: string,
  patch: Partial<Omit<SystemAdminRow, 'id' | 'created_at'>>,
): Promise<SystemAdminAccount | null> {
  const client = getSupabaseClient();
  const runUpdate = (p: Partial<Omit<SystemAdminRow, 'id' | 'created_at'>>) =>
    client.from('system_admins').update(p).eq('id', id).select('*').maybeSingle();
  let { data, error } = await runUpdate(patch);
  let currentPatch = patch;
  if (error && 'password_hash_version' in currentPatch && isMissingColumnError(error, 'password_hash_version')) {
    const { password_hash_version: _dropped, ...patchWithoutVersion } = currentPatch;
    currentPatch = patchWithoutVersion;
    ({ data, error } = await runUpdate(currentPatch));
  }
  throwIfError(error, 'updateSystemAdminById');
  return data ? toSystemAdmin(data as SystemAdminRow) : null;
}

export async function deleteSystemAdminById(id: string): Promise<boolean> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('system_admins').delete().eq('id', id).select('id');
  throwIfError(error, 'deleteSystemAdminById');
  return (data?.length ?? 0) > 0;
}

// --- Sub-admins: public.admin_accounts (new table, Stage 1) ------------
// One row per sub-admin (adminAccounts in the JSON store). The founder
// never lives here — founder rows are in system_admins with
// role = 'system_admin'. `status` is 'active' | 'deactivated'.

export interface SubAdminRow {
  id: string;
  name: string | null;
  email: string;
  password_hash: string | null;
  password_salt: string | null;
  password_hash_version: number | null;
  role: string | null;
  status: string | null;
  failed_attempts: number | null;
  lockout_until: string | null;
  created_at: string | null;
  last_login_at: string | null;
}

/** Sub-admin shape as defined in server.ts (AdminAccount). */
export interface SubAdminAccount {
  id: string;
  name: string;
  email: string;
  role: string;
  status: 'active' | 'deactivated';
  passwordHash: string;
  passwordSalt: string;
  passwordHashVersion?: number;
  failedAttempts?: number;
  lockoutUntil?: number | null;
  createdAt: string;
  lastLoginAt?: string;
}

export function toSubAdmin(row: SubAdminRow): SubAdminAccount {
  return {
    id: row.id,
    name: row.name ?? '',
    email: row.email,
    role: row.role ?? '',
    status: row.status === 'deactivated' ? 'deactivated' : 'active',
    passwordHash: row.password_hash ?? '',
    passwordSalt: row.password_salt ?? '',
    passwordHashVersion: row.password_hash_version ?? undefined,
    failedAttempts: row.failed_attempts ?? 0,
    lockoutUntil: row.lockout_until ? Date.parse(row.lockout_until) : null,
    createdAt: row.created_at ?? '',
    lastLoginAt: row.last_login_at ?? undefined,
  };
}

function toSubAdminRow(account: SubAdminAccount): SubAdminRow {
  return {
    id: account.id,
    name: account.name,
    email: account.email,
    password_hash: account.passwordHash,
    password_salt: account.passwordSalt,
    password_hash_version: account.passwordHashVersion ?? 1,
    role: account.role,
    status: account.status ?? 'active',
    failed_attempts: account.failedAttempts ?? 0,
    lockout_until: account.lockoutUntil ? new Date(account.lockoutUntil).toISOString() : null,
    created_at: account.createdAt,
    last_login_at: account.lastLoginAt ?? null,
  };
}

export async function getSubAdminByEmail(email: string): Promise<SubAdminAccount | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('admin_accounts')
    .select('*')
    .eq('email', email.trim().toLowerCase())
    .maybeSingle();
  throwIfError(error, 'getSubAdminByEmail');
  return data ? toSubAdmin(data as SubAdminRow) : null;
}

export async function getSubAdminById(id: string): Promise<SubAdminAccount | null> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('admin_accounts').select('*').eq('id', id).maybeSingle();
  throwIfError(error, 'getSubAdminById');
  return data ? toSubAdmin(data as SubAdminRow) : null;
}

export async function listSubAdmins(): Promise<SubAdminAccount[]> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('admin_accounts').select('*');
  throwIfError(error, 'listSubAdmins');
  return ((data ?? []) as SubAdminRow[]).map(toSubAdmin);
}

/** Insert-or-replace one sub-admin row by id (backfill + dual-write). */
export async function upsertSubAdmin(account: SubAdminAccount): Promise<SubAdminAccount> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('admin_accounts')
    .upsert(toSubAdminRow(account), { onConflict: 'id' })
    .select('*')
    .single();
  throwIfError(error, 'upsertSubAdmin');
  return toSubAdmin(data as SubAdminRow);
}

export async function updateSubAdminById(
  id: string,
  patch: Partial<Omit<SubAdminRow, 'id' | 'created_at'>>,
): Promise<SubAdminAccount | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('admin_accounts')
    .update(patch)
    .eq('id', id)
    .select('*')
    .maybeSingle();
  throwIfError(error, 'updateSubAdminById');
  return data ? toSubAdmin(data as SubAdminRow) : null;
}

// --- Admin PIN-gate lockout: public.admin_pin_lockout (new table) ------
// Single global row, id = 'global'. Mirrors academicStore.adminPinLockout.

export interface AdminPinLockoutRow {
  id: string;
  failed_attempts: number | null;
  locked_until: string | null;
  updated_at?: string | null;
}

export async function getAdminPinLockoutRow(): Promise<AdminPinLockoutRow | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('admin_pin_lockout')
    .select('*')
    .eq('id', 'global')
    .maybeSingle();
  throwIfError(error, 'getAdminPinLockoutRow');
  return (data as AdminPinLockoutRow | null) ?? null;
}

export async function upsertAdminPinLockout(state: {
  failedAttempts: number;
  lockedUntil: number | null;
}): Promise<AdminPinLockoutRow> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('admin_pin_lockout')
    .upsert(
      {
        id: 'global',
        failed_attempts: state.failedAttempts,
        locked_until: state.lockedUntil ? new Date(state.lockedUntil).toISOString() : null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'id' },
    )
    .select('*')
    .single();
  throwIfError(error, 'upsertAdminPinLockout');
  return data as AdminPinLockoutRow;
}

// ---------------------------------------------------------------------------
// Captains — replaces `academicStore.captainRecords.find/filter`
// ---------------------------------------------------------------------------

export async function getCaptainRecordById(id: string): Promise<CaptainRecord | null> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('captain_records').select('*').eq('id', id).maybeSingle();
  throwIfError(error, 'getCaptainRecordById');
  return data ? toCaptain(data as CaptainRow) : null;
}

export interface CaptainCohortFilter extends CohortFilter {
  status?: string;
}

/** List captain records for one cohort (semester/shift/section), optionally filtered by status. */
export async function listCaptainRecordsByCohort(filter: CaptainCohortFilter): Promise<CaptainRecord[]> {
  const client = getSupabaseClient();
  let query = client.from('captain_records').select('*');
  if (filter.college) query = query.eq('college', filter.college);
  if (filter.department) query = query.eq('department', filter.department);
  // D4: null-inclusive canonical-id narrowing, as in listStudentsByCohort.
  narrowByCanonicalId(query, 'college_id', filter.collegeId);
  narrowByCanonicalId(query, 'department_id', filter.departmentId);
  if (filter.semester !== undefined) query = query.eq('semester', filter.semester);
  if (filter.shift) query = query.eq('shift', filter.shift);
  if (filter.section) query = query.eq('section', filter.section);
  if (filter.status) query = query.eq('status', filter.status);
  const { data, error } = await query.order('applied_at', { ascending: false });
  throwIfError(error, 'listCaptainRecordsByCohort');
  return ((data ?? []) as CaptainRow[]).map(toCaptain);
}

/**
 * List ALL captain records, newest first. Used by GET /api/captains —
 * the role filter runs in memory in server.ts (roster-style), because
 * stored college/department display names do not equal canonical
 * resolver names, so no SQL cohort filter is applied here.
 */
export async function listAllCaptainRecords(): Promise<CaptainRecord[]> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('captain_records').select('*').order('applied_at', { ascending: false });
  throwIfError(error, 'listAllCaptainRecords');
  return ((data ?? []) as CaptainRow[]).map(toCaptain);
}

/**
 * Approved captains for one exact group — the 2-per-section quota check (`getApprovedCaptainsForGroup()`).
 * WARNING: `filter.college` / `filter.department` must be the EXACT STORED
 * display names (e.g. "Dhaka Polytechnic Institute (DPI), Tejgaon"), NOT
 * canonical resolver names — the stored names do not equal the canonical
 * ones (see GET /api/roster). The quota check in server.ts takes canonical
 * ids, so it does NOT call this helper: it lists by status/semester/shift/
 * section via listCaptainRecordsByCohort() and filters by id in memory.
 */
export async function countApprovedCaptainsForGroup(filter: CohortFilter): Promise<number> {
  const client = getSupabaseClient();
  let query = client.from('captain_records').select('id', { count: 'exact', head: true }).eq('status', 'Approved');
  if (filter.college) query = query.eq('college', filter.college);
  if (filter.department) query = query.eq('department', filter.department);
  if (filter.semester !== undefined) query = query.eq('semester', filter.semester);
  if (filter.shift) query = query.eq('shift', filter.shift);
  if (filter.section) query = query.eq('section', filter.section);
  const { count, error } = await query;
  throwIfError(error, 'countApprovedCaptainsForGroup');
  return count ?? 0;
}

/**
 * Partial update of one captain record (admin decision, teacher
 * endorsement, rejection reason). Sets `updated_at`. Returns the mapped
 * record, or null if the id does not exist in Postgres (e.g. a record
 * created client-side that never reached the server store). Only columns
 * present in `CaptainRow` may be patched. Callers dual-writing a captain
 * decision must treat a null return / thrown error as "Postgres did not
 * take the write" and keep the JSON-store write as the source of truth.
 */
export async function updateCaptainRecordById(
  id: string,
  patch: Partial<Omit<CaptainRow, 'id' | 'created_at'>>,
): Promise<CaptainRecord | null> {
  const client = getSupabaseClient();
  // D4: derive canonical cohort ids from any college/department in the patch.
  patch = withCanonicalCohortIds(patch);
  const runUpdate = (p: Partial<Omit<CaptainRow, 'id' | 'created_at'>>) =>
    client
      .from('captain_records')
      .update({ ...p, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select('*')
      .maybeSingle();
  let { data, error } = await runUpdate(patch);
  if (
    error &&
    ('college_id' in patch || 'department_id' in patch) &&
    (isMissingColumnError(error, 'college_id') || isMissingColumnError(error, 'department_id'))
  ) {
    // The supabase-rls-enable-v1.0.30.sql cohort-id columns have not
    // been run yet: retry without them so the decision still lands.
    const { college_id: _droppedCollegeId, department_id: _droppedDepartmentId, ...rest } = patch;
    ({ data, error } = await runUpdate(rest));
  }
  throwIfError(error, 'updateCaptainRecordById');
  return data ? toCaptain(data as CaptainRow) : null;
}

/**
 * Anonymisation helper for account data-deletion (compliance audit §7).
 * Keeps a deleted student's captain-application rows but strips the
 * personal data from them (name -> 'deleted', board roll / reg number /
 * phone -> NULL). Returns how many rows were anonymised. Throws on any
 * query error — callers catch and continue with the JSON erasure.
 */
export async function anonymizeCaptainRecordsByStudentId(studentId: string): Promise<number> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('captain_records')
    .update({
      student_name: 'deleted',
      board_roll: null,
      reg_number: null,
      phone: null,
      updated_at: new Date().toISOString(),
    })
    .eq('student_id', studentId)
    .select('id');
  throwIfError(error, 'anonymizeCaptainRecordsByStudentId');
  return data?.length ?? 0;
}

/**
 * Domain -> row mapper for captain records (the reverse of
 * `toCaptain()`). Used by `insertCaptainRecord()` and by the sync
 * route's update-then-insert upsert. `captain_records` has NO
 * `is_registered_account` column — Postgres captain rows are all
 * server-registered by construction — so that flag is deliberately
 * omitted here and stays JSON-only.
 */
export function toCaptainRow(captain: CaptainRecord): CaptainRow {
  return {
    id: captain.id,
    student_id: captain.studentId || null,
    student_name: captain.studentName || null,
    college: captain.college || null,
    department: captain.department || null,
    // D4: canonical ids for the stored display names above.
    ...canonicalCohortIds(captain.college, captain.department),
    semester: captain.semester ?? null,
    shift: captain.shift ?? null,
    section: captain.section ?? null,
    board_roll: captain.boardRoll || null,
    reg_number: captain.regNumber || null,
    phone: captain.phone || null,
    session: captain.session ?? null,
    status: captain.status ?? 'Pending',
    applied_at: captain.appliedAt || new Date().toISOString(),
    verification_form_url: captain.verificationFormUrl ?? null,
    verification_form_name: captain.verificationFormName ?? null,
    teacher_endorsement: captain.teacherEndorsement ?? null,
    admin_decision: captain.adminDecision ?? null,
    rejection_reason: captain.rejectionReason ?? null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

/**
 * Insert helper for POST /api/captains/sync. Inserts one row into
 * `captain_records` and returns the mapped record. Throws on any query
 * error (callers catch and fall back to JSON-only), following the same
 * contract as `updateCaptainRecordById` / `insertCommunity`.
 *
 * FK note: `captain_records.student_id` references `students(id)`,
 * so the caller must write the student row FIRST (see
 * `persistCaptainSyncToSupabase` in server.ts) — inserting a captain
 * whose student row is not in Postgres yet fails here, and the JSON
 * write still happens.
 */
export async function insertCaptainRecord(captain: CaptainRecord): Promise<CaptainRecord> {
  const client = getSupabaseClient();
  let insertRow: Partial<CaptainRow> = toCaptainRow(captain);
  let { data, error } = await client
    .from('captain_records')
    .insert(insertRow)
    .select('*')
    .single();
  if (
    error &&
    (isMissingColumnError(error, 'college_id') || isMissingColumnError(error, 'department_id'))
  ) {
    // The supabase-rls-enable-v1.0.30.sql cohort-id columns have not
    // been run yet: retry without them so the record still lands.
    const { college_id: _droppedCollegeId, department_id: _droppedDepartmentId, ...rest } = insertRow;
    insertRow = rest;
    ({ data, error } = await client.from('captain_records').insert(insertRow).select('*').single());
  }
  throwIfError(error, 'insertCaptainRecord');
  return toCaptain(data as CaptainRow);
}

// ---------------------------------------------------------------------------
// Teacher-endorsement registry — replaces
// `academicStore.pendingTeacherEndorsements` for POST /api/captains/sync.
// Table: `pending_teacher_endorsements` (supabase-schema-phase4.sql, run
// 2026-11-24). `application_id` has NO FK to `captain_records` on
// purpose: an endorsement can exist for an application created
// client-side whose captain record has not reached the server (yet).
// `endorsed_at` is kept as text, like the JSON store's display string
// ("24 Nov 2026, 10:30 AM"), not an ISO timestamp.
// ---------------------------------------------------------------------------

export interface PendingTeacherEndorsementRow {
  application_id: string;
  teacher_id: string;
  teacher_name: string;
  teacher_designation: string | null;
  endorsed_at: string | null;
  comments: string | null;
  created_at: string | null;
}

/** App shape of a registry entry — identical to the JSON store's value type. */
export interface PendingTeacherEndorsement {
  teacherId: string;
  teacherName: string;
  teacherDesignation: string;
  endorsedAt: string;
  comments: string;
}

export function toPendingTeacherEndorsement(
  row: PendingTeacherEndorsementRow,
): PendingTeacherEndorsement {
  return {
    teacherId: row.teacher_id,
    teacherName: row.teacher_name,
    teacherDesignation: row.teacher_designation ?? '',
    endorsedAt: row.endorsed_at ?? '',
    comments: row.comments ?? '',
  };
}

/**
 * One registry entry by application (captain record) id, or null when
 * Postgres has no row for it. Throws on any query error (including a
 * missing table, PGRST205) — callers catch and fall back to the JSON
 * registry, so a DB error never breaks a sync.
 */
export async function getPendingTeacherEndorsement(
  applicationId: string,
): Promise<PendingTeacherEndorsement | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('pending_teacher_endorsements')
    .select('*')
    .eq('application_id', applicationId)
    .maybeSingle();
  throwIfError(error, 'getPendingTeacherEndorsement');
  return data ? toPendingTeacherEndorsement(data as PendingTeacherEndorsementRow) : null;
}

/**
 * Upsert one registry entry (insert, or replace on `application_id`
 * conflict). Throws on any query error — callers catch and continue
 * with the JSON store. `created_at` refreshes on a re-upsert; nothing
 * reads it, it only records the last replay.
 */
export async function upsertPendingTeacherEndorsement(
  applicationId: string,
  endorsement: PendingTeacherEndorsement,
): Promise<PendingTeacherEndorsement> {
  const client = getSupabaseClient();
  const row: PendingTeacherEndorsementRow = {
    application_id: applicationId,
    teacher_id: endorsement.teacherId,
    teacher_name: endorsement.teacherName,
    teacher_designation: endorsement.teacherDesignation || null,
    endorsed_at: endorsement.endorsedAt || null,
    comments: endorsement.comments || null,
    created_at: new Date().toISOString(),
  };
  const { data, error } = await client
    .from('pending_teacher_endorsements')
    .upsert(row, { onConflict: 'application_id' })
    .select('*')
    .single();
  throwIfError(error, 'upsertPendingTeacherEndorsement');
  return toPendingTeacherEndorsement(data as PendingTeacherEndorsementRow);
}

// ---------------------------------------------------------------------------
// Communities + memberships — replaces the in-memory filtering in
// GET /api/communities, /recommended, /:id/members, /:id/messages.
// Visibility / eligibility rules (public vs private, is_active,
// deleted_at, isUserEligibleForCommunity) still live in server.ts and
// must be applied by the caller on the rows returned here — Postgres
// does not know them.
// ---------------------------------------------------------------------------

export async function listCommunities(): Promise<AcademicCommunity[]> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('communities').select('*').order('created_at', { ascending: false });
  throwIfError(error, 'listCommunities');
  return ((data ?? []) as CommunityRow[]).map(toCommunity);
}

export async function getCommunityById(id: string): Promise<AcademicCommunity | null> {
  const client = getSupabaseClient();
  const { data, error } = await client.from('communities').select('*').eq('id', id).maybeSingle();
  throwIfError(error, 'getCommunityById');
  return data ? toCommunity(data as CommunityRow) : null;
}

/** All memberships for one user (any status) — the `memberships` field of GET /api/communities. */
export async function listMembershipsForUser(
  userId: string,
  statuses?: string[],
): Promise<CommunityMembershipRecord[]> {
  const client = getSupabaseClient();
  let query = client.from('community_memberships').select('*').eq('user_id', userId);
  if (statuses && statuses.length > 0) query = query.in('status', statuses);
  const { data, error } = await query.order('joined_at', { ascending: false });
  throwIfError(error, 'listMembershipsForUser');
  return ((data ?? []) as MembershipRow[]).map(toMembership);
}

export async function listMembershipsForCommunity(communityId: string): Promise<CommunityMembershipRecord[]> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('community_memberships')
    .select('*')
    .eq('community_id', communityId)
    .order('joined_at', { ascending: true });
  throwIfError(error, 'listMembershipsForCommunity');
  return ((data ?? []) as MembershipRow[]).map(toMembership);
}

export async function getMembership(userId: string, communityId: string): Promise<CommunityMembershipRecord | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('community_memberships')
    .select('*')
    .eq('user_id', userId)
    .eq('community_id', communityId)
    .maybeSingle();
  throwIfError(error, 'getMembership');
  return data ? toMembership(data as MembershipRow) : null;
}

/**
 * Delete helper for account data-deletion (compliance audit §7).
 * Removes every community membership row for the user, across all
 * communities. Returns how many rows were removed. Throws on any query
 * error — callers catch and continue with the JSON erasure.
 */
export async function deleteMembershipsByUserId(userId: string): Promise<number> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('community_memberships')
    .delete()
    .eq('user_id', userId)
    .select('id');
  throwIfError(error, 'deleteMembershipsByUserId');
  return data?.length ?? 0;
}

/**
 * Anonymisation helper for account data-deletion (compliance audit §7).
 * Keeps a deleted account's community messages (community history) but
 * strips the sender identity (sender_id / sender_name -> 'deleted').
 * Returns how many messages were anonymised. Throws on any query error
 * — callers catch and continue with the JSON erasure.
 */
export async function anonymizeCommunityMessagesBySenderId(senderId: string): Promise<number> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('community_messages')
    .update({ sender_id: 'deleted', sender_name: 'deleted' })
    .eq('sender_id', senderId)
    .select('id');
  throwIfError(error, 'anonymizeCommunityMessagesBySenderId');
  return data?.length ?? 0;
}

/**
 * Anonymisation helper for account data-deletion (compliance audit §7).
 * Keeps communities created by a deleted account (they still have other
 * members) but strips the creator identity (created_by / created_by_name
 * -> 'deleted'). Returns how many communities were anonymised. Throws
 * on any query error — callers catch and continue with the JSON erasure.
 */
export async function anonymizeCommunitiesByCreator(creatorId: string): Promise<number> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('communities')
    .update({ created_by: 'deleted', created_by_name: 'deleted' })
    .eq('created_by', creatorId)
    .select('id');
  throwIfError(error, 'anonymizeCommunitiesByCreator');
  return data?.length ?? 0;
}

/** Latest messages for a community (newest first). `limit` defaults to 100. */
export async function listCommunityMessages(
  communityId: string,
  limit = 100,
): Promise<CommunityMessageRecord[]> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('community_messages')
    .select('*')
    .eq('community_id', communityId)
    .eq('is_deleted', false)
    .order('created_at', { ascending: false })
    .limit(limit);
  throwIfError(error, 'listCommunityMessages');
  return ((data ?? []) as MessageRow[]).map(toMessage);
}

/**
 * Insert helpers for write route 2 (community create + message post).
 * The caller dual-writes: Postgres FIRST, then the JSON store. These
 * throw on any query error (callers catch and fall back to JSON-only),
 * following the same contract as `updateCaptainRecordById`.
 *
 * Column gaps (same as the read mappers): `communities` has NO
 * `image_url` column, so the community image URL is JSON-only and is
 * deliberately omitted here — inserting it would fail with an unknown-
 * column error. `community_messages` has no `deleted_by` / `updated_at`
 * columns, so those are omitted too. D10 (audit 2026-11-27):
 * attachments are stored WITHOUT `file_data` — only the metadata plus
 * `storage_path` (bytes live in Storage, or in the JSON store's
 * `file_data` fallback). Copying base64 bytes into Postgres bloated
 * the table and exposed file contents through the DB; the JSON store
 * stays the source of truth for bytes, and downloads are served by
 * the server's authenticated download endpoint either way.
 */
export async function insertCommunity(community: AcademicCommunity): Promise<AcademicCommunity> {
  const client = getSupabaseClient();
  // toCommunityRow() carries image_url / deleted_at (added by
  // supabase-cutover-data-stage1.sql). Until that SQL runs, the insert
  // is retried once without them on a PGRST204 error, so the community
  // still lands in Postgres.
  const runInsert = (row: CommunityRow) =>
    client.from('communities').insert(row).select('*').single();
  let { data, error } = await runInsert(toCommunityRow(community));
  if (
    error &&
    (isMissingColumnError(error, 'image_url') || isMissingColumnError(error, 'deleted_at'))
  ) {
    const { image_url: _droppedImage, deleted_at: _droppedDeleted, ...rowWithoutNew } =
      toCommunityRow(community);
    ({ data, error } = await runInsert(rowWithoutNew as CommunityRow));
  }
  throwIfError(error, 'insertCommunity');
  return toCommunity(data as CommunityRow);
}

export async function insertCommunityMembership(
  membership: CommunityMembershipRecord,
): Promise<CommunityMembershipRecord> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('community_memberships')
    .insert(toMembershipRow(membership))
    .select('*')
    .single();
  throwIfError(error, 'insertCommunityMembership');
  return toMembership(data as MembershipRow);
}

export async function insertCommunityMessage(message: CommunityMessageRecord): Promise<CommunityMessageRecord> {
  const client = getSupabaseClient();
  const row: MessageRow = {
    id: message.id,
    community_id: message.community_id,
    sender_id: message.sender_id,
    sender_name: message.sender_name,
    sender_role: message.sender_role,
    sender_designation: message.sender_designation ?? null,
    is_moderator: message.is_moderator,
    content: message.content,
    // D10: strip `file_data` base64 bytes from every attachment —
    // Postgres stores only the metadata + `storage_path` (see the
    // insertCommunity() comment). The caller's in-memory message is
    // untouched; only the Postgres copy is metadata-only.
    attachments: Array.isArray(message.attachments)
      ? message.attachments.map((att) => {
          const { file_data: _droppedBytes, ...meta } = att as unknown as Record<string, unknown>;
          return meta;
        })
      : message.attachments,
    is_pinned: message.is_pinned,
    pinned_by: message.pinned_by ?? null,
    pinned_at: message.pinned_at ?? null,
    is_deleted: message.is_deleted,
    reports_count: message.reports_count,
    created_at: message.created_at,
  };
  const { data, error } = await client.from('community_messages').insert(row).select('*').single();
  throwIfError(error, 'insertCommunityMessage');
  return toMessage(data as MessageRow);
}

// ---------------------------------------------------------------------------
// Routines — replaces the `academicStore.routines.filter(...)` reads in
// GET /api/routines. The cohort (college_id / department_id) and
// publication_status filtering still lives in server.ts and must be
// applied by the caller on the rows returned here — Postgres does not
// know the visibility rules, and the stored college/department display
// names do not equal the canonical resolver names, so exact-name SQL
// matching is unsafe (same trap as GET /api/roster).
// ---------------------------------------------------------------------------

export interface RoutineFilter {
  semester?: number;
  shift?: string;
  section?: string;
  day?: string;
}

const WEEKDAY_ORDER: Record<string, number> = {
  Saturday: 0,
  Sunday: 1,
  Monday: 2,
  Tuesday: 3,
  Wednesday: 4,
  Thursday: 5,
};

/**
 * Routines for one cohort slice. Narrows in SQL ONLY on the
 * exact-match-safe fields (semester / shift / section, plus optional
 * day) — never on college/department display names. The caller filters
 * the returned rows in memory by college_id / department_id /
 * publication_status, exactly as the JSON path does. Sorted by weekday
 * (Saturday first) then period number, like a routine list is displayed.
 */
export async function listRoutines(filter: RoutineFilter): Promise<RoutinePeriod[]> {
  const client = getSupabaseClient();
  let query = client.from('routines').select('*');
  if (filter.semester !== undefined) query = query.eq('semester', filter.semester);
  if (filter.shift) query = query.eq('shift', filter.shift);
  if (filter.section) query = query.eq('section', filter.section);
  if (filter.day) query = query.eq('day', filter.day);
  const { data, error } = await query;
  throwIfError(error, 'listRoutines');
  return ((data ?? []) as RoutineRow[])
    .map(toRoutine)
    .sort((a, b) => {
      const dayDiff = (WEEKDAY_ORDER[a.day] ?? 99) - (WEEKDAY_ORDER[b.day] ?? 99);
      return dayDiff !== 0 ? dayDiff : a.periodNumber - b.periodNumber;
    });
}

// ---------------------------------------------------------------------------
// Routine writes — dual-write targets for POST /api/routines,
// POST /api/routines/publish-batch, PUT /api/routines/:id,
// DELETE /api/routines/:id, POST /api/admin/routines/migrate-legacy
// and POST /api/admin/routines/:id/assign-group.
//
// `toRoutineRow()` drops the JSON-store-only fields
// (`migration_review_reason`, `confidence`, `uncertainFields`):
// `public.routines` has no such columns (supabase-schema-phase1.sql),
// and `toRoutine()` never reads them back, so the Postgres copy is
// the routine minus its review/OCR metadata — exactly what the
// GET /api/routines read path returns from either store.
// ---------------------------------------------------------------------------

/**
 * RoutinePeriod -> RoutineRow (camelCase -> snake_case). Mirrors
 * `toAttendanceSheetRow()`: every column in `RoutineRow` is written
 * verbatim from the domain object, with `null` for absent optional
 * values. `created_at` / `updated_at` are passed through when the
 * caller set them (create / update routes always do), so the
 * Postgres timestamps match the JSON store's.
 */
export function toRoutineRow(routine: RoutinePeriod): RoutineRow {
  return {
    id: routine.id,
    day: routine.day ?? null,
    period_number: routine.periodNumber ?? null,
    start_time: routine.startTime || null,
    end_time: routine.endTime || null,
    subject_code: routine.subjectCode || null,
    subject_name: routine.subjectName || null,
    teacher_name: routine.teacherName || null,
    room: routine.room || null,
    type: routine.type ?? null,
    shift: routine.shift ?? null,
    section: routine.section ?? null,
    college_id: routine.college_id ?? null,
    college: routine.college ?? null,
    department_id: routine.department_id ?? null,
    technology_id: routine.technology_id ?? null,
    department: routine.department ?? null,
    regulation: routine.regulation ?? null,
    semester: routine.semester ?? null,
    created_by: routine.created_by ?? null,
    created_by_name: routine.created_by_name ?? null,
    created_by_role: routine.created_by_role ?? null,
    publication_status: routine.publication_status ?? null,
    created_at: routine.created_at || new Date().toISOString(),
    updated_at: routine.updated_at || new Date().toISOString(),
  };
}

/**
 * Insert helper for the routine write routes. Inserts one row into
 * `routines` and returns the mapped routine. Throws on any query
 * error (callers catch and fall back to JSON-only), following the
 * same contract as `insertAttendanceSheet` / `insertCaptainRecord`.
 * No PGRST204 retry is needed here: every column written exists
 * since Phase 1 (already run).
 */
export async function insertRoutine(routine: RoutinePeriod): Promise<RoutinePeriod> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('routines')
    .insert(toRoutineRow(routine))
    .select('*')
    .single();
  throwIfError(error, 'insertRoutine');
  return toRoutine(data as RoutineRow);
}

/**
 * Partial update of one routine period. Returns the mapped routine,
 * or null if the id does not exist in Postgres (e.g. a routine
 * recorded before the Phase 2 migration whose row was never
 * created) — callers treat null as "insert instead". Only columns
 * present in `RoutineRow` may be patched.
 */
export async function updateRoutineById(
  id: string,
  patch: Partial<Omit<RoutineRow, 'id' | 'created_at'>>,
): Promise<RoutinePeriod | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('routines')
    .update(patch)
    .eq('id', id)
    .select('*')
    .maybeSingle();
  throwIfError(error, 'updateRoutineById');
  return data ? toRoutine(data as RoutineRow) : null;
}

/**
 * Delete helper for DELETE /api/routines/:id. Returns true when a
 * Postgres row was deleted, false when Postgres had no row for the
 * id. Throws on any query error — callers catch and continue with
 * the JSON delete.
 */
export async function deleteRoutineById(id: string): Promise<boolean> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('routines')
    .delete()
    .eq('id', id)
    .select('id');
  throwIfError(error, 'deleteRoutineById');
  return (data?.length ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Campus notices — replaces the `academicStore.campusNotices` read in
// GET /api/notices/campus. No SQL narrowing on college/department: the
// stored display names do not equal the canonical resolver names, so
// exact-name SQL matching is unsafe (same trap as GET /api/roster and
// GET /api/routines), and the route's visibility filter depends on the
// caller's `filter` / session role / search query anyway. The caller
// applies its unchanged in-memory filter (college/department ids,
// semester/shift/section, targetScope, search, expiry, pinned sort) to
// the rows returned here, exactly as it does for the JSON store.
// ---------------------------------------------------------------------------

/**
 * All campus notices, newest first. Throws
 * `Supabase listCampusNotices failed: …` on error (no silent nulls);
 * the route's fetch helper catches that and falls back to the JSON
 * store, so the route never 500s for a DB error.
 */
export async function listCampusNotices(): Promise<CampusNoticeItem[]> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('campus_notices')
    .select('*')
    .order('published_at', { ascending: false });
  throwIfError(error, 'listCampusNotices');
  return ((data ?? []) as CampusNoticeRow[]).map(toCampusNotice);
}

/**
 * CampusNoticeItem -> CampusNoticeRow. Admin extras (status, publishAt,
 * expiresAt, audience) have NO Postgres columns — the caller only mirrors
 * notices that are currently visible to students (see
 * persistNoticeToSupabase in server.ts), so the row needs no status.
 * 'Urgent' priority maps to 'Important' (the read mapper only preserves
 * Important/Normal). `created_at` is set on insert only.
 */
export function toCampusNoticeRow(notice: CampusNoticeItem): CampusNoticeRow {
  const nowIso = new Date().toISOString();
  return {
    id: notice.id,
    title: notice.title ?? '',
    description: notice.description ?? '',
    publisher_id: notice.publisherId || null,
    publisher_name: notice.publisherName || null,
    publisher_role: 'system_admin',
    publisher_designation: notice.publisherDesignation ?? null,
    college_id: notice.college_id || null,
    college: notice.college || null,
    department_id: notice.department_id || null,
    department: notice.department || null,
    semester: typeof notice.semester === 'number' ? notice.semester : null,
    shift: notice.shift ?? null,
    section: notice.section ?? null,
    target_scope: notice.targetScope ?? 'college',
    // The read mapper only preserves Important/Normal; 'Urgent' maps to
    // 'Important' so the high-priority signal survives the Postgres mirror
    // (the student list shows a priority badge).
    priority: notice.priority === 'Normal' ? 'Normal' : 'Important',
    is_pinned: Boolean(notice.isPinned),
    attachment_name: notice.attachmentName ?? null,
    attachment_url: notice.attachmentUrl ?? null,
    attachment_type: notice.attachmentType ?? null,
    expiry_date: notice.expiryDate ? String(notice.expiryDate).slice(0, 10) : null,
    reports_count: notice.reportsCount ?? 0,
    published_at: notice.publishedAt || nowIso,
    updated_at: notice.updatedAt || nowIso,
  };
}

export async function insertCampusNotice(notice: CampusNoticeItem): Promise<CampusNoticeItem> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('campus_notices')
    .insert(toCampusNoticeRow(notice))
    .select('*')
    .single();
  throwIfError(error, 'insertCampusNotice');
  return toCampusNotice(data as CampusNoticeRow);
}

/**
 * Partial update of one campus notice. Returns the mapped notice, or null
 * when the id has no Postgres row — callers treat null as "insert instead".
 * Only columns present in `CampusNoticeRow` may be patched.
 */
export async function updateCampusNoticeById(
  id: string,
  patch: Partial<Omit<CampusNoticeRow, 'id' | 'created_at'>>,
): Promise<CampusNoticeItem | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('campus_notices')
    .update(patch)
    .eq('id', id)
    .select('*')
    .maybeSingle();
  throwIfError(error, 'updateCampusNoticeById');
  return data ? toCampusNotice(data as CampusNoticeRow) : null;
}

/**
 * Delete helper for archived/unpublished admin notices. Returns true when a
 * Postgres row was deleted, false when Postgres had no row for the id.
 * Throws on any query error — callers catch and continue with the JSON write.
 */
export async function deleteCampusNoticeById(id: string): Promise<boolean> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('campus_notices')
    .delete()
    .eq('id', id)
    .select('id');
  throwIfError(error, 'deleteCampusNoticeById');
  return (data?.length ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Attendance sheets — replaces the `academicStore.attendanceSheets`
// reads in GET /api/attendance/sheets and GET /api/attendance/monthly,
// and dual-writes POST /api/attendance/sheets (create + allowUpdate),
// PUT /api/attendance/sheets/:id and DELETE /api/attendance/sheets/:id.
//
// Table: `attendance_sheets` (supabase-schema-phase1.sql, plus
// `teacher_id` / `teacher_name` / `audit_trail` added by
// supabase-migration-phase2.sql — both already run, and the Phase 2
// migration inserted the 2 seed sheets). The per-student rows live in
// the `records` JSONB column and the audit entries in `audit_trail`
// JSONB; both are stored verbatim, exactly as the JSON store holds
// them (`entries` / `auditTrail`), so the Postgres copy is faithful.
//
// Two gaps the caller must know about:
// - The table has NO `updated_at` column, so `toAttendanceSheet()`
//   derives `updatedAt` from the newest audit entry
//   (`audit_trail[0].timestamp` — the route prepends new entries) and
//   falls back to `created_at` for sheets with no audit trail. The
//   sort in GET /api/attendance/sheets (`date`, then `updatedAt`)
//   therefore behaves the same on both stores.
// - The Phase 2 seed rows carry LEGACY college/department ids
//   (`col_01_dhaka` / `tech_03_computer`) while the JSON store and
//   `normalizeCollege()` / `normalizeTechnology()` use the canonical
//   ids (`clg_dhaka` / `tech_cst`). Exact-id SQL matching on
//   college_id / department_id would silently drop those rows, so
//   `listAttendanceSheets()` narrows in SQL ONLY on the
//   exact-match-safe fields (semester / shift / section / date /
//   subject_code) and the caller filters college/department in
//   memory via `resolveStrictCollege()` / `resolveStrictTechnology()`
//   (which map the legacy ids), exactly as GET /api/roster does.
//   `period_label` is deliberately NOT narrowed in SQL either: it
//   is left to the caller's in-memory filter, so there is exactly
//   one comparison site for it and no case/whitespace skew between
//   the SQL `eq` and the JSON route's comparison can drop a sheet.
// ---------------------------------------------------------------------------

export interface AttendanceSheetRow {
  id: string;
  college: string | null;
  college_id: string | null;
  department: string | null;
  department_id: string | null;
  semester: number | null;
  shift: string | null;
  section: string | null;
  date: string | null;
  subject_code: string | null;
  subject_name: string | null;
  period_label: string | null;
  records: unknown;
  created_at: string | null;
  teacher_id: string | null;
  teacher_name: string | null;
  audit_trail: unknown;
}

/**
 * Postgres row -> AttendanceSheet. `records` / `audit_trail` are
 * passed through verbatim (they are the JSON store's `entries` /
 * `auditTrail` arrays); a non-array value maps to `[]`, so a row
 * with a NULL / malformed JSONB column still yields a usable sheet.
 * `date` is a Postgres `date` and comes back as a 'YYYY-MM-DD'
 * string, the store's format. `updatedAt` is derived (see the
 * section note above): newest audit entry's timestamp, else
 * `created_at`.
 */
export function toAttendanceSheet(row: AttendanceSheetRow): AttendanceSheet {
  const entries = (Array.isArray(row.records) ? row.records : []) as AttendanceRecordEntry[];
  const auditTrail = (Array.isArray(row.audit_trail) ? row.audit_trail : []) as AttendanceAuditEntry[];
  const createdAt = row.created_at ?? '';
  return {
    id: row.id,
    college: row.college ?? '',
    collegeId: row.college_id ?? '',
    department: row.department ?? '',
    departmentId: row.department_id ?? '',
    semester: (row.semester ?? 1) as AttendanceSheet['semester'],
    shift: (row.shift === 'Day' ? 'Day' : 'Morning') as AttendanceSheet['shift'],
    section: (
      ['A1', 'A2', 'B1', 'B2'].includes(String(row.section)) ? String(row.section) : 'A1'
    ) as AttendanceSheet['section'],
    date: row.date ? String(row.date).slice(0, 10) : '',
    subjectCode: row.subject_code ?? '',
    subjectName: row.subject_name ?? '',
    periodLabel: row.period_label ?? '',
    teacherId: row.teacher_id ?? '',
    teacherName: row.teacher_name ?? '',
    entries,
    createdAt,
    updatedAt: auditTrail[0]?.timestamp ?? createdAt,
    auditTrail,
  };
}

/** Domain -> row mapper for attendance sheets (the reverse of `toAttendanceSheet()`). */
export function toAttendanceSheetRow(sheet: AttendanceSheet): AttendanceSheetRow {
  return {
    id: sheet.id,
    college: sheet.college || null,
    college_id: sheet.collegeId || null,
    department: sheet.department || null,
    department_id: sheet.departmentId || null,
    semester: sheet.semester ?? null,
    shift: sheet.shift ?? null,
    section: sheet.section ?? null,
    date: sheet.date || null,
    subject_code: sheet.subjectCode || null,
    subject_name: sheet.subjectName || null,
    period_label: sheet.periodLabel || null,
    records: sheet.entries ?? [],
    created_at: sheet.createdAt || new Date().toISOString(),
    teacher_id: sheet.teacherId || null,
    teacher_name: sheet.teacherName || null,
    audit_trail: sheet.auditTrail ?? [],
  };
}

export interface AttendanceSheetFilter {
  semester?: number;
  shift?: string;
  section?: string;
  date?: string;
  subjectCode?: string;
}

/**
 * Attendance sheets for one cohort slice. Narrows in SQL ONLY on the
 * exact-match-safe fields (semester / shift / section, plus optional
 * date / subjectCode) — never on college/department ids or
 * periodLabel (see the section note above). The caller filters the
 * returned rows in memory by college_id / department_id (via
 * `resolveStrict*`, which maps the legacy seed ids) and by
 * periodLabel, exactly as the JSON path does. Returned unsorted —
 * GET /api/attendance/sheets sorts by date desc, GET
 * /api/attendance/monthly by date asc.
 */
export async function listAttendanceSheets(filter: AttendanceSheetFilter): Promise<AttendanceSheet[]> {
  const client = getSupabaseClient();
  let query = client.from('attendance_sheets').select('*');
  if (filter.semester !== undefined) query = query.eq('semester', filter.semester);
  if (filter.shift) query = query.eq('shift', filter.shift);
  if (filter.section) query = query.eq('section', filter.section);
  if (filter.date) query = query.eq('date', filter.date);
  if (filter.subjectCode) query = query.eq('subject_code', filter.subjectCode);
  const { data, error } = await query;
  throwIfError(error, 'listAttendanceSheets');
  return ((data ?? []) as AttendanceSheetRow[]).map(toAttendanceSheet);
}

/**
 * Insert helper for the attendance write routes. Inserts one row into
 * `attendance_sheets` and returns the mapped sheet. Throws on any
 * query error (callers catch and fall back to JSON-only), following
 * the same contract as `insertCommunity` / `insertCaptainRecord`.
 * No PGRST204 retry is needed here: every column written exists
 * since Phase 1 / Phase 2 (both already run), unlike the
 * `pin_hash_version` columns handled by the student / teacher
 * helpers.
 */
export async function insertAttendanceSheet(sheet: AttendanceSheet): Promise<AttendanceSheet> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('attendance_sheets')
    .insert(toAttendanceSheetRow(sheet))
    .select('*')
    .single();
  throwIfError(error, 'insertAttendanceSheet');
  return toAttendanceSheet(data as AttendanceSheetRow);
}

/**
 * Partial update of one attendance sheet (entries / subject /
 * period after a save or an edit). Returns the mapped sheet, or null
 * if the id does not exist in Postgres (e.g. a sheet recorded before
 * the Phase 2 migration whose row was never created) — callers treat
 * null as "insert instead". Only columns present in
 * `AttendanceSheetRow` may be patched. NOTE: the table has NO
 * `updated_at` column, so — unlike the student / teacher / captain
 * update helpers — this one must NOT set it; the update time is
 * carried by the newest `audit_trail` entry instead.
 */
export async function updateAttendanceSheetById(
  id: string,
  patch: Partial<Omit<AttendanceSheetRow, 'id' | 'created_at'>>,
): Promise<AttendanceSheet | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('attendance_sheets')
    .update(patch)
    .eq('id', id)
    .select('*')
    .maybeSingle();
  throwIfError(error, 'updateAttendanceSheetById');
  return data ? toAttendanceSheet(data as AttendanceSheetRow) : null;
}

/**
 * Delete helper for DELETE /api/attendance/sheets/:id. Returns true
 * when a Postgres row was deleted, false when Postgres had no row
 * for the id. Throws on any query error — callers catch and continue
 * with the JSON delete.
 */
export async function deleteAttendanceSheetById(id: string): Promise<boolean> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('attendance_sheets')
    .delete()
    .eq('id', id)
    .select('id');
  throwIfError(error, 'deleteAttendanceSheetById');
  return (data?.length ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Supabase Storage — file bytes for uploads (Phase 4, uploads item).
//
// Buckets (supabase-storage-phase3.sql, already run; `routine-documents`
// added by supabase-rls-enable-v1.0.30.sql, D5):
//   community-files (private), notes (private), assignments (private),
//   routine-documents (private), avatars (public), admin-images (public).
//
// D5 (audit 2026-11-27): every download is served by the server's
// authenticated download endpoints via the service_role key — no client
// ever receives a direct Storage URL, and the phase-3 `auth.role() =
// 'authenticated'` policies are NOT relied on (the app has no Supabase
// Auth users, so that gate is inert). The RLS SQL file therefore drops
// the broad authenticated read/upload storage policies; private buckets
// are server-only by policy, and the public buckets keep public READ
// only. Routine documents get their own bucket instead of sharing
// `community-files` with community attachments.
//
// The backend uses the service_role key, which bypasses the storage
// policies, so the server can always read/write. The same lazy
// singleton client is used — `getSupabaseClient()` throws when the
// env is missing, so callers must check `isSupabaseConfigured()`
// first (the server.ts persist helpers do) or catch.
//
// Contract (same as the Postgres helpers above): these THROW on any
// error — callers catch and fall back to the JSON store's `file_data`
// bytes, so an upload is never lost because Storage is down or
// unconfigured. Nothing here retries: a failed upload is a fallback,
// not a reason to fail the request.
//
// The generic helpers take the bucket name so the notes / assignments
// uploads can reuse them later; the community wrappers pin the
// `community-files` bucket and the storage-path layout
// `<communityId>/<attachmentId>_<sanitised file name>`.
// ---------------------------------------------------------------------------

/** Storage object path inside a bucket — never a leading slash. */
export type StoragePath = string;

/**
 * Strip path separators / control characters from a file name so it
 * is safe as one path segment inside a Storage object key. Keeps
 * letters, digits, `.`, `-`, `_` and spaces (spaces are legal in
 * object keys); anything else becomes `_`. Falls back to 'file'
 * for an empty / fully-stripped name. This is for the object KEY
 * only — the download `Content-Disposition` filename is still
 * sanitised separately by `sanitizeDownloadFilename()` in server.ts.
 */
export function sanitizeStorageFileName(name: string): string {
  const base = String(name || 'file').split(/[\\/]/).pop() || 'file';
  const cleaned = base.replace(/["\r\n\x00-\x1f\x7f]/g, '').replace(/[^A-Za-z0-9 .\-_]/g, '_').trim();
  return cleaned || 'file';
}

/**
 * Upload raw bytes to a Storage bucket. Returns the object path
 * (relative to the bucket). Throws `Supabase storage upload failed:
 * …` on any error — including a missing bucket (the Phase 3 SQL must
 * have been run) and an invalid key. `upsert: false`: an upload for
 * an already-existing path fails instead of silently replacing a
 * file another message points at (attachment ids are unique, so a
 * collision means a bug, not a retry).
 */
export async function uploadStorageFile(
  bucket: string,
  path: string,
  data: Buffer,
  contentType: string,
): Promise<StoragePath> {
  const client = getSupabaseClient();
  const { error } = await client.storage.from(bucket).upload(path, data, {
    contentType,
    upsert: false,
  });
  throwIfError(error, 'storage upload');
  return path;
}

/**
 * Download raw bytes from a Storage bucket. Throws
 * `Supabase storage download failed: …` on any error — including
 * "object not found" (the row points at a Storage object that is
 * gone). Callers catch and fall through to the JSON `file_data` /
 * disk fallbacks in the download route.
 */
export async function downloadStorageFile(bucket: string, path: string): Promise<Buffer> {
  const client = getSupabaseClient();
  const { data, error } = await client.storage.from(bucket).download(path);
  throwIfError(error, 'storage download');
  if (!data) throw new Error('Supabase storage download failed: empty response.');
  return Buffer.from(await data.arrayBuffer());
}

/**
 * Upload one community attachment's bytes to the `community-files`
 * bucket. Returns the Storage object path, which the caller stores
 * on the attachment record as `storage_path` (and then drops
 * `file_data`, so the bytes live in Storage only). Throws on any
 * error — callers catch and keep the bytes in `file_data` instead.
 */
export async function uploadCommunityFile(
  communityId: string,
  attachmentId: string,
  fileName: string,
  data: Buffer,
  mimeType: string,
): Promise<StoragePath> {
  const path = `${communityId}/${attachmentId}_${sanitizeStorageFileName(fileName)}`;
  return uploadStorageFile('community-files', path, data, mimeType);
}

/** Download one community attachment's bytes from `community-files` by its stored path. */
export async function downloadCommunityFile(storagePath: string): Promise<Buffer> {
  return downloadStorageFile('community-files', storagePath);
}

/** D5 — the private bucket for scanned routine documents (was `community-files`, shared). */
export const ROUTINE_DOCUMENTS_BUCKET = 'routine-documents';

/** D5 — upload one routine document's bytes to the `routine-documents` bucket. Returns the object path. */
export async function uploadRoutineDocumentFile(
  path: string,
  data: Buffer,
  mimeType: string,
): Promise<StoragePath> {
  return uploadStorageFile(ROUTINE_DOCUMENTS_BUCKET, path, data, mimeType);
}

/**
 * D5 — download one routine document's bytes. Tries the
 * `routine-documents` bucket first, then the legacy `community-files`
 * bucket (documents uploaded before the v1.0.30 move live there under
 * `routine-documents/<file>`). Throws when neither bucket has it —
 * callers fall through to the JSON `file_data` fallback.
 */
export async function downloadRoutineDocumentFile(storagePath: string): Promise<Buffer> {
  try {
    return await downloadStorageFile(ROUTINE_DOCUMENTS_BUCKET, storagePath);
  } catch (err) {
    // Legacy path only: a missing object in the old bucket throws the
    // same error shape, so a genuinely missing file still surfaces.
    return downloadStorageFile('community-files', storagePath);
  }
}

// ---------------------------------------------------------------------------
// v1.0.72 — profile photos: one public photo per student.
// ---------------------------------------------------------------------------

/** Public Storage bucket for profile photos (one object per student). */
export const PROFILE_PHOTOS_BUCKET = 'profile-photos';

/** SQL the user must run in the Supabase SQL Editor before photos work. */
export const PROFILE_PHOTO_COLUMN_SQL =
  'alter table students add column if not exists photo_url text;';

let profilePhotosBucketEnsured = false;

/**
 * Lazily create the `profile-photos` bucket (public) on first upload.
 * "Already exists" is ignored — the bucket is normally created by this
 * same call on the first photo upload. Any other error throws so the
 * caller can answer 503.
 */
export async function ensureProfilePhotosBucket(): Promise<void> {
  if (profilePhotosBucketEnsured) return;
  const client = getSupabaseClient();
  const { error } = await client.storage.createBucket(PROFILE_PHOTOS_BUCKET, { public: true });
  if (error && !/already exists/i.test(error.message || '')) {
    throwIfError(error, 'storage createBucket');
  }
  profilePhotosBucketEnsured = true;
}

/** Public URL of a profile photo object (pure URL building — no network call). */
export function getProfilePhotoPublicUrl(path: string): string {
  const { url } = getSupabaseConfig();
  return `${url.replace(/\/+$/, '')}/storage/v1/object/public/${PROFILE_PHOTOS_BUCKET}/${path}`;
}

/**
 * Upload one student's profile photo bytes to `profile-photos`.
 * `upsert: true` — one photo per user, re-upload replaces it. Unlike
 * uploadStorageFile() (upsert:false, for attachments whose collision
 * means a bug), overwriting here is the feature. Ensures the bucket
 * exists first. Returns the object path.
 */
export async function uploadProfilePhotoFile(
  path: string,
  data: Buffer,
  mimeType: string,
): Promise<StoragePath> {
  await ensureProfilePhotosBucket();
  const client = getSupabaseClient();
  const { error } = await client.storage.from(PROFILE_PHOTOS_BUCKET).upload(path, data, {
    contentType: mimeType,
    upsert: true,
  });
  throwIfError(error, 'storage profile photo upload');
  return path;
}

/**
 * Delete one profile photo object. Throws on error — callers that
 * treat a missing object as "already gone" catch and ignore.
 */
export async function deleteProfilePhotoFile(path: string): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client.storage.from(PROFILE_PHOTOS_BUCKET).remove([path]);
  throwIfError(error, 'storage profile photo delete');
}

// ---------------------------------------------------------------------------
// Stage 1 data cutover — generic record reads, email lookup, orphan tables
// ---------------------------------------------------------------------------
//
// The tables below had typed write helpers (or no helpers at all) but no
// read path: notes, assignments (+ submissions), jobs, announcements,
// reminders, routine documents, routine notifications, shift schedules,
// support tickets, deletion requests, admin audit logs, community
// reports, campus notice reports, semester records. Their Postgres rows
// carry only a SUBSET of the JSON-store fields (e.g. `notes` has no
// subjectName / chapter / fileSize / media_data), so a pure
// Postgres-first read would silently drop fields the client needs.
// The server therefore reads them with `listRecordsFromSupabase()` and
// merges: the Postgres row set is authoritative, the matching JSON row
// (same id) supplies the full-fidelity fields, and JSON rows missing
// from Postgres are appended. See `listPostgresFirstMerged()` in
// server.ts. Tables whose typed mapper is complete (students, captains,
// communities, routines, notices, attendance) keep the existing pure
// Postgres-first reads.

const GENERIC_PAGE_SIZE = 1000;

/** One page of raw rows from `table`, honouring eq filters and an optional order. Throws on any query error. */
async function listRecordsPage(
  table: string,
  opts: {
    columns?: string;
    eq?: Record<string, string | number | boolean>;
    orderBy?: string;
    ascending?: boolean;
    from: number;
    to: number;
  },
): Promise<Record<string, unknown>[]> {
  const client = getSupabaseClient();
  let query = client.from(table).select(opts.columns ?? '*');
  for (const [column, value] of Object.entries(opts.eq ?? {})) {
    query = query.eq(column, value);
  }
  if (opts.orderBy) query = query.order(opts.orderBy, { ascending: opts.ascending ?? true });
  const { data, error } = await query.range(opts.from, opts.to);
  throwIfError(error, `listRecords(${table})`);
  return (data ?? []) as unknown as Record<string, unknown>[];
}

/**
 * List every row of `table` (raw objects, no mapping). Pages through
 * PostgREST's 1000-row default limit so a large table is never silently
 * truncated. Throws on any query error — callers catch and fall back
 * to the JSON store.
 */
export async function listRecordsFromSupabase(
  table: string,
  opts?: {
    columns?: string;
    eq?: Record<string, string | number | boolean>;
    orderBy?: string;
    ascending?: boolean;
  },
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let from = 0;
  for (;;) {
    const page = await listRecordsPage(table, {
      columns: opts?.columns,
      eq: opts?.eq,
      orderBy: opts?.orderBy,
      ascending: opts?.ascending,
      from,
      to: from + GENERIC_PAGE_SIZE - 1,
    });
    out.push(...page);
    if (page.length < GENERIC_PAGE_SIZE) break;
    from += GENERIC_PAGE_SIZE;
  }
  return out;
}

/** One raw row by id, or null. Throws on any query error. */
export async function getRecordByIdFromSupabase(
  table: string,
  id: string,
): Promise<Record<string, unknown> | null> {
  const client = getSupabaseClient();
  const { data, error } = await client.from(table).select('*').eq('id', id).maybeSingle();
  throwIfError(error, `getRecordById(${table})`);
  return (data as Record<string, unknown> | null) ?? null;
}

/** Every id in `table` (paginated). Used by the startup backfill to decide which JSON rows are absent from Postgres. Throws on any query error. */
export async function listIdsFromSupabase(table: string): Promise<string[]> {
  const rows = await listRecordsFromSupabase(table, { columns: 'id' });
  return rows.map((r) => String(r.id)).filter(Boolean);
}

/** Bulk update: set `patch` on every row where `column = value`. Returns rows touched. Table/column/patch come from the server's own code, never from request input. */
export async function updateRecordsByColumnToSupabase(
  table: string,
  column: string,
  value: string,
  patch: Record<string, unknown>,
): Promise<number> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from(table)
    .update(patch)
    .eq(column, value)
    .select('id');
  throwIfError(error, `updateRecordsByColumn(${table}.${column})`);
  return data?.length ?? 0;
}

/**
 * Student lookup by verified email (Google/Facebook sign-in). The
 * email match is case-insensitive (Postgres `ilike`, with LIKE
 * wildcards escaped) and restricted to registered accounts, mirroring
 * the JSON lookup in `resolveSocialStudent()`. Throws when Supabase
 * is unconfigured or the query fails — callers fall back to JSON.
 */
export async function getStudentByEmail(email: string): Promise<EnrolledStudent | null> {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean) return null;
  const escaped = clean.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('students')
    .select('*')
    .ilike('email', escaped)
    .eq('is_registered_account', true)
    .maybeSingle();
  throwIfError(error, 'getStudentByEmail');
  return data ? toStudent(data as StudentRow) : null;
}

/** Every teacher account (public directory / admin list). Paginated; maps with toTeacher(). Throws on any query error. */
export async function listTeachers(): Promise<TeacherAccount[]> {
  const rows = await listRecordsFromSupabase('teacher_accounts', {
    orderBy: 'created_at',
    ascending: true,
  });
  return rows.map((r) => toTeacher(r as unknown as TeacherRow));
}

// ---------------------------------------------------------------------------
// Routine notifications — `public.routine_notifications` existed since
// phase 1 but no code ever read or wrote it (orphan). Domain type is in
// src/types; the Postgres row drops created_by / created_by_name (no
// such columns) and the mapper restores them as empty strings.
// ---------------------------------------------------------------------------

export interface RoutineNotificationRow {
  id: string;
  routine_id: string | null;
  title: string | null;
  message: string | null;
  college_id: string | null;
  college: string | null;
  department_id: string | null;
  technology_id: string | null;
  department: string | null;
  regulation: string | null;
  semester: number | null;
  shift: string | null;
  section: string | null;
  created_at: string | null;
}

export function toRoutineNotificationRow(
  n: import('../src/types').RoutineNotificationRecord,
): RoutineNotificationRow {
  return {
    id: n.id,
    routine_id: n.routineId ?? null,
    title: n.title ?? null,
    message: n.message ?? null,
    college_id: n.college_id ?? null,
    college: n.college ?? null,
    department_id: n.department_id ?? null,
    technology_id: n.technology_id ?? null,
    department: n.department ?? null,
    regulation: n.regulation ?? null,
    semester: n.semester ?? null,
    shift: n.shift ?? null,
    section: n.section ?? null,
    created_at: n.created_at ?? null,
  };
}

export function toRoutineNotification(
  row: RoutineNotificationRow,
): import('../src/types').RoutineNotificationRecord {
  return {
    id: row.id,
    routineId: row.routine_id ?? '',
    title: row.title ?? '',
    message: row.message ?? '',
    college_id: row.college_id ?? '',
    college: row.college ?? '',
    department_id: row.department_id ?? '',
    technology_id: row.technology_id ?? '',
    department: row.department ?? '',
    regulation: (row.regulation ?? '2022') as import('../src/types').RoutineNotificationRecord['regulation'],
    semester: (row.semester ?? 1) as import('../src/types').RoutineNotificationRecord['semester'],
    shift: (row.shift === 'Day' ? 'Day' : 'Morning') as import('../src/types').RoutineNotificationRecord['shift'],
    section: (row.section ?? 'A1') as import('../src/types').RoutineNotificationRecord['section'],
    created_by: '',
    created_by_name: '',
    created_at: row.created_at ?? '',
  };
}

export async function insertRoutineNotification(
  n: import('../src/types').RoutineNotificationRecord,
): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client.from('routine_notifications').insert(toRoutineNotificationRow(n));
  throwIfError(error, 'insertRoutineNotification');
}

export async function listRoutineNotifications(): Promise<
  import('../src/types').RoutineNotificationRecord[]
> {
  const rows = await listRecordsFromSupabase('routine_notifications', {
    orderBy: 'created_at',
    ascending: false,
  });
  return rows.map((r) => toRoutineNotification(r as unknown as RoutineNotificationRow));
}

// ---------------------------------------------------------------------------
// Shift schedules — `public.shift_schedules` (phase 1: id, name,
// schedule jsonb) existed but no code ever referenced it. One row per
// scope key: id = the config's own id (`sched_<shift>_<scopeKey>`),
// name = the scope key, schedule = the whole ShiftScheduleConfig.
// ---------------------------------------------------------------------------

export interface ShiftScheduleRow {
  id: string;
  name: string | null;
  schedule: unknown;
  created_at: string | null;
  updated_at: string | null;
}

/** Upsert one schedule config by its id (insert, or replace on conflict). */
export async function upsertShiftSchedule(
  id: string,
  name: string,
  schedule: Record<string, unknown>,
): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client.from('shift_schedules').upsert(
    { id, name, schedule, updated_at: new Date().toISOString() },
    { onConflict: 'id' },
  );
  throwIfError(error, 'upsertShiftSchedule');
}

/** Every stored schedule config, as { id, key, schedule } pairs (key = the scope key in `name`). The store key is rebuilt by the caller from schedule.shift + schedule.scopeKey — `name` alone cannot distinguish Morning from Day. */
export async function listShiftSchedules(): Promise<
  { id: string; key: string; schedule: Record<string, unknown> }[]
> {
  const rows = await listRecordsFromSupabase('shift_schedules');
  return rows
    .filter((r) => typeof r.schedule === 'object' && r.schedule !== null)
    .map((r) => ({
      id: String(r.id),
      key: typeof r.name === 'string' && r.name ? r.name : String(r.id),
      schedule: r.schedule as Record<string, unknown>,
    }));
}

// ---------------------------------------------------------------------------
// App config — `public.app_config` (supabase-cutover-data-stage1.sql).
// One row per key (`featureFlags`, `maintenanceMode`,
// `appVersionControl`, `teacherContactAccessLocked`); `value` is the
// whole JSON-store value for that key. The JSON store stays the
// fallback: a missing row or any query error reads JSON instead.
// RLS is enabled with a deny-by-default policy (same as the RLS file);
// the server uses service_role, which bypasses RLS.
// ---------------------------------------------------------------------------

export interface AppConfigRow {
  key: string;
  value: unknown;
  updated_by: string | null;
  updated_at: string | null;
}

/** The stored value for one config key, or null when the row does not exist. Throws on any query error. */
export async function getAppConfigValue(key: string): Promise<unknown | null> {
  const client = getSupabaseClient();
  const { data, error } = await client
    .from('app_config')
    .select('value')
    .eq('key', key)
    .maybeSingle();
  throwIfError(error, `getAppConfigValue(${key})`);
  return data ? (data as AppConfigRow).value ?? null : null;
}

/** Every app_config row, as { key, value } pairs. Throws on any query error. */
export async function listAppConfigValues(): Promise<{ key: string; value: unknown }[]> {
  const rows = await listRecordsFromSupabase('app_config');
  return rows.map((r) => ({ key: String(r.key), value: r.value ?? null }));
}

/** Upsert one config key (insert, or replace on key conflict). */
export async function upsertAppConfigValue(
  key: string,
  value: unknown,
  updatedBy?: string,
): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client.from('app_config').upsert(
    {
      key,
      value,
      updated_by: updatedBy ?? null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'key' },
  );
  throwIfError(error, `upsertAppConfigValue(${key})`);
}

// ---------------------------------------------------------------------------
// Admin notifications — `public.admin_notifications`
// (supabase-cutover-data-stage1.sql). The domain type
// (AdminNotificationRecord) lives in server.ts, so this file only
// carries the raw row shape; mapping is in server.ts.
// ---------------------------------------------------------------------------

export interface AdminNotificationRow {
  id: string;
  title: string | null;
  message: string | null;
  audience_type: string | null;
  audience: unknown;
  channel: string | null;
  status: string | null;
  created_by: string | null;
  created_at: string | null;
}

export async function insertAdminNotification(row: AdminNotificationRow): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client.from('admin_notifications').insert(row);
  throwIfError(error, 'insertAdminNotification');
}

export async function listAdminNotifications(): Promise<AdminNotificationRow[]> {
  const rows = await listRecordsFromSupabase('admin_notifications', {
    orderBy: 'created_at',
    ascending: false,
  });
  return rows as unknown as AdminNotificationRow[];
}

// ---------------------------------------------------------------------------
// Teacher contacts — `public.teacher_contacts`
// (supabase-cutover-data-stage1.sql). The domain type
// (ServerTeacherContact, with its auditTrail array) lives in server.ts,
// so this file only carries the raw row shape; mapping is in server.ts.
// The whole contact (including auditTrail) is stored as one `data`
// jsonb document so the Postgres copy is never a lossy subset.
// ---------------------------------------------------------------------------

export interface TeacherContactRow {
  id: string;
  teacher_id: string | null;
  name: string | null;
  college: string | null;
  department: string | null;
  is_archived: boolean | null;
  data: unknown;
  created_at: string | null;
  updated_at: string | null;
}

export async function upsertTeacherContact(row: TeacherContactRow): Promise<void> {
  const client = getSupabaseClient();
  const { error } = await client.from('teacher_contacts').upsert(
    { ...row, updated_at: new Date().toISOString() },
    { onConflict: 'id' },
  );
  throwIfError(error, 'upsertTeacherContact');
}

export async function listTeacherContacts(): Promise<TeacherContactRow[]> {
  const rows = await listRecordsFromSupabase('teacher_contacts', {
    orderBy: 'created_at',
    ascending: true,
  });
  return rows as unknown as TeacherContactRow[];
}
