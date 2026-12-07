import React, { useEffect, useRef, useState } from 'react';
import { useApp } from '../context/AppContext';
import { useLanguage } from '../context/LanguageContext';
import { apiFetch } from '../services/apiClient';
import { EmailVerificationSection } from './EmailVerificationSection';
import { SearchableCollegeSelect } from './common/SearchableCollegeSelect';
import { SearchableDepartmentSelect } from './common/SearchableDepartmentSelect';
import { TeacherProfileSetupScreen } from './screens/TeacherProfileSetupScreen';
import { SESSIONS } from '../data/mockData';
import { sectionsForShift, coerceSectionToShift } from '../utils/cohort';
import { SemesterNumber, Shift, Section } from '../types';
import { CheckCircle2, Lock, Mail, KeyRound, GraduationCap, AlertTriangle, ArrowRight } from 'lucide-react';
import { LiquidFillLoader } from './LiquidFillLoader';

// v1.0.52 — MANDATORY PROFILE COMPLETION GATE. This is the first
// thing a signed-in user sees when their account still needs setup:
//   1. verify their email (existing accounts that never verified),
//   2. set a password (existing accounts created before v1.0.52),
//   3. complete their academic profile (every new account, and any
//      existing account whose profile is incomplete).
// Google-login users skip step 2 (Google already verified their
// email); teachers get the same email/password steps, then their own
// teacher profile form. The gate is mounted by App.tsx whenever
// userProfile.needsSetup || userProfile.profileIncomplete — it lifts
// itself as soon as the server flags clear. The server enforces the
// same gate (SETUP_SAFE_ROUTES), so the client gate is not the only
// line of defence.

const BANGLA_DIGIT_MAP: Record<string, string> = {
  '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4',
  '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9'
};
const normalizeDigits = (val: string): string =>
  String(val || '')
    .trim()
    .replace(/[০-৯]/g, ch => BANGLA_DIGIT_MAP[ch] ?? ch)
    .replace(/[\s\-_]+/g, '');

