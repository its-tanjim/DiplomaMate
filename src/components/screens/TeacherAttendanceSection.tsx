import { apiFetch } from '../../services/apiClient';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useApp } from '../../context/AppContext';
import {
  Calendar,
  CheckSquare,
  CheckCircle2,
  Upload,
  Sparkles,
  Download,
  Printer,
  AlertTriangle,
  History,
  Search,
  RefreshCw,
  Trash2,
  UserPlus,
  Users,
  Check,
  Sliders,
  Clock
} from 'lucide-react';
import {
  SemesterNumber,
  Shift,
  Section,
  AttendanceStatus,
  AttendanceRecordEntry,
  AttendanceSheet,
  OcrExtractedStudentCandidate,
  MonthlyStudentAttendanceRow,
  CatalogRegulation
} from '../../types';
import { SearchableCollegeSelect } from '../common/SearchableCollegeSelect';
import { SearchableDepartmentSelect } from '../common/SearchableDepartmentSelect';
import { CatalogSubjectSelect } from '../common/CatalogSubjectSelect';
import { ShiftScheduleConfigModal } from '../common/ShiftScheduleConfigModal';
import { formatPeriodOptionLabel } from '../../data/shiftScheduleUtils';
import { Modal } from '../common/Modal';
import { useLanguage } from '../../context/LanguageContext';
import { sectionsForShift, sectionsLabel } from '../../utils/cohort';

interface TeacherAttendanceSectionProps {
  selectedCollege: string;
  setSelectedCollege: (college: string) => void;
  selectedDept: string;
  setSelectedDept: (dept: string) => void;
  selectedSemester: SemesterNumber;
  setSelectedSemester: (sem: SemesterNumber) => void;
  selectedShift: Shift;
  setSelectedShift: (shift: Shift) => void;
  // Sections in view (v1.0.41): one section or both sections of the shift.
  selectedSections: Section[];
  setSelectedSections: React.Dispatch<React.SetStateAction<Section[]>>;
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

export const TeacherAttendanceSection: React.FC<TeacherAttendanceSectionProps> = ({
  selectedCollege,
  setSelectedCollege,
  selectedDept,
  setSelectedDept,
  selectedSemester,
  setSelectedSemester,
  selectedShift,
  setSelectedShift,
  selectedSections,
  setSelectedSections
}) => {
  const {
    userProfile,
    authToken,
    shiftSchedules,
    getShiftSchedule,
    saveShiftSchedule,
    resetShiftSchedule,
    showToast
  } = useApp();

  const { t } = useLanguage();

  // Display names for shifts, semester ordinals and months in the
  // current language; the stored values stay English (they are data).
  const shiftName = (s: Shift): string => (s === 'Morning' ? t('routine.shiftMorning') : t('routine.shiftDay'));
  const semOrdinal = (s: number): string => t(`teacher.ord${s}`);
  const monthName = (m: number): string => t(`attendance.month${MONTH_NAMES[m - 1]}`);

  const semestersList: SemesterNumber[] = [1, 2, 3, 4, 5, 6, 7, 8];
  const shiftsList: Shift[] = ['Morning', 'Day'];
  // Section ↔ shift rule (v1.0.41): Morning → A1/B1, Day → A2/B2.
  const sectionsList: Section[] = sectionsForShift(selectedShift);

  const toggleSection = (sec: Section) => {
    setSelectedSections(prev => {
      const next = prev.includes(sec) ? prev.filter(s => s !== sec) : [...prev, sec].sort();
      return next.length === 0 ? prev : next;
    });
  };

  // Roster OCR / merge targets ONE section (a roster file is one
  // class's list): when both sections are in view, the teacher picks
  // which section the uploaded roster belongs to.
  const [ocrTargetSection, setOcrTargetSection] = useState<Section>(selectedSections[0]);
  // Keep the OCR target inside the sections in view (it goes stale when
  // the teacher switches sections/shift above).
  useEffect(() => {
    if (!selectedSections.includes(ocrTargetSection)) {
      setOcrTargetSection(selectedSections[0]);
    }
  }, [selectedSections]);

  // Sub-view mode: 'daily' | 'monthly' | 'history'
  const [viewMode, setViewMode] = useState<'daily' | 'monthly' | 'history'>('daily');
  const [showScheduleConfigModal, setShowScheduleConfigModal] = useState<boolean>(false);

  // Date & Subject/Period selection
  const [attendanceDate, setAttendanceDate] = useState<string>(() => {
    const now = new Date();
    return now.toISOString().slice(0, 10);
  });

  const [selectedRegulation, setSelectedRegulation] = useState<CatalogRegulation>(
    userProfile.regulation || '2022'
  );
  const [selectedSubjectCode, setSelectedSubjectCode] = useState<string>('66662');
  const [selectedSubjectName, setSelectedSubjectName] = useState<string>('Microprocessor & Interfacing');

  // Requirement D: Do NOT automatically select a period. User must manually select desired period.
  const [selectedPeriodLabel, setSelectedPeriodLabel] = useState<string>('');

  const activeShiftSchedule = getShiftSchedule(selectedShift);
  const shiftPeriodOptions = useMemo(() => {
    return activeShiftSchedule.periods.map(slot => ({
      periodNumber: slot.periodNumber,
      label: formatPeriodOptionLabel(slot),
      slot
    }));
  }, [activeShiftSchedule]);

  // Requirement C & J: Changing shift loads the shift-specific schedule settings and resets period
  // selection without accidentally changing department, semester, subject, or unrelated fields.
  // The new shift has different sections — view both of them.
  const handleAttendanceShiftChange = (nextShift: Shift) => {
    setSelectedShift(nextShift);
    setSelectedSections(sectionsForShift(nextShift));
    setOcrTargetSection(sectionsForShift(nextShift)[0]);
    setSelectedPeriodLabel('');
  };

  const selectedSubjectObj = useMemo(() => {
    return {
      code: selectedSubjectCode || 'N/A',
      name: selectedSubjectName || 'Select Catalog Subject'
    };
  }, [selectedSubjectCode, selectedSubjectName]);

  // Daily sheet state
  const [sheetEntries, setSheetEntries] = useState<AttendanceRecordEntry[]>([]);
  const [existingSheet, setExistingSheet] = useState<AttendanceSheet | null>(null);
  const [allCohortSheets, setAllCohortSheets] = useState<AttendanceSheet[]>([]);
  const [isLoadingRoster, setIsLoadingRoster] = useState<boolean>(false);
  const [isSavingSheet, setIsSavingSheet] = useState<boolean>(false);
  const [saveFeedback, setSaveFeedback] = useState<{
    type: 'success' | 'error' | 'warning';
    message: string;
  } | null>(null);
  const [searchFilter, setSearchFilter] = useState<string>('');

  // Select All Present explicit confirmation modal
  const [showSelectAllConfirm, setShowSelectAllConfirm] = useState<boolean>(false);

  // Audit History modal
  const [showAuditModal, setShowAuditModal] = useState<boolean>(false);

  // Roster OCR Upload modal state
  const [showOcrModal, setShowOcrModal] = useState<boolean>(false);
  const [ocrFileName, setOcrFileName] = useState<string>('');
  const [ocrMimeType, setOcrMimeType] = useState<string>('');
  const [ocrDataUrl, setOcrDataUrl] = useState<string>('');
  const [ocrRawText, setOcrRawText] = useState<string>('');
  const [isExtractingOcr, setIsExtractingOcr] = useState<boolean>(false);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [ocrCandidates, setOcrCandidates] = useState<OcrExtractedStudentCandidate[]>([]);
  const [ocrWarnings, setOcrWarnings] = useState<string[]>([]);
  const [ocrSummary, setOcrSummary] = useState<{
    totalDetected: number;
    matchedExistingCount: number;
    newStudentCount: number;
    duplicateInFileCount: number;
    uncertainOrInvalidCount: number;
  } | null>(null);
  const [isMergingRoster, setIsMergingRoster] = useState<boolean>(false);

  // Monthly Attendance state
  const [selectedMonth, setSelectedMonth] = useState<number>(() => new Date().getMonth() + 1);
  const [selectedYear, setSelectedYear] = useState<number>(() => new Date().getFullYear());
  const [monthlySubjectFilter, setMonthlySubjectFilter] = useState<string>('all');
  const [monthlyData, setMonthlyData] = useState<{
    calendarDays: Array<{
      date: string;
      dayOfMonth: number;
      weekdayShort: string;
      isWeeklyOff: boolean;
      recordedSheetsCount: number;
    }>;
    studentRows: MonthlyStudentAttendanceRow[];
    summary: {
      totalStudents: number;
      totalRecordedSessions: number;
      recordedDatesCount: number;
      totalPresentMarks: number;
      totalAbsentMarks: number;
      totalNotMarkedMarks: number;
      overallAttendancePercentage: number | null;
    };
  } | null>(null);
  const [isLoadingMonthly, setIsLoadingMonthly] = useState<boolean>(false);

  const getAuthHeaders = (): Record<string, string> => {
    const token = authToken || localStorage.getItem('diplomamate_auth_token');
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    };
  };

  // B9 — unsaved attendance drafts (device-bound localStorage cache,
  // no server draft endpoint exists). The key is cohort+date+subject+
  // period, so a draft never leaks into another class. Drafts restore
  // on return/reload/app kill and are cleared on successful Save/Merge.
  // A draft only wins over a saved server sheet when it is newer than
  // that sheet's updatedAt — a save from another device still wins.
  const getAttendanceDraftKey = () =>
    [
      'diplomamate_attendance_draft',
      selectedCollege,
      selectedDept,
      selectedSemester,
      selectedShift,
      selectedSections.join(','),
      attendanceDate,
      selectedSubjectCode,
      selectedPeriodLabel
    ]
      .map(part => encodeURIComponent(String(part)))
      .join('|');

