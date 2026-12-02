import { apiFetch } from '../../services/apiClient';
import React, { useState, useEffect, useCallback } from 'react';
import { useApp } from '../../context/AppContext';
import {
  FileText,
  BookOpen,
  Briefcase,
  Download,
  Upload,
  Plus,
  CheckCircle2,
  Clock,
  Eye,
  FileCheck,
  ShieldCheck,
  Calendar,
  AlertTriangle,
  ExternalLink,
  MapPin,
  Building,
  Lock,
  Users,
  RefreshCw,
  Search,
  Filter,
  Megaphone,
  Flag,
  Trash2,
  Edit3,
  Award,
  GraduationCap,
  ChevronRight,
  Sparkles,
  FileSpreadsheet
} from 'lucide-react';
import {
  AssignmentItem,
  NoteItem,
  JobCircular,
  SemesterNumber,
  Shift,
  Section,
  AssignmentSubmissionRecord,
  CatalogRegulation,
  BtebOfficialNotice,
  BtebNoticeCategory,
  CampusNoticeItem,
  CampusNoticeScope,
  DocumentScanFeature,
  DocumentScanResult
} from '../../types';
import { nativeService } from '../../services/nativeService';
import {
  prepareFileForDocumentIntelligence,
  scanDocumentOnServer
} from '../../services/documentIntelligenceService';
import { SearchableCollegeSelect } from '../common/SearchableCollegeSelect';
import { SearchableDepartmentSelect } from '../common/SearchableDepartmentSelect';
import { CatalogSubjectSelect } from '../common/CatalogSubjectSelect';
import { TECHNOLOGIES_DIRECTORY } from '../../data/directoryData';
import { Modal } from '../common/Modal';
import { sectionsForShift, coerceSectionToShift } from '../../utils/cohort';
import { useLanguage } from '../../context/LanguageContext';

const BTEB_CATEGORIES: BtebNoticeCategory[] = [
  'Diploma in Engineering',
  'Diploma in Textile',
  'Diploma in Agriculture',
  'HSC (BMT / Vocational)',
  'SSC (Vocational / Dakhil)',
  'Admission & Registration',
  'Examination & Form Fill-up',
  'Result & Scholarship',
  'General / Administrative'
];

