import React, { useEffect, useState } from 'react';
import { useApp } from '../../context/AppContext';
import { useLanguage } from '../../context/LanguageContext';
import { apiFetch } from '../../services/apiClient';
import { 
  POLYTECHNIC_COLLEGES, 
  DEPARTMENTS, 
  SESSIONS 
} from '../../data/mockData';
import { 
  Section, 
  SemesterNumber, 
  Shift, 
  StudentProfile 
} from '../../types';
import { SearchableCollegeSelect } from '../common/SearchableCollegeSelect';
import { SearchableDepartmentSelect } from '../common/SearchableDepartmentSelect';
import { CatalogSubjectSelect } from '../common/CatalogSubjectSelect';
import { EmailVerificationSection } from '../EmailVerificationSection';
import { 
  Edit3, 
  ShieldCheck, 
  LogOut, 
  Building2, 
  Layers, 
  Mail,
  Calendar,
  Home,
  ChevronRight,
  Info,
  BarChart3,
  IdCard,
  Hash,
  LayoutGrid,
  BookOpen,
  Phone
} from 'lucide-react';

// Bangla digits → ASCII + strip spaces/dashes, same as the signup form,
// so a roll/reg typed in Bangla digits validates and saves cleanly.
const BANGLA_DIGIT_MAP: Record<string, string> = {
  '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4',
  '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9'
};
const normalizeDigits = (val: string): string =>
  String(val || '')
    .trim()
    .replace(/[০-৯]/g, ch => BANGLA_DIGIT_MAP[ch] ?? ch)
    .replace(/[\s\-_]+/g, '');

// One details-grid cell: small light-blue icon tile + grey label + bold value.
// The cell surface uses the theme token (bg-surface) so dark mode stays
// readable; the icon tile follows the existing bg-blue-50 pattern.
const DetailCell: React.FC<{
  label: string;
  value: React.ReactNode;
  Icon: React.ComponentType<{ className?: string }>;
}> = ({ label, value, Icon }) => (
  <div className="p-3 bg-surface rounded-xl border border-slate-200 flex items-start gap-2.5">
    <div className="w-8 h-8 rounded-lg bg-blue-50 text-brand-blue flex items-center justify-center shrink-0">
      <Icon className="w-4 h-4" />
    </div>
    <div className="min-w-0">
      <span className="text-slate-400 font-medium block text-[11px]">{label}</span>
      <span className="text-text-primary font-bold text-sm mt-0.5 block">{value}</span>
    </div>
  </div>
);