  const readAttendanceDraft = (key: string): { entries: AttendanceRecordEntry[]; savedAt: number } | null => {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.entries)) return null;
      return { entries: parsed.entries as AttendanceRecordEntry[], savedAt: Number(parsed.savedAt || 0) };
    } catch {
      return null;
    }
  };

  const suppressDraftWriteRef = useRef(false);

  // Persist unsaved marks as they change (not only on Save).
  useEffect(() => {
    if (sheetEntries.length === 0) return;
    if (suppressDraftWriteRef.current) {
      suppressDraftWriteRef.current = false;
      return;
    }
    try {
      localStorage.setItem(
        getAttendanceDraftKey(),
        JSON.stringify({ entries: sheetEntries, savedAt: Date.now() })
      );
    } catch {
      // Quota/full storage: the in-memory marks still work this session.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    sheetEntries,
    selectedCollege,
    selectedDept,
    selectedSemester,
    selectedShift,
    selectedSections,
    attendanceDate,
    selectedSubjectCode,
    selectedPeriodLabel
  ]);

  // Unmerged OCR edits: same key family, ':ocr' suffix.
  const getOcrDraftKey = () => `${getAttendanceDraftKey()}|ocr`;
  useEffect(() => {
    if (ocrCandidates.length === 0) return;
    try {
      localStorage.setItem(
        getOcrDraftKey(),
        JSON.stringify({ candidates: ocrCandidates, savedAt: Date.now() })
      );
    } catch {
      // ignore quota errors
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    ocrCandidates,
    selectedCollege,
    selectedDept,
    selectedSemester,
    selectedShift,
    selectedSections,
    attendanceDate,
    selectedSubjectCode,
    selectedPeriodLabel
  ]);

  // Restore unmerged OCR edits when the OCR modal reopens.
  useEffect(() => {
    if (!showOcrModal || ocrCandidates.length > 0) return;
    try {
      const raw = localStorage.getItem(getOcrDraftKey());
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.candidates) && parsed.candidates.length > 0) {
        setOcrCandidates(parsed.candidates as OcrExtractedStudentCandidate[]);
        showToast(t('attendance.toastDraftRestored'));
      }
    } catch {
      // ignore corrupt drafts
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showOcrModal]);

  // Load cohort roster & existing sheets for selected cohort/date/subject/period
  const loadRosterAndSheet = async () => {
    setIsLoadingRoster(true);
    setSaveFeedback(null);
    try {
      const params = new URLSearchParams({
        college: selectedCollege,
        department: selectedDept,
        semester: String(selectedSemester),
        shift: selectedShift,
        // Both-sections view: comma-separated sections (server merges).
        section: selectedSections.join(',')
      });

      const [rosterRes, sheetsRes] = await Promise.all([
        apiFetch(`/api/roster?${params.toString()}`, { headers: getAuthHeaders() }),
        apiFetch(`/api/attendance/sheets?${params.toString()}`, { headers: getAuthHeaders() })
      ]);

      const rosterJson = await rosterRes.json();
      const sheetsJson = await sheetsRes.json();

      if (!rosterRes.ok || !rosterJson.success) {
        setSaveFeedback({
          type: 'error',
          message: rosterJson.error || t('attendance.toastLoadFailed')
        });
        setSheetEntries([]);
        setExistingSheet(null);
        return;
      }

      const students = rosterJson.students || [];
      const cohortSheets: AttendanceSheet[] = sheetsJson.success ? sheetsJson.sheets || [] : [];
      setAllCohortSheets(cohortSheets);

      // Check if attendance sheets already exist for this exact date +
      // subjectCode + periodLabel — one per section, so a both-sections
      // view can have two (A1 + B1). Marks merge per section below.
      const matchedSheets = cohortSheets.filter(
        sh =>
          sh.date === attendanceDate &&
          sh.subjectCode === selectedSubjectCode &&
          sh.periodLabel.toLowerCase() === selectedPeriodLabel.toLowerCase()
      );
      const matchedSheet = matchedSheets[0] || null;

      let loadedEntries: AttendanceRecordEntry[];
      let sheetUpdatedAtMs = 0;
      if (matchedSheet) {
        setExistingSheet(matchedSheet);
        sheetUpdatedAtMs = Math.max(
          ...matchedSheets.map(sh => Date.parse(sh.updatedAt || '') || 0)
        );
        const recordByRoll = new Map<string, AttendanceRecordEntry>();
        matchedSheets.forEach(sh => {
          sh.entries.forEach(r => {
            // Stamp each saved row with its section so the save below can
            // split the combined list back into one sheet per section.
            recordByRoll.set(r.boardRoll, { ...r, section: sh.section });
          });
        });

        const mergedEntries: AttendanceRecordEntry[] = students.map((st: any) => {
          const existingRec = recordByRoll.get(st.boardRoll);
          if (existingRec) return existingRec;
          return {
            studentId: st.id,
            studentName: st.name,
            classRoll: st.classRoll,
            boardRoll: st.boardRoll,
            regNumber: st.regNumber,
            section: st.section as Section,
            status: 'not_marked' as AttendanceStatus
          };
        });

        // Include any students on the sheets not in base roster
        matchedSheets.forEach(sh => {
          sh.entries.forEach(r => {
            if (!mergedEntries.some(m => m.boardRoll === r.boardRoll)) {
              mergedEntries.push({ ...r, section: sh.section });
            }
          });
        });

        loadedEntries = mergedEntries;
      } else {
        setExistingSheet(null);
        // Initialize every student as 'not_marked' (never silently Present or Absent!)
        loadedEntries = students.map((st: any) => ({
          studentId: st.id,
          studentName: st.name,
          classRoll: st.classRoll,
          boardRoll: st.boardRoll,
          regNumber: st.regNumber,
          section: st.section as Section,
          status: 'not_marked' as AttendanceStatus
        }));
      }

      // B9: restore unsaved marks from this device when the draft is
      // newer than the saved server sheet (or no sheet exists yet).
      // Draft rows only apply to students on the current roster.
      const draft = readAttendanceDraft(getAttendanceDraftKey());
      if (draft && draft.savedAt > sheetUpdatedAtMs && draft.entries.length > 0) {
        const draftByRoll = new Map(draft.entries.map(e => [e.boardRoll, e]));
        const restored = loadedEntries.map(entry => draftByRoll.get(entry.boardRoll) || entry);
        const hasUnsavedMarks = restored.some(
          (entry, idx) => entry.status !== loadedEntries[idx].status
        );
        if (hasUnsavedMarks) {
          setSheetEntries(restored);
          setSaveFeedback({
            type: 'warning',
            message: t('attendance.toastDraftMarks')
          });
          return;
        }
      }
      setSheetEntries(loadedEntries);
    } catch {
      setSaveFeedback({
        type: 'error',
        message: t('attendance.toastNetworkLoad')
      });
    } finally {
      setIsLoadingRoster(false);
    }
  };

  useEffect(() => {
    loadRosterAndSheet();
  }, [
    selectedCollege,
    selectedDept,
    selectedSemester,
    selectedShift,
    selectedSections,
    attendanceDate,
    selectedSubjectCode,
    selectedPeriodLabel
  ]);

  // Load Monthly Attendance when in monthly view
  const loadMonthlyAttendance = async () => {
    setIsLoadingMonthly(true);
    try {
      const params = new URLSearchParams({
        college: selectedCollege,
        department: selectedDept,
        semester: String(selectedSemester),
        shift: selectedShift,
        // Both-sections view: comma-separated sections (server merges).
        section: selectedSections.join(','),
        month: String(selectedMonth),
        year: String(selectedYear),
        subjectCode: monthlySubjectFilter
      });

      const res = await apiFetch(`/api/attendance/monthly?${params.toString()}`, {
        headers: getAuthHeaders()
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setMonthlyData({
          calendarDays: data.calendarDays || [],
          studentRows: data.studentRows || [],
          summary: data.summary || {
            totalStudents: 0,
            totalRecordedSessions: 0,
            recordedDatesCount: 0,
            totalPresentMarks: 0,
            totalAbsentMarks: 0,
            totalNotMarkedMarks: 0,
            overallAttendancePercentage: null
          }
        });
      } else {
        showToast(data.error || t('attendance.toastMonthlyFailed'));
      }
    } catch {
      showToast(t('attendance.toastMonthlyFetchFailed'));
    } finally {
      setIsLoadingMonthly(false);
    }
  };

  useEffect(() => {
    if (viewMode === 'monthly') {
      loadMonthlyAttendance();
    }
  }, [
    viewMode,
    selectedCollege,
    selectedDept,
    selectedSemester,
    selectedShift,
    selectedSections,
    selectedMonth,
    selectedYear,
    monthlySubjectFilter
  ]);

  // Toggle or set individual student attendance status
  const setStudentStatus = (boardRoll: string, status: AttendanceStatus) => {
    setSheetEntries(prev =>
      prev.map(rec => (rec.boardRoll === boardRoll ? { ...rec, status } : rec))
    );
  };

  const togglePresentCheckbox = (boardRoll: string, currentStatus: AttendanceStatus) => {
    // Checking the box marks Present; unchecking returns to Not Marked (never silently Absent)
    const nextStatus: AttendanceStatus = currentStatus === 'present' ? 'not_marked' : 'present';
    setStudentStatus(boardRoll, nextStatus);
  };

  const handleConfirmSelectAllPresent = () => {
    setSheetEntries(prev => prev.map(r => ({ ...r, status: 'present' })));
    setShowSelectAllConfirm(false);
    showToast(t('attendance.toastMarkedAll').replace('{n}', String(sheetEntries.length)));
  };

  const handleResetAllToNotMarked = () => {
    setSheetEntries(prev => prev.map(r => ({ ...r, status: 'not_marked' })));
    showToast(t('attendance.toastReset'));
  };

  // Save or Update Attendance Sheet
  const handleSaveAttendanceSheet = async (allowUpdate = false) => {
    if (!selectedPeriodLabel) {
      setSaveFeedback({
        type: 'error',
        message: t('attendance.toastSelectPeriod')
      });
      showToast(t('attendance.toastSelectPeriodFirst'));
      return;
    }
    if (sheetEntries.length === 0) {
      setSaveFeedback({
        type: 'error',
        message: t('attendance.toastEmptySheet')
      });
      return;
    }

    setIsSavingSheet(true);
    setSaveFeedback(null);
    try {
      // Server sheets are one per section, so a both-sections view saves
      // one sheet per section — entries are grouped by the section stamped
      // on each row when the roster loaded (legacy rows without one fall
      // back to the first selected section).
      const entriesBySection = new Map<Section, AttendanceRecordEntry[]>();
      for (const entry of sheetEntries) {
        const sec = (entry.section && selectedSections.includes(entry.section)
          ? entry.section
          : selectedSections[0]) as Section;
        const list = entriesBySection.get(sec) || [];
        list.push(entry);
        entriesBySection.set(sec, list);
      }

      const savedSections: Section[] = [];
      let lastSavedSheet: AttendanceSheet | null = null;
      for (const [sec, entries] of entriesBySection) {
        if (entries.length === 0) continue;
        const sectionSheet = allCohortSheets.find(
          sh =>
            sh.section === sec &&
            sh.date === attendanceDate &&
            sh.subjectCode === selectedSubjectObj.code &&
            sh.periodLabel.toLowerCase() === selectedPeriodLabel.toLowerCase()
        );
        const res = await apiFetch('/api/attendance/sheets', {
          method: 'POST',
          headers: getAuthHeaders(),
          body: JSON.stringify({
            college: selectedCollege,
            department: selectedDept,
            semester: selectedSemester,
            shift: selectedShift,
            section: sec,
            date: attendanceDate,
            subjectCode: selectedSubjectObj.code,
            subjectName: selectedSubjectObj.name,
            periodLabel: selectedPeriodLabel,
            entries,
            allowUpdate: allowUpdate || Boolean(sectionSheet)
          })
        });

        const data = await res.json();
        if (res.status === 409 && data.existingSheet) {
          setExistingSheet(data.existingSheet);
          setSaveFeedback({
            type: 'warning',
            message:
              data.error ||
              t('attendance.toastConflict').replace('{sec}', sec)
          });
          return;
        }

        if (!res.ok || !data.success) {
          setSaveFeedback({
            type: 'error',
            message: data.error || t('attendance.toastSaveFailed').replace('{sec}', sec)
          });
          return;
        }

        savedSections.push(sec);
        lastSavedSheet = data.sheet;
      }

      if (savedSections.length === 0) {
        setSaveFeedback({
          type: 'error',
          message: t('attendance.toastEmptySheet')
        });
        return;
      }

      if (lastSavedSheet) setExistingSheet(lastSavedSheet);
      const savedLabel = sectionsLabel(savedSections);
      setSaveFeedback({
        type: 'success',
        message: t('attendance.toastSaved').replace('{label}', savedLabel)
      });
      showToast(t('attendance.toastSaved').replace('{label}', savedLabel));
      // B9: the marks are saved — clear the device draft so it cannot
      // resurrect stale marks, and skip the one persist write that the
      // reload below would otherwise trigger.
      suppressDraftWriteRef.current = true;
      try {
        localStorage.removeItem(getAttendanceDraftKey());
      } catch {
        // ignore storage errors
      }
      loadRosterAndSheet();
    } catch {
      setSaveFeedback({
        type: 'error',
        message: t('attendance.toastSaveError')
      });
    } finally {
      setIsSavingSheet(false);
    }
  };

  // Handle Roster Image/PDF Upload for OCR
  const handleOcrFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setOcrError(null);
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 15 * 1024 * 1024) {
      setOcrError(t('attendance.toastFileTooBig'));
      return;
    }

    setOcrFileName(file.name);
    setOcrMimeType(file.type || (file.name.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg'));

    const reader = new FileReader();
    reader.onload = () => {
      setOcrDataUrl(reader.result as string);
    };
    reader.readAsDataURL(file);
  };

  const handleRunRosterOcr = async () => {
    if (!ocrDataUrl && !ocrRawText.trim()) {
      setOcrError(t('attendance.toastNoFile'));
      return;
    }

    setIsExtractingOcr(true);
    setOcrError(null);
    try {
      const res = await apiFetch('/api/attendance/roster-ocr', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          college: selectedCollege,
          department: selectedDept,
          semester: selectedSemester,
          shift: selectedShift,
          // A roster file belongs to ONE section (picked in the modal).
          section: ocrTargetSection,
          fileName: ocrFileName,
          mimeType: ocrMimeType,
          fileDataUrl: ocrDataUrl || undefined,
          rawText: ocrRawText.trim() || undefined
        })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        setOcrError(
          data.error ||
            t('attendance.toastOcrFailed')
        );
        return;
      }

      setOcrCandidates(data.candidates || []);
      setOcrSummary(data.summary || null);
      setOcrWarnings(Array.isArray(data.warnings) ? data.warnings : []);
      showToast(t('attendance.toastOcrDetected').replace('{n}', String(data.candidates?.length || 0)));
    } catch {
      setOcrError(t('attendance.toastOcrNetwork'));
    } finally {
      setIsExtractingOcr(false);
    }
  };

  const handleUpdateOcrCandidate = (
    tempId: string,
    field: 'classRoll' | 'boardRoll' | 'regNumber' | 'name',
    value: string
  ) => {
    setOcrCandidates(prev =>
      prev.map(c => {
        if (c.tempId !== tempId) return c;
        const updated = { ...c, [field]: value };
        const missingName = !updated.name || updated.name.trim().length < 2;
        const missingRoll = !updated.boardRoll || updated.boardRoll.trim().length < 4;
        return {
          ...updated,
          confidence: missingName || missingRoll ? 'uncertain' : 'high',
          matchStatus:
            missingName || missingRoll
              ? 'invalid_missing_fields'
              : updated.matchStatus === 'invalid_missing_fields'
                ? 'new_student'
                : updated.matchStatus,
          warning: missingName || missingRoll ? t('attendance.toastInvalidCandidate') : undefined
        };
      })
    );
  };

  const handleRemoveOcrCandidate = (tempId: string) => {
    setOcrCandidates(prev => prev.filter(c => c.tempId !== tempId));
  };

  const handleRemoveOcrDuplicates = () => {
    const seenRolls = new Set<string>();
    const deduplicated: OcrExtractedStudentCandidate[] = [];
    for (const c of ocrCandidates) {
      const key = c.boardRoll.trim();
      if (key && seenRolls.has(key)) continue;
      if (key) seenRolls.add(key);
      deduplicated.push({
        ...c,
        matchStatus: c.matchStatus === 'duplicate_in_file' ? 'new_student' : c.matchStatus
      });
    }
    const removedCount = ocrCandidates.length - deduplicated.length;
    setOcrCandidates(deduplicated);
    showToast(
      removedCount > 0
        ? t('attendance.toastDupRemoved').replace('{n}', String(removedCount))
        : t('attendance.toastNoDup')
    );
  };

  const handleAddBlankOcrRow = () => {
    setOcrCandidates(prev => [
      ...prev,
      {
        tempId: `manual_${Date.now()}`,
        classRoll: String(prev.length + 1).padStart(2, '0'),
        boardRoll: '',
        regNumber: '',
        name: '',
        confidence: 'uncertain',
        matchStatus: 'invalid_missing_fields',
        warning: t('attendance.toastBlankRowWarning')
      }
    ]);
  };

  const handleConfirmMergeRoster = async () => {
    const validCandidates = ocrCandidates.filter(
      c =>
        c.name.trim().length >= 2 &&
        c.boardRoll.trim().length >= 4 &&
        c.matchStatus !== 'duplicate_in_file'
    );
    if (validCandidates.length === 0) {
      setOcrError(t('attendance.toastNoValid'));
      return;
    }

    setIsMergingRoster(true);
    setOcrError(null);
    try {
      const res = await apiFetch('/api/attendance/roster/merge', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          college: selectedCollege,
          department: selectedDept,
          semester: selectedSemester,
          shift: selectedShift,
          // Merged students join ONE section (picked in the modal).
          section: ocrTargetSection,
          students: validCandidates
        })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        setOcrError(data.error || t('attendance.toastMergeFailed'));
        return;
      }

      showToast(data.message || t('attendance.toastMergeDefault'));
      setShowOcrModal(false);
      setOcrCandidates([]);
      setOcrSummary(null);
      setOcrWarnings([]);
      setOcrDataUrl('');
      setOcrRawText('');
      setOcrFileName('');
      // B9: merged — clear the unmerged-OCR draft for this class.
      try {
        localStorage.removeItem(getOcrDraftKey());
      } catch {
        // ignore storage errors
      }
      await loadRosterAndSheet();
    } catch {
      setOcrError(t('attendance.toastMergeNetwork'));
    } finally {
      setIsMergingRoster(false);
    }
  };

  // Filtered daily records
  const filteredDailyRecords = useMemo(() => {
    const q = searchFilter.trim().toLowerCase();
    if (!q) return sheetEntries;
    return sheetEntries.filter(
      r =>
        r.studentName.toLowerCase().includes(q) ||
        r.boardRoll.toLowerCase().includes(q) ||
        r.classRoll.toLowerCase().includes(q) ||
        (r.regNumber && r.regNumber.toLowerCase().includes(q))
    );
  }, [sheetEntries, searchFilter]);

  // Daily summary metrics
  const dailyStats = useMemo(() => {
    const total = sheetEntries.length;
    const present = sheetEntries.filter(r => r.status === 'present').length;
    const absent = sheetEntries.filter(r => r.status === 'absent').length;
    const notMarked = sheetEntries.filter(r => r.status === 'not_marked').length;
    const markedCount = present + absent;
    const percentage = markedCount > 0 ? Math.round((present / markedCount) * 100) : null;
    return { total, present, absent, notMarked, markedCount, percentage };
  }, [sheetEntries]);

  // Export Monthly Attendance CSV
  const handleExportMonthlyCsv = () => {
    if (!monthlyData || monthlyData.studentRows.length === 0) {
      showToast(t('attendance.toastNoExport'));
      return;
    }

    const calDays = monthlyData.calendarDays;
    const headers = [
      'Class Roll',
      'Student Name',
      'Section',
      'Board Roll',
      'Reg Number',
      ...calDays.map(d => `${d.dayOfMonth} ${MONTH_NAMES[selectedMonth - 1].slice(0, 3)}`),
      'Present',
      'Absent',
      'Not Marked',
      'Recorded Sessions',
      'Attendance %'
    ];

    const csvRows = [headers.join(',')];
    for (const row of monthlyData.studentRows) {
      const dayCells = calDays.map(d => {
        const cell = row.dailyStatuses[d.date];
        const st = cell?.status;
        if (st === 'present') return 'P';
        if (st === 'absent') return 'A';
        if (st === 'not_marked') return 'NM';
        if (st === 'holiday') return 'OFF';
        return '-';
      });
      const line = [
        `"${row.classRoll}"`,
        `"${row.studentName.replace(/"/g, '""')}"`,
        `"${row.section || ''}"`,
        `"${row.boardRoll}"`,
        `"${row.regNumber}"`,
        ...dayCells,
        row.presentCount,
        row.absentCount,
        row.notMarkedCount,
        row.recordedSessionsCount,
        row.attendancePercentage !== null ? `${row.attendancePercentage}%` : 'N/A'
      ];
      csvRows.push(line.join(','));
    }

    const blob = new Blob([csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Attendance_${selectedDept}_Sem${selectedSemester}_${selectedShift}_${selectedSections.join('-')}_${MONTH_NAMES[selectedMonth - 1]}_${selectedYear}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(t('attendance.toastExported'));
  };

  return (
    <div className="space-y-4">
      {/* Attendance Header & View Switcher */}
      <div className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl bg-blue-600 text-white flex items-center justify-center shadow-xs">
                <CheckSquare aria-hidden="true" className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm sm:text-base font-bold text-text-primary">
                  {t('attendance.title')}
                </h2>
                <p className="text-[11px] text-slate-500">
                  {t('attendance.subtitle')}
                </p>
              </div>
            </div>
          </div>

          {/* Sub-navigation: Daily Sheet | Monthly Matrix | Saved Sheets */}
          <div className="flex rounded-xl bg-slate-100 p-1 self-start sm:self-auto">
            <button
              type="button"
              onClick={() => setViewMode('daily')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                viewMode === 'daily'
                  ? 'bg-surface text-blue-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t('attendance.dailySheet')}
            </button>
            <button
              type="button"
              onClick={() => setViewMode('monthly')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                viewMode === 'monthly'
                  ? 'bg-surface text-blue-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t('attendance.monthlyMatrix')}
            </button>
            <button
              type="button"
              onClick={() => setViewMode('history')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                viewMode === 'history'
                  ? 'bg-surface text-blue-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t('attendance.savedSheets')} ({allCohortSheets.length})
            </button>
          </div>
        </div>

        {/* Reusable Class & Session Selectors */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-100">
          <SearchableCollegeSelect
            value={selectedCollege}
            onChange={(name) => setSelectedCollege(name)}
            label={t('attendance.collegeLabel')}
          />
          <SearchableDepartmentSelect
            value={selectedDept}
            onChange={(name) => setSelectedDept(name)}
            label={t('attendance.deptLabel')}
          />
        </div>

        {/* Semester 1st-8th */}
        <div>
          <div className="flex items-center justify-between mb-1.5">
            <label className="text-xs font-bold text-text-primary">
              {t('attendance.semesterLabel')}
            </label>
            <span className="text-[11px] text-slate-500">
              {t('attendance.authorizedSemesters')} {userProfile.semestersTaught?.map(s => semOrdinal(s)).join(', ') || t('attendance.authorizedAll')}
            </span>
          </div>
          <div className="grid grid-cols-4 sm:grid-cols-8 gap-1.5">
            {semestersList.map(sem => {
              const isSelected = selectedSemester === sem;
              const isAuthorized = userProfile.semestersTaught?.includes(sem);
              return (
                <button
                  key={sem}
                  type="button"
                  onClick={() => setSelectedSemester(sem)}
                  className={`py-1.5 px-1 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                    isSelected
                      ? 'bg-blue-600 text-white shadow-xs'
                      : isAuthorized
                        ? 'bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100'
                        : 'bg-slate-50 text-slate-500 border border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {semOrdinal(sem)}
                </button>
              );
            })}
          </div>
        </div>

        {/* Shift, Section, Date, Subject/Period */}
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 pt-2 border-t border-slate-100">
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              {t('attendance.shiftLabelPrefix')}{activeShiftSchedule.firstPeriodStartTime}{t('attendance.shiftLabelSuffix')}
            </label>
            <div className="flex rounded-xl bg-slate-100 p-0.5">
              {shiftsList.map(sh => (
                <button
                  key={sh}
                  type="button"
                  onClick={() => handleAttendanceShiftChange(sh)}
                  className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                    selectedShift === sh
                      ? 'bg-surface text-blue-700 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {shiftName(sh)}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              {t('teacher.sectionLabel')}
            </label>
            <div className="flex rounded-xl bg-slate-100 p-0.5">
              {sectionsList.map(sec => (
                <button
                  key={sec}
                  type="button"
                  onClick={() => toggleSection(sec)}
                  className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                    selectedSections.includes(sec)
                      ? 'bg-surface text-blue-700 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {sec}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setSelectedSections([...sectionsList])}
                className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                  selectedSections.length === sectionsList.length
                    ? 'bg-surface text-blue-700 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {t('teacher.both')}
              </button>
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-600 mb-1">
              {t('attendance.dateLabel')}
            </label>
            <input
              type="date"
              value={attendanceDate}
              onChange={e => setAttendanceDate(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl text-text-primary font-semibold focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-[11px] font-semibold text-slate-600">
                {t('attendance.periodLabel')}
              </label>
              <button
                type="button"
                onClick={() => setShowScheduleConfigModal(true)}
                className="text-[10px] font-bold text-blue-700 hover:text-blue-900 flex items-center gap-0.5 cursor-pointer"
                title={t('attendance.timingsTitleAttr')}
              >
                <Sliders aria-hidden="true" className="w-3 h-3" />
                <span>{t('attendance.timings')}</span>
              </button>
            </div>
            <select
              value={selectedPeriodLabel}
              onChange={e => setSelectedPeriodLabel(e.target.value)}
              className={`w-full px-2.5 py-1.5 text-xs border rounded-xl font-bold truncate focus:outline-none focus:ring-1 focus:ring-blue-500 ${
                selectedPeriodLabel
                  ? 'bg-slate-50 border-slate-200 text-text-primary'
                  : 'bg-amber-50/70 border-amber-300 text-amber-900'
              }`}
              title={t('attendance.selectPeriodTitleAttr')}
            >
              <option value="">{t('routine.selectPeriodPlaceholder')}</option>
              {shiftPeriodOptions.map(opt => (
                <option key={opt.periodNumber} value={opt.label}>
                  {opt.label} ({opt.slot.durationMinutes}{t('schedule.minShort')}{opt.slot.isManuallyEdited ? ' · ' + t('attendance.customTag') : ''})
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* 8. Automatic Subject Suggestion from Central Catalog */}
        <div className="pt-2 border-t border-slate-100">
          <CatalogSubjectSelect
            technology={selectedDept}
            regulation={selectedRegulation}
            onRegulationChange={(reg) => setSelectedRegulation(reg)}
            semester={selectedSemester}
            selectedCode={selectedSubjectCode}
            selectedName={selectedSubjectName}
            onSelect={(sel) => {
              if (sel) {
                setSelectedSubjectCode(sel.code);
                setSelectedSubjectName(sel.name);
              } else {
                setSelectedSubjectCode('');
                setSelectedSubjectName('');
              }
            }}
            label={t('attendance.subjectLabel')}
            compact
          />
        </div>
      </div>

      {/* ===================================================================== */}
      {/* VIEW 1: DAILY ATTENDANCE SHEET                                         */}
      {/* ===================================================================== */}
      {viewMode === 'daily' && (
        <div className="space-y-3">
          {/* Status Banner if Existing Sheet Loaded */}
          {existingSheet ? (
            <div className="bg-teal-50 border border-teal-200 rounded-2xl p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
              <div className="flex items-start gap-2">
                <CheckCircle2 aria-hidden="true" className="w-4 h-4 text-teal-600 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold text-teal-950">
                    {t('attendance.sheetLoaded')} ({existingSheet.date} · {existingSheet.periodLabel})
                  </span>
                  <p className="text-[11px] text-teal-800 mt-0.5">
                    {t('attendance.lastSavedBy').replace('{name}', existingSheet.teacherName).replace('{time}', new Date(existingSheet.updatedAt).toLocaleString('en-GB'))}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowAuditModal(true)}
                className="px-2.5 py-1.5 rounded-lg bg-surface hover:bg-teal-100 text-teal-800 border border-teal-200 font-semibold flex items-center gap-1 self-start sm:self-auto shrink-0 cursor-pointer"
              >
                <History aria-hidden="true" className="w-3.5 h-3.5" />
                <span>{t('attendance.auditLog')} ({existingSheet.auditTrail?.length || 1})</span>
              </button>
            </div>
          ) : (
            <div className="bg-blue-50/70 border border-blue-200/80 rounded-2xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 text-blue-900">
                <Calendar aria-hidden="true" className="w-4 h-4 text-blue-600 shrink-0" />
                <span>
                  {t('attendance.newSheet').replace('{date}', attendanceDate).replace('{code}', selectedSubjectObj.code).replace('{name}', selectedSubjectObj.name).replace('{period}', selectedPeriodLabel)}
                </span>
              </div>
            </div>
          )}

          {/* Save Feedback Banner */}
          {saveFeedback && (
            <div
              className={`p-3 rounded-2xl border text-xs flex items-center justify-between gap-2 ${
                saveFeedback.type === 'success'
                  ? 'bg-green-50 border-green-200 text-green-900'
                  : saveFeedback.type === 'warning'
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : 'bg-rose-50 border-rose-200 text-rose-900'
              }`}
            >
              <div className="flex items-center gap-2">
                {saveFeedback.type === 'success' ? (
                  <CheckCircle2 aria-hidden="true" className="w-4 h-4 text-green-600 shrink-0" />
                ) : (
                  <AlertTriangle aria-hidden="true" className="w-4 h-4 text-amber-600 shrink-0" />
                )}
                <span className="font-semibold">{saveFeedback.message}</span>
              </div>
              <button
                type="button"
                onClick={() => setSaveFeedback(null)}
                aria-label="Dismiss"
                className="text-slate-400 hover:text-slate-700 font-bold px-1"
              >
                ✕
              </button>
            </div>
          )}

          {/* KPI Summary Strip + Action Controls */}
          <div className="bg-surface rounded-2xl border border-slate-200 p-3.5 shadow-xs space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/80">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">
                  {t('attendance.totalRoster')}
                </span>
                <span className="text-base font-bold text-text-primary font-mono">
                  {dailyStats.total}
                </span>
              </div>

              <div className="p-2.5 rounded-xl bg-green-50/70 border border-green-200/80">
                <span className="text-[10px] font-bold uppercase tracking-wider text-green-700 block">
                  {t('attendance.present')} (✓)
                </span>
                <span className="text-base font-bold text-green-700 font-mono">
                  {dailyStats.present}
                </span>
              </div>

              <div className="p-2.5 rounded-xl bg-rose-50/70 border border-rose-200/80">
                <span className="text-[10px] font-bold uppercase tracking-wider text-rose-700 block">
                  {t('attendance.absent')} (✗)
                </span>
                <span className="text-base font-bold text-rose-700 font-mono">
                  {dailyStats.absent}
                </span>
              </div>

              <div className="p-2.5 rounded-xl bg-amber-50/70 border border-amber-200/80">
                <span className="text-[10px] font-bold uppercase tracking-wider text-amber-700 block">
                  {t('attendance.notMarked')}
                </span>
                <span className="text-base font-bold text-amber-700 font-mono">
                  {dailyStats.notMarked}
                </span>
              </div>

              <div className="col-span-2 sm:col-span-1 p-2.5 rounded-xl bg-blue-50/70 border border-blue-200/80">
                <span className="text-[10px] font-bold uppercase tracking-wider text-blue-700 block">
                  {t('attendance.markedRate')}
                </span>
                <span className="text-base font-bold text-blue-700 font-mono">
                  {dailyStats.percentage !== null ? `${dailyStats.percentage}%` : '—'}
                </span>
              </div>
            </div>

            {/* Action Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
              <div className="relative flex-1 min-w-[180px] max-w-xs">
                <Search aria-hidden="true" className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                <input
                  type="text"
                  value={searchFilter}
                  onChange={e => setSearchFilter(e.target.value)}
                  placeholder={t('attendance.searchPlaceholder')}
                  className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {/* Upload Student List (Image/PDF OCR) */}
                <button
                  type="button"
                  onClick={() => {
                    setOcrError(null);
                    setShowOcrModal(true);
                  }}
                  className="px-3 py-1.5 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Upload aria-hidden="true" className="w-3.5 h-3.5" />
                  <span>{t('attendance.uploadList')}</span>
                </button>

                {/* Select All Present (Requires explicit confirmation) */}
                <button
                  type="button"
                  onClick={() => setShowSelectAllConfirm(true)}
                  disabled={sheetEntries.length === 0}
                  className="px-3 py-1.5 rounded-xl bg-green-50 hover:bg-green-100 text-green-700 border border-green-200 text-xs font-bold flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <CheckSquare aria-hidden="true" className="w-3.5 h-3.5" />
                  <span>{t('attendance.selectAllPresent')}</span>
                </button>

                {/* Clear / Reset All to Not Marked */}
                <button
                  type="button"
                  onClick={handleResetAllToNotMarked}
                  disabled={sheetEntries.length === 0}
                  className="px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
                >
                  {t('attendance.resetUnmarked')}
                </button>
              </div>
            </div>
          </div>

          {/* Student Attendance Table */}
          <div className="bg-surface rounded-2xl border border-slate-200 overflow-hidden shadow-xs">
            {isLoadingRoster ? (
              <div className="p-8 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                <RefreshCw aria-hidden="true" className="w-4 h-4 animate-spin text-blue-600" />
                <span>{t('attendance.loadingRoster')}</span>
              </div>
            ) : filteredDailyRecords.length === 0 ? (
              <div className="p-8 text-center space-y-2">
                <Users aria-hidden="true" className="w-9 h-9 text-slate-300 mx-auto" />
                <h3 className="text-sm font-bold text-text-primary">
                  {t('attendance.noStudentsTitle')}
                </h3>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  {t('attendance.noStudentsDesc').replace('{sem}', String(selectedSemester)).replace('{shift}', shiftName(selectedShift)).replace('{sections}', sectionsLabel(selectedSections))}
                </p>
                <button
                  type="button"
                  onClick={() => setShowOcrModal(true)}
                  className="mt-2 inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 text-white text-xs font-bold shadow-xs hover:bg-blue-700 cursor-pointer"
                >
                  <Upload aria-hidden="true" className="w-3.5 h-3.5" />
                  <span>{t('attendance.uploadListButton')}</span>
                </button>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                    <tr>
                      <th className="py-2.5 px-3 w-16">{t('teacher.thClassRoll')}</th>
                      <th className="py-2.5 px-3">{t('teacher.thStudentName')}</th>
                      <th className="py-2.5 px-3">{t('teacher.thSection')}</th>
                      <th className="py-2.5 px-3 font-mono">{t('teacher.thBoardRoll')}</th>
                      <th className="py-2.5 px-3 font-mono hidden sm:table-cell">{t('teacher.thRegNumber')}</th>
                      <th className="py-2.5 px-3 text-center">{t('attendance.present')} (✓)</th>
                      <th className="py-2.5 px-3 text-right">{t('attendance.thStatus')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredDailyRecords.map(rec => {
                      const isPresent = rec.status === 'present';
                      const isAbsent = rec.status === 'absent';
                      const isNotMarked = rec.status === 'not_marked';

                      return (
                        <tr
                          key={rec.boardRoll}
                          className={`transition-colors ${
                            isPresent
                              ? 'bg-green-50/30 hover:bg-green-50/60'
                              : isAbsent
                                ? 'bg-rose-50/30 hover:bg-rose-50/60'
                                : 'hover:bg-slate-50/80'
                          }`}
                        >
                          <td className="py-2.5 px-3 font-mono font-bold text-slate-800">
                            {rec.classRoll}
                          </td>
                          <td className="py-2.5 px-3 font-semibold text-text-primary">
                            {rec.studentName}
                          </td>
                          <td className="py-2.5 px-3">
                            {rec.section ? (
                              <span className="inline-flex bg-blue-50 text-blue-700 text-[10px] font-bold px-2 py-0.5 rounded-full border border-blue-200">
                                Sec {rec.section}
                              </span>
                            ) : (
                              <span className="text-slate-300">—</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 font-mono font-semibold text-blue-700">
                            {rec.boardRoll}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-slate-500 hidden sm:table-cell">
                            {rec.regNumber || '—'}
                          </td>

                          {/* Explicit Present Checkbox */}
                          <td className="py-2.5 px-3 text-center">
                            <button
                              type="button"
                              onClick={() => togglePresentCheckbox(rec.boardRoll, rec.status)}
                              aria-label={`Mark ${rec.studentName} Present`}
                              className={`w-6 h-6 rounded-lg inline-flex items-center justify-center border transition-all cursor-pointer ${
                                isPresent
                                  ? 'bg-green-600 border-green-600 text-white shadow-xs'
                                  : 'bg-surface border-slate-300 text-transparent hover:border-green-500'
                              }`}
                            >
                              <Check aria-hidden="true" className="w-4 h-4 stroke-[3]" />
                            </button>
                          </td>

                          {/* Explicit 3-State Status Controls */}
                          <td className="py-2.5 px-3 text-right">
                            <div className="inline-flex items-center gap-1 bg-slate-100 p-0.5 rounded-xl border border-slate-200/80">
                              <button
                                type="button"
                                onClick={() => setStudentStatus(rec.boardRoll, 'present')}
                                className={`px-2 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer ${
                                  isPresent
                                    ? 'bg-green-600 text-white shadow-xs'
                                    : 'text-slate-600 hover:text-green-700'
                                }`}
                              >
                                {t('attendance.present')}
                              </button>
                              <button
                                type="button"
                                onClick={() => setStudentStatus(rec.boardRoll, 'absent')}
                                className={`px-2 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer ${
                                  isAbsent
                                    ? 'bg-rose-600 text-white shadow-xs'
                                    : 'text-slate-600 hover:text-rose-700'
                                }`}
                              >
                                {t('attendance.absent')}
                              </button>
                              <button
                                type="button"
                                onClick={() => setStudentStatus(rec.boardRoll, 'not_marked')}
                                className={`px-2 py-1 rounded-lg text-[11px] font-semibold transition-all cursor-pointer ${
                                  isNotMarked
                                    ? 'bg-amber-500 text-white shadow-xs'
                                    : 'text-slate-500 hover:text-slate-800'
                                }`}
                              >
                                {t('attendance.notMarked')}
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Bottom Save Bar */}
            {sheetEntries.length > 0 && (
              <div className="p-3.5 bg-slate-50 border-t border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="text-xs text-slate-600">
                  <span>
                    {t('attendance.summary')} <strong className="text-green-700">{dailyStats.present} {t('attendance.present')}</strong> ·{' '}
                    <strong className="text-rose-700">{dailyStats.absent} {t('attendance.absent')}</strong> ·{' '}
                    <strong className="text-amber-700">{dailyStats.notMarked} {t('attendance.notMarked')}</strong>
                  </span>
                  {dailyStats.notMarked > 0 && (
                    <span className="block text-[11px] text-slate-500 mt-0.5">
                      {t('attendance.summaryNote')}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 self-end sm:self-auto">
                  <button
                    type="button"
                    disabled={isSavingSheet}
                    onClick={() => handleSaveAttendanceSheet(Boolean(existingSheet))}
                    className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-xs flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <CheckCircle2 aria-hidden="true" className="w-4 h-4" />
                    <span>
                      {isSavingSheet
                        ? t('attendance.saving')
                        : existingSheet
                          ? t('attendance.updateSheet')
                          : t('attendance.saveSheet')}
                    </span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* VIEW 2: MONTHLY ATTENDANCE MATRIX                                      */}
      {/* ===================================================================== */}
      {viewMode === 'monthly' && (
        <div className="space-y-3">
          {/* Month / Year / Subject Filter Bar */}
          <div className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-text-primary">
                  {t('attendance.monthlyTitle')} ({monthName(selectedMonth)} {selectedYear})
                </h3>
                <p className="text-[11px] text-slate-500">
                  {t('attendance.monthlySub').replace('{sem}', String(selectedSemester)).replace('{dept}', selectedDept).replace('{shift}', shiftName(selectedShift)).replace('{sections}', sectionsLabel(selectedSections))}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={selectedMonth}
                  onChange={e => setSelectedMonth(Number(e.target.value))}
                  className="px-2.5 py-1.5 text-xs font-bold bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
                >
                  {MONTH_NAMES.map((m, idx) => (
                    <option key={m} value={idx + 1}>
                      {monthName(idx + 1)}
                    </option>
                  ))}
                </select>

                <select
                  value={selectedYear}
                  onChange={e => setSelectedYear(Number(e.target.value))}
                  className="px-2.5 py-1.5 text-xs font-bold bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
                >
                  {[2024, 2025, 2026, 2027].map(yr => (
                    <option key={yr} value={yr}>
                      {yr}
                    </option>
                  ))}
                </select>

                <select
                  value={monthlySubjectFilter}
                  onChange={e => setMonthlySubjectFilter(e.target.value)}
                  className="px-2.5 py-1.5 text-xs font-semibold bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
                >
                  <option value="all">{t('attendance.allSubjects')}</option>
                  {Array.from(
                    new Map(
                      [
                        ...(selectedSubjectCode && selectedSubjectName
                          ? [{ code: selectedSubjectCode, name: selectedSubjectName }]
                          : []),
                        ...allCohortSheets
                          .filter(sh => sh.subjectCode && sh.subjectName)
                          .map(sh => ({ code: sh.subjectCode, name: sh.subjectName }))
                      ].map(item => [item.code, item])
                    ).values()
                  ).map(s => (
                    <option key={s.code} value={s.code}>
                      {s.code} - {s.name}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  onClick={handleExportMonthlyCsv}
                  className="px-3 py-1.5 rounded-xl bg-teal-50 hover:bg-teal-100 text-teal-800 border border-teal-200 text-xs font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Download aria-hidden="true" className="w-3.5 h-3.5" />
                  <span>{t('attendance.exportCsv')}</span>
                </button>

                <button
                  type="button"
                  onClick={() => window.print()}
                  className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Printer aria-hidden="true" className="w-3.5 h-3.5" />
                  <span>{t('attendance.print')}</span>
                </button>
              </div>
            </div>

            {/* Legend & Monthly Summary */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-[11px]">
              <div className="flex flex-wrap items-center gap-3">
                <span className="inline-flex items-center gap-1">
                  <span className="w-4 h-4 rounded bg-green-100 text-green-800 font-bold inline-flex items-center justify-center text-[10px]">
                    P
                  </span>
                  <span>{t('attendance.present')}</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="w-4 h-4 rounded bg-rose-100 text-rose-800 font-bold inline-flex items-center justify-center text-[10px]">
                    A
                  </span>
                  <span>{t('attendance.absent')}</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="w-4 h-4 rounded bg-amber-100 text-amber-800 font-bold inline-flex items-center justify-center text-[10px]">
                    NM
                  </span>
                  <span>{t('attendance.notMarked')}</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="w-4 h-4 rounded bg-slate-200 text-slate-600 font-bold inline-flex items-center justify-center text-[9px]">
                    OFF
                  </span>
                  <span>{t('attendance.legendHoliday')}</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="w-4 h-4 rounded bg-slate-50 border border-slate-200 text-slate-400 inline-flex items-center justify-center text-[10px]">
                    ·
                  </span>
                  <span>{t('attendance.legendNoSession')}</span>
                </span>
              </div>

              <div className="font-semibold text-slate-600">
                {t('attendance.recordedSessions').replace('{month}', monthName(selectedMonth))}{' '}
                <strong className="text-blue-700 font-mono">
                  {monthlyData?.summary?.totalRecordedSessions || 0}
                </strong>
                {monthlyData?.summary?.overallAttendancePercentage !== null &&
                  monthlyData?.summary?.overallAttendancePercentage !== undefined && (
                    <span className="ml-3">
                      {t('attendance.classAvg')}{' '}
                      <strong className="text-green-700 font-mono">
                        {monthlyData.summary.overallAttendancePercentage}%
                      </strong>
                    </span>
                  )}
              </div>
            </div>
          </div>

          {/* Monthly Matrix Table */}
          <div className="bg-surface rounded-2xl border border-slate-200 overflow-hidden shadow-xs">
            {isLoadingMonthly ? (
              <div className="p-8 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                <RefreshCw aria-hidden="true" className="w-4 h-4 animate-spin text-blue-600" />
                <span>{t('attendance.compiling')}</span>
              </div>
            ) : !monthlyData || monthlyData.studentRows.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                {t('attendance.noStudentsMonthly')}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[11px] border-collapse">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-bold">
                    <tr>
                      <th className="py-2 px-2.5 sticky left-0 bg-slate-50 z-10 border-r border-slate-200">
                        {t('attendance.thRollStudent')}
                      </th>
                      {monthlyData.calendarDays.map(calDay => (
                        <th
                          key={calDay.date}
                          className={`py-1.5 px-1 text-center font-mono min-w-[26px] border-r border-slate-100 ${
                            calDay.isWeeklyOff
                              ? 'bg-slate-200/70 text-slate-500'
                              : calDay.recordedSheetsCount > 0
                                ? 'bg-blue-50/80 text-blue-800'
                                : 'text-slate-400'
                          }`}
                          title={`${calDay.date} (${calDay.weekdayShort}) - ${
                            calDay.isWeeklyOff
                              ? t('attendance.tipHoliday')
                              : calDay.recordedSheetsCount > 0
                                ? t('attendance.tipSessions').replace('{n}', String(calDay.recordedSheetsCount))
                                : t('attendance.tipNoSession')
                          }`}
                        >
                          <div>{calDay.dayOfMonth}</div>
                          <div className="text-[8px] font-normal">
                            {calDay.weekdayShort.slice(0, 2)}
                          </div>
                        </th>
                      ))}
                      <th className="py-2 px-2 text-center bg-green-50 text-green-800 font-mono">
                        P
                      </th>
                      <th className="py-2 px-2 text-center bg-rose-50 text-rose-800 font-mono">
                        A
                      </th>
                      <th className="py-2 px-2 text-center bg-amber-50 text-amber-800 font-mono">
                        NM
                      </th>
                      <th className="py-2 px-2.5 text-right bg-slate-100 text-text-primary font-mono">
                        {t('attendance.ratePercent')}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {monthlyData.studentRows.map(row => (
                      <tr key={row.boardRoll} className="hover:bg-slate-50/80">
                        <td className="py-2 px-2.5 sticky left-0 bg-surface z-10 border-r border-slate-200 whitespace-nowrap">
                          <div className="font-bold text-text-primary">
                            <span className="font-mono text-slate-500 mr-1.5">#{row.classRoll}</span>
                            {row.studentName}
                            {row.section && (
                              <span className="ml-1.5 inline-flex bg-blue-50 text-blue-700 text-[9px] font-bold px-1.5 py-px rounded-full border border-blue-200 align-middle">
                                Sec {row.section}
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] font-mono text-blue-600">
                            {t('attendance.rollLabel')} {row.boardRoll}
                          </div>
                        </td>

                        {monthlyData.calendarDays.map(calDay => {
                          const cell = row.dailyStatuses[calDay.date];
                          const status = cell?.status;
                          return (
                            <td
                              key={calDay.date}
                              className={`py-1.5 px-1 text-center font-mono border-r border-slate-100 ${
                                status === 'holiday' ? 'bg-slate-100/80' : ''
                              }`}
                            >
                              {status === 'present' && (
                                <span className="inline-flex items-center justify-center w-5 h-5 rounded bg-green-100 text-green-800 font-bold text-[10px]">
                                  P
                                </span>
                              )}
                              {status === 'absent' && (
                                <span className="inline-flex items-center justify-center w-5 h-5 rounded bg-rose-100 text-rose-800 font-bold text-[10px]">
                                  A
                                </span>
                              )}
                              {status === 'not_marked' && (
                                <span className="inline-flex items-center justify-center w-5 h-5 rounded bg-amber-100 text-amber-800 font-bold text-[9px]">
                                  NM
                                </span>
                              )}
                              {status === 'holiday' && (
                                <span className="text-[9px] text-slate-400 font-semibold">
                                  OFF
                                </span>
                              )}
                              {(!status || status === 'no_session') && (
                                <span className="text-slate-300">·</span>
                              )}
                            </td>
                          );
                        })}

                        <td className="py-2 px-2 text-center font-mono font-bold text-green-700 bg-green-50/40">
                          {row.presentCount}
                        </td>
                        <td className="py-2 px-2 text-center font-mono font-bold text-rose-700 bg-rose-50/40">
                          {row.absentCount}
                        </td>
                        <td className="py-2 px-2 text-center font-mono font-semibold text-amber-700 bg-amber-50/40">
                          {row.notMarkedCount}
                        </td>
                        <td className="py-2 px-2.5 text-right font-mono font-bold bg-slate-50/70">
                          {row.attendancePercentage !== null ? (
                            <span
                              className={
                                row.attendancePercentage >= 75
                                  ? 'text-green-700'
                                  : 'text-rose-600'
                              }
                            >
                              {row.attendancePercentage}%
                            </span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* VIEW 3: SAVED SHEETS HISTORY FOR THIS COHORT                           */}
      {/* ===================================================================== */}
      {viewMode === 'history' && (
        <div className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-text-primary">
                {t('attendance.savedSheetsTitle')} ({allCohortSheets.length})
              </h3>
              <p className="text-[11px] text-slate-500">
                {t('attendance.savedSheetsDesc')}
              </p>
            </div>
          </div>

          {allCohortSheets.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-400">
              {t('attendance.noSheets')}
            </div>
          ) : (
            <div className="space-y-2">
              {allCohortSheets.map(sh => {
                const pCount = sh.entries.filter(r => r.status === 'present').length;
                const aCount = sh.entries.filter(r => r.status === 'absent').length;
                const nmCount = sh.entries.filter(r => r.status === 'not_marked').length;
                return (
                  <div
                    key={sh.id}
                    className="p-3 rounded-xl border border-slate-200 hover:border-blue-300 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs transition-all"
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded">
                          {sh.date}
                        </span>
                        <span className="font-bold text-text-primary">
                          {sh.subjectCode} - {sh.subjectName}
                        </span>
                        <span className="text-[11px] text-slate-500">
                          {sh.periodLabel}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 mt-1">
                        {t('attendance.recordedBy').replace('{name}', sh.teacherName).replace('{p}', String(pCount)).replace('{a}', String(aCount)).replace('{nm}', String(nmCount))}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setAttendanceDate(sh.date);
                        setSelectedSubjectCode(sh.subjectCode);
                        setSelectedPeriodLabel(sh.periodLabel);
                        setViewMode('daily');
                      }}
                      className="px-3 py-1.5 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-700 font-bold text-xs self-start sm:self-auto cursor-pointer"
                    >
                      {t('attendance.openSheet')}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL 1: EXPLICIT CONFIRMATION FOR "SELECT ALL PRESENT"                */}
      {/* ===================================================================== */}
      {showSelectAllConfirm && (
        <Modal
          onClose={() => setShowSelectAllConfirm(false)}
          labelledBy="attendance-select-all-title"
          panelClassName="bg-surface rounded-2xl max-w-md w-full p-5 space-y-4 shadow-xl border border-slate-200"
          overlayClassName="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
        >
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-green-100 text-green-700 flex items-center justify-center shrink-0">
                <CheckSquare aria-hidden="true" className="w-5 h-5" />
              </div>
              <div>
                <h3 id="attendance-select-all-title" className="text-sm font-bold text-text-primary">
                  {t('attendance.confirmAllTitle')}
                </h3>
                <p className="text-xs text-slate-500">
                  {attendanceDate} · {selectedSubjectObj.name}
                </p>
              </div>
            </div>

            <p className="text-xs text-slate-600 leading-relaxed bg-slate-50 p-3 rounded-xl border border-slate-200">
              {t('attendance.confirmAllBody').replace('{n}', String(sheetEntries.length)).replace('{sem}', String(selectedSemester)).replace('{shift}', shiftName(selectedShift)).replace('{sections}', sectionsLabel(selectedSections))}
            </p>

            <div className="flex gap-2 justify-end">
              <button
                type="button"
                onClick={() => setShowSelectAllConfirm(false)}
                className="px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 cursor-pointer"
              >
                {t('teacher.cancel')}
              </button>
              <button
                type="button"
                onClick={handleConfirmSelectAllPresent}
                className="px-4 py-2 rounded-xl bg-green-600 hover:bg-green-700 text-white text-xs font-bold shadow-xs cursor-pointer"
              >
                {t('attendance.yesMarkAll')}
              </button>
            </div>
        </Modal>
      )}

      {/* ===================================================================== */}
      {/* MODAL 2: UPLOAD STUDENT LIST FROM IMAGE / PDF (OCR PREVIEW & EDIT)     */}
      {/* ===================================================================== */}
      {showOcrModal && (
        <Modal
          onClose={() => setShowOcrModal(false)}
          labelledBy="attendance-ocr-title"
          panelClassName="bg-surface rounded-2xl max-w-2xl w-full p-5 space-y-4 shadow-2xl border border-slate-200 my-8 max-h-[90vh] overflow-y-auto"
          overlayClassName="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
          showCloseButton={false}
        >
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-blue-100 text-blue-700 flex items-center justify-center">
                  <Sparkles aria-hidden="true" className="w-4 h-4" />
                </div>
                <div>
                  <h3 id="attendance-ocr-title" className="text-sm font-bold text-text-primary">
                    {t('attendance.ocrTitle')}
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    {t('attendance.ocrSubtitle').replace('{sem}', String(selectedSemester)).replace('{shift}', shiftName(selectedShift)).replace('{section}', ocrTargetSection)}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowOcrModal(false)}
                className="text-slate-400 hover:text-slate-700 font-bold text-lg p-1 cursor-pointer"
               aria-label="Close">
                ✕
              </button>
            </div>

            {/* Roster belongs to ONE section — a roster file is one class's list */}
            <div className="flex items-center gap-2 text-xs">
              <label className="font-semibold text-text-primary shrink-0">
                {t('attendance.rosterSectionLabel')}
              </label>
              <select
                value={ocrTargetSection}
                onChange={e => setOcrTargetSection(e.target.value as Section)}
                className="px-2.5 py-1.5 text-xs font-bold bg-slate-50 border border-slate-200 rounded-xl text-text-primary"
              >
                {selectedSections.map(sec => (
                  <option key={sec} value={sec}>{t('teacher.sectionWord')} {sec}</option>
                ))}
              </select>
              <span className="text-[11px] text-slate-500">{t('attendance.rosterSectionHint')}</span>
            </div>

            {/* Step 1: Upload File or Paste Roster Text */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
                <label className="block text-xs font-bold text-text-primary">
                  {t('attendance.optionA')}
                </label>
                <input
                  type="file"
                  accept="image/*,.pdf"
                  onChange={handleOcrFileChange}
                  className="w-full text-xs text-slate-600 file:mr-2 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-blue-50 file:text-blue-700 cursor-pointer"
                />
                {ocrFileName && (
                  <p className="text-[11px] text-blue-700 font-semibold truncate">
                    {t('attendance.selectedFile')} {ocrFileName}
                  </p>
                )}
              </div>

              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
                <label className="block text-xs font-bold text-text-primary">
                  {t('attendance.optionB')}
                </label>
                <textarea
                  rows={3}
                  value={ocrRawText}
                  onChange={e => setOcrRawText(e.target.value)}
                  placeholder={'01 | 542880 | 1502187320 | Nusrat Jahan\n02 | 542891 | 1502187342 | Tanvir Ahmed'}
                  className="w-full px-2.5 py-1.5 text-[11px] font-mono bg-surface border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={handleRunRosterOcr}
                disabled={isExtractingOcr}
                className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Sparkles aria-hidden="true" className="w-3.5 h-3.5" />
                <span>{isExtractingOcr ? t('attendance.extracting') : t('attendance.extractPreview')}</span>
              </button>

              <button
                type="button"
                onClick={handleAddBlankOcrRow}
                className="px-3 py-1.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-700 flex items-center gap-1 cursor-pointer"
              >
                <UserPlus aria-hidden="true" className="w-3.5 h-3.5" />
                <span>{t('attendance.addRowManually')}</span>
              </button>
            </div>

            {ocrError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2">
                <AlertTriangle aria-hidden="true" className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold block">{t('attendance.ocrNotice')}</span>
                  <span>{ocrError}</span>
                </div>
              </div>
            )}

            {/* Step 2: Preview & Edit Extracted Candidates */}
            {ocrCandidates.length > 0 && (
              <div className="space-y-3 pt-2 border-t border-slate-100">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span className="font-bold text-text-primary">
                      {t('attendance.previewTitle')} ({ocrCandidates.length})
                    </span>
                    {ocrSummary && (
                      <>
                        <span className="px-2 py-0.5 rounded-full bg-teal-50 text-teal-800 border border-teal-200 font-semibold">
                          {t('attendance.matchedExisting')} {ocrSummary.matchedExistingCount}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-blue-50 text-blue-800 border border-blue-200 font-semibold">
                          {t('attendance.newStudents')} {ocrSummary.newStudentCount}
                        </span>
                      </>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={handleRemoveOcrDuplicates}
                    className="px-2.5 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-[11px] font-bold cursor-pointer"
                  >
                    {t('attendance.removeDuplicates')}
                  </button>
                </div>

                {ocrWarnings.length > 0 && (
                  <div className="mt-2 space-y-1">
                    {ocrWarnings.map((w, i) => (
                      <p key={i} className="text-[11px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                        {w}
                      </p>
                    ))}
                  </div>
                )}
                <div className="overflow-x-auto border border-slate-200 rounded-xl max-h-64 overflow-y-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold sticky top-0">
                      <tr>
                        <th className="py-2 px-2 w-16">{t('teacher.thClassRoll')}</th>
                        <th className="py-2 px-2">{t('teacher.thStudentName')} *</th>
                        <th className="py-2 px-2 w-28">{t('teacher.thBoardRoll')} *</th>
                        <th className="py-2 px-2 w-32">{t('teacher.thRegNumber')}</th>
                        <th className="py-2 px-2">{t('attendance.thMatchStatus')}</th>
                        <th className="py-2 px-2 text-right">{t('attendance.thRemove')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {ocrCandidates.map(c => {
                        const isDup = c.matchStatus === 'duplicate_in_file';
                        const isUncertain =
                          c.matchStatus === 'invalid_missing_fields' || c.confidence === 'uncertain';
                        const isMatched = c.matchStatus === 'matched_existing';

                        return (
                          <tr
                            key={c.tempId}
                            className={
                              isDup
                                ? 'bg-rose-50/50'
                                : isUncertain
                                  ? 'bg-amber-50/50'
                                  : 'bg-surface'
                            }
                          >
                            <td className="py-1.5 px-2">
                              <input
                                type="text"
                                value={c.classRoll}
                                onChange={e =>
                                  handleUpdateOcrCandidate(c.tempId, 'classRoll', e.target.value)
                                }
                                className="w-14 px-1.5 py-1 text-xs font-mono bg-slate-50 border border-slate-200 rounded"
                              />
                            </td>
                            <td className="py-1.5 px-2">
                              <input
                                type="text"
                                value={c.name}
                                onChange={e =>
                                  handleUpdateOcrCandidate(c.tempId, 'name', e.target.value)
                                }
                                placeholder={t('attendance.studentNamePlaceholder')}
                                className="w-full px-2 py-1 text-xs bg-slate-50 border border-slate-200 rounded font-semibold text-text-primary"
                              />
                            </td>
                            <td className="py-1.5 px-2">
                              <input
                                type="text"
                                value={c.boardRoll}
                                onChange={e =>
                                  handleUpdateOcrCandidate(c.tempId, 'boardRoll', e.target.value)
                                }
                                placeholder={t('attendance.boardRollPlaceholder')}
                                className="w-24 px-1.5 py-1 text-xs font-mono bg-slate-50 border border-slate-200 rounded text-blue-700 font-bold"
                              />
                            </td>
                            <td className="py-1.5 px-2">
                              <input
                                type="text"
                                value={c.regNumber}
                                onChange={e =>
                                  handleUpdateOcrCandidate(c.tempId, 'regNumber', e.target.value)
                                }
                                placeholder={t('attendance.regPlaceholder')}
                                className="w-28 px-1.5 py-1 text-xs font-mono bg-slate-50 border border-slate-200 rounded"
                              />
                            </td>
                            <td className="py-1.5 px-2">
                              {isDup ? (
                                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">
                                  {t('attendance.duplicateRoll')}
                                </span>
                              ) : isUncertain ? (
                                <span
                                  className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800"
                                  title={c.warning}
                                >
                                  {t('attendance.needsReview')}
                                </span>
                              ) : isMatched ? (
                                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-teal-100 text-teal-800">
                                  {t('attendance.existingProfile')}
                                </span>
                              ) : (
                                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-100 text-blue-800">
                                  {t('attendance.newRosterEntry')}
                                </span>
                              )}
                            </td>
                            <td className="py-1.5 px-2 text-right">
                              <button
                                type="button"
                                onClick={() => handleRemoveOcrCandidate(c.tempId)}
                                className="p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                                aria-label="Remove row"
                                title="Remove row"
                              >
                                <Trash2 aria-hidden="true" className="w-3.5 h-3.5" />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <div className="flex items-center justify-between pt-2">
                  <p className="text-[11px] text-slate-500">
                    {t('attendance.mergeNote')}
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowOcrModal(false)}
                      className="px-3 py-2 rounded-xl border border-slate-200 text-xs font-semibold text-slate-600"
                    >
                      {t('teacher.cancel')}
                    </button>
                    <button
                      type="button"
                      disabled={isMergingRoster}
                      onClick={handleConfirmMergeRoster}
                      className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-xs cursor-pointer disabled:opacity-50"
                    >
                      {isMergingRoster ? t('attendance.merging') : t('attendance.confirmAdd')}
                    </button>
                  </div>
                </div>
              </div>
            )}
        </Modal>
      )}

      {/* ===================================================================== */}
      {/* MODAL 3: ATTENDANCE SHEET AUDIT LOG                                    */}
      {/* ===================================================================== */}
      {showAuditModal && existingSheet && (
        <Modal
          onClose={() => setShowAuditModal(false)}
          labelledBy="attendance-audit-title"
          panelClassName="bg-surface rounded-2xl max-w-md w-full p-5 space-y-4 shadow-xl border border-slate-200"
          overlayClassName="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
          showCloseButton={false}
        >
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <div className="flex items-center gap-2">
                <History aria-hidden="true" className="w-4 h-4 text-blue-600" />
                <h3 id="attendance-audit-title" className="text-sm font-bold text-text-primary">
                  {t('attendance.auditTitle')}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowAuditModal(false)}
                className="text-slate-400 hover:text-slate-700 font-bold"
               aria-label="Close">
                ✕
              </button>
            </div>

            <div className="space-y-2 max-h-60 overflow-y-auto text-xs">
              {(existingSheet.auditTrail || []).map((entry, idx) => (
                <div
                  key={idx}
                  className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-0.5"
                >
                  <div className="flex items-center justify-between font-bold text-text-primary">
                    <span className="capitalize">{entry.action} by {entry.performedBy}</span>
                    <span className="text-[10px] font-mono text-slate-500">
                      {new Date(entry.timestamp).toLocaleString('en-GB')}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600">{entry.summary}</p>
                </div>
              ))}
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setShowAuditModal(false)}
                className="px-4 py-1.5 rounded-xl bg-slate-900 text-white text-xs font-semibold cursor-pointer"
              >
                {t('routine.close')}
              </button>
            </div>
        </Modal>
      )}

      {/* Configurable Shift & Period Schedule Modal — editable in the
          main app again (user order 2026-11-29): verified teachers save
          to the server via requireScheduleConfigWriter; the admin panel
          (Routines) keeps the same option. */}
      <ShiftScheduleConfigModal
        isOpen={showScheduleConfigModal}
        onClose={() => setShowScheduleConfigModal(false)}
        initialShift={selectedShift}
        shiftSchedules={shiftSchedules}
        onSaveSchedule={saveShiftSchedule}
        onResetSchedule={resetShiftSchedule}
        onShiftChanged={nextShift => handleAttendanceShiftChange(nextShift)}
      />
    </div>
  );
};
