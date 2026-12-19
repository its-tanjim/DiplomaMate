import { apiFetch } from '../../services/apiClient';
import { LiquidFillLoader } from '../LiquidFillLoader';
import { buildGazetteResultView } from '../../utils/gazetteResultView';
import { resolveStrictTechnology } from '../../data/directoryData';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import html2canvas from 'html2canvas';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { useApp } from '../../context/AppContext';
import { useLanguage } from '../../context/LanguageContext';
import {
  ArrowLeft,
  Search,
  Users,
  Award,
  CheckCircle2,
  AlertTriangle,
  Database,
  ShieldCheck,
  Info,
  RefreshCw,
  Hash,
  BarChart3,
  Calendar,
  GraduationCap,
  Clock,
  Save,
  Copy,
  Download,
  Share2
} from 'lucide-react';
import {
  BtebResultBatch,
  GroupResultItem,
  GroupResultAnalytics,
  SemesterNumber,
  BtebRegulation,
  BtebExamType
} from '../../types';

type MainViewMode = 'search' | 'gazette';

// v1.0.59 — gazette-only BTEB result, as returned (validated) by
// GET /api/results/gazette?roll=<roll>. The server parses BTEB's own
// published gazette PDFs (bteb.gov.bd) and returns the same shape the
// old native page used. Gazettes publish NO subject marks
// and NO CGPA — so this page never shows either, and never computes a
// CGPA from partial semester GPAs.
type GazetteSubject = {
  subCode: number | string;
  subName?: string;
  type: string;
  originSemester?: number;
  passed: boolean;
};
type GazettePublication = {
  publishedDate?: string;
  date?: string;
  fileName?: string;
  gpa?: number;
  promotionType?: string;
  republished?: boolean;
  subjects: GazetteSubject[];
};
type GazetteSemester = {
  semester: number;
  status: string;
  gpa?: number;
  promoted?: boolean;
  /** GPA ladder as printed (semester -> GPA or 'ref'). v1.0.63. */
  gpaBySemester?: { [semester: number]: number | 'ref' };
  publications: GazettePublication[];
};
type GazetteResult = {
  roll: number | string;
  regulation: number | string;
  curriculumId: string;
  /** Board-published CGPA (manual CGPA publications only). */
  cgpa?: { value: number; publishedDate?: string; fileName?: string };
  institute: { code?: number | string; district: string; name: string; districtBn?: string; nameBn?: string };
  currentFailedSubjects: GazetteSubject[];
  semesterResults: GazetteSemester[];
  latestResults?: unknown;
};
type WorkspaceTab = 'individual' | 'group' | 'batches';
type GroupSortField = 'roll_asc' | 'roll_desc' | 'gpa_desc' | 'gpa_asc' | 'status';
type GroupStatusFilter = 'ALL' | 'PASSED' | 'REFERRED' | 'NOT_FOUND';
type GazetteReason = 'invalid_roll' | 'not_found' | 'not_indexed' | 'upstream_unavailable';

// DiplomaMate shows Diploma in Engineering results (plus the Allied
// rescrutiny records the gazette index carries, labelled as Allied).
// There is no curriculum picker anywhere in this flow.
const DIPLOMA_CURRICULUM_ID = 'diploma_in_engineering';
const DIPLOMA_CURRICULUM_LABEL = 'Diploma in Engineering';
const RESULT_LOOKUP_TIMEOUT_MS = 15_000;

// Offline cache: the last successfully viewed gazette result, saved
// on-device so a student can re-open it with no internet.
const GAZETTE_CACHE_KEY = 'diplomamate_last_gazette_result';
type CachedGazetteResult = { roll: string; data: GazetteResult; fetchedAt: string };

