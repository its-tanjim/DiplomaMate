import { apiFetch } from '../../services/apiClient';
import { nativeService } from '../../services/nativeService';
import { LiquidFillLoader } from '../LiquidFillLoader';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useApp } from '../../context/AppContext';
import { useLanguage } from '../../context/LanguageContext';
import {
  ArrowLeft,
  Search,
  Users,
  Award,
  FileSpreadsheet,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  ArrowUpDown,
  Database,
  ShieldCheck,
  Info,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  Building2,
  Hash,
  BarChart3,
  Printer,
  Calendar,
  GraduationCap,
  Sparkles,
  HelpCircle,
  Clock,
  ExternalLink
} from 'lucide-react';
import {
  BtebResultBatch,
  GroupResultItem,
  GroupResultAnalytics,
  SemesterNumber,
  BtebRegulation,
  BtebExamType,
  BtebCurriculumId,
  BtebStudentResultStatement,
  BtebSemesterSummaryItem,
  BtebFailedSubjectDetail
} from '../../types';

type MainViewMode = 'search' | 'statement' | 'result-zone' | 'result-zone-native' | 'official-bteb' | 'official-bteb-native';

// v1.0.58 — native Official BTEB result, as returned (validated) by
// POST /api/results/bteb-official. Only fields the server validated are
// present; GPA/CGPA are shown ONLY when the board itself returned them
// (the portal shows the CGPA ladder + CGPA on the final semester only).
// Nothing is ever computed from partial data.
type BtebOfficialNativeSubject = {
  subjectCode: string;
  subjectName: string;
  fullMark?: number;
  totalMark?: number;
  creditHour?: number;
  gradeLetter: string;
  gradePoint?: number;
};
type BtebOfficialNativeSemester = {
  semester: number;
  examYear?: number;
  institute: { code: string; name: string };
  status: string;
  gpa?: number;
  cgpa?: number;
  gpaBySemester?: number[];
  subjects: BtebOfficialNativeSubject[];
  optionalSubjects?: BtebOfficialNativeSubject[];
  studentType?: string;
};
type BtebOfficialNativeResult = {
  roll: string;
  regNo: string;
  studentName: string;
  fatherName?: string;
  motherName?: string;
  dateOfBirth?: string;
  studySession?: string;
  curriculum: { code: string; name: string };
  technology: { code: string; name: string };
  semester: BtebOfficialNativeSemester;
  marksVisible: boolean;
};

// v1.0.57 — native BTEB Result Zone result, as returned (validated) by
// GET /api/results/result-zone. Only fields the server validated are
// present; there is deliberately NO cgpa — Result Zone does not publish
// one in this payload and computing it from partial semester GPAs is
// proven wrong (roll 542889: 3.50 computed vs the site's 3.43).
type ResultZoneNativeSubject = {
  subCode: number;
  subName: string;
  type: string;
  originSemester: number;
  passed: boolean;
};
type ResultZoneNativePublication = {
  date: string;
  fileName?: string;
  gpa?: number;
  promotionType?: string;
  republished?: boolean;
  failedSubjects: ResultZoneNativeSubject[];
};
type ResultZoneNativeSemester = {
  semester: number;
  status: string;
  publications: ResultZoneNativePublication[];
};
type ResultZoneNativeResult = {
  roll: number;
  regulation: number;
  curriculumId: string;
  institute: { code?: number; district: string; name: string; districtBn?: string; nameBn?: string };
  currentFailedSubjects: Omit<ResultZoneNativeSubject, 'passed'>[];
  semesterResults: ResultZoneNativeSemester[];
};
type WorkspaceTab = 'individual' | 'group' | 'batches';
type GroupSortField = 'roll_asc' | 'roll_desc' | 'gpa_desc' | 'gpa_asc' | 'status';
type GroupStatusFilter = 'ALL' | 'PASSED' | 'REFERRED' | 'NOT_FOUND';

// DiplomaMate shows Diploma in Engineering results only — there is no
// curriculum picker anywhere in this flow. The gazette store itself holds
// Diploma in Engineering records only, and every Result Zone link carries
// the Diploma filter (see buildResultZoneUrl below).

const OFFICIAL_BTEB_RESULTS_URL = 'https://result.bteb.gov.bd/result-search';
const BTEB_RESULTS_ZONE_URL = 'https://btebresultszone.com/results';
// DiplomaMate is a diploma app: it shows Diploma in Engineering results
// ONLY. The same board roll can exist in several BTEB exams, and BTEB
// Result Zone defaults an unfiltered roll to another exam — verified live
// 2026-11-24: /results/750102 with no filter shows "SSC (Vocational)",
// while ?curriculumId=diploma_in_engineering shows "Diploma In
// Engineering (2022)". Every Result Zone link in this file MUST go through
// buildResultZoneUrl() so the filter can never be dropped by accident.
// Honest limit: the viewer is a cross-origin iframe, so DiplomaMate cannot
// read inside the page to verify which exam it actually shows — the banner
// in the viewer says so instead of claiming verification.
const RESULT_ZONE_DIPLOMA_FILTER = 'curriculumId=diploma_in_engineering';
// Official BTEB diploma curriculum codes, from the portal's own
// frontend JS (/assets/result-C1aOT_4Q.js): the diploma examination
// group is diploma:["14","15","16","19","20","23","72","74","75","76"].
// Code "15" is plain Diploma-in-Engineering (the default); code "14"
// is the Naval variant — never assume '14' is the plain diploma.
const BTEB_OFFICIAL_DIPLOMA_CODES = ['14', '15', '16', '19', '20', '23', '72', '74', '75', '76'];
const BTEB_OFFICIAL_DEFAULT_CURRICULUM_CODE = '15';
const DIPLOMA_CURRICULUM_ID: BtebCurriculumId = 'diploma_in_engineering';
const DIPLOMA_CURRICULUM_LABEL = 'Diploma in Engineering';
const RESULT_LOOKUP_TIMEOUT_MS = 15_000;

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

// Single place that builds a BTEB Result Zone URL. The Diploma in
// Engineering filter is ALWAYS attached — with a roll
// (/results/<roll>?curriculumId=diploma_in_engineering) and without one
// (the site's own search form). Never link to btebresultszone.com without
// this filter: an unfiltered roll defaults to another exam (verified live:
// roll 750102 unfiltered shows SSC Vocational, not Diploma).
function buildResultZoneUrl(roll?: string): string {
  const targetRoll = normalizeRollInput(roll || '');
  const base =
    targetRoll && /^\d{4,8}$/.test(targetRoll)
      ? `${BTEB_RESULTS_ZONE_URL}/${targetRoll}`
      : BTEB_RESULTS_ZONE_URL;
  return `${base}?${RESULT_ZONE_DIPLOMA_FILTER}`;
}