export const ProfileSetupGate: React.FC = () => {
  const {
    userProfile,
    authToken,
    setPassword,
    updateStudentProfileFields,
    refreshSessionFlags,
    markEmailVerified,
    showToast
  } = useApp();
  const { t } = useLanguage();

  const isTeacher = userProfile.accountType === 'teacher';
  const needsEmail = userProfile.needsSetup === true && userProfile.emailVerified !== true;
  const needsPassword = userProfile.needsSetup === true && userProfile.hasPassword !== true;
  const needsProfile = userProfile.profileIncomplete === true;

  // --- Email step state ---
  const [gateEmail, setGateEmail] = useState(userProfile.email || '');
  const [emailVerifiedLocal, setEmailVerifiedLocal] = useState(userProfile.emailVerified === true);
  const [emailError, setEmailError] = useState('');
  const [isApplyingEmail, setIsApplyingEmail] = useState(false);

  // --- Password step state ---
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [isSettingPassword, setIsSettingPassword] = useState(false);

  // --- Student profile step state ---
  const [boardRoll, setBoardRoll] = useState(userProfile.boardRoll || '');
  const [regNumber, setRegNumber] = useState(userProfile.regNumber || '');
  const [college, setCollege] = useState(userProfile.college || '');
  const [department, setDepartment] = useState(userProfile.department || '');
  const [semester, setSemester] = useState<SemesterNumber>((userProfile.semester || 1) as SemesterNumber);
  const [shift, setShift] = useState<Shift>(userProfile.shift || 'Morning');
  const [section, setSection] = useState<Section>((userProfile.section || 'A1') as Section);
  const [phone, setPhone] = useState(userProfile.phone || '');
  const [session, setSession] = useState(userProfile.session || '2023-2024');
  const [profileError, setProfileError] = useState('');
  const [isSavingProfile, setIsSavingProfile] = useState(false);

  // v1.0.53: the step logic reads userProfile.emailVerified, which can
  // be stale (saved to localStorage before a verify). Re-fetch the
  // session flags on mount so an already-verified email advances past
  // step 1 at once instead of waiting for another verify action.
  const didMountRefresh = useRef(false);
  useEffect(() => {
    if (didMountRefresh.current) return;
    didMountRefresh.current = true;
    void refreshSessionFlags();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!needsEmail && !needsPassword && !needsProfile) {
    return null;
  }

  // Teachers: once email + password are done, their own profile
  // setup screen is the gate (its Skip button is hidden while gated).
  if (isTeacher && !needsEmail && !needsPassword && needsProfile) {
    return (
      <div className="min-h-screen bg-app-bg">
        <div className="max-w-2xl mx-auto px-4 pt-6">
          <div className="p-3 rounded-xl bg-blue-50/70 border border-blue-200 flex items-start gap-2">
            <Lock className="w-4 h-4 shrink-0 text-blue-600 mt-px" />
            <div>
              <p className="text-xs font-bold text-[#292929]">{t('gate.teacherProfileTitle')}</p>
              <p className="text-[11px] text-[#626262] mt-0.5">{t('gate.teacherProfileHint')}</p>
            </div>
          </div>
        </div>
        <TeacherProfileSetupScreen />
      </div>
    );
  }

  const applyVerifiedEmail = async () => {
    const cleanEmail = gateEmail.trim().toLowerCase();
    setEmailError('');
    setIsApplyingEmail(true);
    try {
      const res = await apiFetch('/api/me/email', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
        },
        body: JSON.stringify({ email: cleanEmail })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setEmailError(data.error || t('gate.emailApplyFailed'));
        setEmailVerifiedLocal(false);
        return;
      }
      setEmailVerifiedLocal(true);
      // v1.0.53: the endpoint persisted the flag and returned it —
      // apply it to the session profile at once so the gate advances
      // to the password step even if the session refresh below hiccups.
      if (data.emailVerified === true) markEmailVerified();
      showToast(t('gate.emailApplied'));
      // The email endpoint does not return the gate flags — re-fetch
      // the session so needsSetup clears at once.
      await refreshSessionFlags();
    } catch {
      setEmailError(t('gate.emailApplyFailed'));
      setEmailVerifiedLocal(false);
    } finally {
      setIsApplyingEmail(false);
    }
  };

  const handleSetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordError('');
    if (newPassword.length < 8) {
      setPasswordError(t('welcome.errPasswordShort'));
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError(t('welcome.errPasswordMismatch'));
      return;
    }
    setIsSettingPassword(true);
    try {
      const res = await setPassword(newPassword, confirmPassword);
      if (!res.success) {
        setPasswordError(res.message);
        return;
      }
      showToast(t('gate.passwordSet'));
      setNewPassword('');
      setConfirmPassword('');
    } finally {
      setIsSettingPassword(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setProfileError('');
    const cleanRoll = normalizeDigits(boardRoll);
    const cleanReg = normalizeDigits(regNumber);
    if (!cleanRoll) {
      setProfileError(t('gate.errRollRequired'));
      return;
    }
    if (!/^\d{4,8}$/.test(cleanRoll)) {
      setProfileError(t('gate.errRollInvalid'));
      return;
    }
    if (cleanReg && !/^\d{6,12}$/.test(cleanReg)) {
      setProfileError(t('gate.errRegInvalid'));
      return;
    }
    if (!college.trim()) {
      setProfileError(t('gate.errCollegeRequired'));
      return;
    }
    if (!department.trim()) {
      setProfileError(t('gate.errDepartmentRequired'));
      return;
    }
    setIsSavingProfile(true);
    try {
      const res = await updateStudentProfileFields({
        boardRoll: cleanRoll,
        regNumber: cleanReg,
        college: college.trim(),
        department: department.trim(),
        semester,
        shift,
        section,
        phone: phone.trim(),
        session
      });
      if (!res.success) {
        setProfileError(res.message);
        return;
      }
      showToast(t('gate.profileSaved'));
    } finally {
      setIsSavingProfile(false);
    }
  };

  const steps = [
    { key: 'email', done: !needsEmail, label: needsEmail ? t('gate.stepEmail') : t('gate.stepEmailDone'), icon: Mail },
    { key: 'password', done: !needsPassword, label: needsPassword ? t('gate.stepPassword') : t('gate.stepPasswordDone'), icon: KeyRound },
    { key: 'profile', done: !needsProfile, label: needsProfile ? t('gate.stepProfile') : t('gate.stepProfileDone'), icon: GraduationCap }
  ];
  const activeStep = needsEmail ? 'email' : needsPassword ? 'password' : 'profile';

  return (
    <div className="min-h-screen bg-app-bg flex flex-col py-8 px-4 sm:px-6 lg:px-8">
      <div className="sm:mx-auto sm:w-full sm:max-w-md">
        <div className="dm-card p-5 sm:p-6 space-y-5">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
              <Lock className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-text-primary">{t('gate.title')}</h1>
              <p className="text-xs text-slate-500 mt-0.5 leading-relaxed">{t('gate.subtitle')}</p>
            </div>
          </div>

          {/* Stepper */}
          <div className="space-y-1.5">
            {steps.map(s => (
              <div
                key={s.key}
                className={`flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-semibold ${
                  s.key === activeStep
                    ? 'bg-blue-50 border border-blue-200 text-blue-800'
                    : s.done
                      ? 'bg-teal-50/60 border border-teal-100 text-teal-800'
                      : 'bg-slate-50 border border-slate-200 text-slate-400'
                }`}
              >
                {s.done
                  ? <CheckCircle2 className="w-4 h-4 shrink-0 text-teal-600" />
                  : <s.icon className="w-4 h-4 shrink-0" />}
                <span>{s.label}</span>
              </div>
            ))}
          </div>

          {/* Step 1 — verify email */}
          {activeStep === 'email' && (
            <div className="space-y-3">
              <p className="text-[11px] text-slate-500 leading-relaxed">{t('gate.emailHint')}</p>
              <EmailVerificationSection
                email={gateEmail}
                onEmailChange={(email) => { setGateEmail(email); setEmailVerifiedLocal(false); }}
                verified={emailVerifiedLocal}
                onVerified={() => void applyVerifiedEmail()}
              />
              {emailError && (
                <div role="alert" className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{emailError}</span>
                </div>
              )}
              {isApplyingEmail && (
                <p className="text-[11px] text-slate-500 text-center flex items-center justify-center gap-2">
                  <LiquidFillLoader size={16} /> {t('gate.saving')}
                </p>
              )}
            </div>
          )}

          {/* Step 2 — set password */}
          {activeStep === 'password' && (
            <form onSubmit={handleSetPassword} className="space-y-3">
              <p className="text-[11px] text-slate-500 leading-relaxed">{t('gate.passwordHint')}</p>
              {passwordError && (
                <div role="alert" className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{passwordError}</span>
                </div>
              )}
              <div>
                <label className="block text-xs font-semibold text-text-primary mb-1">{t('welcome.passwordLabel')}</label>
                <input
                  type="password"
                  required
                  placeholder={t('welcome.choosePasswordPlaceholder')}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-text-primary mb-1">{t('welcome.confirmPasswordLabel')}</label>
                <input
                  type="password"
                  required
                  placeholder={t('welcome.reenterPasswordPlaceholder')}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
              <button
                type="submit"
                disabled={isSettingPassword}
                className="dm-primary-action w-full py-3 px-4 text-sm font-bold shadow-sm flex items-center justify-center gap-2"
              >
                {isSettingPassword && <LiquidFillLoader size={18} />}
                <span>{isSettingPassword ? t('gate.saving') : t('gate.stepPassword')}</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </form>
          )}

          {/* Step 3 — academic profile (students / captains) */}
          {activeStep === 'profile' && !isTeacher && (
            <form onSubmit={handleSaveProfile} className="space-y-3">
              <p className="text-[11px] text-slate-500 leading-relaxed">{t('gate.profileHint')}</p>
              {profileError && (
                <div role="alert" className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{profileError}</span>
                </div>
              )}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-semibold text-text-primary mb-1">{t('gate.boardRoll')}</label>
                  <input
                    type="text"
                    required
                    inputMode="numeric"
                    placeholder="843906"
                    value={boardRoll}
                    onChange={(e) => setBoardRoll(e.target.value)}
                    className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 font-mono focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-text-primary mb-1">{t('gate.regNumber')}</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder="1502342950"
                    value={regNumber}
                    onChange={(e) => setRegNumber(e.target.value)}
                    className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 font-mono focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              </div>

              <SearchableCollegeSelect
                value={college}
                onChange={(name) => setCollege(name)}
                label={t('gate.college')}
                required
              />

              <SearchableDepartmentSelect
                value={department}
                onChange={(name) => setDepartment(name)}
                label={t('gate.department')}
                required
              />

              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block text-xs font-semibold text-text-primary mb-1">{t('gate.semester')}</label>
                  <select
                    value={semester}
                    onChange={(e) => setSemester(Number(e.target.value) as SemesterNumber)}
                    className="w-full px-2.5 py-2.5 text-sm bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
                  >
                    {([1, 2, 3, 4, 5, 6, 7, 8] as SemesterNumber[]).map(s => (
                      <option key={s} value={s}>{s}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-text-primary mb-1">{t('gate.shift')}</label>
                  <select
                    value={shift}
                    onChange={(e) => {
                      const nextShift = e.target.value as Shift;
                      setShift(nextShift);
                      setSection(coerceSectionToShift(section, nextShift));
                    }}
                    className="w-full px-2.5 py-2.5 text-sm bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
                  >
                    <option value="Morning">{t('routine.shiftMorning')}</option>
                    <option value="Day">{t('routine.shiftDay')}</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-text-primary mb-1">{t('gate.section')}</label>
                  <select
                    value={section}
                    onChange={(e) => setSection(e.target.value as Section)}
                    className="w-full px-2.5 py-2.5 text-sm bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
                  >
                    {sectionsForShift(shift).map(sec => (
                      <option key={sec} value={sec}>{sec}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-semibold text-text-primary mb-1">{t('gate.phone')}</label>
                  <input
                    type="text"
                    placeholder="+880 1XXX-XXXXXX"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-text-primary mb-1">{t('welcome.session')}</label>
                  <select
                    value={session}
                    onChange={(e) => setSession(e.target.value)}
                    className="w-full px-2.5 py-2.5 text-sm bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
                  >
                    {SESSIONS.map(s => <option key={s} value={s}>{s}</option>)}
                  </select>
                </div>
              </div>

              <button
                type="submit"
                disabled={isSavingProfile}
                className="dm-primary-action w-full py-3 px-4 text-sm font-bold shadow-sm flex items-center justify-center gap-2"
              >
                {isSavingProfile && <LiquidFillLoader size={18} />}
                <span>{isSavingProfile ? t('gate.saving') : t('gate.saveProfile')}</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