function loadCachedGazetteResult(): CachedGazetteResult | null {
  try {
    const raw = localStorage.getItem(GAZETTE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedGazetteResult;
    if (!parsed || typeof parsed.roll !== 'string' || !parsed.data || typeof parsed.fetchedAt !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveCachedGazetteResult(roll: string, data: GazetteResult): void {
  try {
    const payload: CachedGazetteResult = { roll, data, fetchedAt: new Date().toISOString() };
    localStorage.setItem(GAZETTE_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // Storage full / private mode — the offline cache is best-effort.
  }
}

type ResultLookupTransportFailure = 'timeout' | 'network' | 'request';

class ResultLookupRequestError extends Error {
  constructor(
    message: string,
    readonly failure: ResultLookupTransportFailure
  ) {
    super(message);
    this.name = 'ResultLookupRequestError';
  }
}

function normalizeRollInput(raw: string): string {
  const banglaDigits = '০১২৩৪৫৬৭৮৯';
  return String(raw || '')
    .trim()
    .replace(/[০-৯]/g, ch => String(banglaDigits.indexOf(ch)))
    .replace(/[\s\-_]+/g, '');
}

// Fail-closed validation of the gazette payload: the native page is shown
// ONLY for a complete result for THIS roll. Anything else is treated as
// unavailable — never a wrong or half-built result page.
function isValidGazetteResult(data: unknown, roll: string): data is GazetteResult {
  if (!data || typeof data !== 'object') return false;
  const r = data as GazetteResult;
  if (String(r.roll) !== roll) return false;
  if (!r.institute || typeof r.institute.name !== 'string' || !r.institute.name.trim()) return false;
  if (!Array.isArray(r.semesterResults) || r.semesterResults.length === 0) return false;
  if (!Array.isArray(r.currentFailedSubjects)) return false;
  for (const sem of r.semesterResults) {
    if (typeof sem.semester !== 'number' || typeof sem.status !== 'string' || !Array.isArray(sem.publications)) return false;
    for (const pub of sem.publications) {
      if (typeof pub.publishedDate !== 'string' && typeof pub.date !== 'string') return false;
      if (!Array.isArray(pub.subjects)) return false;
    }
  }
  return true;
}

export const BTEBResultsScreen: React.FC = () => {
  const { userProfile, setActiveScreen, showToast } = useApp();
  const { t } = useLanguage();

  // View state: 'search' or 'gazette' (the native gazette result page)
  const [viewMode, setViewMode] = useState<MainViewMode>('search');
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('individual');

  // v1.0.59 — gazette result for the 'gazette' view.
  const [gazetteResult, setGazetteResult] = useState<GazetteResult | null>(null);
  // When the result on screen came from the offline cache, its saved time.
  const [gazetteCachedAt, setGazetteCachedAt] = useState<string | null>(null);
  const [isShowingCached, setIsShowingCached] = useState(false);
  // Roll of the saved result, so the search view can say what is available offline.
  const [cachedRoll, setCachedRoll] = useState<string | null>(() => loadCachedGazetteResult()?.roll ?? null);

  // v1.0.68 — result export (Save / Copy / Download / Share). While an
  // export runs, a hidden plain-styled copy of the result is rendered
  // (exportRef) for html2canvas — the live page uses Tailwind v4
  // (oklch colours), which html2canvas cannot parse, so the export
  // node uses inline hex styles only.
  const [exportBusy, setExportBusy] = useState<null | 'save' | 'copy' | 'download' | 'share'>(null);
  const exportRef = useRef<HTMLDivElement>(null);

  // Online/offline detection: navigator.onLine + online/offline events,
  // with a fetch-failure fallback in handleViewResult.
  const [isOnline, setIsOnline] = useState<boolean>(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));

  // Search input state
  const [rollInput, setRollInput] = useState<string>(userProfile.boardRoll || '');
  const isResultLookupInProgress = useRef(false);

  // Result retrieval status distinguishes missing gazette data from transport/service failures.
  const [searchStatus, setSearchStatus] = useState<
    | 'idle'
    | 'loading'
    | 'gazette_reason'
    | 'offline'
    | 'error'
    | 'rate_limited'
    | 'timeout'
    | 'network_error'
    | 'service_unavailable'
  >('idle');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [notFoundRoll, setNotFoundRoll] = useState<string>('');
  const [gazetteReason, setGazetteReason] = useState<GazetteReason | null>(null);

  // Published batches metadata from backend
  const [batches, setBatches] = useState<BtebResultBatch[]>([]);
  const [totalRecordsInDb, setTotalRecordsInDb] = useState<number>(0);
  const [isLoadingBatches, setIsLoadingBatches] = useState<boolean>(true);

  // Group search state
  const [groupRollInput, setGroupRollInput] = useState<string>('');
  const [groupSemester, setGroupSemester] = useState<string>('all');
  const [groupRegulation, setGroupRegulation] = useState<string>('all');
  const [groupExamYear, setGroupExamYear] = useState<string>('all');
  const [groupExamType, setGroupExamType] = useState<string>('all');
  const [isSearchingGroup, setIsSearchingGroup] = useState<boolean>(false);
  const [groupResultData, setGroupResultData] = useState<{
    items: GroupResultItem[];
    analytics: GroupResultAnalytics;
    invalidTokens: string[];
    truncated: boolean;
    totalBatchesInDatabase: number;
  } | null>(null);
  const [groupError, setGroupError] = useState<string>('');
  const [groupSort, setGroupSort] = useState<GroupSortField>('roll_asc');
  const [groupFilter, setGroupFilter] = useState<GroupStatusFilter>('ALL');
  const [expandedGroupRoll, setExpandedGroupRoll] = useState<string | null>(null);

  const semestersList: SemesterNumber[] = [1, 2, 3, 4, 5, 6, 7, 8];
  const regulationsList: BtebRegulation[] = ['2022', '2016', '2010'];
  const examTypesList: BtebExamType[] = ['Regular', 'Irregular', 'Improvement'];

  const requestResultLookup = async (url: string): Promise<{ response: Response; data: any }> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      let timedOut = false;
      const timeoutId = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, RESULT_LOOKUP_TIMEOUT_MS);

      try {
        const response = await apiFetch(url, { signal: controller.signal });
        let data: any = null;
        try {
          data = await response.json();
        } catch (error) {
          if (controller.signal.aborted) throw error;
          if (!(error instanceof SyntaxError)) throw error;
        }
        return { response, data };
      } catch (error) {
        const failure: ResultLookupTransportFailure =
          timedOut || (error instanceof Error && error.name === 'AbortError')
            ? 'timeout'
            : error instanceof TypeError
              ? 'network'
              : 'request';

        if (attempt === 0 && (failure === 'timeout' || failure === 'network')) {
          continue;
        }

        const message =
          failure === 'timeout'
            ? t('results.lookupTimeout')
            : failure === 'network'
              ? t('results.lookupNoConnect')
              : t('results.lookupUnreadable');
        throw new ResultLookupRequestError(message, failure);
      } finally {
        window.clearTimeout(timeoutId);
      }
    }

    throw new ResultLookupRequestError(t('results.lookupNoConnect'), 'network');
  };

  // Fetch batches
  const fetchBatches = async () => {
    setIsLoadingBatches(true);
    try {
      const res = await apiFetch('/api/results/batches');
      const data = await res.json();
      if (data.success) {
        setBatches(data.batches || []);
        setTotalRecordsInDb(data.totalStudentRecords || 0);
      }
    } catch (err) {
      console.error('Failed to load BTEB result batches:', err);
    } finally {
      setIsLoadingBatches(false);
    }
  };

  useEffect(() => {
    fetchBatches();
  }, []);

  useEffect(() => {
    const goOnline = () => setIsOnline(true);
    const goOffline = () => setIsOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  // Opening the screen with no internet: show the last saved gazette
  // result (if one exists) with its saved date, instead of an empty page.
  useEffect(() => {
    if (!navigator.onLine) {
      const cached = loadCachedGazetteResult();
      if (cached && isValidGazetteResult(cached.data, cached.roll)) {
        setGazetteResult(cached.data);
        setGazetteCachedAt(cached.fetchedAt);
        setIsShowingCached(true);
        setViewMode('gazette');
      }
    }
    // Run once on mount — the cached result is only a starting view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Show a validated gazette result, marking whether it came from the
  // offline cache (and when it was saved).
  const openGazetteResult = (result: GazetteResult, cachedAt: string | null) => {
    setGazetteResult(result);
    setGazetteCachedAt(cachedAt);
    setIsShowingCached(cachedAt !== null);
    setViewMode('gazette');
    setSearchStatus('idle');
  };

  // Main gazette lookup handler — roll only. The endpoint always answers
  // HTTP 200 {success, available, reason?, data?}; available:false is a
  // plain message per reason, never a portal or a blank view.
  const handleViewResult = async (overrideRoll?: string) => {
    if (isResultLookupInProgress.current) return;

    const rawTarget = overrideRoll !== undefined ? overrideRoll : rollInput;
    const targetRoll = normalizeRollInput(rawTarget);

    if (overrideRoll !== undefined) setRollInput(targetRoll);

    setErrorMessage('');
    setGazetteReason(null);

    if (!targetRoll || !/^\d{4,8}$/.test(targetRoll)) {
      setSearchStatus('error');
      setErrorMessage(t('results.errInvalidRoll'));
      return;
    }

    // Offline: serve the saved result for this roll, if one exists.
    if (!navigator.onLine) {
      const cached = loadCachedGazetteResult();
      if (cached && cached.roll === targetRoll && isValidGazetteResult(cached.data, cached.roll)) {
        openGazetteResult(cached.data, cached.fetchedAt);
      } else {
        setSearchStatus('offline');
        setNotFoundRoll(targetRoll);
      }
      return;
    }

    isResultLookupInProgress.current = true;
    setSearchStatus('loading');
    setNotFoundRoll('');

    try {
      const params = new URLSearchParams({
        roll: targetRoll,
        curriculum: DIPLOMA_CURRICULUM_ID
      });

      const { response: res, data } = await requestResultLookup(`/api/results/gazette?${params.toString()}`);

      if (res.status === 429 || data?.rateLimited) {
        setSearchStatus('rate_limited');
        setErrorMessage(data?.error || t('results.rateLimitedFallback'));
        return;
      }

      if (data?.success === true && data?.available === true && isValidGazetteResult(data.data, targetRoll)) {
        saveCachedGazetteResult(targetRoll, data.data);
        setCachedRoll(targetRoll);
        openGazetteResult(data.data, null);
        showToast(`${t('results.loadedPrefix')} ${targetRoll} ${t('results.loadedSuffix')}`);
        return;
      }

      if (data?.success === true && data?.available === false) {
        const reason = typeof data.reason === 'string' ? data.reason : 'upstream_unavailable';
        if (reason === 'invalid_roll') {
          setSearchStatus('error');
          setErrorMessage(t('results.gazetteInvalidRoll'));
          return;
        }
        setGazetteReason(
          reason === 'not_found' || reason === 'not_indexed' || reason === 'upstream_unavailable'
            ? reason
            : 'upstream_unavailable'
        );
        setSearchStatus('gazette_reason');
        setNotFoundRoll(targetRoll);
        return;
      }

      if (!res.ok) {
        console.error(`BTEB gazette API returned HTTP ${res.status}:`, data?.error || 'No error details returned.');
        if (res.status >= 500) {
          setSearchStatus('service_unavailable');
          setErrorMessage(data?.error || t('results.serviceUnavailable'));
        } else {
          setSearchStatus('error');
          setErrorMessage(data?.error || `${t('results.httpErrorPrefix')} ${res.status}${t('results.httpErrorSuffix')}`);
        }
        return;
      }

      setSearchStatus('error');
      setErrorMessage(t('results.lookupUnreadableLater'));
    } catch (err) {
      // Transport failure after the retries: fall back to the saved
      // result for this roll when one exists, so a flaky connection
      // still shows the last good result with its saved date.
      const cached = loadCachedGazetteResult();
      if (cached && cached.roll === targetRoll && isValidGazetteResult(cached.data, cached.roll)) {
        openGazetteResult(cached.data, cached.fetchedAt);
        return;
      }
      const failure = err instanceof ResultLookupRequestError ? err.failure : 'request';
      const reason = err instanceof Error ? err.message : t('results.unknownLookupError');
      console.error('BTEB gazette lookup request failed:', reason);
      if (failure === 'timeout') {
        setSearchStatus('timeout');
        setErrorMessage(t('results.timeoutRetry'));
      } else if (failure === 'network') {
        setSearchStatus('network_error');
        setErrorMessage(t('results.networkRetry'));
      } else {
        setSearchStatus('error');
        setErrorMessage(reason);
      }
    } finally {
      isResultLookupInProgress.current = false;
    }
  };

  const handleGroupSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setGroupError('');
    if (!groupRollInput.trim()) {
      setGroupError(t('results.groupErrEmpty'));
      return;
    }

    setIsSearchingGroup(true);
    try {
      const res = await apiFetch('/api/results/group', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rollInput: groupRollInput,
          semester: groupSemester,
          regulation: groupRegulation,
          examYear: groupExamYear,
          examType: groupExamType
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setGroupError(data.error || t('results.groupQueryFailed'));
      } else {
        setGroupResultData(data);
        setExpandedGroupRoll(null);
      }
    } catch {
      setGroupError(t('results.groupNetworkError'));
    } finally {
      setIsSearchingGroup(false);
    }
  };

  // Group-search suggestions come only from real data. The previous
  // hardcoded roll list (and the invented seed roster) was removed in the
  // 2026-11-26 compliance pass: no gazette roll list is available on the
  // client, so only the signed-in user's own board roll is pre-filled.
  // Any other rolls must be typed in manually.
  const handleLoadSectionRosterRolls = () => {
    const combined = userProfile.boardRoll ? [userProfile.boardRoll] : [];
    setGroupRollInput(combined.join(', '));
    setGroupSemester('all');
    setGroupRegulation('all');
    showToast(
      combined.length
        ? t('results.toastRosterLoaded')
        : t('results.toastNoRoster')
    );
  };

  const formatOrdinal = (num: number) => {
    if (num === 1) return t('semester.ordinal1st');
    if (num === 2) return t('semester.ordinal2nd');
    if (num === 3) return t('semester.ordinal3rd');
    return `${num}${t('semester.ordinalTh')}`;
  };

  // Live preview of count in group box (supports Bangla numerals too)
  const parsedGroupPreviewCount = useMemo(() => {
    if (!groupRollInput.trim()) return 0;
    const banglaDigits = '০১২৩৪৫৬৭৮৯';
    const normalizedInput = groupRollInput.replace(/[০-৯]/g, ch => String(banglaDigits.indexOf(ch)));
    const set = new Set<string>();
    const segments = normalizedInput.split(/[\n,;]+/).map(s => s.trim()).filter(Boolean);
    for (const seg of segments) {
      const m = seg.match(/^(\d{4,8})\s*-\s*(\d{4,8})$/);
      if (m) {
        const s = parseInt(m[1], 10);
        const e = parseInt(m[2], 10);
        if (e >= s && e - s <= 500) {
          for (let r = s; r <= e && set.size < 150; r++) {
            set.add(String(r));
          }
        }
      } else {
        const toks = seg.split(/\s+/).filter(Boolean);
        for (const t of toks) {
          const clean = normalizeRollInput(t);
          if (/^\d{4,8}$/.test(clean) && set.size < 150) {
            set.add(clean);
          }
        }
      }
    }
    return set.size;
  }, [groupRollInput]);

  const formatCachedDate = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  };

  // ============================================================================
  // VIEW MODE: NATIVE GAZETTE RESULT PAGE (v1.0.59) — the roll's result
  // rendered by DiplomaMate itself from validated server JSON
  // (GET /api/results/gazette). No embedded portal, no captcha.
  // Shown ONLY when the server answered available:true with a complete
  // validated result (or when the saved on-device copy is shown offline),
  // so this page can never show a wrong or half-built result. No CGPA
  // and no subject marks are shown: gazettes publish neither, and
  // computing a CGPA from partial semester GPAs is proven wrong.
  // ============================================================================
  if (viewMode === 'gazette' && gazetteResult) {
    const native = gazetteResult;
    // v1.0.62 — Result Zone format view-model: full semester subject
    // lists from the catalog, "Not yet graded" for the next semester.
    // The student's own technology (from their profile) beats guessing
    // from codes — common subjects (Mathematics, English) appear in
    // many technologies, so code inference alone often returns null
    // and the full lists collapse. Only for the student's own roll;
    // any other roll keeps code inference.
    const selfTechnology =
      String(native.roll) === String(userProfile.boardRoll || '')
        ? resolveStrictTechnology(userProfile.department ?? null)?.name ?? null
        : null;
    const view = buildGazetteResultView(native, selfTechnology);
    const failedNow = view.yetToPass;
    const isAlliedResult = native.curriculumId === 'allied';
    const curriculumLabel = isAlliedResult
      ? t('results.gazetteCurriculumAllied')
      : DIPLOMA_CURRICULUM_LABEL;
    const formatPubDate = (iso: string) => {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return iso;
      return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
    };

    // ---- v1.0.68: result export (Save / Copy / Download / Share) ----
    const resultFileName = `DiplomaMate-Result-${native.roll}.png`;
    const failedCountForSemester = (sem: { subjects: { status: string }[] }) =>
      sem.subjects.filter((s) => s.status === 'failed').length;

    // Plain-text summary for Copy / Share (same facts as the page,
    // never anything the gazette did not say).
    const buildResultText = () => {
      const lines: string[] = [
        `DiplomaMate — BTEB Result`,
        `${t('results.boardRollNumberLabel')}: ${native.roll}`,
        `${curriculumLabel} · ${t('results.gazetteRegulation')} ${native.regulation}`,
        native.institute.name,
        failedNow.length > 0
          ? `${failedNow.length} ${t('results.gazetteYetToPass')}`
          : t('results.gazetteAllPassed')
      ];
      if (view.cgpa) {
        lines.push(
          `${t('results.gazetteCgpa')} ${view.cgpa.value.toFixed(2)} — ${t('results.gazetteCgpaNote')}` +
            (view.cgpa.publishedDate ? ` · ${t('results.gazettePublished')}: ${formatPubDate(view.cgpa.publishedDate)}` : '')
        );
      }
      for (const sem of view.semesters) {
        const isPassed = sem.status === 'passed';
        const failedCount = failedCountForSemester(sem);
        const head =
          `${formatOrdinal(sem.semester)} ${t('results.semesterWord')} — ` +
          (sem.published
            ? isPassed
              ? `${t('results.gazettePassed')}${typeof sem.gpa === 'number' ? ` · ${t('results.gazetteGpa')} ${sem.gpa.toFixed(2)}` : ''}`
              : failedCount > 0
                ? `${failedCount} ${t('results.gazetteYetToPass')}`
                : sem.status
            : t('results.gazetteNotYetGraded'));
        lines.push(head);
        if (!isPassed) {
          for (const sub of sem.subjects) {
            const originTag =
              sub.originSemester >= 1 && sub.originSemester !== sem.semester
                ? ` · ${formatOrdinal(sub.originSemester)} ${t('results.semesterWord')}`
                : '';
            const componentTag =
              sub.status === 'failed' && sub.failedComponent === 'practical'
                ? ` · ${t('results.gazetteFailedPractical')}`
                : sub.status === 'failed' && sub.failedComponent === 'both'
                  ? ` · ${t('results.gazetteFailedBoth')}`
                  : '';
            lines.push(`  ${sub.code} ${sub.name} — ${sub.status === 'failed' ? t('results.gazetteYetToPassBadge') : sub.status === 'not_graded' ? t('results.gazetteNotYetGraded') : t('results.gazettePassed')}${originTag}${componentTag}`);
          }
        }
      }
      // Still-referred subjects from earlier semesters (v1.0.81): each
      // with its origin semester, never hidden inside the latest card.
      if (view.stillReferredOrphans.length > 0) {
        lines.push(t('results.gazetteStillReferred'));
        for (const sub of view.stillReferredOrphans) {
          lines.push(
            `  ${sub.code} ${sub.name} — ${formatOrdinal(sub.originSemester)} ${t('results.semesterWord')} — ${t('results.gazetteYetToPassBadge')}`
          );
        }
      }
      if (view.gpaHistory.length > 0 || view.gaps.length > 0) {
        lines.push(t('results.gazettePreviousSemesters'));
        for (const row of view.gpaHistory) {
          lines.push(
            `  ${formatOrdinal(row.semester)} ${t('results.semesterWord')} — ` +
              (row.status === 'referred'
                ? t('results.gazetteReferred')
                : `${t('results.gazettePassed')}${typeof row.gpa === 'number' ? ` · ${t('results.gazetteGpa')} ${row.gpa.toFixed(2)}` : ''}`)
          );
        }
        for (const n of view.gaps) {
          lines.push(`  ${formatOrdinal(n)} ${t('results.semesterWord')} — ${t('results.gazetteGapNotIndexed')}`);
        }
      }
      lines.push(t('results.gazetteSourceCredit'));
      return lines.join('\n');
    };

    // Render the hidden export node to a PNG blob (scale 2 = crisp on
    // phones). The node only exists while exportBusy is set.
    const renderResultPng = async (): Promise<Blob | null> => {
      // Let React mount the export node first.
      await new Promise((resolve) => setTimeout(resolve, 80));
      const node = exportRef.current;
      if (!node) return null;
      const canvas = await html2canvas(node, { backgroundColor: '#ffffff', scale: 2, logging: false });
      return await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
    };

    const blobToBase64 = (blob: Blob): Promise<string> =>
      new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result || '');
          resolve(result.includes('base64,') ? result.split('base64,')[1] : result);
        };
        reader.onerror = () => reject(new Error('Could not read file.'));
        reader.readAsDataURL(blob);
      });

    const handleSaveResult = async () => {
      if (exportBusy) return;
      setExportBusy('save');
      try {
        const blob = await renderResultPng();
        if (!blob) throw new Error('no image');
        if (Capacitor.isNativePlatform()) {
          const base64 = await blobToBase64(blob);
          try {
            await Filesystem.writeFile({
              path: `Download/${resultFileName}`,
              data: base64,
              directory: Directory.Documents
            });
          } catch {
            await Filesystem.writeFile({ path: resultFileName, data: base64, directory: Directory.Data });
          }
          showToast(t('results.gazetteResultImageSaved'));
        } else {
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = resultFileName;
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
          URL.revokeObjectURL(url);
          showToast(t('results.gazetteResultImageDownloaded'));
        }
      } catch (err) {
        console.warn('Save result failed:', err);
        showToast(t('results.gazetteExportFailed'));
      } finally {
        setExportBusy(null);
      }
    };

    const handleDownloadResult = async () => {
      if (exportBusy) return;
      setExportBusy('download');
      try {
        const blob = await renderResultPng();
        if (!blob) throw new Error('no image');
        if (Capacitor.isNativePlatform()) {
          // Inside the WebView an anchor download does nothing, so the
          // file goes to the app cache and the system sheet opens it —
          // the same pattern the app uses for document downloads.
          const base64 = await blobToBase64(blob);
          const saved = await Filesystem.writeFile({ path: resultFileName, data: base64, directory: Directory.Cache });
          await Share.share({ title: resultFileName, url: saved.uri, dialogTitle: resultFileName });
          showToast(t('results.gazetteResultImageDownloaded'));
        } else {
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = resultFileName;
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
          URL.revokeObjectURL(url);
          showToast(t('results.gazetteResultImageDownloaded'));
        }
      } catch (err) {
        console.warn('Download result failed:', err);
        showToast(t('results.gazetteExportFailed'));
      } finally {
        setExportBusy(null);
      }
    };

    const handleCopyResult = async () => {
      if (exportBusy) return;
      setExportBusy('copy');
      try {
        const text = buildResultText();
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          const ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        }
        showToast(t('results.gazetteResultCopied'));
      } catch (err) {
        console.warn('Copy result failed:', err);
        showToast(t('results.gazetteExportFailed'));
      } finally {
        setExportBusy(null);
      }
    };

    const handleShareResult = async () => {
      if (exportBusy) return;
      setExportBusy('share');
      try {
        const text = buildResultText();
        if (Capacitor.isNativePlatform()) {
          const blob = await renderResultPng();
          if (!blob) throw new Error('no image');
          const base64 = await blobToBase64(blob);
          const saved = await Filesystem.writeFile({ path: resultFileName, data: base64, directory: Directory.Cache });
          await Share.share({ title: resultFileName, text, files: [saved.uri], dialogTitle: resultFileName });
          showToast(t('results.gazetteResultShared'));
        } else if (typeof navigator.share === 'function') {
          await navigator.share({ title: `DiplomaMate — ${native.roll}`, text });
          showToast(t('results.gazetteResultShared'));
        } else {
          await navigator.clipboard.writeText(text);
          showToast(t('results.gazetteShareFallbackCopied'));
        }
      } catch (err) {
        console.warn('Share result failed:', err);
        showToast(t('results.gazetteExportFailed'));
      } finally {
        setExportBusy(null);
      }
    };
    return (
      <div className="space-y-4 pb-12">
        {/* Navigation & Action Bar */}
        <div className="bg-surface rounded-2xl border border-slate-200/90 p-3 shadow-xs flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setGazetteResult(null);
                setGazetteCachedAt(null);
                setIsShowingCached(false);
                setViewMode('search');
              }}
              className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center font-bold text-xs gap-1.5 cursor-pointer"
              title={t('results.returnToSearchTitle')}
            >
              <ArrowLeft aria-hidden="true" className="w-4 h-4" />
              <span>{t('results.backToSearch')}</span>
            </button>
            <span className="text-xs font-semibold text-slate-500 hidden sm:inline">
              {t('results.gazetteViewingFor')} <strong className="font-mono text-text-primary">{native.roll}</strong>
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleViewResult(String(native.roll))}
              disabled={searchStatus === 'loading'}
              className="px-3 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-70"
            >
              <RefreshCw aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('results.gazetteCheckAgain')}</span>
            </button>
          </div>
        </div>

        {/* Offline notice — this result came from the on-device cache.
            One tap re-checks the live gazette for the same roll, so a
            stale saved copy is never the end of the story. */}
        {isShowingCached && gazetteCachedAt && (
          <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 shadow-xs space-y-1.5" role="status">
            <p className="text-xs font-bold text-amber-950 flex items-start gap-2">
              <AlertTriangle aria-hidden="true" className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>{t('results.gazetteOfflineSaved')}</span>
            </p>
            <p className="text-xs text-amber-900/90 leading-relaxed">
              {t('results.gazetteLastUpdated')} <strong>{formatCachedDate(gazetteCachedAt)}</strong>
            </p>
            <button
              type="button"
              onClick={() => void handleViewResult(String(native.roll))}
              className="mt-1 min-h-[36px] px-3 rounded-xl bg-amber-600 text-white text-xs font-bold"
            >
              {t('results.gazetteCheckAgain')}
            </button>
          </div>
        )}

        {/* Source attribution — the result below comes from BTEB's official gazette */}
        <div className="rounded-2xl border border-teal-200 bg-teal-50 p-4 shadow-xs space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-teal-600 text-white text-[11px] font-extrabold tracking-wide">
              <Award aria-hidden="true" className="w-3.5 h-3.5" />
              BTEB OFFICIAL GAZETTE
            </span>
            {!isAlliedResult && (
              <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-blue-600 text-white text-[11px] font-extrabold tracking-wide">
                {t('results.diplomaOnlyBadge')}
              </span>
            )}
          </div>
          <p className="text-[11px] font-semibold text-teal-800">
            {t('results.gazetteSourceCredit')}
          </p>
        </div>

        {/* Result header (v1.0.68 mockup layout): roll first, then
            regulation + institute, with Save / Copy / Download / Share.
            No GPA/CGPA buttons — gazettes publish no CGPA and no
            subject marks; no "Bd" tag — the catalog has no such field. */}
        <div className="bg-surface rounded-2xl border border-slate-200/90 p-4 sm:p-5 shadow-xs">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h1 className="text-2xl font-extrabold tracking-tight text-text-primary font-mono">{native.roll}</h1>
              <p className="text-sm text-slate-500 mt-1">
                {curriculumLabel} · {t('results.gazetteRegulation')} {native.regulation}
              </p>
              <p className="text-sm text-slate-500 mt-0.5">{native.institute.name}</p>
              <p className="text-xs text-slate-400 mt-0.5">
                {t('results.gazetteInstituteCode')}: <span className="font-mono font-semibold text-slate-500">{native.institute.code ?? '—'}</span> · {native.institute.district}
              </p>
            </div>
            <div className="flex flex-wrap gap-2 print:hidden">
              <button
                type="button"
                onClick={() => void handleSaveResult()}
                disabled={exportBusy !== null}
                className="min-h-[40px] px-3 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-sm font-semibold transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
              >
                <Save aria-hidden="true" className="w-4 h-4" />
                <span>{t('results.gazetteSave')}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopyResult()}
                disabled={exportBusy !== null}
                className="min-h-[40px] px-3 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-sm font-semibold transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
              >
                <Copy aria-hidden="true" className="w-4 h-4" />
                <span>{t('results.gazetteCopy')}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleDownloadResult()}
                disabled={exportBusy !== null}
                className="min-h-[40px] px-3 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-sm font-semibold transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
              >
                <Download aria-hidden="true" className="w-4 h-4" />
                <span>{t('results.gazetteDownload')}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleShareResult()}
                disabled={exportBusy !== null}
                className="min-h-[40px] px-3 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-sm font-semibold transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
              >
                <Share2 aria-hidden="true" className="w-4 h-4" />
                <span>{t('results.gazetteShare')}</span>
              </button>
            </div>
          </div>
        </div>

        {/* Yet-to-pass alert banner */}
        {failedNow.length > 0 ? (
          <div className="rounded-2xl bg-rose-100 border border-rose-200 px-4 py-3 text-center shadow-xs" role="status">
            <p className="text-sm font-bold text-rose-700">
              {failedNow.length} {t('results.gazetteYetToPass')}
            </p>
          </div>
        ) : (
          <div className="rounded-2xl bg-emerald-50 border border-emerald-200 px-4 py-3 shadow-xs flex items-center justify-center gap-2" role="status">
            <CheckCircle2 aria-hidden="true" className="w-4 h-4 text-emerald-600 shrink-0" />
            <p className="text-sm font-bold text-emerald-700">{t('results.gazetteAllPassed')}</p>
          </div>
        )}

        {/* Board-published CGPA (manual CGPA publications only) —
            shown as CGPA with its provenance, never as a semester GPA. */}
        {view.cgpa && (
          <div className="bg-surface rounded-2xl border border-teal-200 p-4 sm:p-5 shadow-xs flex flex-wrap items-center justify-between gap-3" role="status">
            <div>
              <p className="text-[11px] font-extrabold tracking-widest text-teal-700 uppercase">
                {t('results.gazetteCgpa')}
              </p>
              <p className="text-3xl font-extrabold text-teal-700 mt-0.5">{view.cgpa.value.toFixed(2)}</p>
            </div>
            <p className="text-xs text-slate-500 max-w-xs">
              {t('results.gazetteCgpaNote')}
              {view.cgpa.publishedDate
                ? ` · ${t('results.gazettePublished')}: ${formatPubDate(view.cgpa.publishedDate)}`
                : ''}
            </p>
          </div>
        )}

        {/* Per-semester result cards (newest first) — v1.0.68 mockup
            layout: header chips (Promoted / Passed / "N subjects yet
            to pass"), one attempt block with its published date,
            subject rows (code, name red when failed, Theory /
            Practical tag). A passed semester shows only its GPA —
            no subject list. The next semester still shows all
            subjects as "Not yet graded". */}
        {view.semesters.map((sem) => {
          const isPassed = sem.status === 'passed';
          const isNotGraded = !sem.published;
          const failedCount = failedCountForSemester(sem);
          // The gazette says a student is promoted when the publication
          // marks it so; a passed semester below the final one is a
          // promotion by definition. A failed semester shows the badge
          // only when the gazette itself says promoted.
          const isPromoted =
            sem.promoted === true ||
            (isPassed && sem.semester < 8);
          return (
            <div key={sem.semester} className="dm-card p-4 sm:p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-bold text-base text-text-primary flex items-center gap-2">
                  <span className="w-8 h-8 rounded-lg bg-blue-50 text-brand-blue flex items-center justify-center text-xs font-extrabold">{sem.semester}</span>
                  {formatOrdinal(sem.semester)} {t('results.semesterWord')}
                </h3>
                <div className="flex flex-wrap items-center gap-1.5">
                  {isNotGraded ? (
                    <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-pink-100 text-pink-800 text-[11px] font-extrabold">
                      {t('results.gazetteNotYetGraded')}
                    </span>
                  ) : isPassed ? (
                    <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 text-[11px] font-extrabold">
                      {t('results.gazettePassed')}
                    </span>
                  ) : failedCount > 0 ? (
                    <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-rose-100 text-rose-800 text-[11px] font-extrabold">
                      {failedCount} {t('results.gazetteYetToPass')}
                    </span>
                  ) : null}
                  {isPromoted && (
                    <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-teal-100 text-teal-800 text-[11px] font-extrabold">
                      {t('results.gazettePromoted')}
                    </span>
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 overflow-hidden">
                {sem.published && sem.publishedDate ? (
                  <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
                    <Calendar aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                    <span>{t('results.gazettePublished')}: <strong className="text-slate-700">{formatPubDate(sem.publishedDate)}</strong></span>
                  </div>
                ) : (
                  <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
                    <Clock aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                    <span>{t('results.gazetteNotPublishedYet')}</span>
                  </div>
                )}
                {isPassed ? (
                  typeof sem.gpa === 'number' ? (
                    <p className="px-3 py-3 text-xl font-bold text-emerald-700">
                      {t('results.gazetteGpa')} {sem.gpa.toFixed(2)}
                    </p>
                  ) : (
                    <p className="px-3 py-2 text-xs text-emerald-700 flex items-center gap-1.5">
                      <CheckCircle2 aria-hidden="true" className="w-3.5 h-3.5" />
                      {t('results.gazetteAllPassed')}
                    </p>
                  )
                ) : sem.subjects.length > 0 ? (
                  <ul className="divide-y divide-slate-100">
                    {sem.subjects.map((sub) => {
                      // Subject-type tag (passed rows only): what kind of
                      // subject this is. Failed rows never show it — the
                      // failed component comes from the gazette's own
                      // marker only (failedComponent), never from the
                      // curriculum type and never defaulted to theory.
                      const typeLabel = sub.type === 'P'
                        ? t('results.gazettePractical')
                        : sub.type === 'T,P'
                          ? `${t('results.gazetteTheory')} & ${t('results.gazettePractical')}`
                          : t('results.gazetteTheory');
                      const isFailed = sub.status === 'failed';
                      const isCarried = sub.originSemester >= 1 && sub.originSemester !== sem.semester;
                      return (
                        <li key={`${sub.code}-${sub.originSemester}`} className="px-3 py-2 flex items-center gap-2.5">
                          <code className="text-[13px] text-slate-500 font-mono shrink-0 w-[52px]">{sub.code}</code>
                          <span className={`flex-1 min-w-0 text-[15px] truncate ${isFailed ? 'text-rose-700 font-semibold' : 'text-text-primary'}`}>
                            {sub.name}
                          </span>
                          {isCarried && (
                            <span className="shrink-0 inline-flex items-center px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[11px] font-bold">
                              {formatOrdinal(sub.originSemester)} {t('results.semesterWord')}
                            </span>
                          )}
                          {sub.status === 'not_graded' ? (
                            <span className="shrink-0 inline-flex items-center px-2 py-0.5 rounded-full bg-pink-100 text-pink-800 text-[11px] font-bold">
                              {t('results.gazetteNotYetGraded')}
                            </span>
                          ) : isFailed ? (
                            sub.failedComponent === 'practical' ? (
                              <span className="shrink-0 inline-flex items-center px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[11px] font-bold">
                                {t('results.gazetteFailedPractical')}
                              </span>
                            ) : sub.failedComponent === 'both' ? (
                              <span className="shrink-0 inline-flex items-center px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[11px] font-bold">
                                {t('results.gazetteFailedBoth')}
                              </span>
                            ) : null
                          ) : (
                            <span className="shrink-0 text-xs text-slate-500 border border-slate-200 rounded-md px-1.5 py-0.5">
                              {typeLabel}
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="px-3 py-2 text-xs text-emerald-700 flex items-center gap-1.5">
                    <CheckCircle2 aria-hidden="true" className="w-3.5 h-3.5" />
                    {t('results.gazetteAllPassed')}
                  </p>
                )}
              </div>
            </div>
          );
        })}

        {/* Still referred from earlier semesters (v1.0.81): subjects the
            student has yet to pass whose origin semester has no card —
            its gazette is not indexed. Each row carries its origin
            semester tag; they are never piled into the latest card. */}
        {view.stillReferredOrphans.length > 0 && (
          <div className="dm-card p-4 sm:p-5 space-y-3">
            <h3 className="font-bold text-base text-text-primary">
              {t('results.gazetteStillReferred')}
            </h3>
            <ul className="divide-y divide-slate-100">
              {view.stillReferredOrphans.map((sub) => (
                <li key={`${sub.code}-${sub.originSemester}`} className="py-2 flex items-center gap-2.5 first:pt-0 last:pb-0">
                  <code className="text-[13px] text-slate-500 font-mono shrink-0 w-[52px]">{sub.code}</code>
                  <span className="flex-1 min-w-0 text-[15px] truncate text-rose-700 font-semibold">
                    {sub.name}
                  </span>
                  {sub.originSemester >= 1 && (
                    <span className="shrink-0 inline-flex items-center px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[11px] font-bold">
                      {formatOrdinal(sub.originSemester)} {t('results.semesterWord')}
                    </span>
                  )}
                  {sub.failedComponent === 'practical' ? (
                    <span className="shrink-0 inline-flex items-center px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[11px] font-bold">
                      {t('results.gazetteFailedPractical')}
                    </span>
                  ) : sub.failedComponent === 'both' ? (
                    <span className="shrink-0 inline-flex items-center px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[11px] font-bold">
                      {t('results.gazetteFailedBoth')}
                    </span>
                  ) : (
                    <span className="shrink-0 inline-flex items-center px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[11px] font-bold">
                      {t('results.gazetteYetToPassBadge')}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Previous semesters — compact GPA history (v1.0.63). Only for
            semesters with NO full card above: their own gazette is not
            indexed yet, but the latest gazette's GPA ladder proves the
            student sat them. Shown only from what the ladder says —
            a GPA + Passed, or Referred — never an invented GPA.
            Gap rows (v1.0.81): semesters with no card AND no ladder
            entry — the gazette is not indexed yet. */}
        {(view.gpaHistory.length > 0 || view.gaps.length > 0) && (
          <div className="dm-card p-4 sm:p-5 space-y-3">
            <h3 className="font-bold text-base text-text-primary">
              {t('results.gazettePreviousSemesters')}
            </h3>
            <ul className="divide-y divide-slate-100">
              {view.gpaHistory.map((row) => (
                <li key={row.semester} className="py-2 flex items-center justify-between gap-2 first:pt-0 last:pb-0">
                  <span className="text-sm font-semibold text-text-primary">
                    {formatOrdinal(row.semester)} {t('results.semesterWord')}
                  </span>
                  {row.status === 'referred' ? (
                    <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-rose-100 text-rose-800 text-[11px] font-extrabold">
                      {t('results.gazetteReferred')}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-blue-600 text-white text-[11px] font-extrabold">
                        {t('results.gazetteGpa')} {typeof row.gpa === 'number' ? row.gpa.toFixed(2) : '—'}
                      </span>
                      <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 text-[11px] font-extrabold">
                        {t('results.gazettePassed')}
                      </span>
                    </span>
                  )}
                </li>
              ))}
              {view.gaps.map((n) => (
                <li key={`gap-${n}`} className="py-2 flex items-center justify-between gap-2 first:pt-0 last:pb-0">
                  <span className="text-sm font-semibold text-text-primary">
                    {formatOrdinal(n)} {t('results.semesterWord')}
                  </span>
                  <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-slate-100 text-slate-600 text-[11px] font-extrabold">
                    {t('results.gazetteGapNotIndexed')}
                  </span>
                </li>
              ))}
            </ul>
            {view.gpaHistory.length > 0 && (
              <p className="text-[11px] text-slate-500 leading-relaxed">
                {t('results.gazetteGpaHistoryNote')}
              </p>
            )}
          </div>
        )}

        {/* Hidden export card (v1.0.68) — rendered only while an
            export runs. Inline hex styles ONLY (no Tailwind classes):
            html2canvas cannot parse Tailwind v4's oklch colours, so
            this node is deliberately plain. It mirrors the on-screen
            mockup layout so the shared image matches the page. */}
        {exportBusy && (
          <div
            ref={exportRef}
            style={{
              position: 'fixed',
              left: -10000,
              top: 0,
              width: 900,
              background: '#ffffff',
              color: '#0f172a',
              fontFamily: 'system-ui, -apple-system, sans-serif',
              padding: 24
            }}
          >
            <div style={{ border: '1px solid #e2e8f0', borderRadius: 20, padding: 20, background: '#ffffff' }}>
              <div style={{ fontSize: 26, fontWeight: 800 }}>{native.roll}</div>
              <div style={{ fontSize: 14, color: '#64748b', marginTop: 4 }}>
                {curriculumLabel} · {t('results.gazetteRegulation')} {native.regulation}
              </div>
              <div style={{ fontSize: 14, color: '#64748b', marginTop: 2 }}>{native.institute.name}</div>
            </div>
            {failedNow.length > 0 ? (
              <div style={{ marginTop: 16, background: '#ffe4e6', color: '#be123c', borderRadius: 14, padding: '12px 16px', fontWeight: 700, textAlign: 'center' }}>
                {failedNow.length} {t('results.gazetteYetToPass')}
              </div>
            ) : (
              <div style={{ marginTop: 16, background: '#ccfbf1', color: '#0f766e', borderRadius: 14, padding: '12px 16px', fontWeight: 700, textAlign: 'center' }}>
                {t('results.gazetteAllPassed')}
              </div>
            )}
            {view.cgpa && (
              <div style={{ marginTop: 14, border: '1px solid #99f6e4', borderRadius: 20, padding: 18, background: '#f0fdfa', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                <div>
                  <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: 2, color: '#0f766e' }}>{t('results.gazetteCgpa')}</div>
                  <div style={{ fontSize: 30, fontWeight: 800, color: '#0f766e' }}>{view.cgpa.value.toFixed(2)}</div>
                </div>
                <div style={{ fontSize: 12, color: '#64748b', maxWidth: 320 }}>
                  {t('results.gazetteCgpaNote')}
                  {view.cgpa.publishedDate ? ` · ${t('results.gazettePublished')}: ${formatPubDate(view.cgpa.publishedDate)}` : ''}
                </div>
              </div>
            )}
            {view.semesters.map((sem) => {
              const isPassed = sem.status === 'passed';
              const failedCount = failedCountForSemester(sem);
              return (
                <div key={sem.semester} style={{ marginTop: 14, border: '1px solid #e2e8f0', borderRadius: 20, padding: 18, background: '#ffffff' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div style={{ fontSize: 17, fontWeight: 700 }}>
                      {formatOrdinal(sem.semester)} {t('results.semesterWord')}
                    </div>
                    <div style={{ fontSize: 12, fontWeight: 700, color: isPassed ? '#0f766e' : failedCount > 0 ? '#be123c' : '#64748b' }}>
                      {!sem.published
                        ? t('results.gazetteNotYetGraded')
                        : isPassed
                          ? t('results.gazettePassed')
                          : failedCount > 0
                            ? `${failedCount} ${t('results.gazetteYetToPass')}`
                            : sem.status}
                      {sem.promoted === true || (isPassed && sem.semester < 8) ? ` · ${t('results.gazettePromoted')}` : ''}
                    </div>
                  </div>
                  {sem.published && sem.publishedDate && (
                    <div style={{ fontSize: 13, color: '#64748b', marginTop: 8, borderTop: '1px dashed #e2e8f0', paddingTop: 10 }}>
                      {t('results.gazettePublished')}: {formatPubDate(sem.publishedDate)}
                    </div>
                  )}
                  {isPassed ? (
                    typeof sem.gpa === 'number' ? (
                      <div style={{ marginTop: 12, fontSize: 20, fontWeight: 700, color: '#0f766e' }}>
                        {t('results.gazetteGpa')} {sem.gpa.toFixed(2)}
                      </div>
                    ) : null
                  ) : (
                    sem.subjects.map((sub) => {
                      const typeLabel = sub.type === 'P'
                        ? t('results.gazettePractical')
                        : sub.type === 'T,P'
                          ? `${t('results.gazetteTheory')} & ${t('results.gazettePractical')}`
                          : t('results.gazetteTheory');
                      const isFailed = sub.status === 'failed';
                      const isCarried = sub.originSemester >= 1 && sub.originSemester !== sem.semester;
                      return (
                        <div key={`${sub.code}-${sub.originSemester}`} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderBottom: '1px solid #e2e8f0', fontSize: 15 }}>
                          <span style={{ color: '#64748b', fontSize: 13, minWidth: 52, fontFamily: 'monospace' }}>{sub.code}</span>
                          <span style={{ flex: 1, color: isFailed ? '#be123c' : '#0f172a', fontWeight: isFailed ? 700 : 400 }}>{sub.name}</span>
                          {isCarried && (
                            <span style={{ fontSize: 12, color: '#475569', background: '#f1f5f9', borderRadius: 10, padding: '1px 8px', fontWeight: 700 }}>
                              {formatOrdinal(sub.originSemester)} {t('results.semesterWord')}
                            </span>
                          )}
                          {isFailed ? (
                            sub.failedComponent === 'practical' ? (
                              <span style={{ fontSize: 12, color: '#be123c', background: '#ffe4e6', borderRadius: 10, padding: '1px 8px', fontWeight: 700 }}>
                                {t('results.gazetteFailedPractical')}
                              </span>
                            ) : sub.failedComponent === 'both' ? (
                              <span style={{ fontSize: 12, color: '#be123c', background: '#ffe4e6', borderRadius: 10, padding: '1px 8px', fontWeight: 700 }}>
                                {t('results.gazetteFailedBoth')}
                              </span>
                            ) : null
                          ) : (
                            <span style={{ fontSize: 12, color: '#64748b', border: '1px solid #e2e8f0', borderRadius: 6, padding: '1px 6px' }}>{typeLabel}</span>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              );
            })}
            {view.stillReferredOrphans.length > 0 && (
              <div style={{ marginTop: 14, border: '1px solid #e2e8f0', borderRadius: 20, padding: 18, background: '#ffffff' }}>
                <div style={{ fontSize: 17, fontWeight: 700 }}>{t('results.gazetteStillReferred')}</div>
                {view.stillReferredOrphans.map((sub) => (
                  <div key={`${sub.code}-${sub.originSemester}`} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderBottom: '1px solid #e2e8f0', fontSize: 15 }}>
                    <span style={{ color: '#64748b', fontSize: 13, minWidth: 52, fontFamily: 'monospace' }}>{sub.code}</span>
                    <span style={{ flex: 1, color: '#be123c', fontWeight: 700 }}>{sub.name}</span>
                    {sub.originSemester >= 1 && (
                      <span style={{ fontSize: 12, color: '#475569', background: '#f1f5f9', borderRadius: 10, padding: '1px 8px', fontWeight: 700 }}>
                        {formatOrdinal(sub.originSemester)} {t('results.semesterWord')}
                      </span>
                    )}
                    <span style={{ fontSize: 12, color: '#be123c', background: '#ffe4e6', borderRadius: 10, padding: '1px 8px', fontWeight: 700 }}>
                      {sub.failedComponent === 'practical'
                        ? t('results.gazetteFailedPractical')
                        : sub.failedComponent === 'both'
                          ? t('results.gazetteFailedBoth')
                          : t('results.gazetteYetToPassBadge')}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {(view.gpaHistory.length > 0 || view.gaps.length > 0) && (
              <div style={{ marginTop: 14, border: '1px solid #e2e8f0', borderRadius: 20, padding: 18, background: '#ffffff' }}>
                <div style={{ fontSize: 17, fontWeight: 700 }}>{t('results.gazettePreviousSemesters')}</div>
                {view.gpaHistory.map((row) => (
                  <div key={row.semester} style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid #e2e8f0', fontSize: 15 }}>
                    <span>{formatOrdinal(row.semester)} {t('results.semesterWord')}</span>
                    <span style={{ fontWeight: 700, color: row.status === 'referred' ? '#be123c' : '#0f766e' }}>
                      {row.status === 'referred'
                        ? t('results.gazetteReferred')
                        : `${t('results.gazettePassed')}${typeof row.gpa === 'number' ? ` · ${t('results.gazetteGpa')} ${row.gpa.toFixed(2)}` : ''}`}
                    </span>
                  </div>
                ))}
                {view.gaps.map((n) => (
                  <div key={`gap-${n}`} style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid #e2e8f0', fontSize: 15 }}>
                    <span>{formatOrdinal(n)} {t('results.semesterWord')}</span>
                    <span style={{ fontWeight: 700, color: '#475569' }}>{t('results.gazetteGapNotIndexed')}</span>
                  </div>
                ))}
              </div>
            )}
            <div style={{ marginTop: 16, fontSize: 12, color: '#64748b', textAlign: 'center' }}>
              {t('results.gazetteSourceCredit')} · DiplomaMate
            </div>
          </div>
        )}

        {/* Footer: credit */}
        <div className="space-y-2">
          <p className="text-[11px] text-slate-500 text-center">
            {t('results.gazetteSourceCredit')}
          </p>
          <p className="text-[11px] text-slate-500 text-center">{t('results.gazetteDiplomaOnly')}</p>
        </div>
      </div>
    );
  }

  // ============================================================================
  // VIEW MODE: RESULT SEARCH PAGE
  // ============================================================================
  return (
    <div className="space-y-4 pb-12">
      {/* Top Banner Card */}
      <div className="bg-blue-950 rounded-2xl p-5 sm:p-6 text-white shadow-md relative overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 relative z-10">
          <div className="flex items-start gap-2.5">
            <button
              onClick={() => setActiveScreen('home')}
              className="p-2 rounded-xl bg-surface/10 hover:bg-surface/20 text-white transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center shrink-0 cursor-pointer"
              aria-label="Back to Home"
              title="Back to Home"
            >
              <ArrowLeft aria-hidden="true" className="w-5 h-5" />
            </button>
            <div>
              <div className="flex flex-wrap items-center gap-2 mb-1">
                <span className="inline-flex items-center gap-1 bg-teal-500/20 text-teal-300 border border-teal-400/30 text-[11px] font-semibold px-2.5 py-0.5 rounded-md">
                  <Award aria-hidden="true" className="w-3.5 h-3.5 text-teal-300" />
                  {t('results.examHub')}
                </span>
              </div>
              <h1 className="ios-large-title text-lg sm:text-xl font-bold tracking-tight text-white">
                {t('results.examResultsTitle')}
              </h1>
            </div>
          </div>

          <div className="flex items-center justify-between sm:flex-col sm:items-end gap-2 border-t sm:border-t-0 border-blue-800/60 pt-2.5 sm:pt-0">
            <div className="text-left sm:text-right">
              <span className="text-[10px] uppercase tracking-wider text-blue-300 block font-semibold">
                {t('results.indexedDatasets')}
              </span>
              <span className="text-xs font-bold font-mono text-teal-300">
                {batches.length} {batches.length === 1 ? t('results.batchSingular') : t('results.batchPlural')} · {totalRecordsInDb} {t('results.verifiedRolls')}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div className="grid grid-cols-3 gap-1.5 bg-slate-200/80 p-1 rounded-2xl">
        <button
          type="button"
          onClick={() => setActiveTab('individual')}
          className={`min-h-[44px] py-2 px-2 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
            activeTab === 'individual'
              ? 'bg-surface text-brand-blue shadow-xs'
              : 'text-slate-600 hover:text-text-primary'
          }`}
        >
          <Search aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
          <span>{t('results.tabMyResult')}</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('group')}
          className={`min-h-[44px] py-2 px-2 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
            activeTab === 'group'
              ? 'bg-surface text-brand-teal shadow-xs'
              : 'text-slate-600 hover:text-text-primary'
          }`}
        >
          <Users aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
          <span>{t('results.tabGroup')}</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('batches')}
          className={`min-h-[44px] py-2 px-2 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
            activeTab === 'batches'
              ? 'bg-surface text-text-primary shadow-xs'
              : 'text-slate-600 hover:text-text-primary'
          }`}
        >
          <Database aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
          <span>{t('results.tabDatasets')} ({batches.length})</span>
        </button>
      </div>

      {/* TAB 1: INDIVIDUAL RESULT SEARCH (PRIMARY WORKSPACE) */}
      {activeTab === 'individual' && (
        <div className="space-y-4">
          {/* Main Search Card */}
          <div className="dm-card p-5 sm:p-6 space-y-5">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-bold text-text-primary flex items-center gap-2">
                  <Search aria-hidden="true" className="w-5 h-5 text-brand-blue" />
                  <span>{t('results.searchTitle')}</span>
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  {t('results.searchSubtitle')}
                </p>
              </div>

              {userProfile.boardRoll && rollInput !== userProfile.boardRoll && (
                <button
                  type="button"
                  onClick={() => {
                    setRollInput(userProfile.boardRoll || '');
                    setErrorMessage('');
                  }}
                  className="text-xs font-semibold text-brand-blue hover:underline cursor-pointer"
                >
                  {t('results.useMyRollCaps')} ({userProfile.boardRoll})
                </button>
              )}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleViewResult();
              }}
              className="space-y-4"
            >
              {/* Curriculum is fixed: DiplomaMate shows Diploma in
                  Engineering results only. The gazette store holds Diploma
                  records only, and the same roll can belong to another exam
                  (HSC BMT, SSC Vocational) — those are never shown. */}
              <div className="flex flex-wrap items-center gap-2 p-3 rounded-xl bg-teal-50 border border-teal-200">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-teal-600 text-white text-[11px] font-extrabold tracking-wide">
                  <GraduationCap aria-hidden="true" className="w-3.5 h-3.5" />
                  {DIPLOMA_CURRICULUM_LABEL} {t('results.diplomaOnlyBadge')}
                </span>
                <span className="text-[11px] text-teal-900">
                  {t('results.diplomaOnlyNote2')}
                </span>
              </div>

              {/* Board Roll Input */}
              <div>
                <label className="block text-xs font-bold text-text-primary mb-1.5">
                  {t('results.boardRollNumberLabel')}
                </label>
                <div className="relative">
                  <Hash aria-hidden="true" className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
                  <input
                    type="text"
                    required
                    inputMode="numeric"
                    placeholder={t('results.rollPlaceholder')}
                    value={rollInput}
                    onChange={(e) => {
                      setRollInput(e.target.value);
                      if (errorMessage) setErrorMessage('');
                    }}
                    className="dm-field w-full pl-10 pr-4 py-2.5 text-sm font-mono text-text-primary focus:outline-none focus:ring-2 focus:ring-brand-blue"
                  />
                </div>
              </div>

              {/* Error Message Box */}
              {errorMessage && (
                <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center gap-2">
                  <AlertTriangle aria-hidden="true" className="w-4 h-4 shrink-0" />
                  <span>{errorMessage}</span>
                </div>
              )}

              {/* View Result Action Button */}
              <button
                type="submit"
                disabled={searchStatus === 'loading'}
                className="dm-primary-action w-full py-3 px-4 text-sm font-bold shadow-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-70"
              >
                {searchStatus === 'loading' ? (
                  <>
                    <RefreshCw aria-hidden="true" className="w-4 h-4 animate-spin" />
                    <span>{t('results.checkingGazette')}</span>
                  </>
                ) : (
                  <>
                    <Search aria-hidden="true" className="w-4 h-4" />
                    <span>{t('results.viewResult')}</span>
                  </>
                )}
              </button>
            </form>
          </div>

          {/* Gazette-only note — results come from BTEB's official
              published gazettes and nothing else. */}
          <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 shadow-xs space-y-2">
            <h2 className="text-xs font-bold text-text-primary flex items-center gap-1.5">
              <Info aria-hidden="true" className="w-4 h-4 text-brand-blue" />
              <span>{t('results.gazetteSourceCredit')}</span>
            </h2>
            <p className="text-xs text-slate-600 leading-relaxed">
              {t('results.gazetteOnlyNote')}
            </p>
          </div>

          {/* Offline banner — no internet on this screen */}
          {!isOnline && (
            <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 shadow-xs space-y-1.5" role="status">
              <p className="text-xs font-bold text-amber-950 flex items-start gap-2">
                <AlertTriangle aria-hidden="true" className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <span>{t('results.gazetteOfflineTitle')}</span>
              </p>
              <p className="text-xs text-amber-900/90 leading-relaxed">
                {cachedRoll
                  ? `${t('results.gazetteOfflineHint')} (${cachedRoll})`
                  : t('results.gazetteNoSavedResult')}
              </p>
            </div>
          )}

          {/* Loading State Banner */}
          {searchStatus === 'loading' && (
            <div className="p-6 bg-surface rounded-2xl border border-blue-100 text-center space-y-3 shadow-xs">
              <LiquidFillLoader size={44} />
              <div className="space-y-1">
                <h3 className="text-sm font-bold text-text-primary">
                  {t('results.loadingGazetteBanner')}
                </h3>
              </div>
            </div>
          )}

          {/* Gazette lookup outcome — one clear message per reason, never a portal */}
          {searchStatus === 'gazette_reason' && gazetteReason && (
            <div className="bg-surface rounded-2xl border border-slate-200 p-6 text-center shadow-xs space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center mx-auto">
                <Info aria-hidden="true" className="w-6 h-6" />
              </div>
              <div className="space-y-1.5 max-w-md mx-auto">
                <h3 className="text-base font-bold text-text-primary">
                  {gazetteReason === 'not_indexed'
                    ? t('results.gazetteNotIndexedTitle')
                    : gazetteReason === 'upstream_unavailable'
                      ? t('results.serviceTitle')
                      : t('results.notFoundTitle')}
                </h3>
                {gazetteReason === 'not_found' ? (
                  <>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      {t('results.noRecordStart')} <strong className="font-mono text-text-primary">{notFoundRoll}</strong> {t('results.noRecordMid')} <strong>{DIPLOMA_CURRICULUM_LABEL}</strong>{t('results.noRecordEnd')}
                    </p>
                    <div className="p-3 bg-slate-50 rounded-xl text-left text-xs text-slate-500 space-y-1 mt-2">
                      <span className="font-bold text-slate-700 block">{t('results.commonReasons')}</span>
                      <p>{t('results.commonReason1')}</p>
                    </div>
                  </>
                ) : gazetteReason === 'not_indexed' ? (
                  <>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      {t('results.gazetteNotIndexed')}
                    </p>
                    <div className="p-3 bg-slate-50 rounded-xl text-left text-xs text-slate-500 space-y-1 mt-2">
                      <span className="font-bold text-slate-700 block">{t('results.commonReasons')}</span>
                      <p>{t('results.commonReason1')}</p>
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-slate-600 leading-relaxed">
                    {t('results.gazetteUnavailable')}
                  </p>
                )}
              </div>
              {gazetteReason === 'upstream_unavailable' && (
                <button
                  type="button"
                  onClick={() => handleViewResult()}
                  className="px-4 py-2 rounded-xl bg-brand-blue hover:bg-blue-700 text-white font-bold text-xs shadow-xs cursor-pointer"
                >
                  {t('results.tryAgain')}
                </button>
              )}
            </div>
          )}

          {/* Offline with nothing saved for this roll */}
          {searchStatus === 'offline' && (
            <div className="bg-surface rounded-2xl border border-amber-200 p-6 text-center shadow-xs space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center mx-auto">
                <AlertTriangle aria-hidden="true" className="w-6 h-6" />
              </div>
              <div className="space-y-1 max-w-md mx-auto">
                <h3 className="text-sm font-bold text-amber-950">
                  {t('results.gazetteOfflineTitle')}
                </h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {t('results.gazetteNoSavedResult')}
                </p>
              </div>
              <button
                type="button"
                onClick={() => handleViewResult()}
                className="px-4 py-2 rounded-xl bg-brand-blue hover:bg-blue-700 text-white font-bold text-xs shadow-xs cursor-pointer"
              >
                {t('results.tryAgain')}
              </button>
            </div>
          )}

          {/* Rate Limited State */}
          {searchStatus === 'rate_limited' && (
            <div className="bg-surface rounded-2xl border border-amber-200 p-6 text-center shadow-xs space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center mx-auto">
                <Clock aria-hidden="true" className="w-6 h-6" />
              </div>
              <div className="space-y-1 max-w-md mx-auto">
                <h3 className="text-sm font-bold text-amber-950">
                  {t('results.rateLimitedTitle')}
                </h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {errorMessage || t('results.rateLimitedNoResult')}
                </p>
              </div>
              <button
                type="button"
                onClick={() => handleViewResult()}
                className="px-4 py-2 rounded-xl bg-brand-blue hover:bg-blue-700 text-white font-bold text-xs shadow-xs cursor-pointer"
              >
                {t('results.tryAgain')}
              </button>
            </div>
          )}

          {['timeout', 'network_error', 'service_unavailable'].includes(searchStatus) && (
            <div className="bg-surface rounded-2xl border border-rose-200 p-6 text-center shadow-xs space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-rose-100 text-rose-700 flex items-center justify-center mx-auto">
                <AlertTriangle aria-hidden="true" className="w-6 h-6" />
              </div>
              <div className="space-y-1 max-w-md mx-auto">
                <h3 className="text-sm font-bold text-rose-950">
                  {searchStatus === 'timeout'
                    ? t('results.timeoutTitle')
                    : searchStatus === 'network_error'
                      ? t('results.connectionTitle')
                      : t('results.serviceTitle')}
                </h3>
                <p className="text-xs text-slate-600 leading-relaxed">{errorMessage}</p>
              </div>
              <button
                type="button"
                onClick={() => handleViewResult()}
                className="min-h-[44px] px-4 py-2 rounded-xl bg-brand-blue hover:bg-blue-700 text-white font-bold text-xs shadow-xs cursor-pointer"
              >
                {t('results.tryAgain')}
              </button>
            </div>
          )}

          {/* Data Transparency Information Card */}
          <div className="bg-surface rounded-2xl border border-slate-200/90 p-4 shadow-xs space-y-2 text-xs">
            <h3 className="font-bold text-text-primary flex items-center gap-1.5">
              <ShieldCheck aria-hidden="true" className="w-4 h-4 text-brand-teal" />
              <span>{t('results.howRetrieved')}</span>
            </h3>
            <p className="text-slate-600 leading-relaxed">
              {t('results.privacyNote')}
            </p>
          </div>
        </div>
      )}

      {/* TAB 2: GROUP RESULTS (Retained for Captains & Teachers) */}
      {activeTab === 'group' && (
        <div className="space-y-4">
          <form
            onSubmit={handleGroupSearch}
            className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-bold text-text-primary flex items-center gap-1.5">
                  <Users aria-hidden="true" className="w-4 h-4 text-brand-teal" />
                  <span>{t('results.groupTitle')}</span>
                </h2>
              </div>

              <button
                type="button"
                onClick={handleLoadSectionRosterRolls}
                className="text-xs font-semibold bg-teal-50 hover:bg-teal-100 text-brand-teal px-3 py-1.5 rounded-xl border border-teal-200 transition-colors cursor-pointer"
              >
                {t('results.loadRoster')}
              </button>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-semibold text-text-primary">
                  {t('results.groupRollsLabel')}
                </label>
                <span className="text-[11px] font-mono font-bold text-brand-teal">
                  {parsedGroupPreviewCount} {parsedGroupPreviewCount === 1 ? t('results.rollsQueuedSingular') : t('results.rollsQueuedPlural')}
                </span>
              </div>
              <textarea
                rows={3}
                required
                placeholder={t('results.groupPlaceholder')}
                value={groupRollInput}
                onChange={(e) => setGroupRollInput(e.target.value)}
                className="dm-field w-full px-3 py-2.5 text-xs sm:text-sm font-mono text-text-primary focus:outline-none focus:ring-2 focus:ring-brand-teal"
              />
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  {t('results.semesterLabel')}
                </label>
                <select
                  value={groupSemester}
                  onChange={(e) => setGroupSemester(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs font-semibold bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
                >
                  <option value="all">{t('results.allSemesters')}</option>
                  {semestersList.map(sem => (
                    <option key={sem} value={String(sem)}>{formatOrdinal(sem)} {t('results.semesterWord')}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  {t('results.regulationWord')}
                </label>
                <select
                  value={groupRegulation}
                  onChange={(e) => setGroupRegulation(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs font-semibold bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
                >
                  <option value="all">{t('results.allRegulations')}</option>
                  {regulationsList.map(r => (
                    <option key={r} value={r}>{r} {t('results.probidhan')}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  {t('results.examYearLabel')}
                </label>
                <select
                  value={groupExamYear}
                  onChange={(e) => setGroupExamYear(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs font-semibold bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
                >
                  <option value="all">{t('results.allYears')}</option>
                  {[2025, 2024, 2023, 2022, 2021, 2020].map(yr => (
                    <option key={yr} value={String(yr)}>{yr}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  {t('results.examTypeLabel')}
                </label>
                <select
                  value={groupExamType}
                  onChange={(e) => setGroupExamType(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs font-semibold bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
                >
                  <option value="all">{t('results.allTypes')}</option>
                  {examTypesList.map(et => (
                    <option key={et} value={et}>{et === 'Regular' ? t('results.examRegular') : et === 'Irregular' ? t('results.examIrregular') : t('results.examImprovement')}</option>
                  ))}
                </select>
              </div>
            </div>

            {groupError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center gap-2">
                <AlertTriangle aria-hidden="true" className="w-4 h-4 shrink-0" />
                <span>{groupError}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={isSearchingGroup}
              className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-brand-teal hover:bg-teal-700 text-white text-xs sm:text-sm font-bold shadow-xs transition-all flex items-center justify-center gap-2 cursor-pointer"
            >
              <BarChart3 aria-hidden="true" className="w-4 h-4" />
              <span>{isSearchingGroup ? t('results.analyzing') : t('results.analyzeGroup')}</span>
            </button>
          </form>

          {/* Group search loading state */}
          {isSearchingGroup && (
            <div className="p-6 bg-surface rounded-2xl border border-teal-100 text-center space-y-3 shadow-xs">
              <LiquidFillLoader size={44} label={t('results.loadingGroup')} />
              <p className="text-xs text-slate-500">
                {t('results.checkingGazetteRolls')}
              </p>
            </div>
          )}

          {/* Group Performance Statistics & Detailed Student Table */}
          {groupResultData && (
            <div className="space-y-4">
              <div className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-bold text-text-primary uppercase tracking-wider flex items-center gap-1.5">
                    <BarChart3 aria-hidden="true" className="w-4 h-4 text-brand-teal" />
                    <span>{t('results.groupAnalytics')}</span>
                  </h3>
                  <span className="text-[11px] text-slate-500 font-mono">
                    {groupResultData.analytics.foundCount} {t('results.ofWord')} {groupResultData.analytics.totalRequested} {t('results.foundInStore')}
                  </span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200/80">
                    <span className="text-[10px] font-bold uppercase text-slate-400 block">
                      {t('results.recordsFound')}
                    </span>
                    <span className="text-xl font-extrabold font-mono text-text-primary tabular-nums">
                      {groupResultData.analytics.foundCount}
                      <span className="text-xs font-normal text-slate-400"> / {groupResultData.analytics.totalRequested}</span>
                    </span>
                  </div>

                  <div className="p-3 rounded-xl bg-green-50/70 border border-green-200">
                    <span className="text-[10px] font-bold uppercase text-green-700 block">
                      {t('results.passedLabel')}
                    </span>
                    <span className="text-xl font-extrabold font-mono text-green-800 tabular-nums">
                      {groupResultData.analytics.passCount}
                      <span className="text-xs font-bold text-green-600 ml-1.5">
                        ({groupResultData.analytics.passRate}%)
                      </span>
                    </span>
                  </div>

                  <div className="p-3 rounded-xl bg-amber-50/70 border border-amber-200">
                    <span className="text-[10px] font-bold uppercase text-amber-700 block">
                      {t('results.referredWord')}
                    </span>
                    <span className="text-xl font-extrabold font-mono text-amber-800 tabular-nums">
                      {groupResultData.analytics.referredCount}
                    </span>
                  </div>

                  <div className="p-3 rounded-xl bg-blue-50/70 border border-blue-200">
                    <span className="text-[10px] font-bold uppercase text-brand-blue block">
                      {t('results.groupGpa')}
                    </span>
                    <span className="text-xl font-extrabold font-mono text-text-primary tabular-nums">
                      {groupResultData.analytics.averageGpa !== null
                        ? groupResultData.analytics.averageGpa.toFixed(2)
                        : '—'}
                    </span>
                  </div>
                </div>

                {/* Most Common Referred Subjects */}
                {groupResultData.analytics.mostCommonReferredSubjects.length > 0 && (
                  <div className="pt-2 border-t border-slate-100 space-y-1.5">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-amber-800 block">
                      {t('results.commonReferred')}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {groupResultData.analytics.mostCommonReferredSubjects.map(sub => (
                        <span
                          key={sub.code}
                          className="px-2.5 py-1 rounded-lg bg-amber-50 border border-amber-200 text-[11px] font-semibold text-amber-900"
                        >
                          <strong className="font-mono">{sub.code}</strong>
                          {sub.name ? ` · ${sub.name}` : ''} ({sub.count} {sub.count === 1 ? t('results.studentSingular') : t('results.studentPlural')})
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {groupResultData.invalidTokens.length > 0 && (
                  <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-800">
                    {t('results.skippedTokens')} <code className="font-mono">{groupResultData.invalidTokens.join(', ')}</code>
                  </div>
                )}
              </div>

              {/* Filter & Sort Controls + Individual Roll Breakdown List */}
              <div className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        { id: 'ALL', label: `${t('results.filterAll')} (${groupResultData.items.length})` },
                        { id: 'PASSED', label: `${t('results.passedLabel')} (${groupResultData.analytics.passCount})` },
                        { id: 'REFERRED', label: `${t('results.referredWord')} (${groupResultData.analytics.referredCount})` },
                        { id: 'NOT_FOUND', label: `${t('results.filterNotFound')} (${groupResultData.analytics.notFoundCount})` }
                      ] as { id: GroupStatusFilter; label: string }[]
                    ).map(f => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setGroupFilter(f.id)}
                        className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                          groupFilter === f.id
                            ? 'bg-text-primary text-white'
                            : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-1.5 text-xs">
                    <span className="text-slate-500 font-semibold">{t('results.sortLabel')}</span>
                    <select
                      value={groupSort}
                      onChange={e => setGroupSort(e.target.value as GroupSortField)}
                      className="px-2.5 py-1 bg-slate-50 border border-slate-200 rounded-lg text-xs font-semibold text-text-primary"
                    >
                      <option value="roll_asc">{t('results.sortRollAsc')}</option>
                      <option value="gpa_desc">{t('results.sortGpaDesc')}</option>
                      <option value="status">{t('results.sortStatus')}</option>
                    </select>
                  </div>
                </div>

                {/* Student Result Rows */}
                <div className="divide-y divide-slate-100">
                  {groupResultData.items
                    .filter(item => {
                      if (groupFilter === 'PASSED') return item.found && item.record?.status === 'PASSED';
                      if (groupFilter === 'REFERRED') return item.found && item.record?.status === 'REFERRED';
                      if (groupFilter === 'NOT_FOUND') return !item.found;
                      return true;
                    })
                    .sort((a, b) => {
                      if (groupSort === 'gpa_desc') {
                        const ga = a.record?.gpa ?? -1;
                        const gb = b.record?.gpa ?? -1;
                        return gb - ga;
                      }
                      if (groupSort === 'status') {
                        const order = (it: GroupResultItem) =>
                          !it.found ? 3 : it.record?.status === 'PASSED' ? 1 : 2;
                        return order(a) - order(b);
                      }
                      return Number(a.rollNumber) - Number(b.rollNumber);
                    })
                    .map(item => {
                      const rec = item.record;
                      const isExpanded = expandedGroupRoll === item.rollNumber;

                      return (
                        <div key={item.rollNumber} className="py-3 space-y-2 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono font-black text-sm text-text-primary bg-slate-100 px-2.5 py-1 rounded-lg">
                                {item.rollNumber}
                              </span>

                              {item.found && rec ? (
                                <>
                                  <span
                                    className={`px-2 py-0.5 rounded-md text-[10px] font-bold border ${
                                      rec.status === 'PASSED'
                                        ? 'bg-green-50 text-green-700 border-green-200'
                                        : rec.status === 'WITHHELD'
                                          ? 'bg-rose-50 text-rose-700 border-rose-200'
                                          : 'bg-amber-50 text-amber-800 border-amber-200'
                                    }`}
                                  >
                                    {rec.status === 'PASSED' ? t('results.statusPassed') : rec.status === 'REFERRED' ? t('results.statusReferred') : t('results.statusWithheld')}
                                  </span>
                                  <span className="text-slate-600 font-semibold">
                                    {formatOrdinal(rec.semester)} {t('results.semShort')} ({rec.regulation} {t('results.regWord')})
                                  </span>
                                  {rec.collegeName && (
                                    <span className="text-slate-500 hidden sm:inline">
                                      · {rec.collegeName}
                                    </span>
                                  )}
                                </>
                              ) : (
                                <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-slate-100 text-slate-500">
                                  {t('results.notInStore')}
                                </span>
                              )}
                            </div>

                            <div className="flex items-center gap-2">
                              {item.found && rec && (
                                <span className="font-mono font-bold text-text-primary">
                                  {rec.status === 'PASSED'
                                    ? rec.gpa !== null
                                      ? `GPA ${rec.gpa.toFixed(2)}`
                                      : t('results.passUpper')
                                    : `${rec.referredSubjects.length} ${t('results.refSubj')}`}
                                </span>
                              )}

                              {item.found && rec && rec.referredSubjects.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedGroupRoll(isExpanded ? null : item.rollNumber)
                                  }
                                  className="px-2 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 font-semibold text-[11px] cursor-pointer"
                                >
                                  {isExpanded ? t('results.hideSubjects') : t('results.subjectsBtn')}
                                </button>
                              )}

                              <button
                                type="button"
                                onClick={() => handleViewResult(item.rollNumber)}
                                className="px-2.5 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-brand-blue font-bold text-[11px] cursor-pointer"
                              >
                                {t('results.viewTranscript')}
                              </button>
                            </div>
                          </div>

                          {isExpanded && rec && rec.referredSubjects.length > 0 && (
                            <div className="p-2.5 rounded-xl bg-amber-50/50 border border-amber-200/80 flex flex-wrap gap-1.5">
                              {rec.referredSubjects.map((rs, idx) => (
                                <span
                                  key={`${rs.code}_${idx}`}
                                  className="px-2 py-0.5 rounded bg-surface border border-amber-200 text-[11px] text-amber-900 font-medium"
                                >
                                  <strong className="font-mono">{rs.code}</strong>
                                  {rs.name ? ` · ${rs.name}` : ''} ({rs.failedComponent})
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: PUBLISHED DATASETS */}
      {activeTab === 'batches' && (
        <div className="space-y-4">
          <div className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-bold text-text-primary">
                  {t('results.indexedBatches')} ({batches.length})
                </h2>
              </div>
              <button
                type="button"
                onClick={fetchBatches}
                className="p-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-600 cursor-pointer"
                aria-label="Refresh"
                title="Refresh"
              >
                <RefreshCw aria-hidden="true" className="w-4 h-4" />
              </button>
            </div>

            {batches.length === 0 ? (
              <div className="p-8 rounded-xl bg-slate-50 text-center space-y-2">
                <Database aria-hidden="true" className="w-8 h-8 text-slate-300 mx-auto" />
                <p className="text-xs text-slate-500">
                  {t('results.noBatches')}
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {batches.map(batch => (
                  <div
                    key={batch.id}
                    className="p-3.5 rounded-xl border border-slate-200 hover:border-blue-300 transition-colors space-y-2"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-blue-50 text-brand-blue">
                            {formatOrdinal(batch.semester)} {t('results.semesterWord')}
                          </span>
                          <span className="text-xs font-semibold text-slate-500">
                            {batch.examYear} · {batch.regulation} {t('results.probidhan')} · {batch.examType}
                          </span>
                        </div>
                        <h3 className="text-sm font-bold text-text-primary mt-1">
                          {batch.title}
                        </h3>
                      </div>

                      <div className="flex items-center gap-2 text-xs font-mono">
                        <span className="px-2.5 py-1 rounded-lg bg-slate-100 text-slate-800 font-bold">
                          {batch.totalRecords} {t('results.rollsWord')}
                        </span>
                        <span className="px-2.5 py-1 rounded-lg bg-green-50 text-green-700 font-bold">
                          {batch.passCount} {t('results.passedWord')}
                        </span>
                        <span className="px-2.5 py-1 rounded-lg bg-amber-50 text-amber-800 font-bold">
                          {batch.referredCount} {t('results.refShort')}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-[11px] text-slate-400">
                      <span>{t('results.sourceLabel')} <strong className="text-slate-600">{batch.sourceFileName}</strong></span>
                      <span>{t('results.publishedLabel')} {batch.publishedDate || new Date(batch.importedAt).toLocaleDateString('en-GB')}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