export const BTEBResultsScreen: React.FC = () => {
  const { userProfile, accountType, isServerVerifiedAdmin, setActiveScreen, showToast } = useApp();
  const { t } = useLanguage();
  const canAccessAdminImport = accountType === 'system_admin' && isServerVerifiedAdmin;

  // View state: 'search' or 'statement' (Native results page)
  const [viewMode, setViewMode] = useState<MainViewMode>('search');
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('individual');

  // v1.0.57 — native Result Zone result for the 'result-zone-native' view.
  const [zoneNativeResult, setZoneNativeResult] = useState<ResultZoneNativeResult | null>(null);

  // v1.0.58 — Official BTEB native lookup state. The portal's own API
  // needs roll + registration number + semester + exam year + a captcha
  // the student solves; the server relays the captcha image + token and
  // forwards the answer. Prefilled from the profile where known.
  const [officialFormOpen, setOfficialFormOpen] = useState(false);
  const [officialRoll, setOfficialRoll] = useState<string>(userProfile.boardRoll || '');
  const [officialReg, setOfficialReg] = useState<string>(userProfile.regNumber || '');
  const [officialSemester, setOfficialSemester] = useState<number>(userProfile.semester || 1);
  const [officialYear, setOfficialYear] = useState<number>(new Date().getFullYear());
  const [officialCaptcha, setOfficialCaptcha] = useState<{ image: string; token: string } | null>(null);
  const [officialCaptchaAnswer, setOfficialCaptchaAnswer] = useState('');
  // Curriculum the student picked for the Official BTEB lookup.
  // Default "15" = plain Diploma-in-Engineering. The list comes from
  // GET /api/results/bteb-official/curriculums (portal names); the
  // static list below is only the fallback if that fetch fails.
  const [officialCurriculumId, setOfficialCurriculumId] = useState<string>(BTEB_OFFICIAL_DEFAULT_CURRICULUM_CODE);
  const [officialCurriculums, setOfficialCurriculums] = useState<Array<{ code: string; name: string }>>([
    { code: '15', name: 'Diploma-in-Engineering' },
    { code: '14', name: 'Diploma-in-Engineering (Naval)' },
    { code: '19', name: 'Diploma-in-Textile Engineering' }
  ]);
  const [officialBusy, setOfficialBusy] = useState<'idle' | 'captcha' | 'lookup'>('idle');
  const [officialError, setOfficialError] = useState('');
  const [officialResult, setOfficialResult] = useState<BtebOfficialNativeResult | null>(null);

  // Search input state
  const [rollInput, setRollInput] = useState<string>(userProfile.boardRoll || '');
  const [selectedRegulation, setSelectedRegulation] = useState<string>('all');
  const isResultLookupInProgress = useRef(false);

  // Result retrieval status distinguishes missing local data from transport/service failures.
  const [searchStatus, setSearchStatus] = useState<
    | 'idle'
    | 'loading'
    | 'not_found'
    | 'error'
    | 'rate_limited'
    | 'external_unavailable'
    | 'timeout'
    | 'network_error'
    | 'service_unavailable'
  >('idle');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [notFoundRoll, setNotFoundRoll] = useState<string>('');
  const [alternateCurricula, setAlternateCurricula] = useState<string[]>([]);
  const [statementSourceNotice, setStatementSourceNotice] = useState<string | null>(null);
  const [activeStatement, setActiveStatement] = useState<BtebStudentResultStatement | null>(null);

  // In-app BTEB Result Zone viewer state (live result shown inside DiplomaMate)
  const [zoneRollInput, setZoneRollInput] = useState<string>(userProfile.boardRoll || '');
  const [zoneUrl, setZoneUrl] = useState<string>(BTEB_RESULTS_ZONE_URL);
  const [isZoneFrameLoading, setIsZoneFrameLoading] = useState<boolean>(true);
  // Roll that was auto-sent to Result Zone after a DiplomaMate gazette miss.
  // Shown in the viewer so the student knows why they are seeing Result Zone.
  const [zoneFallbackRoll, setZoneFallbackRoll] = useState<string | null>(null);

  // In-app official BTEB portal viewer state
  const [isOfficialFrameLoading, setIsOfficialFrameLoading] = useState<boolean>(true);

  // Statement page filters & navigation
  const [selectedSemesterTab, setSelectedSemesterTab] = useState<'all' | number>('all');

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

  const openOfficialResultPortal = async () => {
    try {
      await nativeService.openExternalUrl(OFFICIAL_BTEB_RESULTS_URL);
    } catch (error) {
      console.error('Failed to open official BTEB result portal:', error);
      showToast(t('results.toastOpenOfficialFailed'));
    }
  };

  const openBtebResultsZone = async () => {
    try {
      // Rebuild the link from the current roll instead of reusing a stored
      // URL, so the Diploma filter can never be lost — "Open in Browser"
      // always shows exactly what the viewer shows.
      await nativeService.openExternalUrl(buildResultZoneUrl(zoneRollInput));
    } catch (error) {
      console.error('Failed to open BTEB Results Zone:', error);
      showToast(t('results.toastOpenZoneFailed'));
    }
  };

  // Copy text (roll / registration no) so the student can paste it into the
  // official portal's form, which DiplomaMate cannot fill for them.
  const copyTextToClipboard = async (value: string, label: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else {
        const ta = document.createElement('textarea');
        ta.value = value;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      showToast(`${label} ${t('results.copiedSuffix')}`);
    } catch (error) {
      console.error('Failed to copy text:', error);
      showToast(`${t('results.copyFailedPrefix')} ${label}${t('results.copyFailedSuffix')}`);
    }
  };

  // Open the BTEB Result Zone viewer inside the app. A valid roll deep-links
  // straight to that roll's result page (btebresultszone.com/results/<roll>);
  // without a roll it opens the site's own roll search form.
  // `fromGazetteMiss` marks the unified-flow step 2: View Result found
  // nothing in DiplomaMate's own gazette, so the viewer opens automatically.
  const openResultZone = (roll?: string, fromGazetteMiss = false) => {
    const targetRoll = normalizeRollInput(roll !== undefined ? roll : zoneRollInput);
    setZoneRollInput(targetRoll);
    setZoneFallbackRoll(fromGazetteMiss ? targetRoll : null);
    // Always through buildResultZoneUrl — the Diploma in Engineering
    // filter is attached even when there is no roll yet.
    setZoneUrl(buildResultZoneUrl(targetRoll));
    setIsZoneFrameLoading(true);
    setViewMode('result-zone');
  };

  // v1.0.57 — try the NATIVE Result Zone page first: our server fetches the
  // roll's result from BTEB Result Zone and returns validated JSON, which
  // the app renders on its own result page. Returns true only when the
  // server answered available:true with a complete, validated result.
  // ANY failure (not found, upstream blocked, network error, malformed
  // payload) returns false and the caller falls back to the iframe viewer
  // — the user always sees a correct result or the old view, never a
  // wrong or half-built native page.
  const tryOpenNativeResultZone = async (roll: string): Promise<boolean> => {
    const targetRoll = normalizeRollInput(roll || '');
    if (!targetRoll || !/^\d{4,8}$/.test(targetRoll)) return false;
    try {
      const params = new URLSearchParams({ roll: targetRoll });
      const { data } = await requestResultLookup(`/api/results/result-zone?${params.toString()}`);
      if (!data || data.available !== true || !data.result) return false;
      const r = data.result as ResultZoneNativeResult;
      if (r.roll !== Number(targetRoll) || !Array.isArray(r.semesterResults) || r.semesterResults.length === 0) return false;
      if (!r.institute || typeof r.institute.name !== 'string' || !r.institute.name.trim()) return false;
      setZoneNativeResult(r);
      setZoneFallbackRoll(null);
      setViewMode('result-zone-native');
      setSearchStatus('idle');
      return true;
    } catch (error) {
      console.warn('Native Result Zone lookup failed, falling back to the viewer:', error instanceof Error ? error.message : 'unknown error');
      return false;
    }
  };

  // v1.0.57 — best Result Zone path: native page when the server has a
  // validated result, otherwise the existing iframe viewer.
  const openResultZoneBest = async (roll?: string, fromGazetteMiss = false) => {
    const targetRoll = normalizeRollInput(roll !== undefined ? roll : zoneRollInput);
    const shown = await tryOpenNativeResultZone(targetRoll);
    if (!shown) openResultZone(targetRoll, fromGazetteMiss);
  };

  // Open the official BTEB result portal inside the app. The portal asks for
  // exam, curriculum, semester, year, roll, registration number and an image
  // captcha that only the student can solve on the portal itself, so the
  // embedded page shows the portal's own form — the student fills it without
  // leaving the app. Defined here (before the view returns) because the
  // Result Zone viewer links to it as the unified flow's step 3.
  const openOfficialBteb = () => {
    setZoneFallbackRoll(null);
    setIsOfficialFrameLoading(true);
    setViewMode('official-bteb');
  };

  // v1.0.58 — Official BTEB native lookup. The portal's API needs a
  // captcha the student solves: fetch one, show the image, then submit
  // roll + reg + semester + year + the typed answer. The server
  // validates the returned transcript strictly and answers
  // available:true only for a complete, matching result; every other
  // outcome shows a plain error and keeps the portal iframe option —
  // never a wrong or half-built native page.
  const loadOfficialCaptcha = async (): Promise<boolean> => {
    setOfficialBusy('captcha');
    setOfficialError('');
    try {
      const { data } = await requestResultLookup('/api/results/bteb-official/captcha');
      if (!data || data.success !== true || typeof data.image !== 'string' || !data.image.startsWith('data:image/') || typeof data.token !== 'string' || !data.token) {
        setOfficialError(t('results.officialCaptchaFailed'));
        return false;
      }
      setOfficialCaptcha({ image: data.image, token: data.token });
      setOfficialCaptchaAnswer('');
      return true;
    } catch (error) {
      console.warn('Official BTEB captcha failed:', error instanceof Error ? error.message : 'unknown error');
      setOfficialError(t('results.officialCaptchaFailed'));
      return false;
    } finally {
      setOfficialBusy('idle');
    }
  };

  // v1.0.58 — load the portal's curriculum list and keep only the
  // diploma group, with the portal's own names. If the fetch fails
  // the static fallback list stays — the lookup still works with
  // the default code "15" (plain Diploma-in-Engineering).
  const loadOfficialCurriculums = async (): Promise<void> => {
    try {
      const { data } = await requestResultLookup('/api/results/bteb-official/curriculums');
      const list = Array.isArray(data?.curriculums) ? data.curriculums : [];
      const diploma = list
        .filter((c: any) => c && BTEB_OFFICIAL_DIPLOMA_CODES.includes(String(c.curriculumCode)) && typeof c.curriculumName === 'string' && c.curriculumName.trim())
        .map((c: any) => ({ code: String(c.curriculumCode), name: String(c.curriculumName).trim() }));
      if (diploma.length > 0) {
        setOfficialCurriculums(diploma);
        if (!diploma.some((c: { code: string }) => c.code === officialCurriculumId)) setOfficialCurriculumId(BTEB_OFFICIAL_DEFAULT_CURRICULUM_CODE);
      }
    } catch (error) {
      console.warn('Official BTEB curriculums failed:', error instanceof Error ? error.message : 'unknown error');
    }
  };

  const openOfficialForm = async () => {
    setOfficialFormOpen(true);
    setOfficialError('');
    void loadOfficialCurriculums();
    if (!officialCaptcha) await loadOfficialCaptcha();
  };

  const submitOfficialLookup = async () => {
    const roll = normalizeRollInput(officialRoll);
    const reg = normalizeRollInput(officialReg);
    const year = officialYear;
    const currentYear = new Date().getFullYear();
    if (!/^\d{6}$/.test(roll)) {
      setOfficialError(t('results.officialRollInvalid'));
      return;
    }
    if (!/^\d{6}$/.test(reg) && !/^\d{10}$/.test(reg)) {
      setOfficialError(t('results.officialRegInvalid'));
      return;
    }
    if (!officialSemester || officialSemester < 1 || officialSemester > 8) {
      setOfficialError(t('results.officialSemesterInvalid'));
      return;
    }
    if (!Number.isInteger(year) || year < 2000 || year > currentYear) {
      setOfficialError(t('results.officialYearInvalid'));
      return;
    }
    if (!officialCaptcha || !officialCaptchaAnswer.trim()) {
      setOfficialError(t('results.officialCaptchaEmpty'));
      return;
    }
    setOfficialBusy('lookup');
    setOfficialError('');
    try {
      const response = await apiFetch('/api/results/bteb-official', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roll,
          regNumber: reg,
          curriculumId: officialCurriculumId,
          semester: officialSemester,
          examYear: year,
          captchaToken: officialCaptcha.token,
          captchaAnswer: officialCaptchaAnswer.trim()
        })
      });
      const data = await response.json().catch(() => null) as any;
      if (!data || data.available !== true || !data.result) {
        const reason = typeof data?.reason === 'string' ? data.reason : 'upstream_unavailable';
        if (reason === 'captcha_invalid') {
          // A spent token can never be reused: fetch a fresh captcha
          // and let the student try again with the new image.
          setOfficialCaptcha(null);
          setOfficialCaptchaAnswer('');
          setOfficialError(t('results.officialCaptchaWrong'));
          await loadOfficialCaptcha();
        } else if (reason === 'not_found') {
          setOfficialError(t('results.officialNotFound'));
        } else if (reason === 'invalid_input') {
          setOfficialError(t('results.officialInvalidInput'));
        } else {
          setOfficialError(t('results.officialUnavailable'));
        }
        return;
      }
      const r = data.result as BtebOfficialNativeResult;
      if (r.roll !== roll || r.regNo !== reg || r.curriculum?.code !== officialCurriculumId || !r.studentName || !r.semester || r.semester.semester !== officialSemester || !Array.isArray(r.semester.subjects) || r.semester.subjects.length === 0) {
        setOfficialError(t('results.officialNotFound'));
        return;
      }
      setOfficialResult(r);
      setOfficialFormOpen(false);
      setViewMode('official-bteb-native');
    } catch (error) {
      console.warn('Official BTEB lookup failed:', error instanceof Error ? error.message : 'unknown error');
      setOfficialError(t('results.officialUnavailable'));
    } finally {
      setOfficialBusy('idle');
    }
  };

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

  // Main Native Result Lookup Handler — gazette first (step 1 of the
  // unified flow). The curriculum is always Diploma in Engineering: the
  // gazette store holds Diploma records only, and Result Zone is always
  // opened with the Diploma filter, so no other exam can be shown.
  const handleViewResult = async (
    overrideRoll?: string,
    overrideRegulation?: string
  ) => {
    if (isResultLookupInProgress.current) return;

    const rawTarget = overrideRoll !== undefined ? overrideRoll : rollInput;
    const targetRoll = normalizeRollInput(rawTarget);
    const effectiveCurriculum = DIPLOMA_CURRICULUM_ID;
    const effectiveRegulation = overrideRegulation !== undefined ? overrideRegulation : selectedRegulation;

    if (overrideRoll !== undefined) setRollInput(targetRoll);
    if (overrideRegulation !== undefined) setSelectedRegulation(overrideRegulation);

    setErrorMessage('');
    setAlternateCurricula([]);
    setStatementSourceNotice(null);

    if (!targetRoll || !/^\d{4,8}$/.test(targetRoll)) {
      setSearchStatus('error');
      setErrorMessage(t('results.errInvalidRoll'));
      return;
    }

    isResultLookupInProgress.current = true;
    setSearchStatus('loading');
    setNotFoundRoll('');

    try {
      const params = new URLSearchParams({
        roll: targetRoll,
        curriculum: effectiveCurriculum,
        regulation: effectiveRegulation
      });

      const { response: res, data } = await requestResultLookup(`/api/results/lookup?${params.toString()}`);

      if (res.status === 429 || data?.rateLimited) {
        setSearchStatus('rate_limited');
        setErrorMessage(data?.error || t('results.rateLimitedFallback'));
        return;
      }

      if (data?.externalUnavailable && data?.found === false) {
        console.warn(
          'BTEB result is not present in the imported Gazette records:',
          data.error || 'Result is not in the imported Gazette records.'
        );
        setSearchStatus('not_found');
        setNotFoundRoll(targetRoll);
        setErrorMessage('');
        // Unified flow, step 2: not in our gazette — try the native
        // Result Zone page first, fall back to the iframe viewer.
        await openResultZoneBest(targetRoll, true);
        return;
      }

      if (data?.timeout) {
        setSearchStatus('timeout');
        setErrorMessage(
          data.error || t('results.timeout15')
        );
        return;
      }

      if (!res.ok) {
        console.error(`BTEB result API returned HTTP ${res.status}:`, data?.error || 'No error details returned.');
        if (res.status >= 500) {
          setSearchStatus('service_unavailable');
          setErrorMessage(data?.error || t('results.serviceUnavailable'));
        } else {
          setSearchStatus('error');
          setErrorMessage(data?.error || `${t('results.httpErrorPrefix')} ${res.status}${t('results.httpErrorSuffix')}`);
        }
        return;
      }

      if (!data) {
        setSearchStatus('error');
        setErrorMessage(t('results.lookupUnreadableLater'));
        return;
      }

      if (data.externalUnavailable) {
        setSearchStatus('service_unavailable');
        setErrorMessage(data.error || t('results.serviceUnavailableNoResult'));
        return;
      }

      if (!data.found || !data.statement) {
        setSearchStatus('not_found');
        setNotFoundRoll(targetRoll);
        setAlternateCurricula(Array.isArray(data.alternateCurricula) ? data.alternateCurricula : []);
        // Unified flow, step 2: not in our gazette — try the native
        // Result Zone page first, fall back to the iframe viewer.
        await openResultZoneBest(targetRoll, true);
        return;
      }

      // Success: open native result statement page inside DiplomaMate
      setActiveStatement(data.statement);
      setStatementSourceNotice(data.notice || null);
      setViewMode('statement');
      setSelectedSemesterTab('all');
      setSearchStatus('idle');
      showToast(`${t('results.loadedPrefix')} ${targetRoll} ${t('results.loadedSuffix')}`);
    } catch (err) {
      const failure = err instanceof ResultLookupRequestError ? err.failure : 'request';
      const reason = err instanceof Error ? err.message : t('results.unknownLookupError');
      console.error('BTEB Result lookup request failed:', reason);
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

  // Trigger print / save PDF
  const handlePrintOrSavePdf = () => {
    window.print();
  };

  const formatOrdinal = (num: number) => {
    if (num === 1) return t('semester.ordinal1st');
    if (num === 2) return t('semester.ordinal2nd');
    if (num === 3) return t('semester.ordinal3rd');
    return `${num}${t('semester.ordinalTh')}`;
  };

  const getGpaBadge = (gpa: number | null | undefined) => {
    if (gpa === null || gpa === undefined) return '—';
    return gpa.toFixed(2);
  };

  const getGpaScaleComment = (gpa: number | null | undefined) => {
    if (gpa === null || gpa === undefined) return '';
    if (gpa >= 4.0) return t('results.gpaAplus');
    if (gpa >= 3.75) return t('results.gpaA');
    if (gpa >= 3.5) return t('results.gpaAminus');
    if (gpa >= 3.25) return t('results.gpaBplus');
    if (gpa >= 3.0) return t('results.gpaB');
    if (gpa >= 2.75) return t('results.gpaBminus');
    if (gpa >= 2.5) return t('results.gpaCplus');
    if (gpa >= 2.25) return t('results.gpaC');
    if (gpa >= 2.0) return t('results.gpaD');
    return t('results.gpaF');
  };

  // Filtered semester results for active statement
  const displayedSemesterItems = useMemo(() => {
    if (!activeStatement) return [];
    if (selectedSemesterTab === 'all') {
      return activeStatement.semesterResults;
    }
    return activeStatement.semesterResults.filter(s => s.semester === selectedSemesterTab);
  }, [activeStatement, selectedSemesterTab]);

  // ============================================================================
  // VIEW MODE: NATIVE RESULTS PAGE INSIDE DIPLOMAMATE
  // ============================================================================
  if (viewMode === 'statement' && activeStatement) {
    const isCompleted = activeStatement.overallStatus === 'passed_all';
    const isReferredPending = activeStatement.overallStatus === 'referred_pending';

    return (
      <div className="space-y-4 pb-16 print-page-container">
        {/* Navigation & Action Bar (Hidden during print) */}
        <div className="no-print bg-surface rounded-2xl border border-slate-200/90 p-3 shadow-xs flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setViewMode('search')}
              className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center font-bold text-xs gap-1.5 cursor-pointer"
              title={t('results.returnToSearchTitle')}
            >
              <ArrowLeft aria-hidden="true" className="w-4 h-4" />
              <span>{t('results.backToSearch')}</span>
            </button>

            <div className="h-5 w-px bg-slate-200 hidden sm:block" />

            <span className="text-xs font-semibold text-slate-500 hidden sm:inline">
              {t('results.viewingFor')} <strong className="font-mono text-text-primary">{activeStatement.rollNumber}</strong>
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handlePrintOrSavePdf}
              className="allow-print px-3.5 py-2 rounded-xl bg-brand-blue hover:bg-blue-700 text-white font-bold text-xs shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer"
              title={t('results.printTitle')}
            >
              <Printer aria-hidden="true" className="w-4 h-4" />
              <span>{t('results.printPdf')}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setActiveStatement(null);
                setViewMode('search');
              }}
              className="px-3 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors cursor-pointer"
            >
              {t('results.searchAnotherRoll')}
            </button>
          </div>
        </div>

        {/* Official Academic Transcript Card / Statement */}
        <div className="dm-card overflow-hidden print-card">
          {/* Official BTEB Header Header Strip */}
          <div className="bg-blue-950 text-white p-5 sm:p-6 relative">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-teal-500/20 text-teal-300 border border-teal-400/30 text-[11px] font-bold">
                    <ShieldCheck aria-hidden="true" className="w-3.5 h-3.5 text-teal-300" />
                    {t('results.gazetteStatement')}
                  </span>
                  <span className="text-[11px] text-blue-200 font-mono">
                    {activeStatement.regulation} {t('results.probidhan')}
                  </span>
                </div>
                <h1 className="ios-large-title text-xl sm:text-2xl font-black tracking-tight text-white">
                  {t('results.boardName')}
                </h1>
                <p className="text-xs sm:text-sm text-blue-200 font-medium">
                  {activeStatement.curriculumName} · {t('results.academicProgression')}
                </p>
              </div>

              {/* Status Emblem */}
              <div className="sm:text-right shrink-0">
                {isCompleted ? (
                  <div className="inline-flex flex-col sm:items-end bg-green-500/20 border border-green-400/40 px-3.5 py-2 rounded-2xl">
                    <span className="text-[10px] font-extrabold uppercase text-green-300 tracking-wider flex items-center gap-1">
                      <Award aria-hidden="true" className="w-3.5 h-3.5" />
                      {t('results.diplomaCompleted')}
                    </span>
                    <span className="text-xl font-black font-mono text-green-200">
                      CGPA {activeStatement.overallCgpa?.toFixed(2) || t('results.passUpper')}
                    </span>
                  </div>
                ) : isReferredPending ? (
                  <div className="inline-flex flex-col sm:items-end bg-amber-500/20 border border-amber-400/40 px-3.5 py-2 rounded-2xl">
                    <span className="text-[10px] font-extrabold uppercase text-amber-300 tracking-wider flex items-center gap-1">
                      <AlertTriangle aria-hidden="true" className="w-3.5 h-3.5" />
                      {t('results.referredPending')}
                    </span>
                    <span className="text-sm font-extrabold text-amber-200 font-mono">
                      {activeStatement.currentFailedSubjects.length} {activeStatement.currentFailedSubjects.length === 1 ? t('results.subjectToClearSingular') : t('results.subjectsToClearPlural')}
                    </span>
                  </div>
                ) : (
                  <div className="inline-flex flex-col sm:items-end bg-blue-500/20 border border-blue-400/40 px-3.5 py-2 rounded-2xl">
                    <span className="text-[10px] font-extrabold uppercase text-blue-300 tracking-wider">
                      {t('results.academicProgress')}
                    </span>
                    <span className="text-sm font-extrabold text-blue-100 font-mono">
                      {activeStatement.completedSemestersCount} {t('results.semestersCleared')}
                    </span>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Student & Polytechnic Identification Grid */}
          <div className="p-4 sm:p-6 border-b border-slate-100 bg-slate-50/60">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs">
              <div className="p-3 bg-surface rounded-xl border border-slate-200/80 shadow-2xs">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                  {t('results.boardRollHeading')}
                </span>
                <span className="text-base sm:text-lg font-black font-mono text-text-primary tracking-tight tabular-nums block mt-0.5">
                  {activeStatement.rollNumber}
                </span>
              </div>

              <div className="p-3 bg-surface rounded-xl border border-slate-200/80 shadow-2xs">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                  {t('results.curriculumReg')}
                </span>
                <span className="font-bold text-text-primary text-xs sm:text-sm block mt-0.5 truncate" title={activeStatement.curriculumName}>
                  {activeStatement.curriculumName}
                </span>
                <span className="text-[11px] text-slate-500 font-mono">
                  {activeStatement.regulation} {t('results.probidhan')}
                </span>
              </div>

              <div className="p-3 bg-surface rounded-xl border border-slate-200/80 shadow-2xs col-span-2">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                  {t('results.instituteHeading')}
                </span>
                <span className="font-bold text-text-primary text-xs sm:text-sm block mt-0.5">
                  {activeStatement.institute.name}
                </span>
                <span className="text-[11px] text-slate-500 font-mono">
                  {t('results.codeLabel')} {activeStatement.institute.code} {activeStatement.institute.district ? `${t('results.districtLabel')} ${activeStatement.institute.district}` : ''}
                </span>
              </div>
            </div>

            {(activeStatement.regulationNote || statementSourceNotice) && (
              <div className="mt-3 p-2.5 rounded-xl bg-blue-50/80 border border-blue-200 text-xs text-blue-900 flex items-center gap-2">
                <Info aria-hidden="true" className="w-4 h-4 text-brand-blue shrink-0" />
                <span>
                  {activeStatement.regulationNote}
                  {activeStatement.regulationNote && statementSourceNotice ? ' · ' : ''}
                  {statementSourceNotice}
                </span>
              </div>
            )}
          </div>

          {/* Multi-Semester Progression Timeline (1st to 8th Semester) */}
          <div className="p-4 sm:p-6 border-b border-slate-100 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary flex items-center gap-1.5">
                <Calendar aria-hidden="true" className="w-3.5 h-3.5 text-brand-blue" />
                <span>{t('results.progressionStrip')}</span>
              </h2>
              <span className="text-[11px] text-slate-500 font-medium">
                {activeStatement.semesterResults.length} {activeStatement.semesterResults.length === 1 ? t('results.publishedSemesterSingular') : t('results.publishedSemesterPlural')}
              </span>
            </div>

            <div className="grid grid-cols-4 sm:grid-cols-8 gap-2">
              {semestersList.map(sem => {
                const semRec = activeStatement.semesterResults.find(s => s.semester === sem);
                const isPassed = semRec?.status === 'passed';
                const isReferred = semRec?.status === 'referred' || semRec?.status === 'failed';
                const isWithheld = semRec?.status === 'withheld';
                const isSelected = selectedSemesterTab === sem;
                const activeRefCount = semRec?.failedSubjects.filter(f => !f.passed).length || semRec?.failedSubjects.length || 0;

                return (
                  <button
                    key={sem}
                    type="button"
                    onClick={() => setSelectedSemesterTab(selectedSemesterTab === sem ? 'all' : sem)}
                    className={`p-2.5 rounded-xl border text-center transition-all cursor-pointer ${
                      isSelected
                        ? 'ring-2 ring-brand-blue shadow-xs'
                        : ''
                    } ${
                      isPassed
                        ? 'bg-green-50/80 border-green-200 text-green-950 hover:border-green-400'
                        : isReferred
                          ? 'bg-amber-50/80 border-amber-200 text-amber-950 hover:border-amber-400'
                          : isWithheld
                            ? 'bg-rose-50/80 border-rose-200 text-rose-950'
                            : 'bg-slate-50 border-slate-200/60 text-slate-400'
                    }`}
                  >
                    <span className="text-[10px] font-bold block">
                      {formatOrdinal(sem)}
                    </span>
                    {isPassed ? (
                      <span className="text-xs font-black font-mono text-green-700 block mt-0.5 tabular-nums">
                        {semRec?.gpa ? semRec.gpa.toFixed(2) : t('results.passUpper')}
                      </span>
                    ) : isReferred ? (
                      <span className="text-[10px] font-bold text-amber-800 block mt-0.5">
                        {t('results.refUpper')} ({activeRefCount || '!'})
                      </span>
                    ) : isWithheld ? (
                      <span className="text-[10px] font-bold text-rose-800 block mt-0.5">
                        {t('results.whShort')}
                      </span>
                    ) : (
                      <span className="text-[10px] font-mono block mt-0.5 text-slate-300">
                        —
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {selectedSemesterTab !== 'all' && (
              <div className="flex items-center justify-between text-xs pt-1">
                <span className="text-slate-500">
                  {t('results.filteredTo')} <strong>{formatOrdinal(selectedSemesterTab)} {t('results.semesterWord')}</strong>
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedSemesterTab('all')}
                  className="text-brand-blue font-bold hover:underline"
                >
                  {t('results.showAllSemesters')}
                </button>
              </div>
            )}
          </div>

          {/* Pending Referred Subjects Notice Banner (if any) */}
          {activeStatement.currentFailedSubjects.length > 0 && (
            <div className="m-4 sm:m-6 p-4 rounded-2xl bg-amber-50 border border-amber-200/90 space-y-3">
              <div className="flex items-start gap-2.5">
                <AlertTriangle aria-hidden="true" className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <h3 className="text-xs sm:text-sm font-bold text-amber-950">
                    {t('results.actionRequired')} {activeStatement.currentFailedSubjects.length} {activeStatement.currentFailedSubjects.length === 1 ? t('results.referredUnclearedSingular') : t('results.referredUnclearedPlural')}
                  </h3>
                  <p className="text-xs text-amber-800/90 mt-0.5">
                    {t('results.referredNote')}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                {activeStatement.currentFailedSubjects.map((sub, idx) => (
                  <div
                    key={`${sub.subCode}_${idx}`}
                    className="p-3 bg-surface rounded-xl border border-amber-200/80 flex items-center justify-between gap-2 text-xs"
                  >
                    <div>
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono font-bold text-amber-900 bg-amber-100 px-1.5 py-0.5 rounded text-[11px]">
                          {sub.subCode}
                        </span>
                        <span className="font-bold text-text-primary">
                          {sub.subName || `Subject Code ${sub.subCode}`}
                        </span>
                      </div>
                      <span className="text-[10px] text-slate-500 mt-0.5 block">
                        {t('results.originLabel')} {formatOrdinal(sub.originSemester)} {t('results.semesterWord')}
                      </span>
                    </div>

                    <span className="px-2 py-1 rounded bg-rose-50 text-rose-700 border border-rose-200 font-mono font-bold text-[10px] shrink-0">
                      {t('results.failedPrefix')} {sub.type === 'T' ? t('results.theoryT') : sub.type === 'P' ? t('results.practicalP') : sub.type === 'T,P' ? t('results.theoryPractical') : sub.type}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Detailed Semester-by-Semester Cards */}
          <div className="p-4 sm:p-6 space-y-4">
            <h2 className="text-xs font-bold uppercase tracking-wider text-text-primary flex items-center gap-1.5">
              <GraduationCap aria-hidden="true" className="w-4 h-4 text-brand-blue" />
              <span>{t('results.semesterWiseResults')}</span>
            </h2>

            {displayedSemesterItems.length === 0 ? (
              <div className="p-8 text-center text-slate-400 text-xs">
                {t('results.noRecordsFilter')}
              </div>
            ) : (
              <div className="space-y-4">
                {displayedSemesterItems.map(semItem => {
                  const isPass = semItem.status === 'passed';
                  const isRef = semItem.status === 'referred' || semItem.status === 'failed';
                  const activeSemFailedCount = semItem.failedSubjects.filter(f => !f.passed).length || semItem.failedSubjects.length;

                  return (
                    <div
                      key={semItem.semester}
                      className="border border-slate-200 rounded-2xl overflow-hidden bg-surface shadow-xs"
                    >
                      {/* Card Header */}
                      <div
                        className={`p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b ${
                          isPass
                            ? 'bg-green-50/70 border-green-200/80 text-green-950'
                            : isRef
                              ? 'bg-amber-50/70 border-amber-200/80 text-amber-950'
                              : 'bg-slate-50 border-slate-200 text-slate-900'
                        }`}
                      >
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className="px-2 py-0.5 rounded-md bg-text-primary text-white text-[11px] font-bold uppercase font-mono">
                              {formatOrdinal(semItem.semester)} {t('results.semesterWord')}
                            </span>
                            <span className="text-xs font-semibold text-slate-600">
                              {activeStatement.regulation} {t('results.probidhan')}
                            </span>
                          </div>
                          <h3 className="text-sm font-bold text-text-primary mt-1">
                            {formatOrdinal(semItem.semester)} {t('results.semesterExamResult')}
                          </h3>
                        </div>

                        <div className="flex items-center gap-3">
                          {isPass ? (
                            <div className="bg-surface px-3.5 py-2 rounded-xl border border-green-200 shadow-2xs flex items-center gap-2">
                              <CheckCircle2 aria-hidden="true" className="w-4 h-4 text-green-600" />
                              <div>
                                <span className="text-[10px] font-bold uppercase text-green-700 block">
                                  {t('results.semesterGpaLabel')}
                                </span>
                                <span className="text-base font-black font-mono text-green-800 tabular-nums">
                                  {semItem.gpa !== null && semItem.gpa !== undefined ? semItem.gpa.toFixed(2) : t('results.passUpper')}
                                </span>
                              </div>
                            </div>
                          ) : isRef ? (
                            <div className="bg-surface px-3.5 py-2 rounded-xl border border-amber-300 shadow-2xs flex items-center gap-2">
                              <AlertTriangle aria-hidden="true" className="w-4 h-4 text-amber-600" />
                              <div>
                                <span className="text-[10px] font-bold uppercase text-amber-700 block">
                                  {t('results.resultStatus')}
                                </span>
                                <span className="text-xs font-extrabold text-amber-900 font-mono">
                                  {t('results.referredLabel')} ({activeSemFailedCount} {t('results.subjShort')})
                                </span>
                              </div>
                            </div>
                          ) : (
                            <span className="px-3 py-1.5 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">
                              {semItem.status.toUpperCase()}
                            </span>
                          )}

                          {semItem.cgpa && (
                            <div className="bg-surface px-3 py-1.5 rounded-xl border border-blue-200">
                              <span className="text-[10px] font-bold text-brand-blue block">CGPA</span>
                              <span className="text-sm font-extrabold font-mono text-text-primary">
                                {semItem.cgpa.toFixed(2)}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Card Content & Breakdown */}
                      <div className="p-4 space-y-3 text-xs">
                        {isPass && semItem.gpa !== null && (
                          <div className="flex items-center justify-between p-2.5 rounded-xl bg-green-50/50 border border-green-200/60">
                            <span className="font-semibold text-green-950">
                              {t('results.clearPass')}
                            </span>
                            <span className="font-bold text-green-800 bg-surface px-2 py-0.5 rounded border border-green-200 text-[11px]">
                              {getGpaScaleComment(semItem.gpa)}
                            </span>
                          </div>
                        )}

                        {/* Referred / Cleared Subjects List if any */}
                        {semItem.failedSubjects.length > 0 && (
                          <div className="space-y-1.5">
                            <span className="font-bold text-amber-950 text-[11px] uppercase tracking-wider block">
                              {t('results.referredBreakdown')}
                            </span>
                            <div className="divide-y divide-amber-100 border border-amber-200 rounded-xl overflow-hidden bg-amber-50/30">
                              {semItem.failedSubjects.map((fs, idx) => (
                                <div
                                  key={`${fs.subCode}_${idx}`}
                                  className="p-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                                >
                                  <div className="flex items-center gap-2">
                                    <span
                                      className={`font-mono font-bold px-2 py-0.5 rounded text-xs border ${
                                        fs.passed
                                          ? 'bg-green-100 text-green-900 border-green-300'
                                          : 'bg-amber-100 text-amber-900 border-amber-300'
                                      }`}
                                    >
                                      {fs.subCode}
                                    </span>
                                    <span className="font-semibold text-text-primary">
                                      {fs.subName || `Subject Code ${fs.subCode}`}
                                    </span>
                                  </div>
                                  {fs.passed ? (
                                    <span className="px-2 py-0.5 rounded bg-green-100 text-green-800 border border-green-200 font-mono font-bold text-[10px] self-start sm:self-center">
                                      {fs.type === 'T' ? t('results.clearedTheory') : fs.type === 'P' ? t('results.clearedPractical') : `${t('results.clearedOther')} (${fs.type})`}
                                    </span>
                                  ) : (
                                    <span className="px-2 py-0.5 rounded bg-rose-100 text-rose-800 border border-rose-200 font-mono font-bold text-[10px] self-start sm:self-center">
                                      {t('results.failedPrefix')} {fs.type === 'T' ? t('results.theoryT') : fs.type === 'P' ? t('results.practicalP') : fs.type}
                                    </span>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        {/* Publications & Gazette Provenance */}
                        <div className="pt-2 border-t border-slate-100 space-y-1">
                          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">
                            {t('results.gazetteRef')}
                          </span>
                          <div className="space-y-1">
                            {semItem.publications.map((pub, pIdx) => (
                              <div
                                key={pIdx}
                                className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-lg bg-slate-50 border border-slate-100 text-[11px] text-slate-600"
                              >
                                <span className="font-mono text-slate-700">
                                  📄 {pub.fileName || t('results.officialResultBook')}
                                </span>
                                <div className="flex items-center gap-2 text-slate-500">
                                  <span>
                                    {t('results.publishedLabel')} {pub.date ? new Date(pub.date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : t('results.officialGazette')}
                                  </span>
                                  {pub.republished && (
                                    <span className="px-1.5 py-0.2 rounded bg-blue-100 text-blue-800 text-[10px] font-bold">
                                      {t('results.republished')}
                                    </span>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Legal Provenance & Disclaimer Footer */}
          <div className="p-4 sm:p-6 bg-slate-50 border-t border-slate-200 text-xs text-slate-500 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <ShieldCheck aria-hidden="true" className="w-4 h-4 text-green-600" />
                <span className="font-bold text-text-primary">
                  {t('results.dataSourceLabel')} {activeStatement.dataSourceLabel}
                </span>
              </div>
              <span className="text-[11px] font-mono text-slate-400">
                {t('results.retrievedLabel')} {new Date(activeStatement.retrievedAt).toLocaleString('en-GB')}
              </span>
            </div>
            <p className="text-[11px] leading-relaxed text-slate-500">
              {t('results.disclaimer')}
            </p>
          </div>
        </div>

        {/* Quick Footer Action Buttons (Hidden during print) */}
        <div className="no-print flex flex-wrap items-center justify-between gap-3 pt-2">
          <button
            type="button"
            onClick={() => setViewMode('search')}
            className="px-4 py-2.5 rounded-xl border border-slate-200 bg-surface hover:bg-slate-50 text-slate-700 font-bold text-xs flex items-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft aria-hidden="true" className="w-4 h-4" />
            <span>{t('results.searchAnotherRoll')}</span>
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveScreen('semester')}
              className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-900 text-white font-bold text-xs transition-colors cursor-pointer"
            >
              {t('results.openCgpa')}
            </button>

            <button
              type="button"
              onClick={handlePrintOrSavePdf}
              className="allow-print px-4 py-2.5 rounded-xl bg-brand-blue hover:bg-blue-700 text-white font-bold text-xs shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <Printer aria-hidden="true" className="w-4 h-4" />
              <span>{t('results.printPdf')}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ============================================================================
  // VIEW MODE: NATIVE BTEB RESULT ZONE PAGE (v1.0.57) — the roll's result
  // rendered by DiplomaMate itself from validated server JSON. No iframe,
  // no Result Zone portal. Shown ONLY when the server answered
  // available:true with a complete validated result; every other outcome
  // falls back to the iframe viewer, so this page can never show a wrong
  // or half-built result. No CGPA is shown: Result Zone does not publish
  // one in this payload and computing it from partial semester GPAs is
  // proven wrong (see server.ts 9B-2).
  // ============================================================================
  if (viewMode === 'result-zone-native' && zoneNativeResult) {
    const native = zoneNativeResult;
    const failedNow = native.currentFailedSubjects;
    const formatPubDate = (iso: string) => {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return iso;
      return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
    };
    return (
      <div className="space-y-4 pb-12">
        {/* Navigation & Action Bar */}
        <div className="bg-surface rounded-2xl border border-slate-200/90 p-3 shadow-xs flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setZoneNativeResult(null);
                setViewMode('search');
              }}
              className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center font-bold text-xs gap-1.5 cursor-pointer"
              title={t('results.returnToSearchTitle')}
            >
              <ArrowLeft aria-hidden="true" className="w-4 h-4" />
              <span>{t('results.backToSearch')}</span>
            </button>
            <span className="text-xs font-semibold text-slate-500 hidden sm:inline">
              {t('results.nativeViewingFor')} <strong className="font-mono text-text-primary">{native.roll}</strong>
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={openOfficialBteb}
              className="px-3 py-2 rounded-xl bg-blue-950 hover:bg-blue-900 text-white text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer"
              title={t('results.openOfficialTitle')}
            >
              <ShieldCheck aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('results.openOfficialBteb')}</span>
            </button>
            <button
              type="button"
              onClick={() => openResultZone(String(native.roll))}
              className="px-3 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('results.nativeViewOnZone')}</span>
            </button>
          </div>
        </div>

        {/* Source attribution — the result below comes from BTEB Result Zone */}
        <div className="rounded-2xl border border-teal-200 bg-teal-50 p-4 shadow-xs space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-teal-600 text-white text-[11px] font-extrabold tracking-wide">
              <Award aria-hidden="true" className="w-3.5 h-3.5" />
              BTEB RESULT ZONE
            </span>
            <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-blue-600 text-white text-[11px] font-extrabold tracking-wide">
              {t('results.diplomaOnlyBadge')}
            </span>
          </div>
          <p className="text-[11px] font-semibold text-teal-800">
            {t('results.nativeSourceNote')}
          </p>
        </div>

        {/* Student / institute summary */}
        <div className="dm-card p-4 sm:p-5 space-y-2">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-blue-50 text-brand-blue flex items-center justify-center shrink-0">
              <GraduationCap aria-hidden="true" className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="font-bold text-base text-text-primary leading-tight">{native.institute.name}</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {native.institute.district} · {t('results.nativeRegulation')} {native.regulation} · {t('results.boardRollNumberLabel')} <span className="font-mono font-semibold text-text-primary">{native.roll}</span>
              </p>
            </div>
          </div>
          {failedNow.length > 0 ? (
            <div className="rounded-xl bg-rose-50 border border-rose-200 px-3 py-2.5">
              <p className="text-sm font-bold text-rose-700">
                {failedNow.length} {t('results.nativeYetToPass')}
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {failedNow.map((f) => (
                  <span key={f.subCode} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white border border-rose-200 text-[11px] font-semibold text-rose-800">
                    <span className="font-mono">{f.subCode}</span> {f.subName}
                  </span>
                ))}
              </div>
            </div>
          ) : (
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2.5 flex items-center gap-2">
              <CheckCircle2 aria-hidden="true" className="w-4 h-4 text-emerald-600 shrink-0" />
              <p className="text-sm font-bold text-emerald-700">{t('results.nativeAllPassed')}</p>
            </div>
          )}
        </div>

        {/* Per-semester result cards (newest semester first, as served) */}
        {native.semesterResults.map((sem) => {
          const latest = sem.publications[0];
          const isPassed = sem.status === 'passed';
          return (
            <div key={sem.semester} className="dm-card p-4 sm:p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-bold text-base text-text-primary flex items-center gap-2">
                  <span className="w-8 h-8 rounded-lg bg-blue-50 text-brand-blue flex items-center justify-center text-xs font-extrabold">{sem.semester}</span>
                  {formatOrdinal(sem.semester)} {t('results.semesterWord')}
                </h3>
                <div className="flex flex-wrap items-center gap-1.5">
                  {latest && typeof latest.gpa === 'number' && (
                    <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-blue-600 text-white text-[11px] font-extrabold">
                      {t('results.nativeGpa')} {latest.gpa.toFixed(2)}
                    </span>
                  )}
                  <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-extrabold ${isPassed ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'}`}>
                    {isPassed ? t('results.nativePassed') : sem.status === 'failed' ? t('results.nativeFailed') : sem.status}
                  </span>
                  {latest && latest.promotionType === 'promoted' && (
                    <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-teal-100 text-teal-800 text-[11px] font-extrabold">
                      {t('results.nativePromoted')}
                    </span>
                  )}
                </div>
              </div>

              {sem.publications.map((pub, pubIdx) => (
                <div key={`${pub.date}-${pubIdx}`} className="rounded-xl border border-slate-200 overflow-hidden">
                  <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
                    <Calendar aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                    <span>{t('results.nativePublished')}: <strong className="text-slate-700">{formatPubDate(pub.date)}</strong></span>
                    {pub.fileName && <span className="font-mono truncate max-w-[220px]">{pub.fileName}</span>}
                    {typeof pub.gpa === 'number' && <span className="font-semibold text-blue-700">{t('results.nativeGpa')} {pub.gpa.toFixed(2)}</span>}
                  </div>
                  {pub.failedSubjects.length > 0 ? (
                    <ul className="divide-y divide-slate-100">
                      {pub.failedSubjects.map((sub) => (
                        <li key={`${sub.subCode}-${sub.originSemester}`} className="px-3 py-2 flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-text-primary truncate">
                              <span className="font-mono text-brand-blue">{sub.subCode}</span> {sub.subName}
                            </p>
                            <p className="text-[11px] text-slate-500">
                              {t('results.originLabel')} {formatOrdinal(sub.originSemester)} {t('results.semesterWord')} · {sub.type === 'P' ? t('results.nativePractical') : t('results.nativeTheory')}
                            </p>
                          </div>
                          <span className={`shrink-0 inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold ${sub.passed ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'}`}>
                            {sub.passed ? t('results.nativePassed') : t('results.nativeYetToPassBadge')}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="px-3 py-2 text-xs text-emerald-700 flex items-center gap-1.5">
                      <CheckCircle2 aria-hidden="true" className="w-3.5 h-3.5" />
                      {t('results.nativeAllPassed')}
                    </p>
                  )}
                </div>
              ))}
            </div>
          );
        })}

        {/* Footer: credit + fallbacks */}
        <div className="space-y-2">
          <p className="text-[11px] text-slate-500 text-center">
            {t('results.resultSource')} <strong className="text-slate-700">BTEB Result Zone</strong> {t('results.zoneSourceRest')}
          </p>
          <p className="text-[11px] text-slate-500 text-center">{t('results.nativeDiplomaOnly')}</p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={openOfficialBteb}
              className="min-h-[44px] px-4 py-2 rounded-xl bg-blue-950 hover:bg-blue-900 text-white text-xs font-bold shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <ShieldCheck aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('results.checkOfficialInstead')}</span>
            </button>
            <button
              type="button"
              onClick={() => openResultZone(String(native.roll))}
              className="min-h-[44px] px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-bold shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('results.nativeViewOnZone')}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ============================================================================
  // VIEW MODE: BTEB RESULT ZONE — LIVE RESULT SHOWN INSIDE DIPLOMAMATE
  // ============================================================================
  // ============================================================================
  // VIEW MODE: NATIVE OFFICIAL BTEB PAGE (v1.0.58) — the student's
  // transcript rendered by DiplomaMate itself from validated server JSON
  // (POST /api/results/bteb-official). No iframe, no portal form. Shown
  // ONLY when the server answered available:true with a complete
  // validated result for THIS roll + reg + semester; every other outcome
  // shows a plain error in the form and keeps the portal iframe option,
  // so this page can never show a wrong or half-built result. GPA/CGPA
  // are shown ONLY when the board itself returned them — nothing is
  // computed from partial data.
  // ============================================================================
  if (viewMode === 'official-bteb-native' && officialResult) {
    const off = officialResult;
    const sem = off.semester;
    const isPassed = ['PASS', 'PASSED', 'P'].includes(sem.status.toUpperCase());
    const isFailed = ['FAIL', 'FAILED', 'F', 'REFERRED'].includes(sem.status.toUpperCase());
    return (
      <div className="space-y-4 pb-12">
        {/* Navigation & Action Bar */}
        <div className="bg-surface rounded-2xl border border-slate-200/90 p-3 shadow-xs flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setOfficialResult(null);
                setViewMode('search');
              }}
              className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center font-bold text-xs gap-1.5 cursor-pointer"
              title={t('results.returnToSearchTitle')}
            >
              <ArrowLeft aria-hidden="true" className="w-4 h-4" />
              <span>{t('results.backToSearch')}</span>
            </button>
            <span className="text-xs font-semibold text-slate-500 hidden sm:inline">
              {t('results.nativeViewingFor')} <strong className="font-mono text-text-primary">{off.roll}</strong>
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={openOfficialBteb}
              className="px-3 py-2 rounded-xl bg-blue-950 hover:bg-blue-900 text-white text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer"
              title={t('results.openOfficialTitle')}
            >
              <ShieldCheck aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('results.openOfficialBteb')}</span>
            </button>
            <button
              type="button"
              onClick={openOfficialResultPortal}
              className="px-3 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('results.officialViewOnPortal')}</span>
            </button>
          </div>
        </div>

        {/* Source attribution — the result below comes from Official BTEB */}
        <div className="rounded-2xl border border-blue-200 bg-blue-50 p-4 shadow-xs space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-blue-950 text-white text-[11px] font-extrabold tracking-wide">
              <ShieldCheck aria-hidden="true" className="w-3.5 h-3.5" />
              OFFICIAL BTEB
            </span>
            <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-blue-600 text-white text-[11px] font-extrabold tracking-wide">
              {t('results.diplomaOnlyBadge')}
            </span>
          </div>
          <p className="text-[11px] font-semibold text-blue-900">
            {t('results.officialNativeSourceNote')}
          </p>
        </div>

        {/* Student summary */}
        <div className="dm-card p-4 sm:p-5 space-y-3">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-blue-50 text-brand-blue flex items-center justify-center shrink-0">
              <GraduationCap aria-hidden="true" className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="font-bold text-base text-text-primary leading-tight">{off.studentName}</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {t('results.boardRollNumberLabel')} <span className="font-mono font-semibold text-text-primary">{off.roll}</span>
                {' · '}{t('results.officialRegLabel')} <span className="font-mono font-semibold text-text-primary">{off.regNo}</span>
              </p>
              <p className="text-xs text-slate-500 mt-0.5">
                {off.technology.code} — {off.technology.name}
                {off.studySession ? ` · ${t('results.officialSessionLabel')} ${off.studySession}` : ''}
              </p>
            </div>
          </div>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
            <div className="flex gap-2"><dt className="font-bold text-slate-500 shrink-0">{t('results.officialInstituteLabel')}:</dt><dd className="text-text-primary font-semibold">{sem.institute.code} — {sem.institute.name}</dd></div>
            {off.fatherName && <div className="flex gap-2"><dt className="font-bold text-slate-500 shrink-0">{t('results.officialFatherLabel')}:</dt><dd className="text-text-primary">{off.fatherName}</dd></div>}
            {off.motherName && <div className="flex gap-2"><dt className="font-bold text-slate-500 shrink-0">{t('results.officialMotherLabel')}:</dt><dd className="text-text-primary">{off.motherName}</dd></div>}
            {off.dateOfBirth && <div className="flex gap-2"><dt className="font-bold text-slate-500 shrink-0">{t('results.officialDobLabel')}:</dt><dd className="text-text-primary font-mono">{off.dateOfBirth}</dd></div>}
            {sem.studentType && <div className="flex gap-2"><dt className="font-bold text-slate-500 shrink-0">{t('results.officialStudentTypeLabel')}:</dt><dd className="text-text-primary">{sem.studentType}</dd></div>}
          </dl>
        </div>

        {/* Semester result card */}
        <div className="dm-card p-4 sm:p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-bold text-base text-text-primary flex items-center gap-2">
              <span className="w-8 h-8 rounded-lg bg-blue-50 text-brand-blue flex items-center justify-center text-xs font-extrabold">{sem.semester}</span>
              {formatOrdinal(sem.semester)} {t('results.semesterWord')}
              {sem.examYear ? <span className="text-xs font-semibold text-slate-500">· {sem.examYear}</span> : null}
            </h3>
            <div className="flex flex-wrap items-center gap-1.5">
              {typeof sem.gpa === 'number' && (
                <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-blue-600 text-white text-[11px] font-extrabold">
                  {t('results.nativeGpa')} {sem.gpa.toFixed(2)}
                </span>
              )}
              <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-extrabold ${isPassed ? 'bg-emerald-100 text-emerald-800' : isFailed ? 'bg-rose-100 text-rose-800' : 'bg-slate-100 text-slate-700'}`}>
                {isPassed ? t('results.nativePassed') : isFailed ? t('results.nativeFailed') : sem.status}
              </span>
            </div>
          </div>

          {/* CGPA ladder + CGPA — shown ONLY when the board returned them
              (final semester). Never computed from partial semester GPAs. */}
          {sem.cgpa !== undefined && (
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <span className="text-sm font-extrabold text-emerald-800">CGPA {sem.cgpa.toFixed(2)} <span className="text-xs font-semibold text-emerald-600">/ 4.00</span></span>
              {sem.gpaBySemester && sem.gpaBySemester.length > 0 && (
                <span className="text-[11px] font-semibold text-emerald-700">
                  {sem.gpaBySemester.map((g, idx) => `S${idx + 1}: ${g.toFixed(2)}`).join(' · ')}
                </span>
              )}
            </div>
          )}

          {/* Subject marks table */}
          <div className="rounded-xl border border-slate-200 overflow-hidden">
            <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] font-bold text-slate-500">
              <span className="w-16">{t('results.officialSubjectCode')}</span>
              <span className="flex-1 min-w-[120px]">{t('results.officialSubjectName')}</span>
              {off.marksVisible && <span className="w-14 text-right">{t('results.officialFullMarks')}</span>}
              {off.marksVisible && <span className="w-14 text-right">{t('results.officialObtained')}</span>}
              <span className="w-12 text-right">{t('results.officialGrade')}</span>
              {off.marksVisible && <span className="w-12 text-right">{t('results.officialPoint')}</span>}
            </div>
            <ul className="divide-y divide-slate-100">
              {sem.subjects.map((sub) => (
                <li key={sub.subjectCode} className="px-3 py-2 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-sm">
                  <span className="w-16 font-mono font-semibold text-brand-blue">{sub.subjectCode}</span>
                  <span className="flex-1 min-w-[120px] font-semibold text-text-primary">{sub.subjectName}</span>
                  {off.marksVisible && <span className="w-14 text-right text-xs text-slate-500">{sub.fullMark ?? '—'}</span>}
                  {off.marksVisible && <span className="w-14 text-right text-xs font-bold text-text-primary">{sub.totalMark ?? '—'}</span>}
                  <span className={`w-12 text-right font-extrabold ${sub.gradeLetter === 'F' ? 'text-rose-600' : 'text-emerald-700'}`}>{sub.gradeLetter}</span>
                  {off.marksVisible && <span className="w-12 text-right text-xs font-semibold text-slate-600">{typeof sub.gradePoint === 'number' ? sub.gradePoint.toFixed(2) : '—'}</span>}
                </li>
              ))}
            </ul>
          </div>

          {sem.optionalSubjects && sem.optionalSubjects.length > 0 && (
            <div>
              <p className="text-xs font-bold text-slate-500 mb-1.5">{t('results.officialOptionalTitle')}</p>
              <div className="rounded-xl border border-slate-200 overflow-hidden">
                <ul className="divide-y divide-slate-100">
                  {sem.optionalSubjects.map((sub) => (
                    <li key={sub.subjectCode} className="px-3 py-2 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-sm">
                      <span className="w-16 font-mono font-semibold text-brand-blue">{sub.subjectCode}</span>
                      <span className="flex-1 min-w-[120px] font-semibold text-text-primary">{sub.subjectName}</span>
                      {off.marksVisible && <span className="w-14 text-right text-xs text-slate-500">{sub.fullMark ?? '—'}</span>}
                      {off.marksVisible && <span className="w-14 text-right text-xs font-bold text-text-primary">{sub.totalMark ?? '—'}</span>}
                      <span className={`w-12 text-right font-extrabold ${sub.gradeLetter === 'F' ? 'text-rose-600' : 'text-emerald-700'}`}>{sub.gradeLetter}</span>
                      {off.marksVisible && <span className="w-12 text-right text-xs font-semibold text-slate-600">{typeof sub.gradePoint === 'number' ? sub.gradePoint.toFixed(2) : '—'}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          {!off.marksVisible && (
            <p className="text-[11px] text-slate-500">{t('results.officialMarksHiddenNote')}</p>
          )}
        </div>

        {/* Footer: credit + fallbacks */}
        <div className="space-y-2">
          <p className="text-[11px] text-slate-500 text-center">
            {t('results.resultSource')} <strong className="text-slate-700">Official BTEB</strong> {t('results.officialNativeSourceRest')}
          </p>
          <p className="text-[11px] text-slate-500 text-center">{t('results.nativeDiplomaOnly')}</p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={openOfficialBteb}
              className="min-h-[44px] px-4 py-2 rounded-xl bg-blue-950 hover:bg-blue-900 text-white text-xs font-bold shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <ShieldCheck aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('results.checkOfficialInstead')}</span>
            </button>
            <button
              type="button"
              onClick={openOfficialResultPortal}
              className="min-h-[44px] px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-bold shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('results.officialViewOnPortal')}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (viewMode === 'result-zone') {
    return (
      <div className="space-y-4 pb-12">
        {/* Navigation & Action Bar */}
        <div className="bg-surface rounded-2xl border border-slate-200/90 p-3 shadow-xs flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setZoneFallbackRoll(null);
                setViewMode('search');
              }}
              className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center font-bold text-xs gap-1.5 cursor-pointer"
              title={t('results.returnToSearchTitle')}
            >
              <ArrowLeft aria-hidden="true" className="w-4 h-4" />
              <span>{t('results.backToSearch')}</span>
            </button>
            <span className="text-xs font-semibold text-slate-500 hidden sm:inline">
              {t('results.liveInside')}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={openOfficialBteb}
              className="px-3 py-2 rounded-xl bg-blue-950 hover:bg-blue-900 text-white text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer"
              title={t('results.openOfficialTitle')}
            >
              <ShieldCheck aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('results.openOfficialBteb')}</span>
            </button>
            <button
              type="button"
              onClick={openBtebResultsZone}
              className="px-3 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('results.openInBrowser')}</span>
            </button>
          </div>
        </div>

        {/* Source attribution — the result below comes from BTEB Result Zone */}
        <div className="rounded-2xl border border-teal-200 bg-teal-50 p-4 shadow-xs space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-teal-600 text-white text-[11px] font-extrabold tracking-wide">
              <Award aria-hidden="true" className="w-3.5 h-3.5" />
              BTEB RESULT ZONE
            </span>
            <span className="text-[11px] font-semibold text-teal-800">
              {t('results.resultSource')} btebresultszone.com
            </span>
          </div>
        </div>

        {/* Roll input inside the app */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            openResultZone();
          }}
          className="dm-card p-4 sm:p-5 space-y-3"
        >
          <div>
            <label className="block text-xs font-bold text-text-primary mb-1.5">
              {t('results.boardRollNumberLabel')}
            </label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Hash aria-hidden="true" className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
                <input
                  type="text"
                  required
                  inputMode="numeric"
                  placeholder={t('results.rollPlaceholderZone')}
                  value={zoneRollInput}
                  onChange={(e) => setZoneRollInput(e.target.value)}
                  className="dm-field w-full pl-10 pr-4 py-2.5 text-sm font-mono text-text-primary focus:outline-none focus:ring-2 focus:ring-brand-blue"
                />
              </div>
              <button
                type="submit"
                className="dm-primary-action px-4 py-2.5 text-sm font-bold shadow-sm flex items-center justify-center gap-2 cursor-pointer shrink-0"
              >
                <Search aria-hidden="true" className="w-4 h-4" />
                <span>{t('results.viewResult')}</span>
              </button>
            </div>
            <p className="text-[11px] text-slate-400 mt-1">
              {t('results.zoneRollHelp')}
              {userProfile.boardRoll && zoneRollInput !== userProfile.boardRoll && (
                <>
                  {' '}
                  <button
                    type="button"
                    onClick={() => setZoneRollInput(userProfile.boardRoll || '')}
                    className="font-semibold text-brand-blue hover:underline cursor-pointer"
                  >
                    {t('results.useMyRoll')} ({userProfile.boardRoll})
                  </button>
                </>
              )}
            </p>
          </div>
        </form>

        {/* Live result from BTEB Result Zone */}
        <div className="relative rounded-2xl overflow-hidden border border-slate-200 bg-surface shadow-xs">
          {isZoneFrameLoading && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-surface p-6 text-center">
              <LiquidFillLoader size={44} label={t('results.loadingZone')} />
            </div>
          )}
          <iframe
            key={zoneUrl}
            src={zoneUrl}
            title="BTEB Result Zone — Board Result"
            className="w-full block bg-white"
            style={{ height: '72vh' }}
            onLoad={() => setIsZoneFrameLoading(false)}
          />
        </div>
        <div className="space-y-2">
          <p className="text-[11px] text-slate-500 text-center">
            {t('results.resultSource')} <strong className="text-slate-700">BTEB Result Zone</strong> {t('results.zoneSourceRest')}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={openOfficialBteb}
              className="min-h-[44px] px-4 py-2 rounded-xl bg-blue-950 hover:bg-blue-900 text-white text-xs font-bold shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <ShieldCheck aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('results.checkOfficialInstead')}</span>
            </button>
            <button
              type="button"
              onClick={openBtebResultsZone}
              className="min-h-[44px] px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-bold transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('results.openZoneBrowser')}</span>
            </button>
          </div>
        </div>

        {/* Persistent Diploma-only warning — shown below the result so the
            result itself comes first. The viewer is a cross-origin iframe,
            so DiplomaMate cannot read inside the page to check which exam
            is shown; the student must check the exam name at the top of
            the result themselves. */}
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 shadow-xs space-y-1.5" role="alert">
          <p className="text-xs font-bold text-amber-950 flex items-start gap-2">
            <AlertTriangle aria-hidden="true" className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <span>{t('results.diplomaOnlyWarning')}</span>
          </p>
          <p className="text-xs text-amber-900/90 leading-relaxed">
            {t('results.diplomaOnlyNote')}
          </p>
          <p className="text-xs text-amber-900/90 leading-relaxed" lang="bn">
            শুধু Diploma in Engineering এর ফলাফল দেখুন — নিচে HSC / BMT বা SSC দেখালে সেটা আপনার ফলাফল নয়।
          </p>
        </div>

        {/* Unified-flow step 2 notice: opened automatically after a gazette miss */}
        {zoneFallbackRoll && (
          <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 shadow-xs space-y-2.5">
            <p className="text-xs text-amber-900 leading-relaxed">
              {t('results.gazetteMissStart')} <strong className="font-mono">{zoneFallbackRoll}</strong>{t('results.gazetteMissMid')} <strong>BTEB Result Zone</strong> {t('results.gazetteMissEnd')}
            </p>
            <p className="text-xs text-amber-900 leading-relaxed" lang="bn">
              এই রোলের ফলাফল DiplomaMate-এর গেজেটে পাওয়া যায়নি, তাই BTEB Result Zone থেকে দেখানো হচ্ছে।
            </p>
            <button
              type="button"
              onClick={openOfficialBteb}
              className="w-full sm:w-auto min-h-[44px] px-5 py-2.5 rounded-xl bg-blue-950 hover:bg-blue-900 text-white text-sm font-bold shadow-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
            >
              <ShieldCheck aria-hidden="true" className="w-4 h-4" />
              <span>{t('results.notHereEither')}</span>
            </button>
          </div>
        )}
      </div>
    );
  }

  // ============================================================================
  // VIEW MODE: OFFICIAL BTEB RESULT — PORTAL SHOWN INSIDE DIPLOMAMATE
  // ============================================================================
  if (viewMode === 'official-bteb') {
    return (
      <div className="space-y-4 pb-12">
        {/* Navigation & Action Bar */}
        <div className="bg-surface rounded-2xl border border-slate-200/90 p-3 shadow-xs flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setViewMode('search')}
              className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center font-bold text-xs gap-1.5 cursor-pointer"
              title={t('results.returnToSearchTitle')}
            >
              <ArrowLeft aria-hidden="true" className="w-4 h-4" />
              <span>{t('results.backToSearch')}</span>
            </button>
            <span className="text-xs font-semibold text-slate-500 hidden sm:inline">
              {t('results.officialInside')}
            </span>
          </div>
          <button
            type="button"
            onClick={openOfficialResultPortal}
            className="px-3 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer"
          >
            <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
            <span>{t('results.openInBrowser')}</span>
          </button>
        </div>

        {/* Source attribution — the result below comes from BTEB's own portal */}
        <div className="rounded-2xl border border-blue-200 bg-blue-50 p-4 shadow-xs space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-blue-950 text-white text-[11px] font-extrabold tracking-wide">
              <ShieldCheck aria-hidden="true" className="w-3.5 h-3.5" />
              BTEB OFFICIAL
            </span>
            <span className="text-[11px] font-semibold text-blue-900">
              {t('results.resultSource')} {t('results.boardName')} — result.bteb.gov.bd
            </span>
          </div>
        </div>

        {/* How to use the portal, inside the app */}
        <div className="dm-card p-4 sm:p-5 space-y-2.5">
          {(userProfile.boardRoll || userProfile.regNumber) && (
            <div className="p-3 bg-slate-50 rounded-xl border border-slate-100 text-xs text-slate-600 space-y-2">
              <span className="font-bold text-slate-700 block">{t('results.savedDetails')}</span>
              {userProfile.boardRoll && (
                <p className="flex flex-wrap items-center justify-between gap-2">
                  <span>{t('results.boardRollColon')} <strong className="font-mono text-text-primary">{userProfile.boardRoll}</strong></span>
                  <button
                    type="button"
                    onClick={() => copyTextToClipboard(userProfile.boardRoll || '', t('results.boardRollLabel'))}
                    className="px-2.5 py-1.5 rounded-lg bg-surface border border-slate-200 hover:border-blue-400 text-brand-blue font-bold text-[11px] cursor-pointer"
                  >
                    {t('results.copyRoll')}
                  </button>
                </p>
              )}
              {userProfile.regNumber && (
                <p className="flex flex-wrap items-center justify-between gap-2">
                  <span>{t('results.regNoColon')} <strong className="font-mono text-text-primary">{userProfile.regNumber}</strong></span>
                  <button
                    type="button"
                    onClick={() => copyTextToClipboard(userProfile.regNumber || '', t('results.regNumberLabel'))}
                    className="px-2.5 py-1.5 rounded-lg bg-surface border border-slate-200 hover:border-blue-400 text-brand-blue font-bold text-[11px] cursor-pointer"
                  >
                    {t('results.copyRegNo')}
                  </button>
                </p>
              )}
              {userProfile.boardRoll && userProfile.regNumber && (
                <button
                  type="button"
                  onClick={() => copyTextToClipboard(`Roll: ${userProfile.boardRoll}, Reg: ${userProfile.regNumber}`, t('results.rollAndRegLabel'))}
                  className="px-3 py-2 rounded-xl bg-brand-blue hover:bg-blue-700 text-white font-bold text-[11px] shadow-xs cursor-pointer"
                >
                  {t('results.copyBoth')}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Official BTEB portal */}
        <div className="relative rounded-2xl overflow-hidden border border-slate-200 bg-surface shadow-xs">
          {isOfficialFrameLoading && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-surface p-6 text-center">
              <LiquidFillLoader size={44} label={t('results.loadingOfficial')} />
            </div>
          )}
          <iframe
            src={OFFICIAL_BTEB_RESULTS_URL}
            title="BTEB Official Result Portal — Board Result Search"
            className="w-full block bg-white"
            style={{ height: '72vh' }}
            onLoad={() => setIsOfficialFrameLoading(false)}
          />
        </div>
        <p className="text-[11px] text-slate-500 text-center">
          {t('results.resultSource')} <strong className="text-slate-700">{t('results.boardNameOfficial')}</strong> {t('results.officialSourceRest')}
        </p>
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
            {canAccessAdminImport && (
              <button
                onClick={() => window.location.replace('https://admin.diplomamate.online/')}
                className="text-[11px] font-semibold bg-surface/10 hover:bg-surface/20 text-white px-3 py-1.5 rounded-xl border border-white/15 transition-colors flex items-center gap-1.5 cursor-pointer"
              >
                <Database aria-hidden="true" className="w-3.5 h-3.5 text-teal-300" />
                <span>{t('results.adminImport')}</span>
              </button>
            )}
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

              {/* Regulation (Probidhan) Selector */}
              <div>
                <label className="block text-xs font-bold text-text-primary mb-1.5">
                  {t('results.regulationLabel')}
                </label>
                <select
                  value={selectedRegulation}
                  onChange={(e) => setSelectedRegulation(e.target.value)}
                  className="dm-field w-full px-3.5 py-2.5 text-sm font-semibold text-text-primary focus:outline-none focus:ring-2 focus:ring-brand-blue"
                >
                  <option value="all">{t('results.regAll')}</option>
                  <option value="2022">{t('results.reg2022')}</option>
                  <option value="2016">{t('results.reg2016')}</option>
                  <option value="2010">{t('results.reg2010')}</option>
                </select>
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

              {/* Verified Sample Test Rolls for One-Click Verification */}
              <div className="p-3 bg-slate-50 rounded-2xl border border-slate-100 space-y-1.5">
                <span className="text-[11px] font-bold text-slate-600 flex items-center gap-1">
                  <Sparkles aria-hidden="true" className="w-3.5 h-3.5 text-teal-600" />
                  <span>{t('results.sampleTitle')}</span>
                </span>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => handleViewResult('542880', '2016')}
                    className="px-2.5 py-1 rounded-lg bg-surface border border-slate-200 hover:border-blue-400 text-xs font-medium text-slate-700 hover:text-brand-blue transition-colors cursor-pointer"
                  >
                    <strong className="font-mono">542880</strong> (Barguna Poly · 2016 Reg · CGPA 3.43)
                  </button>

                  <button
                    type="button"
                    onClick={() => handleViewResult('750102', '2022')}
                    className="px-2.5 py-1 rounded-lg bg-surface border border-slate-200 hover:border-blue-400 text-xs font-medium text-slate-700 hover:text-brand-blue transition-colors cursor-pointer"
                  >
                    <strong className="font-mono">750102</strong> (Confidence Poly · 2022 Reg · Sem 1-2)
                  </button>

                  <button
                    type="button"
                    onClick={() => handleViewResult('750104', '2022')}
                    className="px-2.5 py-1 rounded-lg bg-surface border border-slate-200 hover:border-blue-400 text-xs font-medium text-slate-700 hover:text-brand-blue transition-colors cursor-pointer"
                  >
                    <strong className="font-mono">750104</strong> (Confidence Poly · 2022 Reg · Sem 1-4)
                  </button>

                  <button
                    type="button"
                    onClick={() => handleViewResult('542891', '2016')}
                    className="px-2.5 py-1 rounded-lg bg-surface border border-slate-200 hover:border-blue-400 text-xs font-medium text-slate-700 hover:text-brand-blue transition-colors cursor-pointer"
                  >
                    <strong className="font-mono">542891</strong> (Barguna Poly · 2016 Reg · Sem 4-5)
                  </button>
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

          {/* Official BTEB native lookup (v1.0.58) — the board's own
              result, shown on DiplomaMate's own page. Needs roll +
              registration number + semester + exam year + a captcha the
              student solves (the board issues one per search). */}
          <div className="rounded-2xl border border-blue-200 bg-blue-50/60 p-4 shadow-xs space-y-3">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-blue-950 text-white flex items-center justify-center shrink-0">
                <ShieldCheck aria-hidden="true" className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h2 className="text-sm font-bold text-text-primary">{t('results.officialNativeTitle')}</h2>
                <p className="text-xs text-slate-600 leading-relaxed mt-0.5">{t('results.officialNativeIntro')}</p>
              </div>
            </div>
            {!officialFormOpen ? (
              <button
                type="button"
                onClick={() => void openOfficialForm()}
                disabled={officialBusy !== 'idle'}
                className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-blue-950 hover:bg-blue-900 text-white text-sm font-bold shadow-xs transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-70"
              >
                <ShieldCheck aria-hidden="true" className="w-4 h-4" />
                <span>{t('results.officialNativeOpen')}</span>
              </button>
            ) : (
              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-bold text-text-primary mb-1.5">
                    {t('results.officialCurriculumLabel')}
                  </label>
                  <select
                    value={officialCurriculumId}
                    onChange={(e) => setOfficialCurriculumId(e.target.value)}
                    className="dm-field w-full px-3.5 py-2.5 text-sm font-semibold text-text-primary focus:outline-none focus:ring-2 focus:ring-brand-blue"
                  >
                    {officialCurriculums.map((c) => (
                      <option key={c.code} value={c.code}>{c.name}</option>
                    ))}
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-text-primary mb-1.5">
                      {t('results.boardRollNumberLabel')}
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="843906"
                      value={officialRoll}
                      onChange={(e) => { setOfficialRoll(e.target.value); if (officialError) setOfficialError(''); }}
                      className="dm-field w-full px-3.5 py-2.5 text-sm font-mono text-text-primary focus:outline-none focus:ring-2 focus:ring-brand-blue"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-text-primary mb-1.5">
                      {t('results.officialRegLabel')}
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="1502342950"
                      value={officialReg}
                      onChange={(e) => { setOfficialReg(e.target.value); if (officialError) setOfficialError(''); }}
                      className="dm-field w-full px-3.5 py-2.5 text-sm font-mono text-text-primary focus:outline-none focus:ring-2 focus:ring-brand-blue"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-text-primary mb-1.5">
                      {t('results.semesterWord')}
                    </label>
                    <select
                      value={officialSemester}
                      onChange={(e) => setOfficialSemester(Number(e.target.value))}
                      className="dm-field w-full px-3.5 py-2.5 text-sm font-semibold text-text-primary focus:outline-none focus:ring-2 focus:ring-brand-blue"
                    >
                      {semestersList.map((s) => (
                        <option key={s} value={s}>{formatOrdinal(s)} {t('results.semesterWord')}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-text-primary mb-1.5">
                      {t('results.officialYearLabel')}
                    </label>
                    <select
                      value={officialYear}
                      onChange={(e) => setOfficialYear(Number(e.target.value))}
                      className="dm-field w-full px-3.5 py-2.5 text-sm font-semibold text-text-primary focus:outline-none focus:ring-2 focus:ring-brand-blue"
                    >
                      {Array.from({ length: new Date().getFullYear() - 2000 + 1 }, (_, i) => new Date().getFullYear() - i).map((y) => (
                        <option key={y} value={y}>{y}</option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Captcha: the board's image, typed by the student */}
                <div>
                  <label className="block text-xs font-bold text-text-primary mb-1.5">
                    {t('results.officialCaptchaLabel')}
                  </label>
                  {officialCaptcha ? (
                    <div className="flex items-center gap-2">
                      <img src={officialCaptcha.image} alt={t('results.officialCaptchaLabel')} className="h-12 rounded-lg border border-slate-200 bg-white" />
                      <button
                        type="button"
                        onClick={() => void loadOfficialCaptcha()}
                        disabled={officialBusy !== 'idle'}
                        className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center cursor-pointer disabled:opacity-70"
                        title={t('results.officialCaptchaRefresh')}
                      >
                        <RefreshCw aria-hidden="true" className="w-4 h-4" />
                      </button>
                      <input
                        type="text"
                        inputMode="text"
                        autoComplete="off"
                        placeholder={t('results.officialCaptchaPlaceholder')}
                        value={officialCaptchaAnswer}
                        onChange={(e) => { setOfficialCaptchaAnswer(e.target.value); if (officialError) setOfficialError(''); }}
                        className="dm-field flex-1 min-w-0 px-3.5 py-2.5 text-sm font-mono text-text-primary focus:outline-none focus:ring-2 focus:ring-brand-blue"
                      />
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500">{officialBusy === 'captcha' ? t('results.officialCaptchaLoading') : t('results.officialCaptchaFailed')}</p>
                  )}
                </div>

                {officialError && (
                  <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center gap-2">
                    <AlertTriangle aria-hidden="true" className="w-4 h-4 shrink-0" />
                    <span>{officialError}</span>
                  </div>
                )}

                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void submitOfficialLookup()}
                    disabled={officialBusy !== 'idle' || !officialCaptcha}
                    className="flex-1 min-h-[44px] px-4 py-2.5 rounded-xl bg-blue-950 hover:bg-blue-900 text-white text-sm font-bold shadow-xs transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-70"
                  >
                    {officialBusy === 'lookup' ? (
                      <>
                        <RefreshCw aria-hidden="true" className="w-4 h-4 animate-spin" />
                        <span>{t('results.officialLookingUp')}</span>
                      </>
                    ) : (
                      <>
                        <Search aria-hidden="true" className="w-4 h-4" />
                        <span>{t('results.officialNativeSubmit')}</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => { setOfficialFormOpen(false); setOfficialError(''); }}
                    className="min-h-[44px] px-4 py-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-sm font-bold shadow-xs transition-colors cursor-pointer"
                  >
                    {t('results.officialNativeClose')}
                  </button>
                </div>
                <p className="text-[11px] text-slate-500">
                  {t('results.officialNativeNote')} <button type="button" onClick={openOfficialBteb} className="font-semibold text-brand-blue hover:underline cursor-pointer">{t('results.officialResultBtn')}</button>
                </p>
              </div>
            )}
          </div>

          {/* How the single View Result button works — one tap checks every source */}
          <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 shadow-xs space-y-2.5">
            <h2 className="text-xs font-bold text-text-primary flex items-center gap-1.5">
              <Info aria-hidden="true" className="w-4 h-4 text-brand-blue" />
              <span>{t('results.howTitle')}</span>
            </h2>
            <ol className="text-xs text-slate-600 leading-relaxed space-y-1 list-decimal list-inside">
              <li><strong>{t('results.step1Title')}</strong> {t('results.step1Body')}</li>
              <li><strong>{t('results.step2Title')}</strong> {t('results.step2Start')} <strong>BTEB Result Zone</strong> {t('results.step2End')}</li>
              <li><strong>{t('results.step3Title')}</strong> {t('results.step3Start')} <strong>{t('results.step3Portal')}</strong> {t('results.step3End')}</li>
            </ol>
          </div>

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

          {/* Result Not Found State */}
          {searchStatus === 'not_found' && (
            <div className="bg-surface rounded-2xl border border-slate-200 p-6 text-center shadow-xs space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center mx-auto">
                <Info aria-hidden="true" className="w-6 h-6" />
              </div>
              <div className="space-y-1.5 max-w-md mx-auto">
                <h3 className="text-base font-bold text-text-primary">
                  {t('results.notFoundTitle')}
                </h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {t('results.noRecordStart')} <strong className="font-mono text-text-primary">{notFoundRoll}</strong> {t('results.noRecordMid')} <strong>{DIPLOMA_CURRICULUM_LABEL}</strong>{t('results.noRecordEnd')}
                </p>
                <p className="text-sm font-semibold text-amber-900" lang="bn">
                  এই রোল নম্বরের ফলাফল বর্তমানে DiplomaMate-এ পাওয়া যায়নি।
                </p>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {t('results.zoneAlreadyShown')}
                </p>
                <button
                  type="button"
                  onClick={openOfficialBteb}
                  className="w-full sm:w-auto min-h-[44px] px-5 py-2.5 rounded-xl bg-brand-blue hover:bg-blue-700 text-white text-sm font-bold shadow-xs transition-colors cursor-pointer"
                >
                  {t('results.officialResultBtn')}
                </button>
                <button
                  type="button"
                  onClick={() => void openResultZoneBest(notFoundRoll || rollInput)}
                  className="w-full sm:w-auto min-h-[44px] px-5 py-2.5 rounded-xl bg-slate-700 hover:bg-slate-800 text-white text-sm font-bold shadow-xs transition-colors cursor-pointer"
                >
                  {t('results.zoneAgainBtn')}
                </button>
                <p className="text-[11px] text-slate-500">
                  {t('results.zoneThirdParty')}
                </p>
                {alternateCurricula.length > 0 && (
                  <div className="p-3 bg-blue-50 border border-blue-200 rounded-xl text-left text-xs text-blue-900 space-y-1 mt-2">
                    <span className="font-bold block">{t('results.sameRollTitle')}</span>
                    <p>
                      {t('results.altStart')} <strong className="font-mono">{notFoundRoll}</strong>{t('results.altMid')}{' '}
                      <strong>{alternateCurricula.join(', ')}</strong>{t('results.altEnd')}
                    </p>
                  </div>
                )}
                <div className="p-3 bg-slate-50 rounded-xl text-left text-xs text-slate-500 space-y-1 mt-2">
                  <span className="font-bold text-slate-700 block">{t('results.commonReasons')}</span>
                  <p>{t('results.commonReason1')}</p>
                </div>
              </div>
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

          {['timeout', 'network_error', 'service_unavailable', 'external_unavailable'].includes(searchStatus) && (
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
                                onClick={() =>
                                  handleViewResult(
                                    item.rollNumber,
                                    rec?.regulation || 'all'
                                  )
                                }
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