export const ProfileScreen: React.FC = () => {
  const {
    userProfile,
    setUserProfile,
    accountType,
    isServerVerifiedAdmin,
    authToken,
    logout,
    setActiveScreen,
    showToast,
    updateStudentProfileFields
  } = useApp();
  const { t } = useLanguage();

  const [isEditing, setIsEditing] = useState(false);
  const [formData, setFormData] = useState<StudentProfile>(userProfile);
  const [isSavingEmail, setIsSavingEmail] = useState(false);
  // v1.0.50: whether the email in the open edit form was verified with
  // a code in this session. Seeded from the saved profile when the form
  // opens; cleared whenever the address is edited.
  const [editEmailVerified, setEditEmailVerified] = useState(false);

  // v1.0.49 profile completeness: registration number, phone, email
  // and enrolled subjects. Any missing item shows the banner + the
  // checklist below until everything is filled (students/captains
  // only — teachers have their own setup flow).
  const missingProfileItems: { key: string; label: string }[] =
    accountType === 'student' || accountType === 'class_captain'
      ? [
          ...(!(userProfile.regNumber || '').trim()
            ? [{ key: 'regNumber', label: t('profile.missingRegNumber') }]
            : []),
          ...(!(userProfile.phone || '').trim()
            ? [{ key: 'phone', label: t('profile.missingPhone') }]
            : []),
          // v1.0.50: email counts as complete ONLY when verified — a
          // missing address shows "Email address", an unverified one
          // shows "Verify your email".
          ...(!(userProfile.email || '').trim()
            ? [{ key: 'email', label: t('profile.missingEmail') }]
            : !userProfile.emailVerified
              ? [{ key: 'emailVerify', label: t('profile.missingEmailVerify') }]
              : []),
          ...(!(userProfile.enrolledSubjects || []).length
            ? [{ key: 'subjects', label: t('profile.missingSubjects') }]
            : []),
        ]
      : [];

  // v1.0.49 identity-edit budget (server-enforced): registration
  // number, board roll, section and shift share 3 edits in total.
  // The client only gates the form; the server counts and locks.
  const identityEditsUsed = userProfile.identityEditCount ?? 0;
  const identityEditsLeft = Math.max(0, 3 - identityEditsUsed);
  const identityLocked = identityEditsLeft === 0;

  // B17 — My Attendance (student view, GET /api/attendance/mine).
  // Read-only: the student's own marks as recorded by their teachers.
  const [myAttendance, setMyAttendance] = useState<Array<{
    date: string;
    subjectCode: string;
    subjectName: string;
    status: string;
    periodLabel?: string;
  }>>([]);
  const [attendanceLoading, setAttendanceLoading] = useState(false);
  const [attendanceError, setAttendanceError] = useState('');

  useEffect(() => {
    if (accountType !== 'student' && accountType !== 'class_captain') return;
    const tokenToUse = authToken || localStorage.getItem('diplomamate_auth_token');
    if (!tokenToUse) return;
    let cancelled = false;
    setAttendanceLoading(true);
    setAttendanceError('');
    apiFetch('/api/attendance/mine', {
      headers: { Authorization: `Bearer ${tokenToUse}` }
    })
      .then(async res => {
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok || !data.success || !Array.isArray(data.records)) {
          setAttendanceError(data?.error || t('profile.attendanceLoadFailed'));
          return;
        }
        const records = [...data.records].sort((a, b) =>
          String(b.date || '').localeCompare(String(a.date || ''))
        );
        setMyAttendance(records);
      })
      .catch(() => {
        if (!cancelled) setAttendanceError(t('profile.attendanceLoadFailedConnection'));
      })
      .finally(() => {
        if (!cancelled) setAttendanceLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accountType, authToken]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    // Never allow profile editing to escalate or alter accountType
    const newEmail = (formData.email || '').trim();
    const oldEmail = (userProfile.email || '').trim();
    const emailChanged = newEmail.toLowerCase() !== oldEmail.toLowerCase();
    const newSubjects = formData.enrolledSubjects || [];
    const oldSubjects = userProfile.enrolledSubjects || [];
    const subjectsChanged = JSON.stringify(newSubjects) !== JSON.stringify(oldSubjects);

    // Client-side format check before hitting the server.
    if (emailChanged && newEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
      showToast(t('profile.invalidEmail'));
      return;
    }

    // v1.0.50: a changed email must be verified with a code in this
    // session before it can be saved (the server re-checks). Other
    // fields save freely — an unchanged, unverified email never blocks
    // them; it is verified through the PATCH below only when the user
    // verified it here.
    if (emailChanged && newEmail && !editEmailVerified) {
      showToast(t('profile.errEmailNotVerified'));
      return;
    }
    const verifyExistingEmail = !emailChanged && newEmail && !userProfile.emailVerified && editEmailVerified;

    // The profile to keep locally once every server save succeeds.
    // Rolls/regs are normalized to ASCII digits so a value typed in
    // Bangla digits never stays raw in the local profile.
    const profileToSave: StudentProfile = {
      ...formData,
      boardRoll: normalizeDigits(formData.boardRoll || ''),
      regNumber: normalizeDigits(formData.regNumber || ''),
      accountType: userProfile.accountType
    };

    if (emailChanged || verifyExistingEmail) {
      // Email is one of the two profile fields that live on the server
      // (it is what Google sign-in links by), so a changed email goes
      // through PATCH /api/me/email.
      if (!authToken) {
        setUserProfile(profileToSave);
        setIsEditing(false);
        showToast(t('profile.savedDeviceEmailSignIn'));
        return;
      }
      setIsSavingEmail(true);
      try {
        const res = await apiFetch('/api/me/email', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authToken}`
          },
          body: JSON.stringify({ email: newEmail })
        });
        const data = await res.json().catch(() => ({} as { error?: string; email?: string }));
        if (!res.ok) {
          // Server rejected the email (invalid / already used by another
          // account / not verified): keep the old email and leave the form open so the
          // user can fix it.
          showToast(data?.error || t('profile.emailSaveFailed'));
          return;
        }
        profileToSave.email = data.email || newEmail;
        // v1.0.50: the server only accepts this PATCH with a fresh
        // verification, so the saved email is verified from now on.
        profileToSave.emailVerified = true;
      } catch {
        // Network failure: keep the new email locally and say the
        // server save did not happen.
        setUserProfile(profileToSave);
        setIsEditing(false);
        showToast(t('profile.savedDeviceEmailConnection'));
        return;
      } finally {
        setIsSavingEmail(false);
      }
    }

    // B1: name/phone/session/regulation/semester/shift/section (+ subjects) now
    // live on the server via PATCH /api/me/profile. Only the fields
    // that actually changed are sent. A 400/409 rejection (e.g. an
    // Approved captain changing section/shift/semester) leaves the form open
    // with the server message; a network failure keeps the values
    // locally and says so honestly.
    const profilePatch: {
      name?: string;
      phone?: string;
      session?: string;
      regulation?: string;
      semester?: number;
      shift?: Shift;
      section?: Section;
      enrolledSubjects?: { code: string; name: string }[];
      boardRoll?: string;
      regNumber?: string;
    } = {};
    if ((formData.name || '').trim() !== (userProfile.name || '').trim()) profilePatch.name = (formData.name || '').trim();
    if ((formData.phone || '').trim() !== (userProfile.phone || '').trim()) profilePatch.phone = (formData.phone || '').trim();
    if ((formData.session || '') !== (userProfile.session || '')) profilePatch.session = formData.session;
    if ((formData.regulation || '') !== (userProfile.regulation || '')) profilePatch.regulation = formData.regulation;
    if (formData.semester !== userProfile.semester) profilePatch.semester = formData.semester;
    if (formData.shift !== userProfile.shift) profilePatch.shift = formData.shift;
    if (formData.section !== userProfile.section) profilePatch.section = formData.section;
    if (subjectsChanged) profilePatch.enrolledSubjects = newSubjects;
    // v1.0.49 identity fields: board roll + registration number are
    // editable under the shared 3-edit budget (server-enforced). The
    // client only checks the format; the lock and uniqueness live on
    // the server, so a stale count can never bypass the lock.
    const cleanBoardRoll = normalizeDigits(formData.boardRoll || '');
    const cleanRegNumber = normalizeDigits(formData.regNumber || '');
    if (cleanBoardRoll !== normalizeDigits(userProfile.boardRoll || '')) {
      if (!/^\d{4,8}$/.test(cleanBoardRoll)) {
        showToast(t('profile.invalidBoardRoll'));
        return;
      }
      profilePatch.boardRoll = cleanBoardRoll;
    }
    if (cleanRegNumber !== normalizeDigits(userProfile.regNumber || '')) {
      if (cleanRegNumber && !/^\d{6,12}$/.test(cleanRegNumber)) {
        showToast(t('profile.invalidRegNumber'));
        return;
      }
      profilePatch.regNumber = cleanRegNumber;
    }

    if (Object.keys(profilePatch).length > 0) {
      if (!authToken) {
        setUserProfile(profileToSave);
        setIsEditing(false);
        showToast(t('profile.savedDeviceChangesSignIn'));
        return;
      }
      const res = await updateStudentProfileFields(profilePatch);
      if (!res.success) {
        // Server rejected the change (validation / captain cohort
        // guard): keep the form open so the user can fix it.
        showToast(res.message);
        return;
      }
    }

    setUserProfile(profileToSave);
    setIsEditing(false);
    showToast(t('profile.updatedSuccessfully'));
  };

  const openEditProfile = () => {
    if (accountType === 'teacher') {
      setActiveScreen('teacher_setup');
    } else {
      setFormData(userProfile);
      // v1.0.50: seed the form's verification state from the saved
      // profile — an already-verified address shows as verified until
      // it is edited.
      setEditEmailVerified(userProfile.emailVerified === true);
      setIsEditing(true);
    }
  };

  return (
    <div className="space-y-4 pb-8">
      {/* Breadcrumb + Edit Profile */}
      <div className="flex items-center justify-between gap-2">
        <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-sm min-w-0">
          <button
            type="button"
            onClick={() => setActiveScreen('home')}
            className="flex items-center gap-1.5 text-brand-blue font-semibold hover:underline cursor-pointer shrink-0"
          >
            <Home aria-hidden="true" className="w-4 h-4" />
            <span>{t('profile.dashboard')}</span>
          </button>
          <ChevronRight aria-hidden="true" className="w-4 h-4 text-slate-400 shrink-0" />
          <span className="font-semibold text-text-primary truncate">
            {accountType === 'teacher' ? t('profile.facultyProfile') : t('profile.studentProfile')}
          </span>
        </nav>

        {!isEditing && (
          <button
            onClick={openEditProfile}
            className="shrink-0 px-3 py-1.5 rounded-lg bg-brand-blue text-white text-xs font-semibold hover:bg-blue-700 transition-colors flex items-center gap-1.5 cursor-pointer shadow-xs"
          >
            <Edit3 aria-hidden="true" className="w-3.5 h-3.5" />
            <span>{accountType === 'teacher' ? t('profile.setupFacultyProfile') : t('profile.editProfile')}</span>
          </button>
        )}
      </div>

      {/* Class Captain Accreditation & Verification Card — students and
          captains only. Teachers never apply for captain, so the card is
          hidden for teacher accounts (their captain-approval queue lives
          on the Teacher Dashboard and is untouched). */}
      {accountType !== 'teacher' && (
      <div className="bg-surface rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-teal-50 text-brand-teal flex items-center justify-center font-bold">
              <ShieldCheck aria-hidden="true" className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-bold text-sm text-text-primary">{t('profile.captainVerification')}</h3>
            </div>
          </div>

          <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
            userProfile.captainVerificationStatus === 'Approved'
              ? 'bg-teal-100 text-brand-teal'
              : userProfile.captainVerificationStatus === 'Pending'
              ? 'bg-amber-100 text-amber-700'
              : userProfile.captainVerificationStatus === 'Rejected'
              ? 'bg-red-100 text-red-700'
              : 'bg-slate-100 text-slate-600'
          }`}>
            {userProfile.captainVerificationStatus}
          </span>
        </div>

        <div className="flex flex-col sm:flex-row gap-2 pt-1 border-t border-slate-100">
          <button
            onClick={() => setActiveScreen('captain_verification')}
            className="flex-1 py-2 px-3 rounded-xl bg-brand-teal hover:bg-teal-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 shadow-xs cursor-pointer"
          >
            <ShieldCheck aria-hidden="true" className="w-3.5 h-3.5" />
            <span>{userProfile.captainVerificationStatus === 'Approved' ? t('profile.viewCaptainAccreditation') : t('profile.applyCheckCaptainStatus')}</span>
          </button>

          {accountType === 'system_admin' && isServerVerifiedAdmin && (
            <button
              onClick={() => window.location.replace('https://admin.diplomamate.online/')}
              className="py-2 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold flex items-center justify-center gap-1 cursor-pointer"
            >
              <span>{t('profile.adminReviewPortal')}</span>
            </button>
          )}
        </div>
      </div>
      )}

      {isEditing ? (
        /* Edit Profile Form */
        <form onSubmit={handleSave} className="bg-surface rounded-2xl border border-slate-200 p-5 shadow-xs space-y-4">
          <h2 className="text-sm font-bold text-text-primary border-b border-slate-100 pb-2">
            {t('profile.editStudentInfo')}
          </h2>

          <div>
            <label className="block text-xs font-semibold text-text-primary mb-1">{t('profile.fullStudentName')}</label>
            <input
              type="text"
              required
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg text-text-primary focus:ring-2 focus:ring-brand-blue"
            />
          </div>

          <SearchableCollegeSelect
            value={formData.college}
            onChange={(name) => setFormData({ ...formData, college: name })}
            label={t('profile.college')}
            required
          />

          <SearchableDepartmentSelect
            value={formData.department}
            onChange={(name) => setFormData({ ...formData, department: name })}
            label={t('profile.department')}
            required
          />

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-text-primary mb-1">{t('profile.btebBoardRoll')}</label>
              <input
                type="text"
                readOnly={identityLocked}
                aria-readonly={identityLocked}
                value={formData.boardRoll}
                onChange={(e) => setFormData({ ...formData, boardRoll: e.target.value })}
                className={`w-full px-3 py-2 text-sm border rounded-lg text-text-primary ${identityLocked ? 'bg-slate-100 border-slate-200 cursor-not-allowed' : 'bg-slate-50 border-slate-200'}`}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-text-primary mb-1">{t('profile.registrationNo')}</label>
              <input
                type="text"
                readOnly={identityLocked}
                aria-readonly={identityLocked}
                value={formData.regNumber}
                onChange={(e) => setFormData({ ...formData, regNumber: e.target.value })}
                placeholder={t('profile.missingRegNumber')}
                className={`w-full px-3 py-2 text-sm border rounded-lg text-text-primary ${identityLocked ? 'bg-slate-100 border-slate-200 cursor-not-allowed' : 'bg-slate-50 border-slate-200'}`}
              />
            </div>
          </div>
          <p className="text-[11px] text-slate-500">
            {identityLocked ? t('profile.identityLocked') : `${t('profile.identityEditNote')} ${t('profile.identityEditsLeft').replace('{left}', String(identityEditsLeft))}`}
          </p>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div>
              <label className="block text-xs font-semibold text-text-primary mb-1">{t('profile.regulation')}</label>
              <select
                value={formData.regulation || '2022'}
                onChange={(e) => setFormData({ ...formData, regulation: e.target.value as '2016' | '2022' })}
                className="w-full px-2 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg text-text-primary font-semibold"
              >
                <option value="2022">{t('profile.reg2022')}</option>
                <option value="2016">{t('profile.reg2016')}</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-text-primary mb-1">{t('profile.semester18')}</label>
              <select
                value={formData.semester}
                onChange={(e) => setFormData({ ...formData, semester: Number(e.target.value) as SemesterNumber })}
                className="w-full px-2 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
              >
                {[1, 2, 3, 4, 5, 6, 7, 8].map(s => <option key={s} value={s}>{s}th</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-text-primary mb-1">{t('profile.section')}</label>
              <select
                value={formData.section}
                disabled={identityLocked}
                onChange={(e) => setFormData({ ...formData, section: e.target.value as Section })}
                className="w-full px-2 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg text-text-primary disabled:bg-slate-100 disabled:cursor-not-allowed"
              >
                {['A1', 'B1', 'A2', 'B2'].map(sec => <option key={sec} value={sec}>{sec}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-text-primary mb-1">{t('profile.shift')}</label>
              <select
                value={formData.shift}
                disabled={identityLocked}
                onChange={(e) => setFormData({ ...formData, shift: e.target.value as Shift })}
                className="w-full px-2 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg text-text-primary disabled:bg-slate-100 disabled:cursor-not-allowed"
              >
                <option value="Morning">{t('profile.morning')}</option>
                <option value="Day">{t('profile.day')}</option>
              </select>
            </div>
          </div>

          {/* Automatic Subject Suggestions from Central Catalog */}
          <div className="pt-1">
            <CatalogSubjectSelect
              technology={formData.department}
              regulation={formData.regulation || '2022'}
              onRegulationChange={(reg) => setFormData({ ...formData, regulation: reg })}
              semester={formData.semester}
              isMulti={true}
              label={t('profile.enrolledSubjects')}
              selectedSubjects={
                (formData.enrolledSubjects || []).map(s => `${s.name} (${s.code})`)
              }
              onMultiSelect={(subjLabels) => {
                const parsed = subjLabels.map((lbl) => {
                  const m = lbl.match(/^(.*?)\s*\((\d{4,6})\)\s*$/);
                  return m ? { name: m[1].trim(), code: m[2].trim() } : { name: lbl, code: '' };
                });
                setFormData({ ...formData, enrolledSubjects: parsed });
              }}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-text-primary mb-1">{t('profile.academicSession')}</label>
              <select
                value={formData.session}
                onChange={(e) => setFormData({ ...formData, session: e.target.value })}
                className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
              >
                {SESSIONS.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-text-primary mb-1">{t('profile.contactPhone')}</label>
              <input
                type="text"
                value={formData.phone || ''}
                onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg text-text-primary"
              />
            </div>
          </div>

          {/* v1.0.50: the email field carries the code verification —
              a changed address must be verified here before saving,
              and an unverified saved address can be verified here. */}
          <EmailVerificationSection
            email={formData.email || ''}
            onEmailChange={email => {
              setFormData({ ...formData, email });
              if (email.trim().toLowerCase() !== (userProfile.email || '').trim().toLowerCase()) {
                setEditEmailVerified(false);
              }
            }}
            verified={editEmailVerified}
            onVerified={() => setEditEmailVerified(true)}
          />
          <p className="text-[11px] text-slate-500 mt-1">{t('profile.emailHint')}</p>

          <div className="flex gap-2 pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={() => setIsEditing(false)}
              className="flex-1 py-2 px-3 rounded-xl border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50"
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              disabled={isSavingEmail}
              className="flex-1 py-2 px-3 rounded-xl bg-brand-blue text-white text-xs font-semibold hover:bg-blue-700 shadow-xs disabled:opacity-60"
            >
              {isSavingEmail ? t('profile.saving') : t('profile.saveProfileChanges')}
            </button>
          </div>
        </form>
      ) : (
        /* Profile Display — gradient banner, details grid, subjects, attendance */
        <div className="space-y-4">
          {/* Header banner */}
          <div className="rounded-2xl bg-gradient-to-r from-blue-400 via-blue-500 to-blue-600 p-5 shadow-md shadow-blue-500/20 text-white">
            <div className="flex items-center gap-3">
              <div className="w-14 h-14 rounded-2xl bg-white/20 text-white font-bold text-xl flex items-center justify-center shrink-0">
                {userProfile.name.split(' ').map(n => n[0]).slice(0, 2).join('')}
              </div>
              <div className="min-w-0">
                <h2 className="text-lg font-bold leading-tight truncate">
                  {userProfile.name}
                </h2>
                <p className="text-xs text-blue-50 mt-0.5 flex items-center gap-1">
                  <Mail aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{userProfile.email || t('profile.noEmail')}</span>
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-white bg-white/20 px-2 py-0.5 rounded-md">
                    <Calendar aria-hidden="true" className="w-3 h-3" />
                    {userProfile.shift === 'Morning' ? t('profile.morning') : t('profile.day')} {t('profile.shiftWord')}
                  </span>
                  <span className="text-[11px] font-semibold text-white bg-white/20 px-2 py-0.5 rounded-md">
                    {t('profile.sectionWord')} {userProfile.section}
                  </span>
                  <span className="text-[11px] font-semibold text-white bg-white/20 px-2 py-0.5 rounded-md">
                    {t('profile.regShort')} {userProfile.regulation || '2022'}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* v1.0.49 — Complete your profile: any missing item (reg,
              phone, email, subjects) shows here until it is filled. */}
          {missingProfileItems.length > 0 && (
            <div className="p-4 bg-amber-50 border border-amber-200 rounded-2xl space-y-2">
              <div className="flex items-center gap-2">
                <Info aria-hidden="true" className="w-4 h-4 text-amber-600" />
                <h3 className="text-sm font-bold text-text-primary">{t('profile.completeProfile')}</h3>
              </div>
              <p className="text-xs text-slate-600">{t('profile.missingDetails')}</p>
              <div className="flex flex-wrap gap-2">
                {missingProfileItems.map(item => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={openEditProfile}
                    className="text-xs font-semibold bg-surface border border-amber-300 text-amber-800 px-2.5 py-1.5 rounded-lg hover:bg-amber-100 transition-colors cursor-pointer"
                  >
                    {item.label} · {t('profile.addMissing')}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Grid of Profile Fields */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <DetailCell label={t('profile.polytechnicInstitute')} value={userProfile.college} Icon={Building2} />
            <DetailCell label={t('profile.department')} value={userProfile.department} Icon={Layers} />
            <DetailCell
              label={t('profile.btebBoardRoll')}
              value={<span className="font-mono text-base">{userProfile.boardRoll}</span>}
              Icon={IdCard}
            />
            <DetailCell
              label={t('profile.registrationNumber')}
              value={<span className="font-mono text-base">{userProfile.regNumber}</span>}
              Icon={Hash}
            />
            <DetailCell
              label={t('profile.currentSemesterRegulation')}
              value={`${t('profile.semesterWord')} ${userProfile.semester} · ${t('profile.regulationWord')} ${userProfile.regulation || '2022'}`}
              Icon={Calendar}
            />
            <DetailCell
              label={t('profile.sectionShift')}
              value={`${t('profile.sectionWord')} ${userProfile.section} · ${userProfile.shift === 'Morning' ? t('profile.morning') : t('profile.day')} ${t('profile.shiftWord')}`}
              Icon={LayoutGrid}
            />
            <DetailCell label={t('profile.academicSession')} value={userProfile.session} Icon={BookOpen} />
            <DetailCell
              label={t('profile.contactPhone')}
              value={<span className="font-mono">{userProfile.phone || '+880 1712-345678'}</span>}
              Icon={Phone}
            />
            <DetailCell
              label={t('profile.emailAddress')}
              value={
                <span className="break-all">
                  {userProfile.email || t('profile.noEmail')}
                  {userProfile.email && !userProfile.emailVerified && (
                    <span className="block text-[11px] font-semibold text-amber-600">
                      {t('profile.emailNotVerified')}
                    </span>
                  )}
                </span>
              }
              Icon={Mail}
            />
          </div>

          {/* Selected Enrolled Subjects from Catalog */}
          {userProfile.enrolledSubjects && userProfile.enrolledSubjects.length > 0 && (
            <div className="p-3 bg-blue-50/50 rounded-xl border border-blue-100 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold text-blue-900 uppercase tracking-wider">
                  {t('profile.selectedSemesterSubjects')} ({userProfile.enrolledSubjects.length})
                </span>
                <button
                  type="button"
                  onClick={() => setActiveScreen('book_list')}
                  className="text-[11px] font-bold text-blue-600 hover:underline"
                >
                  {t('profile.openFullBookList')}
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {userProfile.enrolledSubjects.map((s) => (
                  <span
                    key={`${s.code}_${s.name}`}
                    className="px-2.5 py-1 rounded-lg bg-surface border border-blue-200 text-xs font-semibold text-slate-800"
                  >
                    <strong className="font-mono text-blue-700">{s.code}</strong> · {s.name}
                  </span>
                ))}
              </div>
            </div>
          )}
          {(!userProfile.enrolledSubjects || userProfile.enrolledSubjects.length === 0) && (
            <div className="p-3 bg-blue-50 rounded-xl border border-blue-100 flex items-start gap-2">
              <Info aria-hidden="true" className="w-4 h-4 text-blue-700 shrink-0 mt-px" />
              <span className="text-xs text-slate-600">
                {t('profile.noSubjectsPrefix')}{' '}
                <button type="button" onClick={openEditProfile} className="font-bold text-blue-700 hover:underline cursor-pointer">
                  {t('profile.editProfile')}
                </button>{' '}
                {t('profile.noSubjectsSuffix')}
              </span>
            </div>
          )}

          {/* My Attendance — read-only view of the student's own marks (B17) */}
          {(accountType === 'student' || accountType === 'class_captain') && (
            <div className="p-4 bg-emerald-50/70 rounded-2xl border border-emerald-100 space-y-2">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
                  <BarChart3 aria-hidden="true" className="w-4 h-4" />
                </div>
                <span className="text-sm font-bold text-slate-700">
                  {t('profile.myAttendance')}
                </span>
              </div>
              {attendanceLoading ? (
                <span className="text-xs text-slate-500">{t('profile.loadingAttendance')}</span>
              ) : attendanceError ? (
                <span className="text-xs text-rose-600">{attendanceError}</span>
              ) : myAttendance.length === 0 ? (
                <span className="text-xs text-slate-500">{t('profile.noAttendance')}</span>
              ) : (
                <div className="space-y-1.5">
                  {myAttendance.slice(0, 10).map((rec, idx) => (
                    <div key={`${rec.date}_${rec.subjectCode}_${idx}`} className="flex items-center justify-between gap-2 text-xs bg-surface rounded-lg border border-slate-100 px-2.5 py-1.5">
                      <div className="min-w-0">
                        <span className="font-semibold text-text-primary block truncate">
                          {rec.subjectName || rec.subjectCode}
                          {rec.subjectCode ? ` (${rec.subjectCode})` : ''}
                        </span>
                        <span className="text-[11px] text-slate-500">
                          {rec.date}
                          {rec.periodLabel ? ` · ${rec.periodLabel}` : ''}
                        </span>
                      </div>
                      <span className={`shrink-0 px-2 py-0.5 rounded-md text-[11px] font-bold ${
                        rec.status === 'present'
                          ? 'bg-teal-100 text-teal-700'
                          : rec.status === 'absent'
                            ? 'bg-rose-100 text-rose-700'
                            : 'bg-slate-100 text-slate-600'
                      }`}>
                        {rec.status === 'present' ? t('profile.present') : rec.status === 'absent' ? t('profile.absent') : t('profile.notMarked')}
                      </span>
                    </div>
                  ))}
                  {myAttendance.length > 10 && (
                    <span className="text-[11px] text-slate-500">{t('profile.showingRecent10')}</span>
                  )}
                </div>
              )}
            </div>
          )}

        </div>
      )}

      {/* Logout / Sign Out Button */}
      <div className="pt-2">
        <button
          onClick={logout}
          className="w-full py-2.5 px-4 rounded-xl border border-rose-200 text-rose-600 bg-surface hover:bg-rose-50 text-xs sm:text-sm font-semibold transition-colors flex items-center justify-center gap-2 shadow-xs cursor-pointer"
        >
          <LogOut aria-hidden="true" className="w-4 h-4" />
          <span>{t('profile.signOut')}</span>
        </button>
      </div>
    </div>
  );
};