export const NotesAssignmentsScreen: React.FC = () => {
  const {
    notes,
    assignments,
    jobs: contextJobs,
    accountType,
    isVerifiedCaptain,
    isServerVerifiedAdmin,
    userProfile,
    authToken,
    addNote,
    addAssignment,
    addJobCircular,
    submitAssignment,
    refreshAcademicFeed,
    setActiveScreen,
    showToast,
    notesInitialTab
  } = useApp();

  const { t } = useLanguage();

  const isTeacher = accountType === 'teacher';
  const isAdmin = accountType === 'system_admin' && isServerVerifiedAdmin;
  const isVerifiedTeacher = isTeacher && userProfile.teacherVerificationStatus === 'Verified';
  const canPublishAcademicContent = isVerifiedCaptain || isVerifiedTeacher || isAdmin;

  // Top-level 4 tabs: 'notices' | 'jobs' | 'assignments' | 'notes'
  const [mainTab, setMainTab] = useState<'notices' | 'jobs' | 'assignments' | 'notes'>(
    notesInitialTab || 'notices'
  );

  useEffect(() => {
    if (notesInitialTab) {
      setMainTab(notesInitialTab);
    }
  }, [notesInitialTab]);

  // ============================================================================
  // PART 2 & 3 STATE: OFFICIAL BTEB NOTICES + TEACHER/CR CAMPUS NOTICES
  // ============================================================================
  const [noticeSubTab, setNoticeSubTab] = useState<'all' | 'bteb' | 'college' | 'my_group'>('all');
  const [noticeSearch, setNoticeSearch] = useState('');
  const [btebCategoryFilter, setBtebCategoryFilter] = useState<string>('all');
  const [btebDateFrom, setBtebDateFrom] = useState('');
  const [btebDateTo, setBtebDateTo] = useState('');

  // Official BTEB Notices state
  const [btebNotices, setBtebNotices] = useState<BtebOfficialNotice[]>([]);
  const [btebTotalFiltered, setBtebTotalFiltered] = useState(0);
  const [btebTotalCached, setBtebTotalCached] = useState(0);
  const [btebPagesFetched, setBtebPagesFetched] = useState(0);
  const [btebLastSyncedAt, setBtebLastSyncedAt] = useState<string | null>(null);
  const [btebSyncError, setBtebSyncError] = useState<string | null>(null);
  const [btebPage, setBtebPage] = useState(1);
  const [btebHasMore, setBtebHasMore] = useState(false);
  const [isLoadingBteb, setIsLoadingBteb] = useState(false);
  const [isSyncingBteb, setIsSyncingBteb] = useState(false);
  const [selectedBtebNotice, setSelectedBtebNotice] = useState<BtebOfficialNotice | null>(null);

  // Teacher / CR Campus Notices state
  const [campusNotices, setCampusNotices] = useState<CampusNoticeItem[]>([]);
  const [isLoadingCampusNotices, setIsLoadingCampusNotices] = useState(false);
  const [selectedCampusNotice, setSelectedCampusNotice] = useState<CampusNoticeItem | null>(null);
  const [showPublishNoticeModal, setShowPublishNoticeModal] = useState(false);
  const [editingCampusNotice, setEditingCampusNotice] = useState<CampusNoticeItem | null>(null);
  const [reportingCampusNotice, setReportingCampusNotice] = useState<CampusNoticeItem | null>(null);
  const [reportReason, setReportReason] = useState('');

  const [noticeForm, setNoticeForm] = useState<{
    title: string;
    description: string;
    targetScope: CampusNoticeScope;
    college: string;
    department: string;
    semester: SemesterNumber;
    shift: Shift | 'Both';
    section: Section | 'All';
    priority: 'Important' | 'Normal';
    isPinned: boolean;
    expiryDate: string;
  }>({
    title: '',
    description: '',
    targetScope: isVerifiedCaptain ? 'cohort' : 'department',
    college: userProfile.college,
    department: userProfile.department,
    semester: (userProfile.semestersTaught?.[0] as SemesterNumber) || userProfile.semester || 6,
    shift: isVerifiedCaptain ? userProfile.shift : 'Both',
    section: isVerifiedCaptain ? userProfile.section : 'All',
    priority: 'Important',
    isPinned: false,
    expiryDate: ''
  });

  // ============================================================================
  // PART 1 STATE: DIPLOMA ENGINEERING JOB CIRCULARS
  // ============================================================================
  const [serverJobs, setServerJobs] = useState<JobCircular[]>(contextJobs);
  const [jobsTotal, setJobsTotal] = useState(contextJobs.length);
  const [jobsPage, setJobsPage] = useState(1);
  const [jobsHasMore, setJobsHasMore] = useState(false);
  const [isLoadingJobs, setIsLoadingJobs] = useState(false);
  const [isSyncingJobs, setIsSyncingJobs] = useState(false);
  const [jobSearch, setJobSearch] = useState('');
  const [jobDeptFilter, setJobDeptFilter] = useState('all');
  const [jobLocationFilter, setJobLocationFilter] = useState('all');
  const [jobTypeFilter, setJobTypeFilter] = useState('all');
  const [jobStatusFilter, setJobStatusFilter] = useState('all');
  const [jobSort, setJobSort] = useState<'newest' | 'deadline'>('newest');
  const [jobSyncInfo, setJobSyncInfo] = useState<{
    primarySourceUrl: string;
    careerjetApiConfigured: boolean;
    autoSyncActive: boolean;
    lastUpdatedAt: string;
    sourceStatusMessage: string;
  } | null>(null);
  const [availableJobFilters, setAvailableJobFilters] = useState<{
    departments: string[];
    locations: string[];
    types: string[];
  }>({
    departments: TECHNOLOGIES_DIRECTORY.map(t => t.name),
    locations: ['Dhaka', 'Gazipur', 'Chattogram', 'Narayanganj'],
    types: ['Full-Time', 'Internship', 'Apprenticeship', 'Part-Time']
  });

  const [showBatchImportJobsModal, setShowBatchImportJobsModal] = useState(false);
  const [batchJobsJsonText, setBatchJobsJsonText] = useState('');

  // ============================================================================
  // EXISTING ASSIGNMENTS & NOTES STATE (100% PRESERVED)
  // ============================================================================
  const [selectedSubjectFilter] = useState<string>('All');
  const [teacherSemesterFilter, setTeacherSemesterFilter] = useState<number | 'ALL'>('ALL');
  const [teacherSectionFilter, setTeacherSectionFilter] = useState<Section | 'ALL'>('ALL');

  const [selectedNote, setSelectedNote] = useState<NoteItem | null>(null);
  const [selectedJob, setSelectedJob] = useState<JobCircular | null>(null);
  const [submittingAssignment, setSubmittingAssignment] = useState<AssignmentItem | null>(null);
  const [submissionText, setSubmissionText] = useState('');
  const [studentSubmissionFile, setStudentSubmissionFile] = useState<{
    name: string;
    type: string;
    dataUrl: string;
    size: string;
  } | null>(null);
  const [isSubmittingWork, setIsSubmittingWork] = useState(false);

  const [inspectingAssignment, setInspectingAssignment] = useState<AssignmentItem | null>(null);
  const [inspectorTab, setInspectorTab] = useState<'submitted' | 'not_submitted'>('submitted');
  const [isLoadingSubmissions, setIsLoadingSubmissions] = useState(false);
  const [submissionsDetail, setSubmissionsDetail] = useState<{
    totalSubmitted: number;
    totalNotSubmitted: number | null;
    eligibleRosterCount: number | null;
    totalAttempts: number;
    submissions: AssignmentSubmissionRecord[];
    notSubmittedStudents: Array<{
      studentId: string;
      studentName: string;
      boardRoll: string;
      classRoll: string;
      regNumber: string;
    }>;
  } | null>(null);

  const [showAddAssignmentModal, setShowAddAssignmentModal] = useState(false);
  const [showAddNoteModal, setShowAddNoteModal] = useState(false);
  const [showAddJobModal, setShowAddJobModal] = useState(false);

  const [targetCollege, setTargetCollege] = useState<string>(userProfile.college);
  const [targetDepartment, setTargetDepartment] = useState<string>(userProfile.department);
  const [targetRegulation, setTargetRegulation] = useState<CatalogRegulation>(userProfile.regulation || '2022');
  const [targetSemester, setTargetSemester] = useState<SemesterNumber>(
    (userProfile.semestersTaught?.[0] as SemesterNumber) || userProfile.semester || 6
  );
  const [targetShift, setTargetShift] = useState<Shift>(userProfile.shift || 'Morning');
  const [targetSection, setTargetSection] = useState<Section>(
    (userProfile.section as Section) || 'A1'
  );

  // Section ↔ shift rule (v1.0.41): when the target shift changes, move
  // the target section into the new shift (Morning → A1/B1, Day → A2/B2).
  const handleTargetShiftChange = (nextShift: Shift) => {
    setTargetShift(nextShift);
    setTargetSection(prev => coerceSectionToShift(prev, nextShift));
  };

  const [newAsgData, setNewAsgData] = useState({
    title: '',
    subjectCode: '66664',
    subjectName: 'Database Management System',
    assignedBy: isTeacher ? userProfile.name : 'Engr. Mahbubur Rahman',
    dueDate: '',
    description: '',
    marks: '',
    submissionMethod: '',
    questionsText: ''
  });

  const [newNoteData, setNewNoteData] = useState({
    title: '',
    subjectCode: '',
    subjectName: '',
    chapter: '',
    fileType: 'PDF' as 'PDF' | 'DOCX' | 'SLIDES' | 'IMAGE' | 'VIDEO',
    fileSize: '',
    summary: '',
    extractedText: '',
    headingsText: '',
    sourceName: '',
    sourceUrl: ''
  });

  const [newJobData, setNewJobData] = useState({
    title: '',
    company: '',
    location: 'Dhaka, Bangladesh',
    type: 'Full-Time' as 'Internship' | 'Full-Time' | 'Apprenticeship' | 'Part-Time' | 'Contract',
    targetDepartments: [userProfile.department || 'Computer Science & Technology (CST)'],
    publishedAt: new Date().toISOString().slice(0, 10),
    deadline: '',
    stipendOrSalary: '',
    experienceRequirements: '',
    educationalQualifications: '',
    description: '',
    requirements: '',
    sourceName: '',
    sourceUrl: '',
    applyUrl: ''
  });

  const [attachedFile, setAttachedFile] = useState<{
    name: string;
    type: string;
    dataUrl: string;
    size: string;
    rawFile?: File;
    videoFramesDataUrls?: string[];
    videoDurationSeconds?: number;
  } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  // Shared Document Intelligence State
  const [isScanningDoc, setIsScanningDoc] = useState(false);
  const [scanStageText, setScanStageText] = useState<string | null>(null);
  // B15-S — keep the last document-scan result in localStorage as a
  // device-bound cache (restore it when reopening the scan flow; clear
  // on publish). No server history UI is built. The result is plain
  // JSON (text + structured fields, no file bytes).
  const scanCacheKey = `diplomamate_last_scan_${userProfile.id || 'guest'}`;
  const [activeScanResult, setActiveScanResult] = useState<DocumentScanResult | null>(() => {
    try {
      const raw = localStorage.getItem(scanCacheKey);
      return raw ? (JSON.parse(raw) as DocumentScanResult) : null;
    } catch {
      return null;
    }
  });

  useEffect(() => {
    try {
      if (activeScanResult) {
        localStorage.setItem(scanCacheKey, JSON.stringify(activeScanResult));
      } else {
        localStorage.removeItem(scanCacheKey);
      }
    } catch {
      // Quota/full storage: the in-memory result still works this session.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeScanResult]);
  const [scanErrorMsg, setScanErrorMsg] = useState<string | null>(null);
  const [pdfPageStart, setPdfPageStart] = useState<string>('');
  const [pdfPageEnd, setPdfPageEnd] = useState<string>('');
  const [noteSearchQuery, setNoteSearchQuery] = useState<string>('');
  const [expandedNoteId, setExpandedNoteId] = useState<string | null>(null);

  // ============================================================================
  // DATA FETCHERS FOR BTEB NOTICES, CAMPUS NOTICES & JOB CIRCULARS
  // ============================================================================
  const fetchBtebNotices = useCallback(
    async (pageToLoad = 1, append = false, forceRefresh = false) => {
      if (forceRefresh) setIsSyncingBteb(true);
      else setIsLoadingBteb(true);

      try {
        const params = new URLSearchParams();
        if (noticeSearch.trim()) params.set('q', noticeSearch.trim());
        if (btebCategoryFilter !== 'all') params.set('category', btebCategoryFilter);
        if (btebDateFrom) params.set('dateFrom', btebDateFrom);
        if (btebDateTo) params.set('dateTo', btebDateTo);
        params.set('page', String(pageToLoad));
        params.set('pageSize', '25');
        if (forceRefresh) params.set('refresh', 'true');

        const res = await apiFetch(`/api/notices/bteb?${params.toString()}`);
        const data = await res.json();
        if (res.ok && data.success) {
          const incoming: BtebOfficialNotice[] = Array.isArray(data.notices) ? data.notices : [];
          setBtebNotices(prev => (append ? [...prev, ...incoming] : incoming));
          setBtebTotalFiltered(data.totalFiltered ?? incoming.length);
          setBtebTotalCached(data.totalCached ?? incoming.length);
          setBtebPagesFetched(data.pagesFetched ?? 1);
          setBtebLastSyncedAt(data.lastSyncedAt || null);
          setBtebSyncError(data.syncError || null);
          setBtebPage(pageToLoad);
          setBtebHasMore(Boolean(data.hasMore));
          if (forceRefresh) {
            showToast(
              data.syncError
                ? `${t('notes.syncNoticePrefix')}${data.syncError}`
                : `${t('notes.syncDonePrefix')}${data.totalCached}${t('notes.syncDoneMiddle')}${data.pagesFetched}${t('notes.syncDoneSuffix')}`
            );
          }
        } else {
          setBtebSyncError(data.error || t('notes.errBtebLoad'));
        }
      } catch {
        setBtebSyncError(t('notes.errBtebNetwork'));
      } finally {
        setIsLoadingBteb(false);
        setIsSyncingBteb(false);
      }
    },
    [noticeSearch, btebCategoryFilter, btebDateFrom, btebDateTo, showToast]
  );

  const fetchCampusNotices = useCallback(async () => {
    setIsLoadingCampusNotices(true);
    try {
      const token = authToken || localStorage.getItem('diplomamate_auth_token');
      const params = new URLSearchParams();
      const filterParam =
        noticeSubTab === 'college'
          ? 'college'
          : noticeSubTab === 'my_group'
            ? 'my_group'
            : 'all';
      params.set('filter', filterParam);
      if (noticeSearch.trim()) params.set('q', noticeSearch.trim());
      params.set('college', userProfile.college);
      params.set('department', userProfile.department);
      params.set('semester', String(userProfile.semester));
      params.set('shift', userProfile.shift);
      params.set('section', userProfile.section);

      const res = await apiFetch(`/api/notices/campus?${params.toString()}`, {
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        }
      });
      const data = await res.json();
      if (res.ok && data.success && Array.isArray(data.notices)) {
        setCampusNotices(data.notices);
      }
    } catch {
      // Keep existing state on transient error
    } finally {
      setIsLoadingCampusNotices(false);
    }
  }, [authToken, noticeSubTab, noticeSearch, userProfile]);

  const fetchJobsList = useCallback(
    async (pageToLoad = 1, append = false) => {
      setIsLoadingJobs(true);
      try {
        const params = new URLSearchParams();
        if (jobSearch.trim()) params.set('q', jobSearch.trim());
        if (jobDeptFilter !== 'all') params.set('department', jobDeptFilter);
        if (jobLocationFilter !== 'all') params.set('location', jobLocationFilter);
        if (jobTypeFilter !== 'all') params.set('type', jobTypeFilter);
        if (jobStatusFilter !== 'all') params.set('status', jobStatusFilter);
        params.set('sort', jobSort);
        params.set('page', String(pageToLoad));
        params.set('pageSize', '15');

        const res = await apiFetch(`/api/jobs?${params.toString()}`);
        const data = await res.json();
        if (res.ok && data.success) {
          const incoming: JobCircular[] = Array.isArray(data.jobs) ? data.jobs : [];
          setServerJobs(prev => (append ? [...prev, ...incoming] : incoming));
          setJobsTotal(data.total ?? incoming.length);
          setJobsPage(pageToLoad);
          setJobsHasMore(Boolean(data.hasMore));
          if (data.syncInfo) setJobSyncInfo(data.syncInfo);
          if (data.availableFilters) {
            setAvailableJobFilters(prev => ({
              departments:
                data.availableFilters.departments?.length > 0
                  ? Array.from(new Set([...data.availableFilters.departments, ...TECHNOLOGIES_DIRECTORY.map(t => t.name)]))
                  : prev.departments,
              locations:
                data.availableFilters.locations?.length > 0
                  ? data.availableFilters.locations
                  : prev.locations,
              types:
                data.availableFilters.types?.length > 0
                  ? data.availableFilters.types
                  : prev.types
            }));
          }
        }
      } catch {
        // Fallback to contextJobs
      } finally {
        setIsLoadingJobs(false);
      }
    },
    [jobSearch, jobDeptFilter, jobLocationFilter, jobTypeFilter, jobStatusFilter, jobSort]
  );

  useEffect(() => {
    fetchBtebNotices(1, false, false);
  }, [fetchBtebNotices]);

  useEffect(() => {
    fetchCampusNotices();
  }, [fetchCampusNotices]);

  useEffect(() => {
    fetchJobsList(1, false);
  }, [fetchJobsList]);

  // v1.0.56 — pull-to-refresh re-runs this screen's own fetchers
  // (jobs, BTEB notices, campus notices; notes/assignments come from
  // the context refresh).
  useEffect(() => {
    const onPullRefresh = () => {
      void fetchJobsList(1, false);
      void fetchBtebNotices(1, false, false);
      void fetchCampusNotices();
    };
    window.addEventListener('diplomamate:pull-refresh', onPullRefresh);
    return () => window.removeEventListener('diplomamate:pull-refresh', onPullRefresh);
  }, [fetchJobsList, fetchBtebNotices, fetchCampusNotices]);

  // ============================================================================
  // HANDLERS FOR NOTICES & JOBS
  // ============================================================================
  const handleTriggerJobSync = async () => {
    setIsSyncingJobs(true);
    try {
      const res = await apiFetch('/api/jobs/sync', {
        method: 'POST',
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : {}
      });
      const data = await res.json();
      if (!res.ok) {
        // RBAC audit fix (R5): only teachers/admins can trigger a sync.
        showToast(data.error || t('notes.errJobSyncTeachers'));
      } else if (data.message) {
        showToast(data.message);
      }
      await fetchJobsList(1, false);
    } catch {
      showToast(t('notes.errJobSyncContact'));
    } finally {
      setIsSyncingJobs(false);
    }
  };

  const handlePublishOrUpdateCampusNotice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!noticeForm.title.trim() || !noticeForm.description.trim()) return;

    const token = authToken || localStorage.getItem('diplomamate_auth_token');
    try {
      const url = editingCampusNotice
        ? `/api/notices/campus/${editingCampusNotice.id}`
        : '/api/notices/campus';
      const method = editingCampusNotice ? 'PUT' : 'POST';

      const res = await apiFetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify({
          ...noticeForm,
          attachmentUrl: attachedFile?.dataUrl,
          attachmentName: attachedFile?.name,
          attachmentType: attachedFile ? detectAttachmentType(attachedFile.name, attachedFile.type) : undefined
        })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        showToast(data.error || t('notes.errPublishNotice'));
        return;
      }

      showToast(data.message || t('notes.noticePublished'));
      setShowPublishNoticeModal(false);
      setEditingCampusNotice(null);
      setAttachedFile(null);
      setNoticeForm({
        title: '',
        description: '',
        targetScope: isVerifiedCaptain ? 'cohort' : 'department',
        college: userProfile.college,
        department: userProfile.department,
        semester: (userProfile.semestersTaught?.[0] as SemesterNumber) || userProfile.semester || 6,
        shift: isVerifiedCaptain ? userProfile.shift : 'Both',
        section: isVerifiedCaptain ? userProfile.section : 'All',
        priority: 'Important',
        isPinned: false,
        expiryDate: ''
      });
      await fetchCampusNotices();
    } catch {
      showToast(t('notes.errPublishNoticeNetwork'));
    }
  };

  const handleDeleteCampusNotice = async (noticeId: string) => {
    const token = authToken || localStorage.getItem('diplomamate_auth_token');
    try {
      const res = await apiFetch(`/api/notices/campus/${noticeId}`, {
        method: 'DELETE',
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        }
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showToast(data.error || t('notes.errDeleteNotice'));
        return;
      }
      showToast(t('notes.noticeDeleted'));
      setSelectedCampusNotice(null);
      await fetchCampusNotices();
    } catch {
      showToast(t('notes.errDeleteNotice2'));
    }
  };

  const handleReportCampusNotice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reportingCampusNotice || !reportReason.trim()) return;
    const token = authToken || localStorage.getItem('diplomamate_auth_token');
    try {
      const res = await apiFetch(`/api/notices/campus/${reportingCampusNotice.id}/report`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify({ reason: reportReason.trim() })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showToast(data.error || t('notes.errSubmitReport'));
        return;
      }
      showToast(data.message || t('notes.reportSubmitted'));
      setReportingCampusNotice(null);
      setReportReason('');
      await fetchCampusNotices();
    } catch {
      showToast(t('notes.errSubmitReport2'));
    }
  };

  const handleBatchImportJobs = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!batchJobsJsonText.trim()) return;
    const token = authToken || localStorage.getItem('diplomamate_auth_token');
    try {
      const parsed = JSON.parse(batchJobsJsonText);
      const jobsPayload = Array.isArray(parsed) ? parsed : parsed.jobs || [parsed];
      const res = await apiFetch('/api/admin/jobs/import', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify({ jobsPayload })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showToast(data.error || t('notes.errBatchImport'));
        return;
      }
      showToast(data.message || t('notes.batchImported'));
      setShowBatchImportJobsModal(false);
      setBatchJobsJsonText('');
      await fetchJobsList(1, false);
    } catch {
      showToast(t('notes.errInvalidJson'));
    }
  };

  // ============================================================================
  // EXISTING HANDLERS FOR ASSIGNMENTS & NOTES
  // ============================================================================
  const filteredNotes = notes.filter(n => {
    if (selectedSubjectFilter !== 'All' && !n.subjectName.toLowerCase().includes(selectedSubjectFilter.toLowerCase())) {
      return false;
    }
    if (isTeacher && teacherSemesterFilter !== 'ALL' && Number(n.semester) !== Number(teacherSemesterFilter)) {
      return false;
    }
    if (isTeacher && teacherSectionFilter !== 'ALL' && n.section && n.section !== teacherSectionFilter) {
      return false;
    }
    if (noteSearchQuery.trim()) {
      const q = noteSearchQuery.trim().toLowerCase();
      const searchableBlob = [
        n.title,
        n.subjectName,
        n.subjectCode,
        n.chapter,
        n.summary,
        n.extractedText || '',
        ...(n.headings || []),
        ...(n.tables || [])
      ]
        .join(' ')
        .toLowerCase();
      if (!searchableBlob.includes(q)) return false;
    }
    return true;
  });

  const filteredAssignments = assignments.filter(a => {
    if (selectedSubjectFilter !== 'All' && !a.subjectName.toLowerCase().includes(selectedSubjectFilter.toLowerCase())) {
      return false;
    }
    if (isTeacher && teacherSemesterFilter !== 'ALL' && Number(a.semester) !== Number(teacherSemesterFilter)) {
      return false;
    }
    if (isTeacher && teacherSectionFilter !== 'ALL' && a.section && a.section !== teacherSectionFilter) {
      return false;
    }
    return true;
  });

  const applyScannedDataToForm = (feature: DocumentScanFeature, scan: DocumentScanResult) => {
    if (feature === 'assignment' && scan.assignmentData) {
      const ad = scan.assignmentData;
      setNewAsgData(prev => ({
        ...prev,
        title: ad.title || prev.title,
        subjectCode: ad.subjectCode || prev.subjectCode,
        subjectName: ad.subjectName || prev.subjectName,
        assignedBy: isTeacher ? userProfile.name : ad.teacherName || prev.assignedBy,
        dueDate: ad.dueDate || prev.dueDate,
        description: ad.instructions || prev.description,
        marks: ad.marks || prev.marks,
        submissionMethod: ad.submissionMethod || prev.submissionMethod,
        questionsText: ad.questions && ad.questions.length > 0 ? ad.questions.join('\n') : prev.questionsText
      }));
      if (ad.semester && isTeacher) {
        setTargetSemester(ad.semester);
      }
    } else if (feature === 'note' && scan.noteData) {
      const nd = scan.noteData;
      setNewNoteData(prev => ({
        ...prev,
        title: nd.title || prev.title,
        subjectCode: nd.subjectCode || prev.subjectCode,
        subjectName: nd.subjectName || prev.subjectName,
        chapter: nd.chapter || prev.chapter,
        summary: nd.summary || prev.summary,
        extractedText: nd.extractedText || scan.rawExtractedText || prev.extractedText,
        headingsText: nd.headings && nd.headings.length > 0 ? nd.headings.join(' | ') : prev.headingsText
      }));
      if (nd.semester && isTeacher) {
        setTargetSemester(nd.semester);
      }
    } else if (feature === 'notice' && scan.noticeData) {
      const ncd = scan.noticeData;
      setNoticeForm(prev => ({
        ...prev,
        title: ncd.title || prev.title,
        description: ncd.description || scan.rawExtractedText || prev.description,
        priority: ncd.priority || prev.priority,
        expiryDate: ncd.expiryDate || prev.expiryDate
      }));
    } else if (feature === 'job' && scan.jobData) {
      const jd = scan.jobData;
      setNewJobData(prev => ({
        ...prev,
        title: jd.title || prev.title,
        company: jd.company || prev.company,
        location: jd.location || prev.location,
        type: (jd.type as any) || prev.type,
        deadline: jd.deadline || prev.deadline,
        stipendOrSalary: jd.stipendOrSalary || prev.stipendOrSalary,
        experienceRequirements: jd.experienceRequirements || prev.experienceRequirements,
        educationalQualifications: jd.educationalQualifications || prev.educationalQualifications,
        description: jd.description || prev.description,
        requirements: jd.description || prev.requirements,
        applyUrl: jd.applyUrl || prev.applyUrl
      }));
    }
  };

  const runDocumentScanForAttachedFile = async (
    feature: DocumentScanFeature,
    filePayload: {
      name: string;
      type: string;
      dataUrl: string;
      size: string;
      rawFile?: File;
      videoFramesDataUrls?: string[];
      videoDurationSeconds?: number;
    }
  ) => {
    if (isScanningDoc) return;
    setIsScanningDoc(true);
    setScanErrorMsg(null);
    setScanStageText(t('notes.scanningDoc'));

    try {
      const startNum = pdfPageStart ? parseInt(pdfPageStart, 10) : undefined;
      const endNum = pdfPageEnd ? parseInt(pdfPageEnd, 10) : undefined;

      const scanRes = await scanDocumentOnServer({
        feature,
        fileName: filePayload.name,
        mimeType: filePayload.type,
        fileDataUrl: filePayload.dataUrl,
        videoFramesDataUrls: filePayload.videoFramesDataUrls,
        videoDurationSeconds: filePayload.videoDurationSeconds,
        pageStart: startNum && startNum > 0 ? startNum : undefined,
        pageEnd: endNum && endNum > 0 ? endNum : undefined,
        defaults: {
          college: isTeacher ? targetCollege : userProfile.college,
          department: isTeacher ? targetDepartment : userProfile.department,
          semester: isTeacher ? targetSemester : userProfile.semester,
          shift: isTeacher ? targetShift : userProfile.shift,
          section: isTeacher ? targetSection : userProfile.section
        },
        authToken
      });

      setActiveScanResult(scanRes);
      if (!scanRes.success) {
        setScanErrorMsg(
          scanRes.error || scanRes.warnings?.[0] || t('notes.errExtractText')
        );
      } else {
        applyScannedDataToForm(feature, scanRes);
        showToast(`${t('notes.docScannedPrefix')}${scanRes.confidence}${t('notes.docScannedSuffix')}`);
      }
    } catch (err: any) {
      setScanErrorMsg(err?.message || t('notes.errScanFailed'));
    } finally {
      setIsScanningDoc(false);
      setScanStageText(null);
    }
  };

  const handleFileUpload = async (
    e: React.ChangeEvent<HTMLInputElement>,
    maxMb = 25,
    isStudentSubmission = false,
    scanFeature?: DocumentScanFeature
  ) => {
    setFileError(null);
    setScanErrorMsg(null);
    const file = e.target.files?.[0];
    if (!file) return;

    // Server caps (inspectUploadedFile): 15 MB for video, 10 MB for
    // everything else. The old per-form limits (up to 50 MB) let a
    // file pass the picker and then fail on the server — or, for
    // notes, be stored inline at full size — so the effective cap is
    // the server cap, whatever the form asked for.
    const lowerNameForCap = file.name.toLowerCase();
    const isVideoFile =
      file.type.startsWith('video/') ||
      lowerNameForCap.endsWith('.mp4') ||
      lowerNameForCap.endsWith('.webm') ||
      lowerNameForCap.endsWith('.mov');
    const effectiveMaxMb = Math.min(maxMb, isVideoFile ? 15 : 10);
    if (file.size > effectiveMaxMb * 1024 * 1024) {
      setFileError(`${t('notes.fileExceedsPrefix')}${effectiveMaxMb}MB${isVideoFile ? t('notes.fileExceedsVideos') : ''}.`);
      return;
    }

    const sizeFormatted =
      file.size > 1024 * 1024
        ? `${(file.size / (1024 * 1024)).toFixed(1)} MB`
        : `${Math.round(file.size / 1024)} KB`;

    // For non-scanned attachments (like ZIP/DOCX student submissions), use direct FileReader
    const lowerName = file.name.toLowerCase();
    const isScannableMedia =
      file.type.startsWith('image/') ||
      file.type === 'application/pdf' ||
      file.type.startsWith('video/') ||
      lowerName.endsWith('.pdf') ||
      lowerName.endsWith('.png') ||
      lowerName.endsWith('.jpg') ||
      lowerName.endsWith('.jpeg') ||
      lowerName.endsWith('.webp') ||
      lowerName.endsWith('.mp4') ||
      lowerName.endsWith('.webm');

    if (scanFeature && isScannableMedia && !isStudentSubmission) {
      setIsScanningDoc(true);
      const prepared = await prepareFileForDocumentIntelligence(file, {
        allowVideo: scanFeature === 'note',
        onProgress: (stage: string) => {
          setScanStageText(stage);
        }
      });
      setIsScanningDoc(false);
      setScanStageText(null);

      if (!prepared.valid || !prepared.dataUrl) {
        setFileError(prepared.error || t('notes.errUnsupportedFile'));
        return;
      }

      const payload = {
        name: prepared.fileName,
        type: prepared.mimeType,
        dataUrl: prepared.dataUrl,
        size: prepared.fileSizeFormatted || sizeFormatted,
        rawFile: file,
        videoFramesDataUrls: prepared.videoFramesDataUrls,
        videoDurationSeconds: prepared.videoDurationSeconds
      };
      setAttachedFile(payload);
      showToast(`${t('notes.attachedToastPrefix')}${file.name}`);
      await runDocumentScanForAttachedFile(scanFeature, payload);
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const payload = {
        name: file.name,
        type: file.type,
        dataUrl: reader.result as string,
        size: sizeFormatted,
        rawFile: file
      };
      if (isStudentSubmission) {
        setStudentSubmissionFile(payload);
      } else {
        setAttachedFile(payload);
      }
      showToast(`${t('notes.attachedToastPrefix')}${file.name}`);
    };
    reader.readAsDataURL(file);
  };

  const handleAssignmentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!submittingAssignment) return;

    setIsSubmittingWork(true);
    try {
      const attachmentPayload = studentSubmissionFile
        ? {
            url: studentSubmissionFile.dataUrl,
            name: studentSubmissionFile.name,
            type: detectAttachmentType(studentSubmissionFile.name, studentSubmissionFile.type)
          }
        : undefined;

      const res = await submitAssignment(
        submittingAssignment.id,
        submissionText,
        attachmentPayload
      );
      if (res.success) {
        setSubmittingAssignment(null);
        setSubmissionText('');
        setStudentSubmissionFile(null);
      }
    } finally {
      setIsSubmittingWork(false);
    }
  };

  const handleOpenTeacherSubmissions = async (asg: AssignmentItem) => {
    setInspectingAssignment(asg);
    setInspectorTab('submitted');
    setIsLoadingSubmissions(true);
    setSubmissionsDetail(null);

    try {
      const token = authToken || localStorage.getItem('diplomamate_auth_token');
      const res = await apiFetch(`/api/assignments/${asg.id}/submissions`, {
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        }
      });
      const data = await res.json();
      if (res.ok && data.success) {
        const s = data.summary || {};
        setSubmissionsDetail({
          totalSubmitted: s.totalSubmitted ?? data.totalSubmitted ?? 0,
          totalNotSubmitted: s.totalNotSubmitted ?? data.totalNotSubmitted ?? null,
          eligibleRosterCount: s.eligibleRosterCount ?? data.totalEligible ?? null,
          totalAttempts: s.totalAttempts ?? data.totalAttempts ?? 0,
          submissions: data.submissions || [],
          notSubmittedStudents: data.notSubmittedStudents || []
        });
      } else {
        showToast(data.error || t('notes.errLoadSubmissions'));
      }
    } catch {
      showToast(t('notes.errLoadSubmissionsNetwork'));
    } finally {
      setIsLoadingSubmissions(false);
    }
  };

  const handleCreateAssignment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newAsgData.title.trim()) return;
    // B-minor: an explicit due date is required — the old stale
    // '2026-11-10' default used to ship as a past date when forgotten.
    if (!newAsgData.dueDate) {
      showToast(t('notes.errPickDueDate'));
      return;
    }

    const subjectCode = newAsgData.subjectCode || '66664';
    const parsedQuestions = newAsgData.questionsText
      .split('\n')
      .map(q => q.trim())
      .filter(Boolean);

    const res = await addAssignment({
      ...newAsgData,
      subjectCode,
      assignedBy: isTeacher ? userProfile.name : newAsgData.assignedBy,
      assignedById: userProfile.id,
      assignedByRole: isTeacher ? 'teacher' : 'class_captain',
      college: isTeacher ? targetCollege : userProfile.college,
      department: isTeacher ? targetDepartment : userProfile.department,
      semester: isTeacher ? targetSemester : userProfile.semester,
      shift: isTeacher ? targetShift : userProfile.shift,
      section: isTeacher ? targetSection : userProfile.section,
      attachmentUrl: attachedFile?.dataUrl,
      attachmentName: attachedFile?.name,
      attachmentType: (attachedFile
        ? detectAttachmentType(attachedFile.name, attachedFile.type)
        : 'PDF') as any,
      questions: parsedQuestions.length > 0 ? parsedQuestions : activeScanResult?.assignmentData?.questions,
      marks: newAsgData.marks || activeScanResult?.assignmentData?.marks,
      submissionMethod: newAsgData.submissionMethod || activeScanResult?.assignmentData?.submissionMethod,
      extractedText: activeScanResult?.rawExtractedText,
      pageNumbers: activeScanResult?.assignmentData?.pageNumbers || activeScanResult?.pages?.map(p => p.pageNumber),
      scanConfidence: activeScanResult?.confidence,
      uncertainFields: activeScanResult?.uncertainFields
    });

    if (res.success) {
      setNewAsgData({
        title: '',
        subjectCode: '66664',
        subjectName: 'Database Management System',
        assignedBy: isTeacher ? userProfile.name : 'Engr. Mahbubur Rahman',
        dueDate: '',
        description: '',
        marks: '',
        submissionMethod: '',
        questionsText: ''
      });
      setAttachedFile(null);
      setActiveScanResult(null);
      setScanErrorMsg(null);
      setShowAddAssignmentModal(false);
    }
  };

  const handleCreateNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newNoteData.title.trim()) return;

    let detectedType: 'PDF' | 'DOCX' | 'SLIDES' | 'IMAGE' | 'VIDEO' = newNoteData.fileType;
    if (attachedFile) {
      if (attachedFile.type.startsWith('video/')) detectedType = 'VIDEO';
      else if (attachedFile.type.startsWith('image/')) detectedType = 'IMAGE';
      else if (attachedFile.name.endsWith('.pdf')) detectedType = 'PDF';
      else if (attachedFile.name.endsWith('.pptx')) detectedType = 'SLIDES';
      else if (attachedFile.name.endsWith('.docx')) detectedType = 'DOCX';
    }

    const subjectCode = newNoteData.subjectCode || '66662';
    const parsedHeadings = newNoteData.headingsText
      .split('|')
      .map(h => h.trim())
      .filter(Boolean);

    const res = await addNote({
      ...newNoteData,
      subjectCode,
      fileType: detectedType,
      fileSize: attachedFile ? attachedFile.size : newNoteData.fileSize,
      uploadedBy: isTeacher ? `${userProfile.name} (Faculty)` : `${userProfile.name} (CR)`,
      uploadedById: userProfile.id,
      uploadedByRole: isTeacher ? 'teacher' : 'class_captain',
      college: isTeacher ? targetCollege : userProfile.college,
      department: isTeacher ? targetDepartment : userProfile.department,
      semester: isTeacher ? targetSemester : userProfile.semester,
      shift: isTeacher ? targetShift : userProfile.shift,
      section: isTeacher ? targetSection : userProfile.section,
      mediaUrl: attachedFile?.dataUrl,
      mediaName: attachedFile?.name,
      extractedText: newNoteData.extractedText || activeScanResult?.noteData?.extractedText || activeScanResult?.rawExtractedText,
      headings: parsedHeadings.length > 0 ? parsedHeadings : activeScanResult?.noteData?.headings,
      tables: activeScanResult?.noteData?.tables,
      pageCount: activeScanResult?.pageCount,
      pageNumbers: activeScanResult?.noteData?.pageNumbers || activeScanResult?.pages?.map(p => p.pageNumber),
      scanConfidence: activeScanResult?.confidence
    });

    if (res.success) {
      setNewNoteData({
        title: '',
        subjectCode: '',
        subjectName: '',
        chapter: '',
        fileType: 'PDF',
        fileSize: '',
        summary: '',
        extractedText: '',
        headingsText: '',
        sourceName: '',
        sourceUrl: ''
      });
      setAttachedFile(null);
      setActiveScanResult(null);
      setScanErrorMsg(null);
      setShowAddNoteModal(false);
    }
  };

  const handleCreateJob = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newJobData.title.trim() || !newJobData.company.trim()) return;
    // A real apply link is required — a job without the original circular
    // cannot be verified, so it is never published.
    if (!/^https?:\/\//i.test(newJobData.applyUrl.trim())) {
      showToast(t('notes.errApplyLink'));
      return;
    }

    const res = await addJobCircular({
      ...newJobData,
      // B13: send the form's own sourceUrl when one was given; the
      // form has no separate source input, so the apply link is the
      // source fallback — do not invent a new input.
      sourceUrl: newJobData.sourceUrl.trim() || newJobData.applyUrl.trim(),
      description: newJobData.description || newJobData.requirements,
      requirements: newJobData.requirements || newJobData.description,
      mediaUrl: attachedFile?.dataUrl,
      mediaName: attachedFile?.name,
      mediaType: attachedFile
        ? detectAttachmentType(attachedFile.name, attachedFile.type) === 'VIDEO'
          ? 'VIDEO'
          : attachedFile.type.startsWith('image/')
            ? 'IMAGE'
            : 'PDF'
        : undefined
    });

    if (res.success) {
      setNewJobData({
        title: '',
        company: '',
        location: 'Dhaka, Bangladesh',
        type: 'Full-Time',
        targetDepartments: [userProfile.department || 'Computer Science & Technology (CST)'],
        publishedAt: new Date().toISOString().slice(0, 10),
        deadline: '',
        stipendOrSalary: '',
        experienceRequirements: '',
        educationalQualifications: '',
        description: '',
        requirements: '',
        sourceName: '',
        sourceUrl: '',
        applyUrl: ''
      });
      setAttachedFile(null);
      setShowAddJobModal(false);
      await fetchJobsList(1, false);
    }
  };

  // Detects the stored attachment type from a file name / MIME, so a
  // video or slide deck is never mislabelled as an image or PDF.
  const detectAttachmentType = (fileName: string, mime = ''): 'PDF' | 'IMAGE' | 'DOCX' | 'ZIP' | 'VIDEO' | 'SLIDES' => {
    const lower = fileName.toLowerCase();
    if (mime.startsWith('video/') || lower.endsWith('.mp4') || lower.endsWith('.webm') || lower.endsWith('.mov')) return 'VIDEO';
    if (mime.startsWith('image/') || lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.webp') || lower.endsWith('.gif')) return 'IMAGE';
    if (lower.endsWith('.pdf')) return 'PDF';
    if (lower.endsWith('.pptx') || lower.endsWith('.ppt')) return 'SLIDES';
    if (lower.endsWith('.docx') || lower.endsWith('.doc')) return 'DOCX';
    if (lower.endsWith('.zip')) return 'ZIP';
    return 'PDF';
  };

  // Download a file the server now serves from its authenticated
  // download endpoint (mediaUrl / attachmentUrl is `/api/...`, not a
  // data: URL any more). A plain <a href> to that endpoint gets a
  // 401 and an anchor download does nothing inside the Android
  // WebView, so the bytes are fetched with the session token and
  // handed to nativeService.downloadBlob (share sheet on native,
  // browser download on web) — the same pattern as the community
  // attachments. Legacy data: URLs still download directly. When
  // there is no file at all, say so — never a fake "Saved" toast.
  const handleDownloadFile = async (fileName: string, url?: string) => {
    if (!url) {
      showToast(t('notes.errNoFileDownload'));
      return;
    }
    try {
      if (url.startsWith('/api/')) {
        const token = authToken || localStorage.getItem('diplomamate_auth_token');
        const res = await apiFetch(url, {
          headers: token ? { Authorization: `Bearer ${token}` } : {}
        });
        if (!res.ok) {
          showToast(t('notes.errDownloadRemoved'));
          return;
        }
        const blob = await res.blob();
        const ok = await nativeService.downloadBlob(blob, fileName);
        if (!ok) showToast(t('notes.errDownloadFile'));
        return;
      }
      if (url.startsWith('data:')) {
        const ok = await nativeService.downloadDocument(url, fileName);
        if (!ok) showToast(t('notes.errDownloadFile'));
        return;
      }
      const res = await fetch(url);
      if (!res.ok) {
        showToast(t('notes.errDownloadFile'));
        return;
      }
      const ok = await nativeService.downloadBlob(await res.blob(), fileName);
      if (!ok) showToast(t('notes.errDownloadFile'));
    } catch {
      showToast(t('notes.errDownloadNetwork'));
    }
  };

  // Authenticated preview for image / video notes: mediaUrl is now a
  // download endpoint, not a data: URL, so a plain <img src> would
  // 401 — fetch the bytes with the session token and preview the
  // blob URL instead (same pattern as community images).
  const [notePreviewUrl, setNotePreviewUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!selectedNote || (selectedNote.fileType !== 'IMAGE' && selectedNote.fileType !== 'VIDEO') || !selectedNote.mediaUrl) {
      setNotePreviewUrl(null);
      return;
    }
    const url = selectedNote.mediaUrl;
    if (url.startsWith('data:')) {
      setNotePreviewUrl(url);
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    (async () => {
      try {
        const token = authToken || localStorage.getItem('diplomamate_auth_token');
        const res = await apiFetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
        if (!res.ok) return;
        const blob = await res.blob();
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setNotePreviewUrl(objectUrl);
      } catch {
        // Preview stays hidden; the Save button still downloads.
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [selectedNote, authToken]);

  const formatDateTimeReadable = (isoStr?: string | null) => {
    if (!isoStr) return t('notes.never');
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return isoStr;
    return `${d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}, ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  };

  return (
    <div className="space-y-4 pb-12">
      {/* Top Header Card */}
      <div className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-blue-50 text-brand-blue flex items-center justify-center font-bold">
                {mainTab === 'notices' && <Megaphone aria-hidden="true" className="w-4 h-4" />}
                {mainTab === 'jobs' && <Briefcase aria-hidden="true" className="w-4 h-4" />}
                {(mainTab === 'assignments' || mainTab === 'notes') && <BookOpen aria-hidden="true" className="w-4 h-4" />}
              </div>
              <h1 className="ios-large-title text-base sm:text-lg font-bold text-text-primary">
                {mainTab === 'notices' && t('notes.headerTitleNotices')}
                {mainTab === 'jobs' && t('notes.headerTitleJobs')}
                {mainTab === 'assignments' && (isTeacher ? t('notes.headerTitleAssignmentsTeacher') : t('notes.headerTitleAssignmentsStudent'))}
                {mainTab === 'notes' && t('notes.headerTitleNotes')}
              </h1>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              {mainTab === 'notices' &&
                t('notes.headerSubNotices')}
              {mainTab === 'jobs' &&
                t('notes.headerSubJobs')}
              {(mainTab === 'assignments' || mainTab === 'notes') &&
                (isTeacher
                  ? `${t('notes.headerSubTeacher')} (${userProfile.department})`
                  : `${t('notes.headerSubStudentPrefix')}${userProfile.section}${t('notes.headerSubStudentSuffix')}`)}
            </p>
          </div>

          {/* Context-sensitive Creation Buttons for Authorized Roles */}
          <div className="flex flex-wrap items-center gap-2">
            {canPublishAcademicContent ? (
              <>
                {mainTab === 'notices' && (
                  <button
                    onClick={() => {
                      setEditingCampusNotice(null);
                      setAttachedFile(null);
                      setFileError(null);
                      setNoticeForm({
                        title: '',
                        description: '',
                        targetScope: isVerifiedCaptain ? 'cohort' : 'department',
                        college: userProfile.college,
                        department: userProfile.department,
                        semester: (userProfile.semestersTaught?.[0] as SemesterNumber) || userProfile.semester || 6,
                        shift: isVerifiedCaptain ? userProfile.shift : 'Both',
                        section: isVerifiedCaptain ? userProfile.section : 'All',
                        priority: 'Important',
                        isPinned: false,
                        expiryDate: ''
                      });
                      setShowPublishNoticeModal(true);
                    }}
                    className="bg-brand-teal hover:bg-teal-700 text-white text-xs font-semibold px-3 py-1.5 rounded-lg flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer"
                  >
                    <Megaphone aria-hidden="true" className="w-3.5 h-3.5" />
                    <span>{t('notes.publishNotice')}</span>
                  </button>
                )}

                {mainTab === 'jobs' && (
                  <>
                    {(isAdmin || isVerifiedTeacher) && (
                      <button
                        onClick={() => setShowBatchImportJobsModal(true)}
                        className="bg-slate-100 hover:bg-slate-200 text-text-primary text-xs font-semibold px-2.5 py-1.5 rounded-lg flex items-center gap-1 border border-slate-200 cursor-pointer"
                      >
                        <FileSpreadsheet aria-hidden="true" className="w-3.5 h-3.5 text-blue-600" />
                        <span>{t('notes.batchImport')}</span>
                      </button>
                    )}
                    <button
                      onClick={() => {
                        setAttachedFile(null);
                        setFileError(null);
                        setShowAddJobModal(true);
                      }}
                      className="bg-text-primary hover:bg-blue-950 text-white text-xs font-semibold px-3 py-1.5 rounded-lg flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer"
                    >
                      <Plus aria-hidden="true" className="w-3.5 h-3.5" />
                      <span>{t('notes.postJobCircular')}</span>
                    </button>
                  </>
                )}

                {(mainTab === 'assignments' || mainTab === 'notes') && (
                  <button
                    onClick={() => {
                      setAttachedFile(null);
                      setFileError(null);
                      setTargetCollege(userProfile.college);
                      setTargetDepartment(userProfile.department);
                      setTargetSemester(
                        (userProfile.semestersTaught?.[0] as SemesterNumber) || userProfile.semester || 6
                      );
                      setTargetShift(userProfile.shift || 'Morning');
                      setTargetSection((userProfile.section as Section) || 'A1');
                      if (mainTab === 'assignments') setShowAddAssignmentModal(true);
                      else setShowAddNoteModal(true);
                    }}
                    className="bg-brand-blue hover:bg-blue-700 text-white text-xs font-semibold px-3 py-1.5 rounded-lg flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer"
                  >
                    <Plus aria-hidden="true" className="w-3.5 h-3.5" />
                    <span>{mainTab === 'assignments' ? t('notes.postAssignment') : t('notes.uploadNoteLab')}</span>
                  </button>
                )}
              </>
            ) : isTeacher ? (
              <span className="bg-amber-50 text-amber-700 border border-amber-200 text-xs font-semibold px-2.5 py-1.5 rounded-lg flex items-center gap-1.5">
                <Lock aria-hidden="true" className="w-3.5 h-3.5" />
                <span>{t('notes.pendingFacultyVerification')}</span>
              </span>
            ) : (
              <button
                onClick={() => setActiveScreen('captain_verification')}
                className="bg-teal-50 hover:bg-teal-100 text-brand-teal border border-teal-200 text-xs font-semibold px-2.5 py-1.5 rounded-lg flex items-center gap-1.5 self-start sm:self-auto cursor-pointer"
                title={t('notes.onlyVerifiedPublishTitle')}
              >
                <Lock aria-hidden="true" className="w-3.5 h-3.5" />
                <span>{t('notes.crTeacherAuthRequired')}</span>
              </button>
            )}
          </div>
        </div>

        {/* 4 Main Section Tabs */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-4 border-t border-slate-100 pt-3">
          <button
            onClick={() => setMainTab('notices')}
            className={`py-2 px-2.5 text-xs font-semibold rounded-xl transition-colors flex items-center justify-center gap-1.5 cursor-pointer ${
              mainTab === 'notices'
                ? 'bg-brand-blue text-white shadow-xs'
                : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Megaphone aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
            <span>{t('notes.tabNotices')} ({btebTotalCached + campusNotices.length})</span>
          </button>

          <button
            onClick={() => setMainTab('jobs')}
            className={`py-2 px-2.5 text-xs font-semibold rounded-xl transition-colors flex items-center justify-center gap-1.5 cursor-pointer ${
              mainTab === 'jobs'
                ? 'bg-text-primary text-white shadow-xs'
                : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Briefcase aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
            <span>{t('notes.tabJobs')} ({jobsTotal})</span>
          </button>

          <button
            onClick={() => setMainTab('assignments')}
            className={`py-2 px-2.5 text-xs font-semibold rounded-xl transition-colors flex items-center justify-center gap-1.5 cursor-pointer ${
              mainTab === 'assignments'
                ? 'bg-brand-blue text-white shadow-xs'
                : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
            }`}
          >
            <FileText aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
            <span>{t('notes.tabAssignments')} ({filteredAssignments.length})</span>
          </button>

          <button
            onClick={() => setMainTab('notes')}
            className={`py-2 px-2.5 text-xs font-semibold rounded-xl transition-colors flex items-center justify-center gap-1.5 cursor-pointer ${
              mainTab === 'notes'
                ? 'bg-brand-teal text-white shadow-xs'
                : 'bg-slate-50 text-slate-600 hover:bg-slate-100'
            }`}
          >
            <BookOpen aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
            <span>{t('notes.tabNotesLabs')} ({filteredNotes.length})</span>
          </button>
        </div>

        {/* Teacher Cohort Filter Strip for Assignments & Notes */}
        {isTeacher && (mainTab === 'assignments' || mainTab === 'notes') && (
          <div className="flex flex-wrap items-center justify-between gap-2 mt-3 pt-2.5 border-t border-slate-100 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-bold text-slate-600">{t('notes.filterCohort')}</span>
              <select
                value={teacherSemesterFilter}
                onChange={e =>
                  setTeacherSemesterFilter(
                    e.target.value === 'ALL' ? 'ALL' : Number(e.target.value)
                  )
                }
                className="px-2.5 py-1 rounded-lg bg-slate-50 border border-slate-200 text-xs font-semibold text-text-primary"
              >
                <option value="ALL">{t('notes.allSemesters')}</option>
                {(userProfile.semestersTaught || [1, 2, 3, 4, 5, 6, 7, 8]).map(s => (
                  <option key={s} value={s}>
                    {t('notes.semesterWord')} {s}
                  </option>
                ))}
              </select>

              <select
                value={teacherSectionFilter}
                onChange={e => setTeacherSectionFilter(e.target.value as any)}
                className="px-2.5 py-1 rounded-lg bg-slate-50 border border-slate-200 text-xs font-semibold text-text-primary"
              >
                <option value="ALL">{t('notes.allSections')}</option>
                {sectionsForShift(userProfile.shift || 'Morning').map(sec => (
                  <option key={sec} value={sec}>
                    {t('notes.sectionWord')} {sec}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={() => refreshAcademicFeed()}
              className="text-[11px] font-semibold text-blue-600 hover:text-blue-800 flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw aria-hidden="true" className="w-3 h-3" />
              <span>{t('notes.refreshCounts')}</span>
            </button>
          </div>
        )}
      </div>

      {/* ==========================================================================
          TAB 0: NOTICES (BTEB OFFICIAL NOTICES + TEACHER / CR CAMPUS NOTICES)
         ========================================================================== */}
      {mainTab === 'notices' && (
        <div className="space-y-4">
          {/* 4 Sub-Tab Filters: All Notices | BTEB Notices | College Notices | My Group Notices */}
          <div className="bg-surface rounded-2xl border border-slate-200 p-3.5 shadow-xs space-y-3">
            <div className="flex flex-wrap gap-1.5">
              {[
                { id: 'all', label: t('notes.subTabAll'), count: btebTotalFiltered + campusNotices.length },
                { id: 'bteb', label: t('notes.subTabBteb'), count: btebTotalFiltered },
                {
                  id: 'college',
                  label: t('notes.subTabCollege'),
                  count: campusNotices.filter(n => n.targetScope === 'college' || n.targetScope === 'department' || n.publisherRole === 'teacher').length
                },
                {
                  id: 'my_group',
                  label: `${t('notes.subTabMyGroup')} (${userProfile.shift} · ${userProfile.section})`,
                  count: campusNotices.filter(n => n.targetScope === 'cohort' || n.semester === userProfile.semester).length
                }
              ].map(tab => (
                <button
                  key={tab.id}
                  onClick={() => setNoticeSubTab(tab.id as any)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer flex items-center gap-1.5 ${
                    noticeSubTab === tab.id
                      ? 'bg-text-primary text-white shadow-xs'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                      noticeSubTab === tab.id ? 'bg-surface/20 text-white' : 'bg-surface text-slate-700'
                    }`}
                  >
                    {tab.count}
                  </span>
                </button>
              ))}
            </div>

            {/* Search & Category / Date Filters */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 pt-1">
              <div className="sm:col-span-5 relative">
                <Search aria-hidden="true" className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  placeholder={t('notes.searchNoticesPh')}
                  value={noticeSearch}
                  onChange={e => setNoticeSearch(e.target.value)}
                  className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl text-text-primary focus:outline-none focus:ring-2 focus:ring-brand-blue"
                />
              </div>

              {(noticeSubTab === 'all' || noticeSubTab === 'bteb') && (
                <>
                  <div className="sm:col-span-4">
                    <select
                      value={btebCategoryFilter}
                      onChange={e => setBtebCategoryFilter(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl text-text-primary font-medium"
                    >
                      <option value="all">{t('notes.allBtebCategories')}</option>
                      {BTEB_CATEGORIES.map(cat => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="sm:col-span-3 flex items-center gap-1">
                    <input
                      type="date"
                      value={btebDateFrom}
                      onChange={e => setBtebDateFrom(e.target.value)}
                      title={t('notes.fromDateTitle')}
                      className="w-full px-2 py-1.5 text-[11px] bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
                    />
                    {(noticeSearch || btebCategoryFilter !== 'all' || btebDateFrom || btebDateTo) && (
                      <button
                        type="button"
                        onClick={() => {
                          setNoticeSearch('');
                          setBtebCategoryFilter('all');
                          setBtebDateFrom('');
                          setBtebDateTo('');
                        }}
                        className="px-2 py-1.5 text-[11px] font-bold text-rose-600 bg-rose-50 rounded-xl hover:bg-rose-100 shrink-0 cursor-pointer"
                      >
                        {t('notes.reset')}
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>

            {/* BTEB Live Synchronization Status Bar */}
            {(noticeSubTab === 'all' || noticeSubTab === 'bteb') && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-[11px] text-slate-600">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 font-semibold text-green-700 bg-green-50 border border-green-200 px-2 py-0.5 rounded-md">
                    <CheckCircle2 aria-hidden="true" className="w-3 h-3" />
                    <span>{t('notes.btebSyncActivePrefix')}{btebTotalCached} {t('notes.noticesWord')} · {btebPagesFetched} {t('notes.pagesWord')})</span>
                  </span>
                  <span className="text-slate-400">·</span>
                  <span>
                    {t('notes.lastSynced')}<strong className="text-slate-700">{formatDateTimeReadable(btebLastSyncedAt)}</strong>
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={isSyncingBteb}
                    onClick={() => fetchBtebNotices(1, false, true)}
                    className="px-2.5 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-brand-blue font-semibold flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw aria-hidden="true" className={`w-3 h-3 ${isSyncingBteb ? 'animate-spin' : ''}`} />
                    <span>{isSyncingBteb ? t('notes.syncingBteb') : t('notes.syncNow')}</span>
                  </button>
                  <a
                    href="https://bteb.gov.bd/pages/notices"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold flex items-center gap-1"
                  >
                    <span>bteb.gov.bd</span>
                    <ExternalLink aria-hidden="true" className="w-3 h-3" />
                  </a>
                </div>
              </div>
            )}

            {btebSyncError && (noticeSubTab === 'all' || noticeSubTab === 'bteb') && (
              <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs flex items-start gap-2">
                <AlertTriangle aria-hidden="true" className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold">{t('notes.sourceUpdateWarning')}</span>
                  <span>{btebSyncError}</span>
                </div>
              </div>
            )}
          </div>

          {/* SECTION A: TEACHER & CLASS CAPTAIN PUBLISHED NOTICES (Shown in 'all', 'college', 'my_group') */}
          {noticeSubTab !== 'bteb' && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between px-1">
                <div className="flex items-center gap-2">
                  <ShieldCheck aria-hidden="true" className="w-4 h-4 text-brand-teal" />
                  <h2 className="text-xs sm:text-sm font-bold text-text-primary">
                    {noticeSubTab === 'college'
                      ? t('notes.sectionCollegeNotices')
                      : noticeSubTab === 'my_group'
                        ? `${t('notes.myClassGroupNotices')} (${userProfile.department} · ${t('notes.semShort')} ${userProfile.semester} · ${t('notes.secShort')} ${userProfile.section})`
                        : t('notes.sectionCampusNotices')}
                  </h2>
                </div>
              </div>

              {isLoadingCampusNotices ? (
                <div className="bg-surface rounded-2xl border border-slate-200 p-6 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                  <RefreshCw aria-hidden="true" className="w-4 h-4 animate-spin text-teal-600" />
                  <span>{t('notes.loadingCampusNotices')}</span>
                </div>
              ) : campusNotices.length === 0 ? (
                <div className="bg-surface rounded-2xl border border-slate-200 p-6 text-center shadow-xs">
                  <Megaphone aria-hidden="true" className="w-8 h-8 text-slate-300 mx-auto mb-1.5" />
                  <h3 className="text-xs sm:text-sm font-bold text-text-primary">
                    {t('notes.noCampusNotices')}
                  </h3>
                </div>
              ) : (
                campusNotices.map(cNotice => {
                  const isCrNotice = cNotice.publisherRole === 'class_captain';
                  const isOwnerOrAdmin =
                    cNotice.publisherId === userProfile.id || isAdmin;

                  return (
                    <div
                      key={cNotice.id}
                      className={`bg-surface rounded-2xl border p-4 shadow-xs transition-all space-y-2.5 ${
                        cNotice.priority === 'Important'
                          ? 'border-teal-300/90 bg-gradient-to-br from-white to-teal-50/20'
                          : 'border-slate-200/90'
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {/* Explicit non-BTEB Role Badge */}
                            <span
                              className={`px-2 py-0.5 rounded-md text-[10px] font-bold border flex items-center gap-1 ${
                                isCrNotice
                                  ? 'bg-teal-50 text-brand-teal border-teal-200'
                                  : 'bg-blue-50 text-blue-700 border-blue-200'
                              }`}
                            >
                              {isCrNotice ? (
                                <>
                                  <ShieldCheck aria-hidden="true" className="w-3 h-3" />
                                  <span>{t('notes.crGroupNotice')}</span>
                                </>
                              ) : (
                                <>
                                  <GraduationCap aria-hidden="true" className="w-3 h-3" />
                                  <span>{t('notes.facultyCollegeNotice')}</span>
                                </>
                              )}
                            </span>

                            {cNotice.priority === 'Important' && (
                              <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-rose-50 text-rose-700 border border-rose-200">
                                {t('notes.urgent')}
                              </span>
                            )}

                            {cNotice.isPinned && (
                              <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-50 text-amber-700 border border-amber-200">
                                {t('notes.pinned')}
                              </span>
                            )}

                            <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-slate-100 text-slate-700">
                              {cNotice.targetScope === 'college'
                                ? t('notes.collegeWide')
                                : cNotice.targetScope === 'department'
                                  ? `${cNotice.department}${cNotice.semester ? ` · ${t('notes.semShort')} ${cNotice.semester}` : ''}`
                                  : `${t('notes.semShort')} ${cNotice.semester} · ${cNotice.shift} · ${t('notes.secShort')} ${cNotice.section}`}
                            </span>
                          </div>

                          <h3 className="font-bold text-sm sm:text-base text-text-primary">
                            {cNotice.title}
                          </h3>
                        </div>

                        <span className="text-[11px] text-slate-400 font-medium shrink-0">
                          {formatDateTimeReadable(cNotice.publishedAt)}
                        </span>
                      </div>

                      <p className="text-xs text-slate-700 leading-relaxed bg-slate-50/90 p-3 rounded-xl border border-slate-100">
                        {cNotice.description}
                      </p>

                      {cNotice.attachmentName && (
                        <div className="flex items-center justify-between p-2 rounded-xl bg-teal-50/70 border border-teal-200/70 text-xs">
                          <div className="flex items-center gap-1.5 text-teal-900 font-medium truncate">
                            <FileText aria-hidden="true" className="w-3.5 h-3.5 text-brand-teal shrink-0" />
                            <span className="truncate">{cNotice.attachmentName}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              handleDownloadFile(
                                cNotice.attachmentName || 'notice-attachment',
                                cNotice.attachmentUrl || `/api/notices/campus/${cNotice.id}/attachment`
                              )
                            }
                            className="px-2.5 py-1 rounded-lg bg-surface text-brand-teal font-bold text-[11px] border border-teal-200 flex items-center gap-1 shrink-0 cursor-pointer"
                          >
                            <Download aria-hidden="true" className="w-3 h-3" />
                            <span>{t('notes.openAttachment')}</span>
                          </button>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-slate-100 text-[11px] text-slate-500">
                        <div>
                          {t('notes.publishedBy')}
                          <strong className="text-slate-700">{cNotice.publisherName}</strong> (
                          {cNotice.publisherDesignation || cNotice.publisherRole}) ·{' '}
                          <span className="text-slate-600">{cNotice.college}</span>
                          {cNotice.expiryDate && (
                            <span className="ml-2 text-amber-700 font-medium">
                              · {t('notes.validUntil')}{cNotice.expiryDate}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setSelectedCampusNotice(cNotice)}
                            className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold flex items-center gap-1 cursor-pointer"
                          >
                            <Eye aria-hidden="true" className="w-3 h-3" />
                            <span>{t('notes.details')}</span>
                          </button>

                          {isOwnerOrAdmin ? (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingCampusNotice(cNotice);
                                  setNoticeForm({
                                    title: cNotice.title,
                                    description: cNotice.description,
                                    targetScope: cNotice.targetScope,
                                    college: cNotice.college,
                                    department: cNotice.department,
                                    semester: (cNotice.semester || 6) as SemesterNumber,
                                    shift: cNotice.shift || 'Both',
                                    section: cNotice.section || 'All',
                                    priority: cNotice.priority,
                                    isPinned: Boolean(cNotice.isPinned),
                                    expiryDate: cNotice.expiryDate || ''
                                  });
                                  setShowPublishNoticeModal(true);
                                }}
                                className="px-2 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-brand-blue font-semibold flex items-center gap-1 cursor-pointer"
                              >
                                <Edit3 aria-hidden="true" className="w-3 h-3" />
                                <span>{t('notes.edit')}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteCampusNotice(cNotice.id)}
                                className="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 font-semibold flex items-center gap-1 cursor-pointer"
                              >
                                <Trash2 aria-hidden="true" className="w-3 h-3" />
                                <span>{t('notes.delete')}</span>
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setReportingCampusNotice(cNotice);
                                setReportReason('');
                              }}
                              className="px-2 py-1 rounded-lg bg-slate-50 hover:bg-rose-50 text-slate-500 hover:text-rose-700 font-semibold flex items-center gap-1 cursor-pointer"
                              title={t('notes.reportNoticeTitle')}
                            >
                              <Flag aria-hidden="true" className="w-3 h-3" />
                              <span>{t('notes.report')}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* SECTION B: OFFICIAL BTEB NOTICES (Shown in 'all' and 'bteb') */}
          {(noticeSubTab === 'all' || noticeSubTab === 'bteb') && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between px-1">
                <div className="flex items-center gap-2">
                  <Award aria-hidden="true" className="w-4 h-4 text-brand-blue" />
                  <h2 className="text-xs sm:text-sm font-bold text-text-primary">
                    {t('notes.btebSectionTitle')}
                  </h2>
                </div>
                <span className="text-[11px] font-semibold text-brand-blue">
                  {t('notes.showingPrefix')}{btebNotices.length}{t('notes.showingMiddle')}{btebTotalFiltered}{t('notes.showingSuffix')}
                </span>
              </div>

              {isLoadingBteb && btebNotices.length === 0 ? (
                <div className="bg-surface rounded-2xl border border-slate-200 p-8 text-center text-xs text-slate-500 flex flex-col items-center justify-center gap-2">
                  <RefreshCw aria-hidden="true" className="w-6 h-6 animate-spin text-brand-blue" />
                  <span className="font-semibold text-text-primary">
                    {t('notes.syncingBtebNotices')}
                  </span>
                </div>
              ) : btebNotices.length === 0 ? (
                <div className="bg-surface rounded-2xl border border-slate-200 p-8 text-center shadow-xs">
                  <FileText aria-hidden="true" className="w-10 h-10 text-slate-300 mx-auto mb-2" />
                  <h3 className="text-sm font-bold text-text-primary">
                    {t('notes.noBtebMatch')}
                  </h3>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {btebNotices.map(item => (
                    <div
                      key={item.id}
                      className="bg-surface rounded-2xl border border-slate-200/90 p-3.5 sm:p-4 shadow-xs hover:border-blue-300 transition-all space-y-2.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-blue-50 text-brand-blue border border-blue-200">
                            {t('notes.btebBoard')}
                          </span>
                          <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-slate-100 text-slate-700">
                            {item.category}
                          </span>
                          {item.isNew && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-green-50 text-green-700 border border-green-200 flex items-center gap-0.5">
                              <Sparkles aria-hidden="true" className="w-2.5 h-2.5" />
                              <span>{t('notes.newBadge')}</span>
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5 text-[11px] text-slate-500 font-medium">
                          <Calendar aria-hidden="true" className="w-3.5 h-3.5 text-slate-400" />
                          <span>{t('notes.publishedLabel')}{item.publishedDateBn} ({item.publishedDateDisplay})</span>
                        </div>
                      </div>

                      <h3
                        onClick={() => setSelectedBtebNotice(item)}
                        className="font-bold text-sm sm:text-base text-text-primary hover:text-brand-blue cursor-pointer leading-snug"
                      >
                        {item.title}
                      </h3>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs">
                        <span className="text-[11px] text-slate-400 font-mono">
                          {t('notes.serialLabelShort')}{item.serialBn}
                        </span>

                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setSelectedBtebNotice(item)}
                            className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold flex items-center gap-1 cursor-pointer"
                          >
                            <Eye aria-hidden="true" className="w-3.5 h-3.5" />
                            <span>{t('notes.detailsBteb')}</span>
                          </button>

                          {item.pdfUrl && (
                            <a
                              href={item.pdfUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="px-2.5 py-1 rounded-lg bg-teal-50 hover:bg-teal-100 text-brand-teal border border-teal-200 font-semibold flex items-center gap-1"
                            >
                              <Download aria-hidden="true" className="w-3.5 h-3.5" />
                              <span>{t('notes.pdfDownload')}</span>
                            </a>
                          )}

                          <a
                            href={item.noticeUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-2.5 py-1 rounded-lg bg-brand-blue hover:bg-blue-700 text-white font-semibold flex items-center gap-1 shadow-xs"
                          >
                            <span>{t('notes.originalNoticeBteb')}</span>
                            <ExternalLink aria-hidden="true" className="w-3 h-3" />
                          </a>
                        </div>
                      </div>
                    </div>
                  ))}

                  {btebHasMore && (
                    <div className="pt-2 text-center">
                      <button
                        type="button"
                        disabled={isLoadingBteb}
                        onClick={() => fetchBtebNotices(btebPage + 1, true, false)}
                        className="px-5 py-2.5 rounded-xl bg-surface hover:bg-slate-50 text-brand-blue border border-blue-200 text-xs font-bold shadow-xs transition-all cursor-pointer inline-flex items-center gap-2"
                      >
                        {isLoadingBteb ? (
                          <>
                            <RefreshCw aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                            <span>{t('notes.loadingMoreBteb')}</span>
                          </>
                        ) : (
                          <>
                            <span>{t('notes.loadMoreBteb')}</span>
                            <ChevronRight aria-hidden="true" className="w-4 h-4" />
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ==========================================================================
          TAB 1: DIPLOMA ENGINEERING JOB CIRCULARS
         ========================================================================== */}
      {mainTab === 'jobs' && (
        <div className="space-y-4">
          {/* Job Source & Careerjet Integration Transparency Bar */}
          <div className="bg-surface rounded-2xl border border-slate-200 p-3.5 shadow-xs space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="px-2.5 py-0.5 rounded-md text-[11px] font-bold bg-blue-50 text-brand-blue border border-blue-200">
                  {t('jobs.portalTitle')}
                </span>
                {jobSyncInfo && (
                  <span className="text-[11px] text-slate-500">
                    {t('jobs.lastUpdated')}<strong className="text-slate-700">{formatDateTimeReadable(jobSyncInfo.lastUpdatedAt)}</strong>
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                {/* RBAC audit fix (R5): job sync is teacher/admin only
                    on the server — hide the button for everyone else
                    instead of letting it 403. */}
                {isVerifiedTeacher && (
                  <button
                    type="button"
                    disabled={isSyncingJobs}
                    onClick={handleTriggerJobSync}
                    className="px-2.5 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-brand-blue text-xs font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw aria-hidden="true" className={`w-3 h-3 ${isSyncingJobs ? 'animate-spin' : ''}`} />
                    <span>{isSyncingJobs ? t('jobs.refreshing') : t('jobs.refreshJobs')}</span>
                  </button>
                )}
                <a
                  href="https://www.careerjet.com.bd/diploma-engineer-jobs"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold flex items-center gap-1"
                >
                  <span>{t('jobs.careerjetBd')}</span>
                  <ExternalLink aria-hidden="true" className="w-3 h-3" />
                </a>
              </div>
            </div>

            {/* Search & Multi-Filter Controls */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
              <div className="sm:col-span-4 relative">
                <Search aria-hidden="true" className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  placeholder={t('jobs.searchPh')}
                  value={jobSearch}
                  onChange={e => setJobSearch(e.target.value)}
                  className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
                />
              </div>

              <div className="sm:col-span-3">
                <select
                  value={jobDeptFilter}
                  onChange={e => setJobDeptFilter(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
                >
                  <option value="all">{t('jobs.allDepts')}</option>
                  {availableJobFilters.departments.map(dept => (
                    <option key={dept} value={dept}>
                      {dept}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sm:col-span-2">
                <select
                  value={jobLocationFilter}
                  onChange={e => setJobLocationFilter(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
                >
                  <option value="all">{t('jobs.allLocations')}</option>
                  {availableJobFilters.locations.map(loc => (
                    <option key={loc} value={loc}>
                      {loc}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sm:col-span-3 flex gap-1.5">
                <select
                  value={jobTypeFilter}
                  onChange={e => setJobTypeFilter(e.target.value)}
                  className="w-full px-2 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
                >
                  <option value="all">{t('jobs.allTypes')}</option>
                  <option value="Full-Time">{t('jobs.typeFullTime')}</option>
                  <option value="Internship">{t('jobs.typeInternship')}</option>
                  <option value="Apprenticeship">{t('jobs.typeApprenticeship')}</option>
                  <option value="Part-Time">{t('jobs.typePartTime')}</option>
                </select>

                <select
                  value={jobStatusFilter}
                  onChange={e => setJobStatusFilter(e.target.value)}
                  className="w-full px-2 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
                >
                  <option value="all">{t('jobs.allStatus')}</option>
                  <option value="Open">{t('jobs.statusOpen')}</option>
                  <option value="Closing Soon">{t('jobs.statusClosingSoon')}</option>
                  <option value="Expired">{t('jobs.statusExpired')}</option>
                </select>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-slate-100 text-[11px] text-slate-500">
              <span>
                {jobSyncInfo?.sourceStatusMessage ||
                  (jobSyncInfo && !jobSyncInfo.careerjetApiConfigured
                    ? t('jobs.feedNotConnected')
                    : t('jobs.verifyNote'))}
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <span className="font-semibold text-slate-600">{t('jobs.sortBy')}</span>
                <button
                  type="button"
                  onClick={() => setJobSort('newest')}
                  className={`px-2 py-0.5 rounded font-semibold cursor-pointer ${
                    jobSort === 'newest' ? 'bg-blue-50 text-brand-blue' : 'text-slate-500'
                  }`}
                >
                  {t('jobs.newest')}
                </button>
                <button
                  type="button"
                  onClick={() => setJobSort('deadline')}
                  className={`px-2 py-0.5 rounded font-semibold cursor-pointer ${
                    jobSort === 'deadline' ? 'bg-blue-50 text-brand-blue' : 'text-slate-500'
                  }`}
                >
                  {t('jobs.deadlineSort')}
                </button>
              </div>
            </div>
          </div>

          {isLoadingJobs && serverJobs.length === 0 ? (
            <div className="bg-surface rounded-2xl border border-slate-200 p-8 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
              <RefreshCw aria-hidden="true" className="w-5 h-5 animate-spin text-brand-blue" />
              <span>{t('jobs.loading')}</span>
            </div>
          ) : serverJobs.length === 0 ? (
            <div className="bg-surface rounded-2xl border border-slate-200 p-8 text-center shadow-xs">
              <Briefcase aria-hidden="true" className="w-10 h-10 text-slate-300 mx-auto mb-2" />
              <h3 className="text-sm font-bold text-text-primary">{t('jobs.noMatching')}</h3>
              {!(jobSearch || jobDeptFilter !== 'all' || jobLocationFilter !== 'all' || jobTypeFilter !== 'all' || jobStatusFilter !== 'all') && (
                <p className="text-xs text-slate-500 mt-1">
                  {t('jobs.noVerified')}
                </p>
              )}
              {!(jobSearch || jobDeptFilter !== 'all' || jobLocationFilter !== 'all' || jobTypeFilter !== 'all' || jobStatusFilter !== 'all') && (
                <div className="flex flex-wrap items-center justify-center gap-2 mt-3">
                  <a
                    href="https://www.careerjet.com.bd/diploma-engineer-jobs"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-3 py-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-brand-blue text-xs font-semibold flex items-center gap-1 border border-blue-200"
                  >
                    <span>{t('jobs.careerjetLink')}</span>
                    <ExternalLink aria-hidden="true" className="w-3 h-3" />
                  </a>
                  <a
                    href="https://www.bdjobs.com/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-3 py-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-brand-blue text-xs font-semibold flex items-center gap-1 border border-blue-200"
                  >
                    <span>{t('jobs.bdjobs')}</span>
                    <ExternalLink aria-hidden="true" className="w-3 h-3" />
                  </a>
                  <a
                    href="https://bpsc.gov.bd/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-3 py-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-brand-blue text-xs font-semibold flex items-center gap-1 border border-blue-200"
                  >
                    <span>{t('jobs.bpsc')}</span>
                    <ExternalLink aria-hidden="true" className="w-3 h-3" />
                  </a>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {serverJobs.map(job => {
                const statusBadgeStyle =
                  job.status === 'Expired'
                    ? 'bg-rose-50 text-rose-700 border-rose-200'
                    : job.status === 'Closing Soon'
                      ? 'bg-amber-50 text-amber-700 border-amber-200'
                      : 'bg-green-50 text-green-700 border-green-200';

                return (
                  <div
                    key={job.id}
                    className="bg-surface rounded-2xl border border-slate-200/90 p-4 shadow-xs hover:border-slate-300 transition-all space-y-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-blue-50 text-brand-blue border border-blue-200">
                            {job.type}
                          </span>
                          {job.status && (
                            <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${statusBadgeStyle}`}>
                              {job.status}
                            </span>
                          )}
                          {job.sourceUrl ? (
                            <a
                              href={job.sourceUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="px-2 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-brand-blue hover:underline"
                              title={job.sourceUrl}
                            >
                              {t('jobs.sourcePrefix')}{job.sourceName || t('jobs.placementCell')}
                            </a>
                          ) : (
                            <span className="px-2 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-600">
                              {t('jobs.sourcePrefix')}{job.sourceName || t('jobs.placementCell')}
                            </span>
                          )}
                        </div>
                        <h3
                          onClick={() => setSelectedJob(job)}
                          className="font-bold text-sm sm:text-base text-text-primary hover:text-brand-blue cursor-pointer mt-1"
                        >
                          {job.title}
                        </h3>
                        <div className="text-xs font-semibold text-slate-700 flex flex-wrap items-center gap-2 mt-0.5">
                          <span className="inline-flex items-center gap-1">
                            <Building aria-hidden="true" className="w-3.5 h-3.5 text-slate-400" />
                            {job.company}
                          </span>
                          <span className="text-slate-300">·</span>
                          <span className="inline-flex items-center gap-1 text-slate-600 font-normal">
                            <MapPin aria-hidden="true" className="w-3.5 h-3.5 text-slate-400" />
                            {job.location}
                          </span>
                        </div>
                      </div>

                      <div className="text-right shrink-0">
                        <span className="text-xs font-bold text-brand-teal bg-teal-50 px-2.5 py-1 rounded-lg border border-teal-200 block">
                          {job.stipendOrSalary}
                        </span>
                      </div>
                    </div>

                    {/* Qualifications, Experience & Target Departments */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs bg-slate-50 p-2.5 rounded-xl border border-slate-100">
                      <div>
                        <span className="font-semibold text-slate-700">{t('jobs.education')}</span>
                        <span className="text-slate-600">
                          {job.educationalQualifications || t('jobs.educationDefault')}
                        </span>
                      </div>
                      <div>
                        <span className="font-semibold text-slate-700">{t('jobs.experience')}</span>
                        <span className="text-slate-600">
                          {job.experienceRequirements || t('jobs.experienceDefault')}
                        </span>
                      </div>
                      <div className="sm:col-span-2">
                        <span className="font-semibold text-slate-700">{t('jobs.techDepts')}</span>
                        <span className="text-brand-blue font-medium">
                          {job.targetDepartments.join(', ')}
                        </span>
                      </div>
                    </div>

                    {/* Short Description / Requirements */}
                    <p className="text-xs text-slate-600 leading-relaxed line-clamp-2">
                      {job.description || job.requirements}
                    </p>

                    {/* Footer with Publication Date, Deadline & Honest External Apply Button */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs">
                      <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500">
                        <span>
                          {t('jobs.published')}<strong className="text-slate-700">{job.publishedAt || job.postedAt}</strong>
                        </span>
                        {job.deadline && (
                          <span className="inline-flex items-center gap-1">
                            <Clock aria-hidden="true" className="w-3.5 h-3.5 text-slate-400" />
                            <span>
                              {t('jobs.deadlineLabel')}
                              <strong className={job.status === 'Expired' ? 'text-rose-600' : 'text-amber-700'}>
                                {job.deadline}
                              </strong>
                            </span>
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => setSelectedJob(job)}
                          className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 flex items-center gap-1 cursor-pointer"
                        >
                          <Eye aria-hidden="true" className="w-3.5 h-3.5" />
                          <span>{t('jobs.fullDetails')}</span>
                        </button>

                        {job.applyUrl ? (
                          <a
                            href={job.applyUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-3 py-1 rounded-lg bg-brand-blue hover:bg-blue-700 text-white text-xs font-semibold flex items-center gap-1 shadow-xs cursor-pointer"
                            title={t('jobs.applyOriginalTitle')}
                          >
                            <span>{t('jobs.applyOriginal')}</span>
                            <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
                          </a>
                        ) : job.sourceUrl ? (
                          <a
                            href={job.sourceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-3 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold flex items-center gap-1 cursor-pointer"
                            title={t('jobs.viewSourceTitle')}
                          >
                            <span>{t('jobs.viewSource')}</span>
                            <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
                          </a>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })}

              {jobsHasMore && (
                <div className="pt-2 text-center">
                  <button
                    type="button"
                    disabled={isLoadingJobs}
                    onClick={() => fetchJobsList(jobsPage + 1, true)}
                    className="px-5 py-2 rounded-xl bg-surface hover:bg-slate-50 text-text-primary border border-slate-200 text-xs font-bold shadow-xs cursor-pointer"
                  >
                    {isLoadingJobs ? t('jobs.loadingMore') : t('jobs.loadMore')}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ==========================================================================
          TAB 2: ASSIGNMENTS (100% PRESERVED)
         ========================================================================== */}
      {mainTab === 'assignments' && (
        <div className="space-y-3">
          {filteredAssignments.length === 0 ? (
            <div className="bg-surface rounded-2xl border border-slate-200 p-8 text-center shadow-xs">
              <FileCheck aria-hidden="true" className="w-10 h-10 text-slate-300 mx-auto mb-2" />
              <h3 className="text-sm font-bold text-text-primary">{t('notes.noAssignments')}</h3>
              <p className="text-xs text-slate-500 mt-1">
                {isTeacher
                  ? t('notes.noAssignmentsTeacher')
                  : t('notes.noAssignmentsStudent')}
              </p>
            </div>
          ) : (
            filteredAssignments.map(asg => {
              const isSubmitted = asg.status === 'Submitted';
              const summary = asg.submissionSummary;

              return (
                <div
                  key={asg.id}
                  className="bg-surface rounded-2xl border border-slate-200/90 p-4 shadow-xs hover:border-slate-300 transition-all space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[10px] font-mono font-bold text-slate-600 bg-slate-100 px-2 py-0.5 rounded">
                          {asg.subjectCode}
                        </span>
                        <span className="text-[10px] font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded border border-blue-200/60">
                          {t('notes.semShort')} {asg.semester} · {asg.shift} · {t('notes.secShort')} {asg.section}
                        </span>
                        <h3 className="font-bold text-sm text-text-primary">{asg.title}</h3>
                      </div>
                      <div className="text-xs font-semibold text-brand-blue mt-0.5">
                        {asg.subjectName} · <span className="text-slate-500 font-normal">{t('notes.byWord')} {asg.assignedBy}</span>
                      </div>
                    </div>

                    {isTeacher ? (
                      <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-blue-50 text-blue-700 border border-blue-200 flex items-center gap-1 shrink-0">
                        <Users aria-hidden="true" className="w-3 h-3" />
                        <span>
                          {summary
                            ? `${summary.totalSubmitted} / ${summary.eligibleRosterCount ?? '?'} ${t('notes.submittedWord')}`
                            : t('notes.activeAssignment')}
                        </span>
                      </span>
                    ) : (
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold flex items-center gap-1 shrink-0 ${
                          isSubmitted
                            ? 'bg-green-50 text-green-700 border border-green-200'
                            : 'bg-amber-50 text-amber-700 border border-amber-200'
                        }`}
                      >
                        {isSubmitted ? <CheckCircle2 aria-hidden="true" className="w-3 h-3" /> : <Clock aria-hidden="true" className="w-3 h-3" />}
                        <span>{asg.status}</span>
                      </span>
                    )}
                  </div>

                  <p className="text-xs text-slate-600 leading-relaxed bg-slate-50 p-2.5 rounded-xl border border-slate-100 whitespace-pre-line">
                    {asg.description}
                  </p>

                  {(asg.marks || asg.submissionMethod || (asg.pageNumbers && asg.pageNumbers.length > 0)) && (
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      {asg.marks && (
                        <span className="px-2 py-0.5 rounded-md bg-blue-50 text-blue-800 border border-blue-200 font-semibold">
                          {t('notes.marksLabel')}{asg.marks}
                        </span>
                      )}
                      {asg.submissionMethod && (
                        <span className="px-2 py-0.5 rounded-md bg-teal-50 text-teal-800 border border-teal-200 font-medium">
                          {t('notes.submissionLabel')}{asg.submissionMethod}
                        </span>
                      )}
                      {asg.pageNumbers && asg.pageNumbers.length > 0 && (
                        <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 font-mono">
                          {t('notes.pdfPagesLabel')}{asg.pageNumbers.join(', ')}
                        </span>
                      )}
                      {asg.scanConfidence && (
                        <span className="px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 font-semibold">
                          {t('notes.scanConfidenceLabel')}{asg.scanConfidence}
                        </span>
                      )}
                    </div>
                  )}

                  {asg.questions && asg.questions.length > 0 && (
                    <div className="p-2.5 bg-blue-50/40 rounded-xl border border-blue-100/80 space-y-1">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-text-primary block">
                        {t('notes.extractedQuestions')} ({asg.questions.length})
                      </span>
                      <ol className="list-decimal list-inside text-xs text-slate-700 space-y-0.5">
                        {asg.questions.map((q, qIdx) => (
                          <li key={qIdx} className="leading-relaxed">
                            {q.replace(/^\d+[\.\)]\s*/, '')}
                          </li>
                        ))}
                      </ol>
                    </div>
                  )}

                  {asg.attachmentName && (
                    <div className="flex items-center justify-between p-2 bg-blue-50/60 rounded-xl border border-blue-100 text-xs text-brand-blue">
                      <div className="flex items-center gap-1.5 truncate">
                        <FileText aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate font-medium">{asg.attachmentName}</span>
                      </div>
                      <button
                        onClick={() => handleDownloadFile(asg.attachmentName!, asg.attachmentUrl)}
                        className="px-2 py-1 text-[11px] font-bold bg-surface text-brand-blue rounded hover:bg-blue-100 border border-blue-200 flex items-center gap-1 cursor-pointer"
                      >
                        <Download aria-hidden="true" className="w-3 h-3" />
                        <span>{t('notes.download')}</span>
                      </button>
                    </div>
                  )}

                  {isTeacher && (
                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200/90 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="grid grid-cols-3 gap-2 flex-1 text-center sm:text-left">
                        <div className="px-2.5 py-1.5 rounded-lg bg-surface border border-slate-200/80">
                          <span className="text-[10px] font-bold uppercase tracking-wider text-green-700 block">
                            {t('notes.totalSubmitted')}
                          </span>
                          <span className="text-sm font-bold text-green-700 font-mono">
                            {summary ? summary.totalSubmitted : 0}
                          </span>
                        </div>

                        <div className="px-2.5 py-1.5 rounded-lg bg-surface border border-slate-200/80">
                          <span className="text-[10px] font-bold uppercase tracking-wider text-amber-700 block">
                            {t('notes.notSubmitted')}
                          </span>
                          <span className="text-sm font-bold text-amber-700 font-mono">
                            {summary && summary.totalNotSubmitted !== null
                              ? summary.totalNotSubmitted
                              : '—'}
                          </span>
                        </div>

                        <div className="px-2.5 py-1.5 rounded-lg bg-surface border border-slate-200/80">
                          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block">
                            {t('notes.classRoster')}
                          </span>
                          <span className="text-sm font-bold text-text-primary font-mono">
                            {summary && summary.eligibleRosterCount !== null
                              ? summary.eligibleRosterCount
                              : '—'}
                          </span>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => handleOpenTeacherSubmissions(asg)}
                        className="px-3.5 py-2 rounded-xl bg-text-primary hover:bg-blue-950 text-white text-xs font-bold flex items-center justify-center gap-1.5 shadow-xs transition-colors cursor-pointer shrink-0"
                      >
                        <Eye aria-hidden="true" className="w-3.5 h-3.5 text-teal-300" />
                        <span>{t('notes.viewSubmissions')}</span>
                      </button>
                    </div>
                  )}

                  <div className="flex items-center justify-between pt-1 border-t border-slate-100 text-xs">
                    <div className="flex items-center gap-1.5 text-slate-500">
                      <Calendar aria-hidden="true" className="w-3.5 h-3.5 text-slate-400" />
                      <span>
                        {t('notes.dueLabel')}<span className="font-semibold text-slate-700">{asg.dueDate}</span>
                      </span>
                    </div>

                    {!isTeacher && accountType !== 'system_admin' && (
                      !isSubmitted ? (
                        <button
                          onClick={() => {
                            setSubmittingAssignment(asg);
                            setSubmissionText('');
                            setStudentSubmissionFile(null);
                          }}
                          className="px-3 py-1.5 rounded-lg bg-brand-blue hover:bg-blue-700 text-white text-xs font-semibold flex items-center gap-1 cursor-pointer shadow-xs"
                        >
                          <Upload aria-hidden="true" className="w-3 h-3" />
                          <span>{t('notes.submitWork')}</span>
                        </button>
                      ) : (
                        <div className="flex items-center gap-2">
                          <span className="text-green-700 font-semibold text-xs flex items-center gap-1">
                            <CheckCircle2 aria-hidden="true" className="w-3.5 h-3.5" />
                            <span>{t('notes.submittedAtPrefix')}{asg.submittedAt ? `(${asg.submittedAt})` : ''}</span>
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setSubmittingAssignment(asg);
                              setSubmissionText(asg.submissionNote || '');
                              setStudentSubmissionFile(null);
                            }}
                            className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-semibold cursor-pointer"
                          >
                            {t('notes.update')}
                          </button>
                        </div>
                      )
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* ==========================================================================
          TAB 3: LECTURE NOTES & LAB SHEETS (100% PRESERVED)
         ========================================================================== */}
      {mainTab === 'notes' && (
        <div className="space-y-3">
          {/* Search bar across Note Title, Subject, Chapter, and Extracted Document Text */}
          <div className="bg-surface rounded-2xl border border-slate-200/90 p-3 shadow-xs flex flex-col sm:flex-row sm:items-center gap-2">
            <div className="relative flex-1">
              <Search aria-hidden="true" className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={noteSearchQuery}
                onChange={e => setNoteSearchQuery(e.target.value)}
                placeholder={t('notes.searchNotesPh')}
                className="w-full pl-9 pr-3 py-2 text-xs rounded-xl bg-slate-50 border border-slate-200 text-text-primary focus:outline-none focus:border-brand-teal"
              />
            </div>
            {noteSearchQuery && (
              <button
                type="button"
                onClick={() => setNoteSearchQuery('')}
                className="px-2.5 py-1.5 text-xs font-semibold text-slate-600 hover:text-slate-900 bg-slate-100 rounded-lg cursor-pointer"
              >
                {t('notes.clear')}
              </button>
            )}
          </div>

          {filteredNotes.length === 0 ? (
            <div className="bg-surface rounded-2xl border border-slate-200 p-8 text-center shadow-xs">
              <BookOpen aria-hidden="true" className="w-10 h-10 text-slate-300 mx-auto mb-2" />
              <h3 className="text-sm font-bold text-text-primary">
                {noteSearchQuery ? t('notes.noMatchingNotes') : t('notes.noNotesYet')}
              </h3>
              <p className="text-xs text-slate-500 mt-1">
                {noteSearchQuery
                  ? t('notes.trySearch')
                  : isTeacher
                    ? t('notes.uploadNoteTeacherHint')
                    : t('notes.uploadNoteStudentHint')}
              </p>
            </div>
          ) : (
            filteredNotes.map(note => (
              <div
                key={note.id}
                className="bg-surface rounded-2xl border border-slate-200/90 p-4 shadow-xs hover:border-slate-300 transition-all space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[10px] font-mono font-bold text-teal-700 bg-teal-50 px-2 py-0.5 rounded border border-teal-200">
                        {note.subjectCode}
                      </span>
                      <span className="text-[10px] font-bold text-slate-500 bg-slate-100 px-2 py-0.5 rounded">
                        {note.chapter}
                      </span>
                      {note.semester && (
                        <span className="text-[10px] font-semibold text-blue-700 bg-blue-50 px-2 py-0.5 rounded">
                          Sem {note.semester}
                          {note.section ? ` · Sec ${note.section}` : ''}
                        </span>
                      )}
                      {note.pageCount && note.pageCount > 0 && (
                        <span className="text-[10px] font-mono font-semibold text-slate-600 bg-slate-100 px-2 py-0.5 rounded">
                          {note.pageCount} {note.pageCount === 1 ? t('notes.pageSingular') : t('notes.pagesPlural')}
                        </span>
                      )}
                    </div>
                    <h3 className="font-bold text-sm text-text-primary mt-1">{note.title}</h3>
                    <div className="text-xs font-semibold text-brand-teal mt-0.5">{note.subjectName}</div>
                  </div>

                  <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-700 border border-slate-200">
                    {note.fileType} · {note.fileSize}
                  </span>
                </div>

                <p className="text-xs text-slate-600 leading-relaxed bg-slate-50 p-2.5 rounded-xl border border-slate-100">
                  {note.summary}
                </p>

                {note.headings && note.headings.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[10px] font-bold text-slate-500 uppercase">{t('notes.topicsLabel')}</span>
                    {note.headings.slice(0, 5).map((h, idx) => (
                      <span
                        key={idx}
                        className="text-[10px] px-2 py-0.5 rounded-md bg-teal-50/80 text-teal-800 border border-teal-200/60 font-medium"
                      >
                        {h}
                      </span>
                    ))}
                  </div>
                )}

                {note.extractedText && (
                  <div className="rounded-xl border border-slate-200/80 bg-slate-50/60 p-2.5 text-xs space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-brand-teal flex items-center gap-1">
                        <Sparkles aria-hidden="true" className="w-3 h-3" />
                        <span>{t('notes.extractedTextLabel')}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setExpandedNoteId(expandedNoteId === note.id ? null : note.id)}
                        className="text-[11px] font-semibold text-brand-blue hover:underline cursor-pointer"
                      >
                        {expandedNoteId === note.id ? t('notes.collapseText') : t('notes.expandText')}
                      </button>
                    </div>
                    <p
                      className={`text-xs text-slate-700 whitespace-pre-line font-mono leading-relaxed ${
                        expandedNoteId === note.id ? 'max-h-72 overflow-y-auto' : 'line-clamp-3'
                      }`}
                    >
                      {note.extractedText}
                    </p>
                  </div>
                )}

                <div className="flex items-start justify-between gap-2 pt-1 border-t border-slate-100 text-xs">
                  <div className="space-y-0.5 min-w-0">
                    <span className="text-slate-500 text-[11px] block">
                      {t('notes.byWord')} <span className="font-medium text-slate-700">{note.uploadedBy}</span>
                      {note.uploadedByRole && (
                        <span className="ml-1 px-1.5 py-px rounded text-[10px] font-bold bg-blue-50 text-brand-blue border border-blue-200">
                          {note.uploadedByRole === 'teacher'
                            ? t('notes.roleTeacher')
                            : note.uploadedByRole === 'class_captain'
                              ? t('notes.roleCaptain')
                              : t('notes.roleAdmin')}
                        </span>
                      )}
                      {' '}· {note.uploadedDate}
                    </span>
                    {(note.sourceUrl || note.sourceName) && (
                      <span className="text-slate-500 text-[11px] block">
                        {t('notes.sourceLabel')}
                        {note.sourceUrl ? (
                          <a
                            href={note.sourceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-medium text-brand-blue hover:underline break-all"
                          >
                            {note.sourceName || note.sourceUrl}
                          </a>
                        ) : (
                          <span className="font-medium text-slate-700">{note.sourceName}</span>
                        )}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => setSelectedNote(note)}
                      className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 flex items-center gap-1 cursor-pointer"
                    >
                      <Eye aria-hidden="true" className="w-3 h-3" />
                      <span>{t('notes.preview')}</span>
                    </button>
                    <button
                      onClick={() =>
                        handleDownloadFile(
                          note.mediaName || `${note.title}.${note.fileType.toLowerCase()}`,
                          note.mediaUrl
                        )
                      }
                      className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-teal-50 hover:bg-teal-100 text-brand-teal border border-teal-200 flex items-center gap-1 cursor-pointer"
                    >
                      <Download aria-hidden="true" className="w-3 h-3" />
                      <span>{t('notes.save')}</span>
                    </button>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* ==========================================================================
          MODALS FOR BTEB NOTICES, CAMPUS NOTICES & JOB DETAILS
         ========================================================================== */}

      {/* 1. OFFICIAL BTEB NOTICE DETAILS MODAL */}
      {selectedBtebNotice && (
        <Modal
          onClose={() => setSelectedBtebNotice(null)}
          labelledBy="notes-bteb-notice-title"
          panelClassName="bg-surface rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-slate-200 animate-in fade-in zoom-in-95 duration-150 space-y-3.5"
          overlayClassName="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
          showCloseButton={false}
        >
            <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <div className="flex flex-wrap items-center gap-1.5 mb-1">
                  <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-blue-50 text-brand-blue border border-blue-200">
                    {selectedBtebNotice.sourceLabel}
                  </span>
                  <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 text-slate-700">
                    {selectedBtebNotice.category}
                  </span>
                </div>
                <h3 id="notes-bteb-notice-title" className="font-bold text-sm sm:text-base text-text-primary leading-snug">
                  {selectedBtebNotice.title}
                </h3>
              </div>
              <button
                onClick={() => setSelectedBtebNotice(null)}
                className="text-slate-400 hover:text-slate-600 p-1 font-bold cursor-pointer"
               aria-label="Close">
                ✕
              </button>
            </div>

            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 text-xs space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-slate-500">{t('notes.publicationDateLabel')}</span>
                <span className="font-bold text-text-primary">
                  {selectedBtebNotice.publishedDateBn} ({selectedBtebNotice.publishedDateDisplay})
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">{t('notes.serialLabel')}</span>
                <span className="font-mono font-bold text-slate-700">{selectedBtebNotice.serialBn}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">{t('notes.categoryLabel')}</span>
                <span className="font-semibold text-brand-blue">{selectedBtebNotice.category}</span>
              </div>
              <div className="pt-1 border-t border-slate-200/80 text-[11px] text-slate-500">
                {t('notes.originalSourceUrl')}
                <a
                  href={selectedBtebNotice.noticeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-brand-blue underline break-all"
                >
                  {selectedBtebNotice.noticeUrl}
                </a>
              </div>
            </div>

            <div className="flex flex-wrap justify-end gap-2 pt-2">
              <button
                onClick={() => setSelectedBtebNotice(null)}
                className="px-3 py-1.5 text-xs font-semibold rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 cursor-pointer"
              >
                {t('notes.close')}
              </button>
              {selectedBtebNotice.pdfUrl && (
                <a
                  href={selectedBtebNotice.pdfUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-3.5 py-1.5 text-xs font-semibold rounded-xl bg-brand-teal text-white hover:bg-teal-700 flex items-center gap-1.5 shadow-xs"
                >
                  <Download aria-hidden="true" className="w-3.5 h-3.5" />
                  <span>{t('notes.openOfficialPdf')}</span>
                </a>
              )}
              <a
                href={selectedBtebNotice.noticeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="px-3.5 py-1.5 text-xs font-semibold rounded-xl bg-brand-blue text-white hover:bg-blue-700 flex items-center gap-1.5 shadow-xs"
              >
                <span>{t('notes.openOnBteb')}</span>
                <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
              </a>
            </div>
        </Modal>
      )}

      {/* 2. CAMPUS NOTICE DETAILS MODAL */}
      {selectedCampusNotice && (
        <Modal
          onClose={() => setSelectedCampusNotice(null)}
          labelledBy="notes-campus-notice-title"
          panelClassName="bg-surface rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-slate-200 space-y-3.5"
          overlayClassName="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
          showCloseButton={false}
        >
            <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-brand-teal border border-teal-200">
                  {selectedCampusNotice.publisherRole === 'class_captain'
                    ? t('notes.campusNoticeCr')
                    : t('notes.campusNoticeFaculty')}
                </span>
                {selectedCampusNotice.isPinned && (
                  <span className="ml-1 px-2 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-700 border border-amber-200">
                    {t('notes.pinned')}
                  </span>
                )}
                <h3 id="notes-campus-notice-title" className="font-bold text-base text-text-primary mt-1">{selectedCampusNotice.title}</h3>
              </div>
              <button
                onClick={() => setSelectedCampusNotice(null)}
                className="text-slate-400 hover:text-slate-600 p-1 font-bold cursor-pointer"
               aria-label="Close">
                ✕
              </button>
            </div>

            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 text-xs text-slate-700 leading-relaxed whitespace-pre-line">
              {selectedCampusNotice.description}
            </div>

            <div className="p-3 bg-slate-50/70 rounded-xl border border-slate-200 text-xs space-y-1.5">
              <div>
                <span className="text-slate-500">{t('notes.publishedByLabel')}</span>
                <strong className="text-text-primary">{selectedCampusNotice.publisherName}</strong> (
                {selectedCampusNotice.publisherDesignation || selectedCampusNotice.publisherRole})
              </div>
              <div>
                <span className="text-slate-500">{t('notes.institutionLabel')}</span>
                <span className="font-medium text-slate-700">{selectedCampusNotice.college}</span>
              </div>
              <div>
                <span className="text-slate-500">{t('notes.targetScopeLabel')}</span>
                <span className="font-semibold text-brand-blue">
                  {selectedCampusNotice.department}
                  {selectedCampusNotice.semester ? ` · ${t('notes.semesterWord')} ${selectedCampusNotice.semester}` : ''}
                  {selectedCampusNotice.shift ? ` · ${selectedCampusNotice.shift} ${t('notes.shiftWord')}` : ''}
                  {selectedCampusNotice.section ? ` · ${t('notes.secShort')} ${selectedCampusNotice.section}` : ''}
                </span>
              </div>
              <div>
                <span className="text-slate-500">{t('notes.publishedAtLabel')}</span>
                <span>{formatDateTimeReadable(selectedCampusNotice.publishedAt)}</span>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setSelectedCampusNotice(null)}
                className="px-3.5 py-1.5 text-xs font-semibold rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 cursor-pointer"
              >
                {t('notes.close')}
              </button>
              {selectedCampusNotice.attachmentName && (
                <button
                  type="button"
                  onClick={() =>
                    handleDownloadFile(
                      selectedCampusNotice.attachmentName || 'notice-attachment',
                      selectedCampusNotice.attachmentUrl || `/api/notices/campus/${selectedCampusNotice.id}/attachment`
                    )
                  }
                  className="px-3.5 py-1.5 text-xs font-semibold rounded-xl bg-brand-teal text-white hover:bg-teal-700 flex items-center gap-1.5 cursor-pointer"
                >
                  <Download aria-hidden="true" className="w-3.5 h-3.5" />
                  <span>{t('notes.openAttachment')} ({selectedCampusNotice.attachmentName})</span>
                </button>
              )}
            </div>
        </Modal>
      )}

      {/* 3. PUBLISH / EDIT TEACHER OR CR CAMPUS NOTICE MODAL */}
      {showPublishNoticeModal && (
        <Modal
          onClose={() => setShowPublishNoticeModal(false)}
          labelledBy="notes-publish-notice-title"
          panelClassName="bg-surface rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-slate-200 my-8 space-y-3 max-h-[90vh] overflow-y-auto"
          overlayClassName="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
          showCloseButton={false}
        >
            <div className="flex items-center justify-between border-b border-slate-100 pb-2.5">
              <div>
                <h3 id="notes-publish-notice-title" className="font-bold text-sm sm:text-base text-text-primary">
                  {editingCampusNotice ? t('notes.editCampusNotice') : t('notes.publishTeacherNotice')}
                </h3>
                <p className="text-[11px] text-slate-500">
                  {isVerifiedCaptain
                    ? `${t('notes.authorizedScopePrefix')}${userProfile.department} · ${t('notes.semShort')} ${userProfile.semester} · ${userProfile.shift} · ${t('notes.secShort')} ${userProfile.section}`
                    : `${t('notes.authorizedFacultyScopePrefix')}${userProfile.college}`}
                </p>
              </div>
              <button
                onClick={() => setShowPublishNoticeModal(false)}
                className="text-slate-400 hover:text-slate-600 p-1 font-bold cursor-pointer"
               aria-label="Close">
                ✕
              </button>
            </div>

            <form onSubmit={handlePublishOrUpdateCampusNotice} className="space-y-3 text-xs">
              {(isVerifiedTeacher || isAdmin) && (
                <div className="p-3 rounded-xl bg-blue-50/50 border border-blue-200/70 space-y-2.5">
                  <label className="block font-bold text-text-primary">{t('notes.targetNoticeScope')}</label>
                  <div className="grid grid-cols-3 gap-2">
                    {[
                      { id: 'college', label: t('notes.scopeWholeCollege') },
                      { id: 'department', label: t('notes.scopeDepartment') },
                      { id: 'cohort', label: t('notes.scopeSpecificSection') }
                    ].map(sc => (
                      <button
                        key={sc.id}
                        type="button"
                        onClick={() => setNoticeForm(prev => ({ ...prev, targetScope: sc.id as CampusNoticeScope }))}
                        className={`py-1.5 px-2 rounded-lg font-semibold border text-center cursor-pointer ${
                          noticeForm.targetScope === sc.id
                            ? 'bg-brand-blue text-white border-brand-blue'
                            : 'bg-surface text-slate-700 border-slate-200'
                        }`}
                      >
                        {sc.label}
                      </button>
                    ))}
                  </div>

                  {noticeForm.targetScope !== 'college' && (
                    <div className="grid grid-cols-3 gap-2 pt-1">
                      <div>
                        <label className="block font-semibold text-slate-600 mb-1">{t('notes.semesterWord')}</label>
                        <select
                          value={noticeForm.semester}
                          onChange={e =>
                            setNoticeForm(prev => ({ ...prev, semester: Number(e.target.value) as SemesterNumber }))
                          }
                          className="w-full px-2 py-1.5 bg-surface border border-slate-200 rounded-lg font-bold text-text-primary"
                        >
                          {[1, 2, 3, 4, 5, 6, 7, 8].map(s => (
                            <option key={s} value={s}>
                              {t('notes.semesterWord')} {s}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="block font-semibold text-slate-600 mb-1">{t('notes.shiftWord')}</label>
                        <select
                          value={noticeForm.shift}
                          onChange={e => setNoticeForm(prev => ({ ...prev, shift: e.target.value as any }))}
                          className="w-full px-2 py-1.5 bg-surface border border-slate-200 rounded-lg font-bold text-text-primary"
                        >
                          <option value="Both">{t('notes.shiftBoth')}</option>
                          <option value="Morning">{t('notes.shiftMorning')}</option>
                          <option value="Day">{t('notes.shiftDay')}</option>
                        </select>
                      </div>
                      <div>
                        <label className="block font-semibold text-slate-600 mb-1">{t('notes.sectionWord')}</label>
                        <select
                          value={noticeForm.section}
                          onChange={e => setNoticeForm(prev => ({ ...prev, section: e.target.value as any }))}
                          className="w-full px-2 py-1.5 bg-surface border border-slate-200 rounded-lg font-bold text-text-primary"
                        >
                          <option value="All">{t('notes.allSections')}</option>
                          <option value="A1">{t('notes.sectionWord')} A1</option>
                          <option value="A2">{t('notes.sectionWord')} A2</option>
                          <option value="B1">{t('notes.sectionWord')} B1</option>
                          <option value="B2">{t('notes.sectionWord')} B2</option>
                        </select>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div>
                <label className="block font-semibold text-text-primary mb-1">{t('notes.noticeTitleLabel')}</label>
                <input
                  type="text"
                  required
                  placeholder={t('notes.noticeTitlePh')}
                  value={noticeForm.title}
                  onChange={e => setNoticeForm(prev => ({ ...prev, title: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>

              <div>
                <label className="block font-semibold text-text-primary mb-1">{t('notes.noticeDescLabel')}</label>
                <textarea
                  rows={3}
                  required
                  placeholder={t('notes.instructionsPh')}
                  value={noticeForm.description}
                  onChange={e => setNoticeForm(prev => ({ ...prev, description: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block font-semibold text-text-primary mb-1">{t('notes.priorityLabel')}</label>
                  <select
                    value={noticeForm.priority}
                    onChange={e =>
                      setNoticeForm(prev => ({ ...prev, priority: e.target.value as 'Important' | 'Normal' }))
                    }
                    className="w-full px-2.5 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  >
                    <option value="Important">{t('notes.priorityUrgent')}</option>
                    <option value="Normal">{t('notes.priorityNormal')}</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-text-primary mb-1">{t('notes.expiryLabel')}</label>
                  <input
                    type="date"
                    value={noticeForm.expiryDate}
                    onChange={e => setNoticeForm(prev => ({ ...prev, expiryDate: e.target.value }))}
                    className="w-full px-2.5 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block font-semibold text-text-primary">
                  {t('notes.attachmentLabelNotice')}
                </label>
                <input
                  type="file"
                  accept="image/*,video/*,.pdf,.doc,.docx,.pptx,.xlsx,.zip,.txt"
                  onChange={e => handleFileUpload(e, 10, false, 'notice')}
                  className="w-full text-xs text-slate-500 file:mr-2 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-teal-50 file:text-brand-teal"
                />
                {fileError && <p className="text-red-600 text-[11px]">{fileError}</p>}
                {isScanningDoc && (
                  <div className="p-2 rounded-lg bg-blue-50 border border-blue-200 text-[11px] text-blue-800 flex items-center gap-1.5">
                    <RefreshCw aria-hidden="true" className="w-3.5 h-3.5 animate-spin text-blue-600 shrink-0" />
                    <span>{scanStageText || t('notes.scanningNotice')}</span>
                  </div>
                )}
                {attachedFile && (
                  <div className="flex items-center justify-between p-2 rounded-lg bg-teal-50/70 border border-teal-200 text-[11px]">
                    <span className="text-teal-800 font-semibold truncate">
                      {t('notes.attachedPrefix')}{attachedFile.name} ({attachedFile.size})
                    </span>
                    <button
                      type="button"
                      disabled={isScanningDoc}
                      onClick={() => runDocumentScanForAttachedFile('notice', attachedFile)}
                      className="px-2 py-0.5 rounded bg-surface text-brand-teal border border-teal-200 font-bold cursor-pointer"
                    >
                      {t('notes.reScan')}
                    </button>
                  </div>
                )}
                {scanErrorMsg && (
                  <p className="text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-2 text-[11px]">
                    {scanErrorMsg}
                  </p>
                )}
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowPublishNoticeModal(false)}
                  className="flex-1 py-2 rounded-xl border border-slate-200 text-slate-600 font-semibold cursor-pointer"
                >
                  {t('notes.cancel')}
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2 rounded-xl bg-brand-teal hover:bg-teal-700 text-white font-semibold shadow-xs cursor-pointer"
                >
                  {editingCampusNotice ? t('notes.saveChanges') : t('notes.publishNoticeBtn')}
                </button>
              </div>
            </form>
        </Modal>
      )}

      {/* 4. REPORT CAMPUS NOTICE MODAL */}
      {reportingCampusNotice && (
        <Modal
          onClose={() => setReportingCampusNotice(null)}
          labelledBy="notes-report-notice-title"
          panelClassName="bg-surface rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200 space-y-3"
          overlayClassName="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
          showCloseButton={false}
        >
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <h3 id="notes-report-notice-title" className="font-bold text-sm text-text-primary">{t('notes.reportNoticeForReview')}</h3>
              <button onClick={() => setReportingCampusNotice(null)} className="text-slate-400 p-1" aria-label="Close">
                ✕
              </button>
            </div>
            <p className="text-xs text-slate-600">
              {t('notes.reportingLabel')}<strong className="text-text-primary">{reportingCampusNotice.title}</strong>
            </p>
            <form onSubmit={handleReportCampusNotice} className="space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-text-primary mb-1">{t('notes.reasonForReport')}</label>
                <textarea
                  rows={3}
                  required
                  placeholder={t('notes.reasonPh')}
                  value={reportReason}
                  onChange={e => setReportReason(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setReportingCampusNotice(null)}
                  className="flex-1 py-2 rounded-xl border border-slate-200 text-slate-600 font-semibold"
                >
                  {t('notes.cancel')}
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-semibold"
                >
                  {t('notes.submitReport')}
                </button>
              </div>
            </form>
        </Modal>
      )}

      {/* 5. JOB DETAILS & HONEST EXTERNAL APPLICATION MODAL */}
      {selectedJob && (
        <Modal
          onClose={() => setSelectedJob(null)}
          labelledBy="notes-job-title"
          panelClassName="bg-surface rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-slate-200 animate-in fade-in zoom-in-95 duration-150 space-y-3.5 my-8 max-h-[90vh] overflow-y-auto"
          overlayClassName="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
          showCloseButton={false}
        >
            <div className="flex items-start justify-between border-b border-slate-100 pb-3">
              <div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[10px] font-bold text-brand-blue bg-blue-50 px-2 py-0.5 rounded border border-blue-200">
                    {selectedJob.type}
                  </span>
                  {selectedJob.status && (
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded border ${
                        selectedJob.status === 'Expired'
                          ? 'bg-rose-50 text-rose-700 border-rose-200'
                          : selectedJob.status === 'Closing Soon'
                            ? 'bg-amber-50 text-amber-700 border-amber-200'
                            : 'bg-green-50 text-green-700 border-green-200'
                      }`}
                    >
                      {selectedJob.status}
                    </span>
                  )}
                </div>
                <h3 id="notes-job-title" className="font-bold text-base text-text-primary mt-1">{selectedJob.title}</h3>
                <p className="text-xs font-semibold text-slate-600">
                  {selectedJob.company} · {selectedJob.location}
                </p>
              </div>
              <button
                onClick={() => setSelectedJob(null)}
                className="text-slate-400 hover:text-slate-600 p-1 font-bold cursor-pointer"
               aria-label="Close">
                ✕
              </button>
            </div>

            <div className="space-y-2.5 text-xs text-slate-700">
              <div className="grid grid-cols-2 gap-2 p-3 bg-slate-50 rounded-xl border border-slate-200">
                <div>
                  <span className="text-slate-500 block text-[11px]">{t('jobs.salary')}</span>
                  <span className="text-brand-teal font-bold">{selectedJob.stipendOrSalary}</span>
                </div>
                <div>
                  <span className="text-slate-500 block text-[11px]">{t('jobs.applicationDeadline')}</span>
                  <span className="text-rose-600 font-bold">{selectedJob.deadline || t('jobs.referCircular')}</span>
                </div>
                <div>
                  <span className="text-slate-500 block text-[11px]">{t('jobs.eduQual')}</span>
                  <span className="font-semibold text-text-primary">
                    {selectedJob.educationalQualifications || t('jobs.educationDefault')}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 block text-[11px]">{t('jobs.expRequired')}</span>
                  <span className="font-semibold text-text-primary">
                    {selectedJob.experienceRequirements || t('jobs.experienceDefault')}
                  </span>
                </div>
              </div>

              <div>
                <span className="font-bold text-text-primary block mb-1">{t('jobs.relevantTech')}</span>
                <div className="flex flex-wrap gap-1.5">
                  {selectedJob.targetDepartments.map(dept => (
                    <span
                      key={dept}
                      className="px-2 py-0.5 rounded-md bg-blue-50 text-brand-blue text-[11px] font-semibold border border-blue-100"
                    >
                      {dept}
                    </span>
                  ))}
                </div>
              </div>

              {selectedJob.description && (
                <div>
                  <span className="font-bold text-text-primary block mb-1">{t('jobs.jobDesc')}</span>
                  <p className="leading-relaxed bg-slate-50 p-3 rounded-xl border border-slate-200">
                    {selectedJob.description}
                  </p>
                </div>
              )}

              <div>
                <span className="font-bold text-text-primary block mb-1">{t('jobs.techReq')}</span>
                <p className="leading-relaxed bg-slate-50 p-3 rounded-xl border border-slate-200">
                  {selectedJob.requirements}
                </p>
              </div>

              {/* Honest Application Disclosure */}
              <div className="p-3 rounded-xl bg-blue-50/70 border border-blue-200 text-[11px] text-slate-700 space-y-1">
                <div className="font-bold text-text-primary flex items-center gap-1.5">
                  <ExternalLink aria-hidden="true" className="w-3.5 h-3.5 text-brand-blue" />
                  <span>{t('jobs.externalProcess')}</span>
                </div>
                <p>
                  {t('jobs.disclosure1')}
                  <strong>"{t('jobs.applyNow')}"</strong>{t('jobs.disclosure2a')}
                  <span className="font-mono text-[10px] text-brand-blue">
                    {selectedJob.applyUrl || selectedJob.sourceUrl || t('jobs.noLinkGiven')}
                  </span>
                  {t('jobs.disclosure2b')}
                </p>
              </div>

              <div className="text-[11px] text-slate-500 flex items-center justify-between pt-1">
                <span>
                  {t('jobs.sourcePrefix')}
                  {selectedJob.sourceUrl ? (
                    <a
                      href={selectedJob.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-medium text-brand-blue hover:underline"
                    >
                      {selectedJob.sourceName || t('jobs.placementCell')}
                    </a>
                  ) : (
                    selectedJob.sourceName || t('jobs.placementCell')
                  )}
                </span>
                <span>{t('jobs.published')}{selectedJob.publishedAt || selectedJob.postedAt}</span>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                onClick={() => setSelectedJob(null)}
                className="px-3.5 py-2 text-xs font-semibold rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 cursor-pointer"
              >
                {t('notes.close')}
              </button>
              {selectedJob.mediaUrl && (
                <button
                  type="button"
                  onClick={() =>
                    handleDownloadFile(selectedJob.mediaName || 'job-circular', selectedJob.mediaUrl)
                  }
                  className="px-3.5 py-2 text-xs font-semibold rounded-xl bg-teal-50 text-brand-teal hover:bg-teal-100 border border-teal-200 flex items-center gap-1.5 cursor-pointer"
                >
                  <Download aria-hidden="true" className="w-3.5 h-3.5" />
                  <span>{t('jobs.downloadCircular')}{selectedJob.mediaName ? ` (${selectedJob.mediaName})` : ''}</span>
                </button>
              )}
              {selectedJob.applyUrl ? (
                <a
                  href={selectedJob.applyUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2 text-xs font-semibold rounded-xl bg-brand-blue text-white hover:bg-blue-700 flex items-center gap-1.5 shadow-xs"
                >
                  <span>{t('jobs.applyNow')}</span>
                  <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
                </a>
              ) : selectedJob.sourceUrl ? (
                <a
                  href={selectedJob.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2 text-xs font-semibold rounded-xl bg-slate-100 text-slate-700 hover:bg-slate-200 flex items-center gap-1.5 shadow-xs"
                >
                  <span>{t('jobs.viewSource')}</span>
                  <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
                </a>
              ) : null}
            </div>
        </Modal>
      )}

      {/* 6. ADMIN / PLACEMENT CELL BATCH JOB IMPORT MODAL */}
      {showBatchImportJobsModal && (
        <Modal
          onClose={() => setShowBatchImportJobsModal(false)}
          labelledBy="notes-batch-import-jobs-title"
          panelClassName="bg-surface rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-slate-200 space-y-3"
          overlayClassName="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
          showCloseButton={false}
        >
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <div>
                <h3 id="notes-batch-import-jobs-title" className="font-bold text-sm text-text-primary">
                  {t('jobs.batchTitle')}
                </h3>
                <p className="text-[11px] text-slate-500">
                  {t('jobs.batchDesc1')}
                  {t('jobs.batchDesc2a')}<span className="font-mono">applyUrl</span>{t('jobs.batchDesc2b')}
                </p>
              </div>
              <button onClick={() => setShowBatchImportJobsModal(false)} className="text-slate-400 p-1" aria-label="Close">
                ✕
              </button>
            </div>

            <form onSubmit={handleBatchImportJobs} className="space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-text-primary mb-1">
                  {t('jobs.batchLabel')}
                </label>
                <textarea
                  rows={6}
                  required
                  placeholder={`[\n  {\n    "title": "Sub-Assistant Engineer (Electrical)",\n    "company": "Walton Hi-Tech PLC",\n    "location": "Gazipur",\n    "type": "Full-Time",\n    "deadline": "2026-12-15",\n    "stipendOrSalary": "BDT 22,000",\n    "requirements": "Diploma in Electrical Technology",\n    "applyUrl": "https://waltonbd.com/career"\n  }\n]`}
                  value={batchJobsJsonText}
                  onChange={e => setBatchJobsJsonText(e.target.value)}
                  className="w-full px-3 py-2 font-mono text-[11px] bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setShowBatchImportJobsModal(false)}
                  className="flex-1 py-2 rounded-xl border border-slate-200 text-slate-600 font-semibold"
                >
                  {t('notes.cancel')}
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2 rounded-xl bg-text-primary text-white font-semibold"
                >
                  {t('jobs.importBtn')}
                </button>
              </div>
            </form>
        </Modal>
      )}

      {/* PREVIEW NOTE MODAL */}
      {selectedNote && (
        <Modal
          onClose={() => setSelectedNote(null)}
          labelledBy="notes-note-title"
          panelClassName="bg-surface rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-slate-200 animate-in fade-in zoom-in-95 duration-150 space-y-3"
          overlayClassName="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
          showCloseButton={false}
        >
            <div className="flex items-center justify-between border-b border-slate-100 pb-2.5">
              <div>
                <h3 id="notes-note-title" className="font-bold text-sm text-text-primary">{selectedNote.title}</h3>
                <p className="text-xs text-brand-teal">
                  {selectedNote.subjectName} · {selectedNote.chapter}
                </p>
              </div>
              <button
                onClick={() => setSelectedNote(null)}
                className="text-slate-400 hover:text-slate-600 p-1 font-bold"
               aria-label="Close">
                ✕
              </button>
            </div>

            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 text-xs text-slate-700 space-y-2">
              <p>
                <span className="font-semibold">{t('notes.summaryLabel')}</span> {selectedNote.summary}
              </p>
              {selectedNote.headings && selectedNote.headings.length > 0 && (
                <div>
                  <span className="font-semibold block mb-1">{t('notes.extractedHeadings')}</span>
                  <div className="flex flex-wrap gap-1">
                    {selectedNote.headings.map((h, i) => (
                      <span
                        key={i}
                        className="px-2 py-0.5 rounded bg-teal-50 text-teal-800 border border-teal-200 text-[10px] font-medium"
                      >
                        {h}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {selectedNote.extractedText && (
                <div className="pt-2 border-t border-slate-200/80">
                  <span className="font-semibold block mb-1 text-brand-teal">
                    {t('notes.extractedContent')}{selectedNote.pageCount ? `(${selectedNote.pageCount} ${t('notes.pagesLowerPlural')})` : ''}:
                  </span>
                  <div className="max-h-48 overflow-y-auto p-2.5 rounded-lg bg-surface border border-slate-200 font-mono text-[11px] whitespace-pre-line text-slate-700">
                    {selectedNote.extractedText}
                  </div>
                </div>
              )}
              <div className="text-[11px] text-slate-500 space-y-0.5">
                <div>
                  {t('notes.uploadedByPrefix')}{selectedNote.uploadedBy}{t('notes.uploadedOn')}{selectedNote.uploadedDate} ({selectedNote.fileType},{' '}
                  {selectedNote.fileSize})
                </div>
                {(selectedNote.sourceUrl || selectedNote.sourceName) && (
                  <div>
                    {t('notes.sourceLabel')}
                    {selectedNote.sourceUrl ? (
                      <a
                        href={selectedNote.sourceUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium text-brand-blue hover:underline break-all"
                      >
                        {selectedNote.sourceName || selectedNote.sourceUrl}
                      </a>
                    ) : (
                      <span className="font-medium text-slate-700">{selectedNote.sourceName}</span>
                    )}
                  </div>
                )}
              </div>
            </div>

            {selectedNote.fileType === 'IMAGE' && notePreviewUrl && (
              <img
                src={notePreviewUrl}
                alt={selectedNote.mediaName || selectedNote.title || 'Note Attachment'}
                className="max-h-60 mx-auto rounded-lg border border-slate-200"
              />
            )}

            {selectedNote.fileType === 'VIDEO' && notePreviewUrl && (
              <video
                src={notePreviewUrl}
                controls
                className="max-h-60 w-full mx-auto rounded-lg border border-slate-200 bg-black"
              />
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setSelectedNote(null)}
                className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
              >
                {t('notes.close')}
              </button>
              <button
                onClick={() =>
                  handleDownloadFile(
                    selectedNote.mediaName || `${selectedNote.title}.pdf`,
                    selectedNote.mediaUrl
                  )
                }
                className="px-4 py-1.5 text-xs font-semibold rounded-lg bg-brand-teal text-white hover:bg-teal-700 flex items-center gap-1.5"
              >
                <Download aria-hidden="true" className="w-3.5 h-3.5" />
                <span>{t('notes.saveOffline')}</span>
              </button>
            </div>
        </Modal>
      )}

      {/* STUDENT SUBMIT ASSIGNMENT MODAL */}
      {submittingAssignment && !isTeacher && (
        <Modal
          onClose={() => setSubmittingAssignment(null)}
          labelledBy="notes-submit-assignment-title"
          panelClassName="bg-surface rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200 animate-in fade-in zoom-in-95 duration-150 space-y-3"
          overlayClassName="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
          showCloseButton={false}
        >
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <div>
                <h3 id="notes-submit-assignment-title" className="font-bold text-sm text-text-primary">
                  {t('notes.submitAssignmentTitle')}{submittingAssignment.title}
                </h3>
                <p className="text-xs text-slate-500">{t('notes.subjectLabel')}{submittingAssignment.subjectName}</p>
              </div>
              <button
                type="button"
                onClick={() => setSubmittingAssignment(null)}
                className="text-slate-400 hover:text-slate-600 font-bold"
               aria-label="Close">
                ✕
              </button>
            </div>

            <form onSubmit={handleAssignmentSubmit} className="space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-text-primary mb-1">
                  {t('notes.submissionNotesLabel')}
                </label>
                <textarea
                  rows={3}
                  required
                  placeholder={t('notes.submissionNotesPh')}
                  value={submissionText}
                  onChange={e => setSubmissionText(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>

              <div>
                <label className="block font-semibold text-text-primary mb-1">
                  {t('notes.attachSolutionLabel')}
                </label>
                <input
                  type="file"
                  accept="image/*,video/*,.pdf,.doc,.docx,.pptx,.xlsx,.zip,.txt"
                  onChange={e => handleFileUpload(e, 10, true)}
                  className="w-full text-xs text-slate-500 file:mr-2 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-blue-50 file:text-brand-blue"
                />
                {studentSubmissionFile && (
                  <p className="text-teal-700 text-[11px] mt-1 font-semibold">
                    Attached: {studentSubmissionFile.name} ({studentSubmissionFile.size})
                  </p>
                )}
              </div>

              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setSubmittingAssignment(null)}
                  className="flex-1 py-2 rounded-xl border border-slate-200 text-slate-600 font-semibold"
                >
                  {t('notes.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingWork}
                  className="flex-1 py-2 rounded-xl bg-brand-blue hover:bg-blue-700 text-white font-semibold disabled:opacity-50"
                >
                  {isSubmittingWork ? t('notes.submitting') : t('notes.confirmSubmission')}
                </button>
              </div>
            </form>
        </Modal>
      )}

      {/* TEACHER SUBMISSIONS INSPECTOR MODAL */}
      {inspectingAssignment && isTeacher && (
        <Modal
          onClose={() => setInspectingAssignment(null)}
          labelledBy="notes-submissions-title"
          panelClassName="bg-surface rounded-2xl max-w-2xl w-full p-5 shadow-2xl border border-slate-200 my-8 space-y-4 max-h-[90vh] overflow-y-auto"
          overlayClassName="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
          showCloseButton={false}
        >
            <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-3">
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-mono font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded">
                    {inspectingAssignment.subjectCode}
                  </span>
                  <span className="text-[10px] font-bold text-slate-600 bg-slate-100 px-2 py-0.5 rounded">
                    {t('notes.semShort')} {inspectingAssignment.semester} · {inspectingAssignment.shift} · {t('notes.secShort')}{' '}
                    {inspectingAssignment.section}
                  </span>
                </div>
                <h3 id="notes-submissions-title" className="font-bold text-sm sm:text-base text-text-primary mt-1">
                  {inspectingAssignment.title}{t('notes.inspectorTitleSuffix')}
                </h3>
                <p className="text-xs text-slate-500">
                  {t('notes.dueDateLabel')}{inspectingAssignment.dueDate} · {t('notes.dedupNote')}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInspectingAssignment(null)}
                className="text-slate-400 hover:text-slate-700 font-bold text-lg p-1 cursor-pointer"
               aria-label="Close">
                ✕
              </button>
            </div>

            {isLoadingSubmissions ? (
              <div className="p-8 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                <RefreshCw aria-hidden="true" className="w-4 h-4 animate-spin text-blue-600" />
                <span>{t('notes.loadingSubmissions')}</span>
              </div>
            ) : !submissionsDetail ? (
              <div className="p-6 text-center text-xs text-rose-600">
                {t('notes.noSubmissionDetails')}
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div className="p-3 rounded-xl bg-green-50 border border-green-200">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-green-700 block">
                      {t('notes.totalSubmitted')}
                    </span>
                    <span className="text-lg font-bold text-green-800 font-mono">
                      {submissionsDetail.totalSubmitted}
                    </span>
                  </div>

                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-amber-700 block">
                      {t('notes.totalNotSubmitted')}
                    </span>
                    <span className="text-lg font-bold text-amber-800 font-mono">
                      {submissionsDetail.totalNotSubmitted !== null
                        ? submissionsDetail.totalNotSubmitted
                        : '—'}
                    </span>
                  </div>

                  <div className="p-3 rounded-xl bg-blue-50 border border-blue-200">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-blue-700 block">
                      {t('notes.eligibleRoster')}
                    </span>
                    <span className="text-lg font-bold text-blue-800 font-mono">
                      {submissionsDetail.eligibleRosterCount !== null
                        ? submissionsDetail.eligibleRosterCount
                        : '—'}
                    </span>
                  </div>

                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block">
                      {t('notes.totalUploads')}
                    </span>
                    <span className="text-lg font-bold text-text-primary font-mono">
                      {submissionsDetail.totalAttempts}
                    </span>
                  </div>
                </div>

                <div className="flex rounded-xl bg-slate-100 p-1">
                  <button
                    type="button"
                    onClick={() => setInspectorTab('submitted')}
                    className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                      inspectorTab === 'submitted'
                        ? 'bg-surface text-green-700 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {t('notes.submittedStudents')} ({submissionsDetail.submissions.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setInspectorTab('not_submitted')}
                    className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                      inspectorTab === 'not_submitted'
                        ? 'bg-surface text-amber-700 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {t('notes.notSubmitted')} ({submissionsDetail.notSubmittedStudents.length})
                  </button>
                </div>

                {inspectorTab === 'submitted' ? (
                  submissionsDetail.submissions.length === 0 ? (
                    <div className="p-6 text-center text-xs text-slate-400 border border-slate-200 rounded-xl">
                      {t('notes.noStudentsSubmitted')}
                    </div>
                  ) : (
                    <div className="space-y-2.5 max-h-72 overflow-y-auto">
                      {submissionsDetail.submissions.map(sub => (
                        <div
                          key={sub.id}
                          className="p-3 rounded-xl border border-slate-200 bg-slate-50/70 space-y-2 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <span className="font-bold text-text-primary">{sub.studentName}</span>
                              <span className="text-slate-500 font-mono ml-2">
                                {t('notes.classRollHash')}{sub.classRoll} · {t('notes.boardRoll')} {sub.boardRoll}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5">
                              {sub.attemptCount > 1 && (
                                <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 text-[10px] font-bold">
                                  {t('notes.attemptPrefix')}{sub.attemptCount}
                                </span>
                              )}
                              <span className="text-[11px] text-green-700 font-semibold">
                                {sub.submittedAt}
                              </span>
                            </div>
                          </div>

                          <p className="text-slate-700 bg-surface p-2 rounded-lg border border-slate-200/80">
                            {sub.submissionNote}
                          </p>

                          {sub.attachmentName && (
                            <div className="flex items-center justify-between p-2 rounded-lg bg-blue-50 border border-blue-200/70">
                              <span className="font-semibold text-blue-800 truncate">
                                {t('notes.attachmentPrefix')}{sub.attachmentName}
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  handleDownloadFile(sub.attachmentName!, sub.attachmentUrl)
                                }
                                className="px-2.5 py-1 rounded bg-surface text-blue-700 font-bold text-[11px] border border-blue-200 flex items-center gap-1 cursor-pointer"
                              >
                                <Download aria-hidden="true" className="w-3 h-3" />
                                <span>{t('notes.download')}</span>
                              </button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )
                ) : submissionsDetail.notSubmittedStudents.length === 0 ? (
                  <div className="p-6 text-center text-xs text-green-700 font-semibold border border-green-200 bg-green-50/50 rounded-xl">
                    {t('notes.allSubmitted')}
                  </div>
                ) : (
                  <div className="overflow-x-auto border border-slate-200 rounded-xl max-h-72 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold sticky top-0">
                        <tr>
                          <th className="py-2 px-3">{t('notes.classRoll')}</th>
                          <th className="py-2 px-3">{t('notes.studentName')}</th>
                          <th className="py-2 px-3 font-mono">{t('notes.boardRoll')}</th>
                          <th className="py-2 px-3 font-mono">{t('notes.regNumber')}</th>
                          <th className="py-2 px-3 text-right">{t('notes.status')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {submissionsDetail.notSubmittedStudents.map(st => (
                          <tr key={st.boardRoll}>
                            <td className="py-2 px-3 font-mono font-bold text-slate-700">
                              {st.classRoll}
                            </td>
                            <td className="py-2 px-3 font-semibold text-text-primary">{st.studentName}</td>
                            <td className="py-2 px-3 font-mono text-blue-700">{st.boardRoll}</td>
                            <td className="py-2 px-3 font-mono text-slate-500">{st.regNumber}</td>
                            <td className="py-2 px-3 text-right">
                              <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold">
                                {t('notes.pending')}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            <div className="flex justify-end pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setInspectingAssignment(null)}
                className="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-semibold cursor-pointer"
              >
                {t('notes.closeInspector')}
              </button>
            </div>
        </Modal>
      )}

      {/* POST ASSIGNMENT MODAL */}
      {showAddAssignmentModal && (
        <Modal
          onClose={() => setShowAddAssignmentModal(false)}
          labelledBy="notes-add-assignment-title"
          panelClassName="bg-surface rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-slate-200 my-8 space-y-3 max-h-[90vh] overflow-y-auto"
          overlayClassName="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
          showCloseButton={false}
        >
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <h3 id="notes-add-assignment-title" className="font-bold text-sm text-text-primary">
                {t('notes.postAssignmentTitle')} ({isTeacher ? t('notes.verifiedFaculty') : t('notes.roleCaptain')})
              </h3>
              <button onClick={() => setShowAddAssignmentModal(false)} className="text-slate-400 p-1" aria-label="Close">
                ✕
              </button>
            </div>

            <form onSubmit={handleCreateAssignment} className="space-y-3 text-xs">
              {isTeacher && (
                <div className="p-3 rounded-xl bg-blue-50/50 border border-blue-200/70 space-y-2.5">
                  <span className="font-bold text-text-primary block">
                    {t('notes.targetCohort')}
                  </span>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <SearchableCollegeSelect
                      value={targetCollege}
                      onChange={name => setTargetCollege(name)}
                      label={t('notes.polytechnicLabel')}
                    />
                    <SearchableDepartmentSelect
                      value={targetDepartment}
                      onChange={name => setTargetDepartment(name)}
                      label={t('notes.departmentLabel')}
                    />
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1">{t('notes.semesterWord')}</label>
                      <select
                        value={targetSemester}
                        onChange={e => setTargetSemester(Number(e.target.value) as SemesterNumber)}
                        className="w-full px-2 py-1.5 bg-surface border border-slate-200 rounded-lg font-bold text-text-primary"
                      >
                        {(userProfile.semestersTaught || [1, 2, 3, 4, 5, 6, 7, 8]).map(s => (
                          <option key={s} value={s}>
                            {s}{t('notes.thSemesterSuffix')}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1">{t('notes.shiftWord')}</label>
                      <select
                        value={targetShift}
                        onChange={e => handleTargetShiftChange(e.target.value as Shift)}
                        className="w-full px-2 py-1.5 bg-surface border border-slate-200 rounded-lg font-bold text-text-primary"
                      >
                        <option value="Morning">{t('notes.shiftMorning')}</option>
                        <option value="Day">{t('notes.shiftDay')}</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1">{t('notes.sectionWord')}</label>
                      <select
                        value={targetSection}
                        onChange={e => setTargetSection(e.target.value as Section)}
                        className="w-full px-2 py-1.5 bg-surface border border-slate-200 rounded-lg font-bold text-text-primary"
                      >
                        {sectionsForShift(targetShift).map(sec => (
                          <option key={sec} value={sec}>
                            {t('notes.sectionWord')} {sec}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>
              )}

              <div>
                <label className="block font-semibold text-text-primary mb-1">{t('notes.assignmentTitleLabel')}</label>
                <input
                  type="text"
                  required
                  placeholder={t('notes.assignmentTitlePh')}
                  value={newAsgData.title}
                  onChange={e => setNewAsgData({ ...newAsgData, title: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>

              <CatalogSubjectSelect
                technology={isTeacher ? targetDepartment : userProfile.department}
                regulation={targetRegulation}
                onRegulationChange={reg => setTargetRegulation(reg)}
                semester={isTeacher ? targetSemester : userProfile.semester}
                selectedCode={newAsgData.subjectCode}
                selectedName={newAsgData.subjectName}
                onSelect={sel => {
                  if (sel) {
                    setNewAsgData(prev => ({
                      ...prev,
                      subjectCode: sel.code,
                      subjectName: sel.name
                    }));
                  } else {
                    setNewAsgData(prev => ({
                      ...prev,
                      subjectCode: '',
                      subjectName: ''
                    }));
                  }
                }}
                label={t('notes.assignmentSubjectLabel')}
                required
              />

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <label className="block font-semibold text-text-primary mb-1">{t('notes.dueDateLabel2')}</label>
                  <input
                    type="date"
                    required
                    value={newAsgData.dueDate}
                    onChange={e => setNewAsgData({ ...newAsgData, dueDate: e.target.value })}
                    className="w-full px-2 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-text-primary mb-1">{t('notes.assignedByLabel')}</label>
                  <input
                    type="text"
                    value={isTeacher ? userProfile.name : newAsgData.assignedBy}
                    readOnly={isTeacher}
                    onChange={e => setNewAsgData({ ...newAsgData, assignedBy: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <label className="block font-semibold text-text-primary mb-1">{t('notes.totalMarksLabel')}</label>
                  <input
                    type="text"
                    placeholder={t('notes.totalMarksPh')}
                    value={newAsgData.marks}
                    onChange={e => setNewAsgData({ ...newAsgData, marks: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-text-primary mb-1">{t('notes.submissionMethodLabel')}</label>
                  <input
                    type="text"
                    placeholder={t('notes.submissionMethodPh')}
                    value={newAsgData.submissionMethod}
                    onChange={e => setNewAsgData({ ...newAsgData, submissionMethod: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  />
                </div>
              </div>

              <div>
                <label className="block font-semibold text-text-primary mb-1">
                  {t('notes.descInstrLabel')}
                </label>
                <textarea
                  rows={2}
                  required
                  placeholder={t('notes.descInstrPh')}
                  value={newAsgData.description}
                  onChange={e => setNewAsgData({ ...newAsgData, description: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>

              <div>
                <label className="block font-semibold text-text-primary mb-1">
                  {t('notes.questionsLabel')}
                </label>
                <textarea
                  rows={3}
                  placeholder={t('notes.questionsPh')}
                  value={newAsgData.questionsText}
                  onChange={e => setNewAsgData({ ...newAsgData, questionsText: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary font-mono text-[11px]"
                />
              </div>

              <div className="p-3 rounded-xl bg-blue-50/50 border border-blue-200/80 space-y-2">
                <div className="flex items-center justify-between">
                  <label className="font-bold text-text-primary flex items-center gap-1.5">
                    <Sparkles aria-hidden="true" className="w-3.5 h-3.5 text-brand-blue" />
                    <span>{t('notes.uploadSheetLabel')}</span>
                  </label>
                  <div className="flex items-center gap-1 text-[10px] text-slate-600">
                    <span>{t('notes.pdfPagesLabel2')}</span>
                    <input
                      type="number"
                      min="1"
                      placeholder={t('notes.fromPh')}
                      value={pdfPageStart}
                      onChange={e => setPdfPageStart(e.target.value)}
                      className="w-12 px-1.5 py-0.5 bg-surface border border-slate-200 rounded text-center"
                    />
                    <span>-</span>
                    <input
                      type="number"
                      min="1"
                      placeholder={t('notes.toPh')}
                      value={pdfPageEnd}
                      onChange={e => setPdfPageEnd(e.target.value)}
                      className="w-12 px-1.5 py-0.5 bg-surface border border-slate-200 rounded text-center"
                    />
                  </div>
                </div>

                <input
                  type="file"
                  accept="image/*,video/*,.pdf,.doc,.docx,.pptx,.xlsx,.zip,.txt"
                  onChange={e => handleFileUpload(e, 10, false, 'assignment')}
                  className="w-full text-xs text-slate-500 file:mr-2 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-blue-100 file:text-brand-blue"
                />
                {fileError && <p className="text-red-600 text-[11px]">{fileError}</p>}

                {isScanningDoc && (
                  <div className="p-2 rounded-lg bg-surface border border-blue-200 text-xs text-blue-800 flex items-center gap-2">
                    <RefreshCw aria-hidden="true" className="w-3.5 h-3.5 animate-spin text-brand-blue shrink-0" />
                    <span>{scanStageText || t('notes.scanningSheet')}</span>
                  </div>
                )}

                {attachedFile && (
                  <div className="flex items-center justify-between p-2 rounded-lg bg-surface border border-teal-200 text-[11px]">
                    <span className="text-teal-800 font-semibold truncate">
                      {t('notes.originalPreserved')}{attachedFile.name} ({attachedFile.size})
                    </span>
                    <button
                      type="button"
                      disabled={isScanningDoc}
                      onClick={() => runDocumentScanForAttachedFile('assignment', attachedFile)}
                      className="px-2 py-0.5 rounded bg-blue-50 text-brand-blue border border-blue-200 font-bold cursor-pointer"
                    >
                      {t('notes.retryScan')}
                    </button>
                  </div>
                )}

                {activeScanResult && activeScanResult.feature === 'assignment' && (
                  <div className="p-2.5 rounded-lg bg-surface border border-slate-200 space-y-1 text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-text-primary">
                        {t('notes.extractionConfidence')}{activeScanResult.confidence}
                      </span>
                      <span className="font-mono text-slate-500">
                        {activeScanResult.pageCount} {activeScanResult.pageCount === 1 ? t('notes.pageLowerSingular') : t('notes.pagesLowerPlural')}
                      </span>
                    </div>
                    {activeScanResult.uncertainFields.length > 0 && (
                      <p className="text-amber-700">
                        {t('notes.reviewRecommended')}{activeScanResult.uncertainFields.join(', ')}
                      </p>
                    )}
                    {activeScanResult.warnings.map((w, idx) => (
                      <p key={idx} className="text-slate-600">
                        • {w}
                      </p>
                    ))}
                  </div>
                )}

                {scanErrorMsg && (
                  <div className="p-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-[11px]">
                    {scanErrorMsg}
                  </div>
                )}
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddAssignmentModal(false)}
                  className="flex-1 py-2 rounded-xl border border-slate-200 text-slate-600 font-semibold"
                >
                  {t('notes.cancel')}
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2 rounded-xl bg-brand-blue text-white font-semibold shadow-xs"
                >
                  {t('notes.publishAssignmentBtn')}
                </button>
              </div>
            </form>
        </Modal>
      )}

      {/* UPLOAD NOTE MODAL */}
      {showAddNoteModal && (
        <Modal
          onClose={() => setShowAddNoteModal(false)}
          labelledBy="notes-add-note-title"
          panelClassName="bg-surface rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-slate-200 my-8 space-y-3 max-h-[90vh] overflow-y-auto"
          overlayClassName="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
          showCloseButton={false}
        >
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <h3 id="notes-add-note-title" className="font-bold text-sm text-text-primary">
                {t('notes.uploadNoteTitle')} ({isTeacher ? t('notes.verifiedFaculty') : t('notes.roleCaptain')})
              </h3>
              <button onClick={() => setShowAddNoteModal(false)} className="text-slate-400 p-1" aria-label="Close">
                ✕
              </button>
            </div>

            <form onSubmit={handleCreateNote} className="space-y-3 text-xs">
              {isTeacher && (
                <div className="p-3 rounded-xl bg-teal-50/50 border border-teal-200/70 space-y-2.5">
                  <span className="font-bold text-text-primary block">
                    {t('notes.targetCohort')}
                  </span>
                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1">{t('notes.semesterWord')}</label>
                      <select
                        value={targetSemester}
                        onChange={e => setTargetSemester(Number(e.target.value) as SemesterNumber)}
                        className="w-full px-2 py-1.5 bg-surface border border-slate-200 rounded-lg font-bold text-text-primary"
                      >
                        {(userProfile.semestersTaught || [1, 2, 3, 4, 5, 6, 7, 8]).map(s => (
                          <option key={s} value={s}>
                            {s}{t('notes.thSemesterSuffix')}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1">{t('notes.shiftWord')}</label>
                      <select
                        value={targetShift}
                        onChange={e => handleTargetShiftChange(e.target.value as Shift)}
                        className="w-full px-2 py-1.5 bg-surface border border-slate-200 rounded-lg font-bold text-text-primary"
                      >
                        <option value="Morning">{t('notes.shiftMorning')}</option>
                        <option value="Day">{t('notes.shiftDay')}</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1">{t('notes.sectionWord')}</label>
                      <select
                        value={targetSection}
                        onChange={e => setTargetSection(e.target.value as Section)}
                        className="w-full px-2 py-1.5 bg-surface border border-slate-200 rounded-lg font-bold text-text-primary"
                      >
                        {sectionsForShift(targetShift).map(sec => (
                          <option key={sec} value={sec}>
                            {t('notes.sectionWord')} {sec}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>
              )}

              <div>
                <label className="block font-semibold text-text-primary mb-1">{t('notes.resourceTitleLabel')}</label>
                <input
                  type="text"
                  required
                  placeholder={t('notes.resourceTitlePh')}
                  value={newNoteData.title}
                  onChange={e => setNewNoteData({ ...newNoteData, title: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>

              <CatalogSubjectSelect
                technology={isTeacher ? targetDepartment : userProfile.department}
                regulation={targetRegulation}
                onRegulationChange={reg => setTargetRegulation(reg)}
                semester={isTeacher ? targetSemester : userProfile.semester}
                selectedCode={newNoteData.subjectCode}
                selectedName={newNoteData.subjectName}
                onSelect={sel => {
                  if (sel) {
                    setNewNoteData(prev => ({
                      ...prev,
                      subjectCode: sel.code,
                      subjectName: sel.name
                    }));
                  } else {
                    setNewNoteData(prev => ({
                      ...prev,
                      subjectCode: '',
                      subjectName: ''
                    }));
                  }
                }}
                label={t('notes.lectureSubjectLabel')}
                required
              />

              <div>
                <label className="block font-semibold text-text-primary mb-1">{t('notes.chapterLabel')}</label>
                <input
                  type="text"
                  required
                  placeholder={t('notes.chapterPh')}
                  value={newNoteData.chapter}
                  onChange={e => setNewNoteData({ ...newNoteData, chapter: e.target.value })}
                  className="w-full px-2 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>

              <div>
                <label className="block font-semibold text-text-primary mb-1">{t('notes.summaryLabel2')}</label>
                <textarea
                  rows={2}
                  required
                  placeholder={t('notes.summaryPh')}
                  value={newNoteData.summary}
                  onChange={e => setNewNoteData({ ...newNoteData, summary: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <label className="block font-semibold text-text-primary mb-1">
                    {t('notes.sourceRefLabel')}
                  </label>
                  <input
                    type="text"
                    placeholder={t('notes.sourceRefPh')}
                    value={newNoteData.sourceName}
                    onChange={e => setNewNoteData({ ...newNoteData, sourceName: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-text-primary mb-1">
                    {t('notes.sourceLinkLabel')}
                  </label>
                  <input
                    type="url"
                    placeholder="https://bteb.gov.bd/..."
                    value={newNoteData.sourceUrl}
                    onChange={e => setNewNoteData({ ...newNoteData, sourceUrl: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  />
                </div>
              </div>

              <div>
                <label className="block font-semibold text-text-primary mb-1">
                  {t('notes.headingsLabel')}
                </label>
                <input
                  type="text"
                  placeholder={t('notes.headingsPh')}
                  value={newNoteData.headingsText}
                  onChange={e => setNewNoteData({ ...newNoteData, headingsText: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>

              <div>
                <label className="block font-semibold text-text-primary mb-1">
                  {t('notes.extractedTextLabel2')}
                </label>
                <textarea
                  rows={3}
                  placeholder={t('notes.extractedTextPh')}
                  value={newNoteData.extractedText}
                  onChange={e => setNewNoteData({ ...newNoteData, extractedText: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary font-mono text-[11px]"
                />
              </div>

              <div className="p-3 rounded-xl bg-teal-50/50 border border-teal-200/80 space-y-2">
                <div className="flex items-center justify-between">
                  <label className="font-bold text-text-primary flex items-center gap-1.5">
                    <Sparkles aria-hidden="true" className="w-3.5 h-3.5 text-brand-teal" />
                    <span>{t('notes.fileLabel')}</span>
                  </label>
                  <div className="flex items-center gap-1 text-[10px] text-slate-600">
                    <span>{t('notes.pdfPagesLabel2')}</span>
                    <input
                      type="number"
                      min="1"
                      placeholder={t('notes.fromPh')}
                      value={pdfPageStart}
                      onChange={e => setPdfPageStart(e.target.value)}
                      className="w-12 px-1.5 py-0.5 bg-surface border border-slate-200 rounded text-center"
                    />
                    <span>-</span>
                    <input
                      type="number"
                      min="1"
                      placeholder={t('notes.toPh')}
                      value={pdfPageEnd}
                      onChange={e => setPdfPageEnd(e.target.value)}
                      className="w-12 px-1.5 py-0.5 bg-surface border border-slate-200 rounded text-center"
                    />
                  </div>
                </div>

                <input
                  type="file"
                  accept="image/*,video/*,.pdf,.doc,.docx,.pptx,.xlsx,.zip,.txt"
                  onChange={e => handleFileUpload(e, 15, false, 'note')}
                  className="w-full text-xs text-slate-500 file:mr-2 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-teal-100 file:text-brand-teal"
                />
                {fileError && <p className="text-red-600 text-[11px]">{fileError}</p>}

                {isScanningDoc && (
                  <div className="p-2 rounded-lg bg-surface border border-teal-200 text-xs text-teal-800 flex items-center gap-2">
                    <RefreshCw aria-hidden="true" className="w-3.5 h-3.5 animate-spin text-brand-teal shrink-0" />
                    <span>{scanStageText || t('notes.processingMaterial')}</span>
                  </div>
                )}

                {attachedFile && (
                  <div className="flex items-center justify-between p-2 rounded-lg bg-surface border border-teal-200 text-[11px]">
                    <span className="text-teal-800 font-semibold truncate">
                      {t('notes.originalPreserved')}{attachedFile.name} ({attachedFile.size})
                    </span>
                    <button
                      type="button"
                      disabled={isScanningDoc}
                      onClick={() => runDocumentScanForAttachedFile('note', attachedFile)}
                      className="px-2 py-0.5 rounded bg-teal-50 text-brand-teal border border-teal-200 font-bold cursor-pointer"
                    >
                      {t('notes.retryScan')}
                    </button>
                  </div>
                )}

                {activeScanResult && activeScanResult.feature === 'note' && (
                  <div className="p-2.5 rounded-lg bg-surface border border-slate-200 space-y-1 text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-text-primary">
                        {t('notes.extractionConfidence')}{activeScanResult.confidence}
                      </span>
                      <span className="font-mono text-slate-500">
                        {activeScanResult.pageCount} {activeScanResult.pageCount === 1 ? t('notes.pageFrameSingular') : t('notes.pagesFramesPlural')}
                      </span>
                    </div>
                    {activeScanResult.videoData && (
                      <p className="text-blue-700 font-medium">
                        {activeScanResult.videoData.capabilityNotice}
                      </p>
                    )}
                    {activeScanResult.warnings.map((w, idx) => (
                      <p key={idx} className="text-slate-600">
                        • {w}
                      </p>
                    ))}
                  </div>
                )}

                {scanErrorMsg && (
                  <div className="p-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-[11px]">
                    {scanErrorMsg}
                  </div>
                )}
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddNoteModal(false)}
                  className="flex-1 py-2 rounded-xl border border-slate-200 text-slate-600 font-semibold"
                >
                  {t('notes.cancel')}
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2 rounded-xl bg-brand-teal text-white font-semibold shadow-xs"
                >
                  {t('notes.uploadResourceBtn')}
                </button>
              </div>
            </form>
        </Modal>
      )}

      {/* POST JOB CIRCULAR MODAL */}
      {showAddJobModal && (
        <Modal
          onClose={() => setShowAddJobModal(false)}
          labelledBy="notes-add-job-title"
          panelClassName="bg-surface rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-slate-200 animate-in fade-in zoom-in-95 duration-150 space-y-3 my-8 max-h-[90vh] overflow-y-auto"
          overlayClassName="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
          showCloseButton={false}
        >
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <h3 id="notes-add-job-title" className="font-bold text-sm text-text-primary">{t('jobs.postTitle')}</h3>
              <button onClick={() => setShowAddJobModal(false)} className="text-slate-400 p-1" aria-label="Close">
                ✕
              </button>
            </div>

            <form onSubmit={handleCreateJob} className="space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-text-primary mb-1">{t('jobs.titleLabel')}</label>
                <input
                  type="text"
                  required
                  placeholder={t('jobs.titlePh')}
                  value={newJobData.title}
                  onChange={e => setNewJobData({ ...newJobData, title: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block font-semibold text-text-primary mb-1">{t('jobs.companyLabel')}</label>
                  <input
                    type="text"
                    required
                    placeholder={t('jobs.companyPh')}
                    value={newJobData.company}
                    onChange={e => setNewJobData({ ...newJobData, company: e.target.value })}
                    className="w-full px-2 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-text-primary mb-1">{t('jobs.locationLabel')}</label>
                  <input
                    type="text"
                    required
                    placeholder={t('jobs.locationPh')}
                    value={newJobData.location}
                    onChange={e => setNewJobData({ ...newJobData, location: e.target.value })}
                    className="w-full px-2 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block font-semibold text-text-primary mb-1">{t('jobs.empTypeLabel')}</label>
                  <select
                    value={newJobData.type}
                    onChange={e => setNewJobData({ ...newJobData, type: e.target.value as any })}
                    className="w-full px-2 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  >
                    <option value="Full-Time">{t('jobs.typeFullTime')}</option>
                    <option value="Internship">{t('jobs.typeInternship')}</option>
                    <option value="Apprenticeship">{t('jobs.typeApprenticeship')}</option>
                    <option value="Part-Time">{t('jobs.typePartTime')}</option>
                    <option value="Contract">{t('jobs.typeContract')}</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-text-primary mb-1">{t('jobs.salaryLabel')}</label>
                  <input
                    type="text"
                    placeholder={t('jobs.salaryPh')}
                    value={newJobData.stipendOrSalary}
                    onChange={e => setNewJobData({ ...newJobData, stipendOrSalary: e.target.value })}
                    className="w-full px-2 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-text-primary mb-1">{t('jobs.deadlineLabel2')}</label>
                  <input
                    type="date"
                    required
                    value={newJobData.deadline}
                    onChange={e => setNewJobData({ ...newJobData, deadline: e.target.value })}
                    className="w-full px-2 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block font-semibold text-text-primary mb-1">{t('jobs.eduQualLabel')}</label>
                  <input
                    type="text"
                    value={newJobData.educationalQualifications}
                    onChange={e =>
                      setNewJobData({ ...newJobData, educationalQualifications: e.target.value })
                    }
                    className="w-full px-2 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-text-primary mb-1">{t('jobs.expReqLabel')}</label>
                  <input
                    type="text"
                    value={newJobData.experienceRequirements}
                    onChange={e =>
                      setNewJobData({ ...newJobData, experienceRequirements: e.target.value })
                    }
                    className="w-full px-2 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                  />
                </div>
              </div>

              <div>
                <label className="block font-semibold text-text-primary mb-1">
                  {t('jobs.descReqLabel')}
                </label>
                <textarea
                  rows={2}
                  required
                  placeholder={t('jobs.descPh')}
                  value={newJobData.requirements}
                  onChange={e =>
                    setNewJobData({
                      ...newJobData,
                      requirements: e.target.value,
                      description: e.target.value
                    })
                  }
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>

              <div>
                <label className="block font-semibold text-text-primary mb-1">
                  {t('jobs.applyUrlLabel')}
                </label>
                <input
                  type="url"
                  required
                  placeholder="https://company.com/careers/apply"
                  value={newJobData.applyUrl}
                  onChange={e => setNewJobData({ ...newJobData, applyUrl: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
                />
              </div>

              <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
                <label className="block font-semibold text-text-primary">
                  {t('jobs.circularFileLabel')}
                </label>
                <input
                  type="file"
                  accept="image/*,video/*,.pdf,.doc,.docx,.pptx,.xlsx,.zip,.txt"
                  onChange={e => handleFileUpload(e, 10, false, 'job')}
                  className="w-full text-xs text-slate-500 file:mr-2 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-blue-50 file:text-brand-blue"
                />
                {isScanningDoc && (
                  <p className="text-[11px] text-blue-700 flex items-center gap-1">
                    <RefreshCw aria-hidden="true" className="w-3 h-3 animate-spin" />
                    <span>{scanStageText || t('jobs.scanningCircular')}</span>
                  </p>
                )}
                {attachedFile && (
                  <p className="text-teal-700 text-[11px] font-semibold">
                    {t('notes.attachedPrefix')}{attachedFile.name} ({attachedFile.size})
                  </p>
                )}
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddJobModal(false)}
                  className="flex-1 py-2 rounded-xl border border-slate-200 text-slate-600 font-semibold"
                >
                  {t('notes.cancel')}
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2 rounded-xl bg-text-primary text-white font-semibold shadow-xs"
                >
                  {t('jobs.publishBtn')}
                </button>
              </div>
            </form>
        </Modal>
      )}
    </div>
  );
};
