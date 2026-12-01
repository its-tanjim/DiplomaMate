import React, { useState, useEffect } from 'react';
import { useApp } from '../../context/AppContext';
import { apiFetch } from '../../services/apiClient';
import { useLanguage } from '../../context/LanguageContext';
import { SearchableCollegeSelect } from '../common/SearchableCollegeSelect';
import { SearchableDepartmentSelect } from '../common/SearchableDepartmentSelect';
import { CatalogSubjectSelect } from '../common/CatalogSubjectSelect';
import { SemesterNumber, Shift, Section, TeacherProfile, CatalogRegulation } from '../../types';
import { sectionsForShift, isSectionInShift } from '../../utils/cohort';
import { 
  UserCheck, 
  Phone, 
  Mail, 
  Building2, 
  Cpu, 
  BookOpen, 
  Calendar, 
  ShieldCheck, 
  AlertTriangle, 
  CheckCircle2, 
  Clock, 
  MapPin, 
  Sparkles,
  ArrowRight,
  Info
} from 'lucide-react';

export const TeacherProfileSetupScreen: React.FC = () => {
  const {
    currentTeacherProfile,
    updateTeacherProfile,
    authToken,
    setActiveScreen,
    showToast
  } = useApp();

  const { t, lang } = useLanguage();

  // Display names for shifts and semester ordinals in the current
  // language; the stored values stay English (they are data).
  const shiftName = (s: Shift): string => (s === 'Morning' ? t('routine.shiftMorning') : t('routine.shiftDay'));
  const semOrdinal = (s: number): string => t(`teacher.ord${s}`);

  const [name, setName] = useState(currentTeacherProfile?.name || '');
  const [phone, setPhone] = useState(currentTeacherProfile?.phone || '');
  const [email, setEmail] = useState(currentTeacherProfile?.email || '');
  const [college, setCollege] = useState(currentTeacherProfile?.college || 'Dhaka Polytechnic Institute');
  const [department, setDepartment] = useState(currentTeacherProfile?.department || 'Computer Science and Technology (CST)');
  const [regulation, setRegulation] = useState<CatalogRegulation>(currentTeacherProfile?.regulation || '2022');
  const [designation, setDesignation] = useState(currentTeacherProfile?.designation || 'Senior Instructor');
  const [shift, setShift] = useState<Shift | 'Both'>(currentTeacherProfile?.shift || 'Morning');
  const [semestersTaught, setSemestersTaught] = useState<SemesterNumber[]>(
    currentTeacherProfile?.semestersTaught || [5, 6]
  );
  // Sections taught (v1.0.41): multi-select, filtered by the teacher's
  // shift (Morning → A1/B1, Day → A2/B2, Both → all 4). Defaults to both
  // sections of the shift — a teacher of a shift teaches both its
  // sections unless they narrow it down.
  const [sectionsTaught, setSectionsTaught] = useState<Section[]>(() => {
    const saved = (currentTeacherProfile?.sectionsTaught || []).filter(s => ['A1', 'B1', 'A2', 'B2'].includes(s));
    if (saved.length > 0) return saved;
    // No sections saved yet — default to both sections of the shift.
    const initialShift = currentTeacherProfile?.shift || 'Morning';
    return sectionsForShift(initialShift);
  });
  const [selectedSubjects, setSelectedSubjects] = useState<string[]>(
    currentTeacherProfile?.teachingSubjects || []
  );
  
  // Guide Teacher state
  const [isGuideTeacher, setIsGuideTeacher] = useState<boolean>(
    currentTeacherProfile?.isGuideTeacher || false
  );
  const [guideSemester, setGuideSemester] = useState<SemesterNumber>(
    currentTeacherProfile?.guideTeacherCohort?.semester || 6
  );
  const [guideShift, setGuideShift] = useState<Shift>(
    currentTeacherProfile?.guideTeacherCohort?.shift || 'Morning'
  );

  // Office & Contact info
  const [room, setRoom] = useState('');
  const [consultingHours, setConsultingHours] = useState('');

  // Error validation
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [isSaving, setIsSaving] = useState(false);

  const toggleSemester = (sem: SemesterNumber) => {
    setSemestersTaught(prev => 
      prev.includes(sem) ? prev.filter(s => s !== sem) : [...prev, sem].sort((a, b) => a - b)
    );
  };

  const toggleSection = (sec: Section) => {
    setSectionsTaught(prev =>
      prev.includes(sec) ? prev.filter(s => s !== sec) : [...prev, sec].sort()
    );
  };

  // Changing shift re-scopes the sections: keep only the sections that
  // belong to the new shift; if none survive, select the new shift's
  // sections (a teacher of a shift teaches both its sections by default).
  const handleShiftChange = (nextShift: Shift | 'Both') => {
    setShift(nextShift);
    setSectionsTaught(prev => {
      const kept = prev.filter(s => isSectionInShift(s, nextShift));
      return kept.length > 0 ? kept : sectionsForShift(nextShift);
    });
  };

  const validate = (): boolean => {
    const newErrors: Record<string, string> = {};

    if (!name.trim()) newErrors.name = t('teacherSetup.errName');
    
    // Validate BD phone format: 01XXXXXXXXX or +8801XXXXXXXXX
    const bdPhoneRegex = /^(?:\+?8801|01)[3-9]\d{8}$/;
    const cleanPhone = phone.replace(/[\s-]/g, '');
    if (!cleanPhone) {
      newErrors.phone = t('teacherSetup.errPhoneRequired');
    } else if (!bdPhoneRegex.test(cleanPhone)) {
      newErrors.phone = t('teacherSetup.errPhoneInvalid');
    }

    if (!college) newErrors.college = t('teacherSetup.errCollege');
    if (!department) newErrors.department = t('teacherSetup.errDepartment');
    if (semestersTaught.length === 0) newErrors.semesters = t('teacherSetup.errSemesters');
    if (sectionsTaught.length === 0) newErrors.sections = t('teacherSetup.errSections');
    if (selectedSubjects.length === 0) newErrors.subjects = t('teacherSetup.errSubjects');

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validate()) {
      showToast(t('teacherSetup.toastFixErrors'));
      return;
    }

    // Email is the one profile field that lives on the server (it is
    // what Google sign-in links by); PUT /api/teachers/profile does not
    // accept it, so a changed email goes through PATCH /api/me/email
    // first. A 400/409 rejection stops the save so the bad email is not
    // kept; a network failure carries on with the local save and says so.
    let emailSyncFailed = false;
    const oldEmail = (currentTeacherProfile?.email || '').trim();
    const newEmail = email.trim();
    if (newEmail.toLowerCase() !== oldEmail.toLowerCase() && authToken) {
      try {
        const res = await apiFetch('/api/me/email', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authToken}`
          },
          body: JSON.stringify({ email: newEmail })
        });
        const data = await res.json().catch(() => ({} as { error?: string }));
        if (!res.ok) {
          showToast(data?.error || t('teacherSetup.toastEmailFailed'));
          return;
        }
      } catch {
        emailSyncFailed = true;
      }
    }

    setIsSaving(true);
    try {
      const updatedData: Partial<TeacherProfile> = {
        name: name.trim(),
        phone: phone.trim(),
        email: email.trim(),
        college: college.trim(),
        department: department.trim(),
        designation: designation.trim(),
        shift,
        semestersTaught,
        sectionsTaught,
        teachingSubjects: selectedSubjects,
        isGuideTeacher,
        guideTeacherCohort: isGuideTeacher ? {
          semester: guideSemester,
          shift: guideShift
        } : undefined,
        isProfileComplete: true
      };

      const saveRes = await updateTeacherProfile(updatedData, {
        room,
        consultingHours
      });

      if (!saveRes.success) {
        // B7: the server rejected the save (400/409) or was
        // unreachable — stay on the form with the server message.
        showToast(saveRes.message);
        return;
      }

      if (emailSyncFailed) {
        showToast(t('teacherSetup.toastProfileSavedEmailFailed'));
      } else {
        showToast(t('teacherSetup.toastProfileComplete'));
      }
      setActiveScreen('home');
    } catch (err: any) {
      showToast(t('teacherSetup.toastUpdateError') + ' ' + (err.message || 'Server error'));
    } finally {
      setIsSaving(false);
    }
  };

  const isVerified = currentTeacherProfile?.verificationStatus === 'Verified';

  return (
    <div className="space-y-4 pb-12 max-w-xl mx-auto">
      {/* Top Banner */}
      <div className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-xl bg-teal-50 text-brand-teal flex items-center justify-center font-bold">
              <UserCheck aria-hidden="true" className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-base sm:text-lg font-bold text-text-primary">
                {t('teacherSetup.title')}
              </h1>
            </div>
          </div>

          {/* Verification Status Badge */}
          {isVerified ? (
            <span className="bg-green-50 text-green-700 border border-green-200 text-xs font-semibold px-2.5 py-1 rounded-full flex items-center gap-1 shrink-0">
              <CheckCircle2 aria-hidden="true" className="w-3.5 h-3.5 text-green-600" />
              <span>{t('teacher.verifiedFaculty')}</span>
            </span>
          ) : (
            <span className="bg-amber-50 text-amber-700 border border-amber-200 text-xs font-semibold px-2.5 py-1 rounded-full flex items-center gap-1 shrink-0">
              <AlertTriangle aria-hidden="true" className="w-3.5 h-3.5 text-amber-600" />
              <span>{t('teacherSetup.pendingReview')}</span>
            </span>
          )}
        </div>

        {!isVerified && (
          <div className="mt-3 p-2.5 rounded-xl bg-amber-50/70 border border-amber-200/80 text-xs text-amber-900 flex items-start gap-2">
            <Info aria-hidden="true" className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <span>
              {t('teacherSetup.pendingNoteA')} <strong>{t('teacherSetup.pendingStatus')}</strong> {t('teacherSetup.pendingNoteB')}
            </span>
          </div>
        )}
      </div>

      {/* Main Profile Form */}
      <form onSubmit={handleSave} className="space-y-4">
        {/* Section 1: Basic Information */}
        <div className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3">
          <h2 className="text-xs font-bold text-text-primary uppercase tracking-wider flex items-center gap-1.5 pb-2 border-b border-slate-100">
            <UserCheck aria-hidden="true" className="w-4 h-4 text-blue-600" />
            <span>{t('teacherSetup.sectionPersonal')}</span>
          </h2>

          <div>
            <label className="block text-xs font-semibold text-text-primary mb-1">
              {t('teacherSetup.fullName')} <span className="text-rose-500">*</span>
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('teacherSetup.fullNamePlaceholder')}
              className="w-full px-3 py-2 text-xs sm:text-sm bg-slate-50 border border-slate-200 rounded-xl text-text-primary focus:outline-none focus:ring-2 focus:ring-teal-500"
            />
            {errors.name && <p className="text-[11px] text-rose-500 mt-1">{errors.name}</p>}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-text-primary mb-1">
                {t('teacherSetup.phone')} <span className="text-rose-500">*</span>
              </label>
              <div className="relative">
                <Phone aria-hidden="true" className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-3" />
                <input
                  type="text"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder={t('teacherSetup.phonePlaceholder')}
                  className="w-full pl-9 pr-3 py-2 text-xs sm:text-sm bg-slate-50 border border-slate-200 rounded-xl text-text-primary focus:outline-none focus:ring-2 focus:ring-teal-500"
                />
              </div>
              {errors.phone && <p className="text-[11px] text-rose-500 mt-1">{errors.phone}</p>}
            </div>

            <div>
              <label className="block text-xs font-semibold text-text-primary mb-1">
                {t('teacherSetup.email')}
              </label>
              <div className="relative">
                <Mail aria-hidden="true" className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-3" />
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="faculty@dpi.gov.bd"
                  className="w-full pl-9 pr-3 py-2 text-xs sm:text-sm bg-slate-50 border border-slate-200 rounded-xl text-text-primary focus:outline-none focus:ring-2 focus:ring-teal-500"
                />
              </div>
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-text-primary mb-1">
              {t('teacherSetup.designation')} <span className="text-rose-500">*</span>
            </label>
            <select
              value={designation}
              onChange={(e) => setDesignation(e.target.value)}
              className="w-full px-3 py-2 text-xs sm:text-sm bg-slate-50 border border-slate-200 rounded-xl text-text-primary focus:outline-none focus:ring-2 focus:ring-teal-500"
            >
              <option value="Chief Instructor & Head of Dept">{t('teacherSetup.desigChief')}</option>
              <option value="Senior Instructor & Guide Teacher">{t('teacherSetup.desigSeniorGuide')}</option>
              <option value="Senior Instructor">{t('teacherSetup.desigSenior')}</option>
              <option value="Instructor (Tech)">{t('teacherSetup.desigInstructor')}</option>
              <option value="Junior Instructor">{t('teacherSetup.desigJunior')}</option>
              <option value="Workshop Superintendent">{t('teacherSetup.desigWorkshop')}</option>
              <option value="Craft Instructor">{t('teacherSetup.desigCraft')}</option>
              <option value="Guest Lecturer">{t('teacherSetup.desigGuest')}</option>
            </select>
          </div>
        </div>

        {/* Section 2: Institution & Department Selectors */}
        <div className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3">
          <h2 className="text-xs font-bold text-text-primary uppercase tracking-wider flex items-center gap-1.5 pb-2 border-b border-slate-100">
            <Building2 aria-hidden="true" className="w-4 h-4 text-blue-600" />
            <span>{t('teacherSetup.sectionInstitution')}</span>
          </h2>

          {/* Searchable College Autocomplete */}
          <SearchableCollegeSelect
            value={college}
            onChange={(name) => setCollege(name)}
            required
            error={errors.college}
          />

          {/* Searchable Department Autocomplete */}
          <SearchableDepartmentSelect
            value={department}
            onChange={(name) => {
              setDepartment(name);
              // Clear subjects on department change so teacher picks new curriculum
              setSelectedSubjects([]);
            }}
            required
            error={errors.department}
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-text-primary mb-1">
                {t('teacherSetup.shift')} <span className="text-rose-500">*</span>
              </label>
              <div className="flex gap-2">
                {(['Morning', 'Day', 'Both'] as const).map(s => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => handleShiftChange(s)}
                    className={`flex-1 py-1.5 text-xs font-semibold rounded-lg border transition-all ${
                      shift === s
                        ? 'bg-blue-50 border-blue-500 text-blue-700 shadow-xs'
                        : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    {s === 'Both' ? t('teacherSetup.shiftBoth') : shiftName(s)}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-text-primary mb-1">
                {t('teacherSetup.room')}
              </label>
              <div className="relative">
                <MapPin aria-hidden="true" className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-3" />
                <input
                  type="text"
                  value={room}
                  onChange={(e) => setRoom(e.target.value)}
                  placeholder={t('teacherSetup.roomPlaceholder')}
                  className="w-full pl-9 pr-3 py-2 text-xs sm:text-sm bg-slate-50 border border-slate-200 rounded-xl text-text-primary focus:outline-none focus:ring-2 focus:ring-teal-500"
                />
              </div>
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-text-primary mb-1">
              {t('teacherSetup.consulting')}
            </label>
            <div className="relative">
              <Clock aria-hidden="true" className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-3" />
              <input
                type="text"
                value={consultingHours}
                onChange={(e) => setConsultingHours(e.target.value)}
                placeholder={t('teacherSetup.consultingPlaceholder')}
                className="w-full pl-9 pr-3 py-2 text-xs sm:text-sm bg-slate-50 border border-slate-200 rounded-xl text-text-primary focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
          </div>
        </div>

        {/* Section 3: Semesters Taught & Curriculum Subjects */}
        <div className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3">
          <h2 className="text-xs font-bold text-text-primary uppercase tracking-wider flex items-center gap-1.5 pb-2 border-b border-slate-100">
            <BookOpen aria-hidden="true" className="w-4 h-4 text-teal-600" />
            <span>{t('teacherSetup.sectionSemesters')}</span>
          </h2>

          <div>
            <label className="block text-xs font-semibold text-text-primary mb-1.5">
              {t('teacherSetup.semestersTaught')} <span className="text-rose-500">*</span>
            </label>
            <div className="grid grid-cols-4 sm:grid-cols-8 gap-1.5">
              {([1, 2, 3, 4, 5, 6, 7, 8] as SemesterNumber[]).map(sem => {
                const isSelected = semestersTaught.includes(sem);
                return (
                  <button
                    key={sem}
                    type="button"
                    onClick={() => toggleSemester(sem)}
                    className={`py-2 text-xs font-bold rounded-xl border text-center transition-all ${
                      isSelected
                        ? 'bg-teal-500 border-teal-600 text-white shadow-xs'
                        : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    {t('teacherSetup.semLabel')} {sem}
                  </button>
                );
              })}
            </div>
            {errors.semesters && <p className="text-[11px] text-rose-500 mt-1">{errors.semesters}</p>}
          </div>

          <div>
            <label className="block text-xs font-semibold text-text-primary mb-1.5">
              {t('teacherSetup.sectionsTaught')} <span className="text-rose-500">*</span>
              <span className="font-normal text-slate-500"> — {shift === 'Both' ? t('teacherSetup.sectionsHintAll') : `${shiftName(shift)} ${t('teacherSetup.shiftWordLower')}: ${sectionsForShift(shift).join(lang === 'bn' ? ' ও ' : ' & ')}`}</span>
            </label>
            <div className="flex flex-wrap gap-1.5">
              {sectionsForShift(shift).map(sec => {
                const isSelected = sectionsTaught.includes(sec);
                return (
                  <button
                    key={sec}
                    type="button"
                    onClick={() => toggleSection(sec)}
                    className={`px-4 py-2 text-xs font-bold rounded-xl border transition-all ${
                      isSelected
                        ? 'bg-teal-500 border-teal-600 text-white shadow-xs'
                        : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    {t('teacher.sectionWord')} {sec}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] text-slate-500 mt-1">{t('teacherSetup.sectionsPickHint')}</p>
            {errors.sections && <p className="text-[11px] text-rose-500 mt-1">{errors.sections}</p>}
          </div>

          <div>
            <CatalogSubjectSelect
              technology={department}
              regulation={regulation}
              onRegulationChange={(reg) => setRegulation(reg)}
              semester={semestersTaught}
              isMulti={true}
              selectedSubjects={selectedSubjects}
              onMultiSelect={(nextSubjects) => setSelectedSubjects(nextSubjects)}
              label={t('teacherSetup.subjectsLabel')}
              required
            />
            {errors.subjects && <p className="text-[11px] text-rose-500 mt-1">{errors.subjects}</p>}
          </div>
        </div>

        {/* Section 4: Guide Teacher Cohort Allocation */}
        <div className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3">
          <div className="flex items-center justify-between pb-2 border-b border-slate-100">
            <div className="flex items-center gap-2">
              <ShieldCheck aria-hidden="true" className="w-4 h-4 text-green-600" />
              <h2 className="text-xs font-bold text-text-primary uppercase tracking-wider">
                {t('teacherSetup.sectionGuide')}
              </h2>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input
                type="checkbox"
                checked={isGuideTeacher}
                onChange={(e) => setIsGuideTeacher(e.target.checked)}
                className="sr-only peer"
              />
              <div className="w-9 h-5 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-surface after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-green-600"></div>
            </label>
          </div>

          {isGuideTeacher ? (
            <div className="space-y-3 bg-green-50/40 p-3 rounded-xl border border-green-100">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[11px] font-semibold text-text-primary mb-1">
                    {t('teacherSetup.guideSemester')}
                  </label>
                  <select
                    value={guideSemester}
                    onChange={(e) => setGuideSemester(Number(e.target.value) as SemesterNumber)}
                    className="w-full px-2 py-1.5 text-xs bg-surface border border-slate-200 rounded-lg text-text-primary"
                  >
                    {[1, 2, 3, 4, 5, 6, 7, 8].map(sem => (
                      <option key={sem} value={sem}>{semOrdinal(sem)} {t('teacher.semesterWord')}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-text-primary mb-1">
                    {t('teacherSetup.guideShift')}
                  </label>
                  <select
                    value={guideShift}
                    onChange={(e) => setGuideShift(e.target.value as Shift)}
                    className="w-full px-2 py-1.5 text-xs bg-surface border border-slate-200 rounded-lg text-text-primary"
                  >
                    <option value="Morning">{t('routine.shiftMorning')}</option>
                    <option value="Day">{t('routine.shiftDay')}</option>
                  </select>
                </div>
              </div>
              <p className="text-[11px] text-green-800">{t('teacherSetup.guideNote')}</p>
            </div>
          ) : (
            <p className="text-xs text-slate-500">
              {t('teacherSetup.guideOffNote')}
            </p>
          )}
        </div>

        {/* Action Buttons — v1.0.52: the Skip button is hidden while
            the Profile Edit gate is on (profileIncomplete): a gated
            teacher must complete the profile before the app unlocks. */}
        <div className="flex gap-3 pt-2">
          {currentTeacherProfile?.profileIncomplete !== true && (
          <button
            type="button"
            onClick={() => setActiveScreen('home')}
            className="flex-1 py-2.5 rounded-xl border border-slate-200 text-xs font-semibold text-slate-700 bg-surface hover:bg-slate-50 transition-colors"
          >
            {t('teacherSetup.skip')}
          </button>
          )}
          <button
            type="submit"
            disabled={isSaving}
            className="flex-2 py-2.5 rounded-xl bg-brand-teal hover:bg-teal-700 text-white text-xs font-bold flex items-center justify-center gap-2 shadow-md shadow-teal-700/20 transition-all cursor-pointer disabled:opacity-50"
          >
            {isSaving ? (
              <span>{t('teacherSetup.saving')}</span>
            ) : (
              <>
                <span>{t('teacherSetup.complete')}</span>
                <ArrowRight aria-hidden="true" className="w-4 h-4" />
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  );
};
