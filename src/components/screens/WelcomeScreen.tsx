import { apiFetch } from '../../services/apiClient';
import React, { useEffect, useRef, useState } from 'react';
import { useApp } from '../../context/AppContext';
import { useLanguage } from '../../context/LanguageContext';
import { LiquidFillLoader } from '../LiquidFillLoader';
import { TurnstileWidget, isTurnstileEnabled } from '../TurnstileWidget';
import {
  renderGoogleButton,
  signInWithFacebook,
  signInWithGoogleNative,
  isGoogleSignInEnabled,
  isFacebookSignInEnabled,
  isNativePlatform
} from '../../services/socialAuth';
import {
  AccountType,
  StudentProfile
} from '../../types';
import { EmailVerificationSection } from '../EmailVerificationSection';

import { 
  GraduationCap, 
  ShieldCheck, 
  UserCheck, 
  AlertTriangle, 
  ArrowRight,
  Smartphone,
  Facebook
} from 'lucide-react';

const BANGLA_DIGIT_MAP: Record<string, string> = {
  '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4',
  '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9'
};

const normalizeDigits = (val: string): string =>
  String(val || '')
    .trim()
    .replace(/[০-৯]/g, ch => BANGLA_DIGIT_MAP[ch] ?? ch)
    .replace(/[\s\-_]+/g, '');

// Small "Privacy Policy · Terms of Service" link row shown near the
// sign-in and sign-up submit buttons.
const LegalLinks: React.FC = () => {
  const { setActiveScreen } = useApp();
  const { lang } = useLanguage();
  const bn = lang === 'bn';
  return (
    <p className="text-center text-[11px] text-slate-500">
      {bn ? 'ব্যবহার করে আপনি আমাদের ' : 'By using DiplomaMate you agree to our '}
      <button
        type="button"
        onClick={() => setActiveScreen('privacy_policy')}
        className="font-semibold text-blue-600 hover:text-blue-800 underline underline-offset-1 cursor-pointer"
      >
        {bn ? 'গোপনীয়তা নীতি' : 'Privacy Policy'}
      </button>
      {bn ? ' ও ' : ' and '}
      <button
        type="button"
        onClick={() => setActiveScreen('terms')}
        className="font-semibold text-blue-600 hover:text-blue-800 underline underline-offset-1 cursor-pointer"
      >
        {bn ? 'সেবার শর্তাবলি' : 'Terms of Service'}
      </button>
      {bn ? ' মেনে নিচ্ছেন।' : '.'}
    </p>
  );
};
const CONSENT_VERSION = '2026-11-26';

const ConsentCheckbox: React.FC<{ checked: boolean; onChange: (v: boolean) => void }> = ({ checked, onChange }) => {
  const { setActiveScreen } = useApp();
  const { lang } = useLanguage();
  const bn = lang === 'bn';
  return (
    <label className="flex w-full items-start gap-2 text-[11px] leading-relaxed text-slate-600 cursor-pointer">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 w-4 h-4 shrink-0 accent-blue-600 cursor-pointer"
      />
      <span className="min-w-0 flex-1 break-words">
        {bn ? 'আমি ' : 'I agree to the '}
        <button
          type="button"
          onClick={() => setActiveScreen('privacy_policy')}
          className="font-semibold text-blue-600 hover:text-blue-800 underline underline-offset-1 cursor-pointer"
        >
          {bn ? 'গোপনীয়তা নীতি' : 'Privacy Policy'}
        </button>
        {bn ? ' এবং ' : ' and '}
        <button
          type="button"
          onClick={() => setActiveScreen('terms')}
          className="font-semibold text-blue-600 hover:text-blue-800 underline underline-offset-1 cursor-pointer"
        >
          {bn ? 'সেবার শর্তাবলি' : 'Terms of Service'}
        </button>
        {bn ? 'তে রাজি আছি।' : '.'}
      </span>
    </label>
  );
};

export const WelcomeScreen: React.FC = () => {
  const {
    authenticateStudent,
    authenticateStudentMigration,
    applyStudentSession,
    verifySmsCode,
    resendSmsCode,
    socialLogin,
    teacherLogin,
    teacherLoginMigration,
    teacherRegister,
    requestPasswordReset,
    resetPassword,
    setActiveScreen,
    showToast
  } = useApp();
  const { t, lang } = useLanguage();
  const [tab, setTab] = useState<'signin' | 'signup'>('signin');
  const [selectedRole, setSelectedRole] = useState<AccountType>('student');

  // Sign In Form State — v1.0.52: email + password. The migration
  // toggle shows the old Board Roll + PIN (students) / phone + PIN
  // (teachers) fields for accounts created before v1.0.52.
  const [signInEmail, setSignInEmail] = useState('');
  const [signInPassword, setSignInPassword] = useState('');
  const [migrationMode, setMigrationMode] = useState(false);
  const [signInRoll, setSignInRoll] = useState('');
  const [signInPin, setSignInPin] = useState('');
  const [teacherPhoneOrEmail, setTeacherPhoneOrEmail] = useState('');
  const [teacherPin, setTeacherPin] = useState('');
  const [teacherPassword, setTeacherPassword] = useState('');
  const [signInError, setSignInError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Forgot password flow (email → reset code → new password).
  const [forgotMode, setForgotMode] = useState(false);
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotCode, setForgotCode] = useState('');
  const [forgotCodeSent, setForgotCodeSent] = useState(false);
  const [forgotPassword, setForgotPassword] = useState('');
  const [forgotConfirmPassword, setForgotConfirmPassword] = useState('');

  // SMS code verification step (when SMS_VERIFICATION_ENABLED on the server)
  const [smsChallenge, setSmsChallenge] = useState<{ id: string; maskedPhone?: string; name?: string } | null>(null);
  const [smsCode, setSmsCode] = useState('');

  // Turnstile CAPTCHA proof (only rendered when a site key is configured)
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileKey, setTurnstileKey] = useState(0);
  const turnstileProof = { token: turnstileToken, enabled: isTurnstileEnabled };
  const resetTurnstile = () => {
    setTurnstileToken(null);
    setTurnstileKey(k => k + 1);
  };

  // Social sign-in (buttons only render when the client ids are configured)
  const googleButtonRef = useRef<HTMLDivElement>(null);
  const [socialLoading, setSocialLoading] = useState(false);

  // Student Sign Up Form State — v1.0.52: name + Gmail + password
  // only. The academic fields (roll, reg, college, department,
  // semester, shift, section) are filled in the Profile Edit gate
  // after entry, not at signup.
  const [signUpName, setSignUpName] = useState('');
  const [signUpEmail, setSignUpEmail] = useState('');
  const [signUpPassword, setSignUpPassword] = useState('');
  const [signUpConfirmPassword, setSignUpConfirmPassword] = useState('');
  // v1.0.50 — email verification is mandatory at signup: the account
  // is created only after the email is proved with a Resend code.
  const [signupEmailVerified, setSignupEmailVerified] = useState(false);
  // Privacy/terms consent — unchecked by default on BOTH sign-up forms.
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [teacherConsentAccepted, setTeacherConsentAccepted] = useState(false);

  // Teacher Sign Up Form State — v1.0.52: name + Gmail + password
  // only (same as students). The profile fields are filled in the
  // Profile Edit gate in the signup session.
  const [teacherName, setTeacherName] = useState('');
  const [teacherEmail, setTeacherEmail] = useState('');
  const [teacherSignUpPassword, setTeacherSignUpPassword] = useState('');
  const [teacherSignUpConfirmPassword, setTeacherSignUpConfirmPassword] = useState('');
  const [teacherEmailVerified, setTeacherEmailVerified] = useState(false);

  // v1.0.52: sign-in is email + password. migrationMode is the
  // one-time path for accounts created before v1.0.52 (Board Roll +
  // PIN for students, phone/email + PIN for teachers) — it lands in
  // the forced-setup gate, where the account sets a password.
  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setSignInError('');
    setIsSubmitting(true);

    try {
      if (selectedRole === 'teacher') {
        if (migrationMode) {
          if (!teacherPhoneOrEmail.trim() || !teacherPin.trim()) {
            setSignInError(t('welcome.errMigrationRollPin'));
            return;
          }
          const res = await teacherLoginMigration(teacherPhoneOrEmail.trim(), teacherPin.trim(), turnstileProof);
          resetTurnstile();
          if (!res.success) {
            setSignInError(res.message);
          }
          return;
        }
        if (!teacherEmail.trim() || !teacherPassword) {
          setSignInError(t('welcome.errTeacherCredentials'));
          return;
        }
        const res = await teacherLogin(teacherEmail.trim().toLowerCase(), teacherPassword, turnstileProof);
        resetTurnstile();
        if (!res.success) {
          setSignInError(res.message);
        }
      } else {
        if (migrationMode) {
          const cleanRoll = normalizeDigits(signInRoll);
          const cleanPin = normalizeDigits(signInPin);
          if (!cleanRoll || !cleanPin) {
            setSignInError(t('welcome.errMigrationRollPin'));
            return;
          }
          if (!/^\d{4,8}$/.test(cleanRoll)) {
            setSignInError(t('welcome.errRollInvalid'));
            return;
          }
          if (!/^\d{4,6}$/.test(cleanPin)) {
            setSignInError(t('welcome.errPinInvalid'));
            return;
          }
          const result = await authenticateStudentMigration(cleanRoll, cleanPin, selectedRole === 'class_captain' ? 'class_captain' : 'student', turnstileProof);
          resetTurnstile();
          if (result.requiresSmsVerification && result.smsChallengeId) {
            setSmsChallenge({
              id: result.smsChallengeId,
              maskedPhone: result.maskedPhone,
              name: result.name
            });
            setSmsCode('');
            return;
          }
          if (!result.success) {
            setSignInError(result.message);
          }
          return;
        }
        const cleanEmail = signInEmail.trim().toLowerCase();
        if (!cleanEmail || !signInPassword) {
          setSignInError(t('welcome.errEmailPassword'));
          return;
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
          setSignInError(t('welcome.errEmailRequired'));
          return;
        }
        if (selectedRole !== 'student' && selectedRole !== 'class_captain') {
          setSignInError(t('welcome.errSelectStudentType'));
          return;
        }

        const result = await authenticateStudent(cleanEmail, signInPassword, selectedRole, turnstileProof);
        resetTurnstile();
        if (result.requiresSmsVerification && result.smsChallengeId) {
          setSmsChallenge({
            id: result.smsChallengeId,
            maskedPhone: result.maskedPhone,
            name: result.name
          });
          setSmsCode('');
          return;
        }
        if (!result.success) {
          setSignInError(result.message);
        }
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  // Forgot password: step 1 sends the reset code, step 2 resets.
  const handleForgotSendCode = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = forgotEmail.trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setSignInError(t('welcome.errEmailRequired'));
      return;
    }
    setSignInError('');
    setIsSubmitting(true);
    try {
      const res = await requestPasswordReset(cleanEmail);
      if (!res.success) {
        setSignInError(res.message);
        return;
      }
      setForgotCodeSent(true);
      showToast(t('welcome.resetCodeSent'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleForgotReset = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = forgotEmail.trim().toLowerCase();
    const code = normalizeDigits(forgotCode);
    if (!/^\d{6}$/.test(code)) {
      setSignInError(t('welcome.errSmsCode'));
      return;
    }
    if (forgotPassword.length < 8) {
      setSignInError(t('welcome.errPasswordShort'));
      return;
    }
    if (forgotPassword !== forgotConfirmPassword) {
      setSignInError(t('welcome.errPasswordMismatch'));
      return;
    }
    setSignInError('');
    setIsSubmitting(true);
    try {
      const res = await resetPassword(cleanEmail, code, forgotPassword, forgotConfirmPassword);
      if (!res.success) {
        setSignInError(res.message);
        return;
      }
      showToast(res.message);
      setForgotMode(false);
      setForgotCodeSent(false);
      setForgotCode('');
      setForgotPassword('');
      setForgotConfirmPassword('');
      setSignInEmail(cleanEmail);
    } finally {
      setIsSubmitting(false);
    }
  };

  // SMS code step (only shown when the server has SMS verification on).
  const handleSmsVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!smsChallenge) return;
    const code = normalizeDigits(smsCode);
    if (!/^\d{6}$/.test(code)) {
      setSignInError(t('welcome.errSmsCode'));
      return;
    }
    setSignInError('');
    setIsSubmitting(true);
    try {
      const result = await verifySmsCode(smsChallenge.id, code);
      if (!result.success) {
        setSignInError(result.message);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSmsResend = async () => {
    if (!smsChallenge) return;
    setSignInError('');
    const result = await resendSmsCode(smsChallenge.id);
    if (!result.success) {
      setSignInError(result.message);
    } else {
      showToast(t('welcome.smsResentToast'));
    }
  };

  const handleSocialLogin = async (provider: 'google' | 'facebook', token: string) => {
    setSignInError('');
    setSocialLoading(true);
    try {
      const role = selectedRole === 'class_captain' ? 'class_captain' : 'student';
      const result = await socialLogin(provider, token, role);
      if (!result.success) {
        setSignInError(result.message);
      }
    } finally {
      setSocialLoading(false);
    }
  };

  const handleFacebookLogin = async () => {
    setSignInError('');
    setSocialLoading(true);
    try {
      const accessToken = await signInWithFacebook();
      const role = selectedRole === 'class_captain' ? 'class_captain' : 'student';
      const result = await socialLogin('facebook', accessToken, role);
      if (!result.success) {
        setSignInError(result.message);
      }
    } catch (err) {
      setSignInError(err instanceof Error ? err.message : t('welcome.errFacebookFailed'));
    } finally {
      setSocialLoading(false);
    }
  };

  // Native Google sign-in (Android APK only) — the web GIS button cannot
  // run inside the app (origin_mismatch on https://localhost).
  const handleGoogleNativeLogin = async () => {
    setSignInError('');
    setSocialLoading(true);
    try {
      const idToken = await signInWithGoogleNative();
      const role = selectedRole === 'class_captain' ? 'class_captain' : 'student';
      const result = await socialLogin('google', idToken, role);
      if (!result.success) {
        setSignInError(result.message);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      // A cancelled account picker is not an error worth showing.
      if (msg && !/cancel/i.test(msg)) setSignInError(msg);
    } finally {
      setSocialLoading(false);
    }
  };

  // Render the official Google button when it is configured and visible.
  useEffect(() => {
    if (tab !== 'signin' || selectedRole === 'teacher' || !isGoogleSignInEnabled || isNativePlatform) return;
    const container = googleButtonRef.current;
    if (!container) return;
    let cancelled = false;
    container.innerHTML = '';
    renderGoogleButton(container, idToken => {
      if (cancelled) return;
      void handleSocialLogin('google', idToken);
    }).catch(err => {
      console.error('Google sign-in failed to load:', err);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, selectedRole]);

  // v1.0.52 — SIMPLE SIGNUP: name + Gmail + password + confirm
  // password, with mandatory Gmail verification first. No roll, reg,
  // college, department, semester, shift, section, or PIN — the
  // academic fields are filled in the Profile Edit gate after entry
  // (the server mints a session at signup, so the gate opens at once).
  // Captain accounts are no longer created at signup — a student
  // applies for captain from inside the app after completing their
  // profile.
  const handleSignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    setSignInError('');
    setIsSubmitting(true);

    try {
      if (selectedRole === 'teacher') {
        if (!teacherName.trim()) {
          setSignInError(t('welcome.errTeacherFields'));
          return;
        }
        const cleanEmail = teacherEmail.trim().toLowerCase();
        if (!cleanEmail || /^\s*$/.test(cleanEmail) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
          setSignInError(t('welcome.errEmailRequired'));
          return;
        }
        if (!teacherEmailVerified) {
          setSignInError(t('welcome.errEmailNotVerified'));
          return;
        }
        if (teacherSignUpPassword.length < 8) {
          setSignInError(t('welcome.errPasswordShort'));
          return;
        }
        if (teacherSignUpPassword !== teacherSignUpConfirmPassword) {
          setSignInError(t('welcome.errPasswordMismatch'));
          return;
        }

        if (!teacherConsentAccepted) {
          setSignInError(lang === 'bn'
            ? 'অ্যাকাউন্ট খুলতে গোপনীয়তা নীতি এবং সেবার শর্তাবলিতে রাজি হোন।'
            : 'Please agree to the Privacy Policy and Terms of Service to create an account.');
          return;
        }

        const res = await teacherRegister({
          name: teacherName.trim(),
          email: cleanEmail,
          password: teacherSignUpPassword,
          confirmPassword: teacherSignUpConfirmPassword,
          consentAccepted: true,
          consentVersion: CONSENT_VERSION
        }, turnstileProof);
        resetTurnstile();

        if (!res.success) {
          setSignInError(res.message);
        }
        // On success the session is already applied (teacherRegister
        // lands in the Profile Edit gate) — nothing more to do here.
      } else {
        if (!signUpName.trim()) {
          setSignInError(t('welcome.errStudentFields'));
          return;
        }
        // v1.0.50: email is mandatory and must be verified with a code
        // before the account is created — the server re-checks this.
        const cleanEmail = signUpEmail.trim().toLowerCase();
        if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
          setSignInError(t('welcome.errEmailRequired'));
          return;
        }
        if (!signupEmailVerified) {
          setSignInError(t('welcome.errEmailNotVerified'));
          return;
        }
        if (signUpPassword.length < 8) {
          setSignInError(t('welcome.errPasswordShort'));
          return;
        }
        if (signUpPassword !== signUpConfirmPassword) {
          setSignInError(t('welcome.errPasswordMismatch'));
          return;
        }

        if (!consentAccepted) {
          setSignInError(lang === 'bn'
            ? 'অ্যাকাউন্ট খুলতে গোপনীয়তা নীতি এবং সেবার শর্তাবলিতে রাজি হোন।'
            : 'Please agree to the Privacy Policy and Terms of Service to create an account.');
          return;
        }

        try {
          const response = await apiFetch('/api/students/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: signUpName.trim(),
              email: cleanEmail,
              password: signUpPassword,
              confirmPassword: signUpConfirmPassword,
              consentAccepted: true,
              consentVersion: CONSENT_VERSION,
              turnstileToken: turnstileToken || undefined,
              turnstileEnabled: isTurnstileEnabled
            })
          });
          resetTurnstile();
          const data = await response.json();
          if (!response.ok || !data.success || !data.account) {
            setSignInError(data.error || t('welcome.errCreateAccount'));
            return;
          }
          // v1.0.50: the verification was one-time — clear the flag so
          // a later signup with a different email must verify again.
          setSignupEmailVerified(false);
          // v1.0.52: the server minted a session at signup — apply it
          // so the Profile Edit gate opens at once.
          if (data.sessionToken && data.session) {
            const result = applyStudentSession(data);
            if (!result.success) {
              setSignInError(result.message);
            }
          }
        } catch (error) {
          console.error('Student registration failed:', error);
          setSignInError(t('welcome.errConnectService'));
          return;
        }
      }
    } finally {
      setIsSubmitting(false);
    }
  };





  return (
    <div className="min-h-screen bg-app-bg flex flex-col justify-center py-8 px-4 sm:px-6 lg:px-8">
      <div className="sm:mx-auto sm:w-full sm:max-w-md">
        {/* App Logo & Header (the splash screen carries the big logo moment) */}
        <div className="text-center">
          <div className="inline-flex items-center justify-center w-12 h-12 rounded-2xl bg-white shadow-lg shadow-blue-500/20 mb-3 overflow-hidden">
            <img src="/diploma-mate-logo.png" alt="" className="w-full h-full object-contain" />
          </div>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-text-primary tracking-tight">
            DiplomaMate
          </h1>
        </div>

        {/* Main Card */}
        <div className="dm-card mt-6 p-5 sm:p-6">
          {/* Sign In vs Sign Up Tabs */}
          <div className="flex rounded-xl bg-slate-100 p-1 mb-5">
            <button
              type="button"
              onClick={() => { setTab('signin'); setSignInError(''); }}
              className={`flex-1 min-h-11 py-2 text-sm font-bold rounded-lg transition-all ${
                tab === 'signin'
                  ? 'bg-surface text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t('welcome.signInTitle')}
            </button>
            <button
              type="button"
              onClick={() => { setTab('signup'); setSignInError(''); if (selectedRole === 'class_captain') setSelectedRole('student'); }}
              className={`flex-1 min-h-11 py-2 text-sm font-bold rounded-lg transition-all ${
                tab === 'signup'
                  ? 'bg-surface text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t('welcome.createAccountTitle')}
            </button>
          </div>

          {/* Role Selection Segmented Control */}
          <div className="mb-4">
            <label className="block text-[11px] font-bold text-slate-600 mb-1.5">
              {t('welcome.accountType')}
            </label>
            <div className={`grid ${tab === 'signup' ? 'grid-cols-2' : 'grid-cols-3'} gap-1 rounded-xl bg-slate-100 p-1`}>
              <button
                type="button"
                onClick={() => { setSelectedRole('student'); setSignInError(''); }}
                className={`min-h-11 py-2 text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1 ${
                  selectedRole === 'student'
                    ? 'bg-surface text-blue-700 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <UserCheck className="w-3.5 h-3.5" />
                <span>{t('welcome.student')}</span>
              </button>

              {/* v1.0.52: captain is not a signup role any more — a
                  student applies for captain from inside the app after
                  completing their profile. */}
              {tab !== 'signup' && (
              <button
                type="button"
                onClick={() => { setSelectedRole('class_captain'); setSignInError(''); }}
                className={`min-h-11 py-2 text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1 ${
                  selectedRole === 'class_captain'
                    ? 'bg-surface text-teal-700 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>{t('welcome.captain')}</span>
              </button>
              )}

              <button
                type="button"
                onClick={() => { setSelectedRole('teacher'); setSignInError(''); }}
                className={`min-h-11 py-2 text-xs font-bold rounded-lg transition-all flex items-center justify-center gap-1 ${
                  selectedRole === 'teacher'
                    ? 'bg-surface text-blue-700 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <GraduationCap className="w-3.5 h-3.5" />
                <span>{t('welcome.teacher')}</span>
              </button>
            </div>
          </div>

          {signInError && (
            <div role="alert" className="mb-4 p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{signInError}</span>
            </div>
          )}

          {/* SIGN IN — email + password, with SMS-code, forgot-password and migration (old roll+PIN) steps */}
          {tab === 'signin' && (
            <>
              {forgotMode ? (
                <form onSubmit={forgotCodeSent ? handleForgotReset : handleForgotSendCode} className="space-y-3.5">
                  <div className="p-3 rounded-xl bg-blue-50/70 border border-blue-200 text-center space-y-1">
                    <p className="text-xs font-bold text-slate-800">{t('welcome.forgotPasswordTitle')}</p>
                    <p className="text-[11px] text-slate-500">{t('welcome.forgotPasswordHint')}</p>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-text-primary mb-1">
                      {t('welcome.signInEmail')}
                    </label>
                    <input
                      type="email"
                      required
                      placeholder={t('welcome.signInEmailPlaceholder')}
                      value={forgotEmail}
                      onChange={(e) => setForgotEmail(e.target.value)}
                      disabled={forgotCodeSent}
                      className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60"
                    />
                  </div>
                  {forgotCodeSent && (
                    <>
                      <div>
                        <label className="block text-xs font-semibold text-text-primary mb-1">
                          {t('welcome.resetCodeLabel')}
                        </label>
                        <input
                          type="text"
                          required
                          maxLength={6}
                          inputMode="numeric"
                          placeholder={t('welcome.resetCodePlaceholder')}
                          value={forgotCode}
                          onChange={(e) => setForgotCode(e.target.value)}
                          className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 tracking-[0.5em] font-mono text-center focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-text-primary mb-1">
                          {t('welcome.newPasswordLabel')}
                        </label>
                        <input
                          type="password"
                          required
                          placeholder={t('welcome.choosePasswordPlaceholder')}
                          value={forgotPassword}
                          onChange={(e) => setForgotPassword(e.target.value)}
                          className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-text-primary mb-1">
                          {t('welcome.confirmPasswordLabel')}
                        </label>
                        <input
                          type="password"
                          required
                          placeholder={t('welcome.reenterPasswordPlaceholder')}
                          value={forgotConfirmPassword}
                          onChange={(e) => setForgotConfirmPassword(e.target.value)}
                          className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>
                    </>
                  )}
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="dm-primary-action w-full py-3 px-4 text-sm font-bold shadow-sm flex items-center justify-center gap-2"
                  >
                    {isSubmitting && <LiquidFillLoader size={18} />}
                    <span>{isSubmitting ? (forgotCodeSent ? t('welcome.resettingPassword') : t('welcome.sendingResetCode')) : forgotCodeSent ? t('welcome.resetPasswordBtn') : t('welcome.sendResetCode')}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                  <div className="flex items-center justify-between text-[11px]">
                    <button
                      type="button"
                      onClick={() => { setForgotMode(false); setForgotCodeSent(false); setForgotCode(''); setSignInError(''); }}
                      className="font-semibold text-slate-500 hover:text-text-primary cursor-pointer"
                    >
                      {t('welcome.backToSignIn')}
                    </button>
                    {forgotCodeSent && (
                      <button
                        type="button"
                        onClick={async () => {
                          const res = await requestPasswordReset(forgotEmail.trim().toLowerCase());
                          if (res.success) showToast(t('welcome.resetCodeSent'));
                          else setSignInError(res.message);
                        }}
                        className="font-semibold text-blue-600 hover:text-blue-800 cursor-pointer"
                      >
                        {t('welcome.resendCode')}
                      </button>
                    )}
                  </div>
                </form>
              ) : smsChallenge ? (
                <form onSubmit={handleSmsVerify} className="space-y-3.5">
                  <div className="p-3 rounded-xl bg-blue-50/70 border border-blue-200 text-center space-y-1">
                    <Smartphone className="w-5 h-5 text-blue-600 mx-auto" />
                    <p className="text-xs font-bold text-slate-800">
                      {smsChallenge.name ? `${t('welcome.smsHi')} ${smsChallenge.name}, ${t('welcome.smsCodeSentLower')}` : t('welcome.smsCodeSent')}
                      {smsChallenge.maskedPhone ? ` ${t('welcome.smsTo')} ${smsChallenge.maskedPhone}` : ` ${t('welcome.smsToPhone')}`}
                    </p>
                    <p className="text-[11px] text-slate-500">
                      {t('welcome.smsCodeHint')}
                    </p>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-text-primary mb-1">
                      {t('welcome.smsCodeLabel')}
                    </label>
                    <input
                      type="text"
                      required
                      maxLength={6}
                      inputMode="numeric"
                      placeholder="• • • • • •"
                      value={smsCode}
                      onChange={(e) => setSmsCode(e.target.value)}
                      className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 tracking-[0.5em] font-mono text-center focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="dm-primary-action w-full py-3 px-4 text-sm font-bold shadow-sm flex items-center justify-center gap-2"
                  >
                    {isSubmitting && <LiquidFillLoader size={18} />}
                    <span>{isSubmitting ? t('welcome.verifying') : t('welcome.verifyCodeSignIn')}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                  <div className="flex items-center justify-between text-[11px]">
                    <button
                      type="button"
                      onClick={() => { setSmsChallenge(null); setSmsCode(''); setSignInError(''); }}
                      className="font-semibold text-slate-500 hover:text-text-primary cursor-pointer"
                    >
                      {t('welcome.backToSignIn')}
                    </button>
                    <button
                      type="button"
                      onClick={handleSmsResend}
                      className="font-semibold text-blue-600 hover:text-blue-800 cursor-pointer"
                    >
                      {t('welcome.resendCode')}
                    </button>
                  </div>
                </form>
              ) : (
                <form onSubmit={handleSignIn} className="space-y-3.5">
                  {selectedRole === 'teacher' ? (
                    migrationMode ? (
                      <>
                        <p className="text-[11px] text-slate-500 bg-blue-50/60 border border-blue-100 p-2 rounded-xl">
                          {t('welcome.migrationTeacherNote')}
                        </p>
                        <div>
                          <label className="block text-xs font-semibold text-text-primary mb-1">
                            {t('welcome.teacherPhoneEmail')}
                          </label>
                          <input
                            type="text"
                            required
                            placeholder="+880 1819-334455 or teacher@dpi.gov.bd"
                            value={teacherPhoneOrEmail}
                            onChange={(e) => setTeacherPhoneOrEmail(e.target.value)}
                            className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                          />
                        </div>

                        <div>
                          <label className="block text-xs font-semibold text-text-primary mb-1">
                            {t('welcome.teacherPin')}
                          </label>
                          <input
                            type="password"
                            required
                            maxLength={6}
                            inputMode="numeric"
                            placeholder={t('welcome.pinPlaceholder')}
                            value={teacherPin}
                            onChange={(e) => setTeacherPin(e.target.value)}
                            className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 tracking-widest font-mono text-center focus:outline-none focus:ring-2 focus:ring-blue-500"
                          />
                        </div>
                      </>
                    ) : (
                      <>
                        <div>
                          <label className="block text-xs font-semibold text-text-primary mb-1">
                            {t('welcome.signInEmail')}
                          </label>
                          <input
                            type="email"
                            required
                            placeholder={t('welcome.signInEmailPlaceholder')}
                            value={teacherEmail}
                            onChange={(e) => setTeacherEmail(e.target.value)}
                            className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                          />
                        </div>

                        <div>
                          <label className="block text-xs font-semibold text-text-primary mb-1 flex items-center justify-between">
                            <span>{t('welcome.password')}</span>
                            <button
                              type="button"
                              onClick={() => { setForgotMode(true); setForgotEmail(teacherEmail); setSignInError(''); }}
                              className="text-[11px] font-semibold text-blue-600 hover:text-blue-800 cursor-pointer"
                            >
                              {t('welcome.forgotPassword')}
                            </button>
                          </label>
                          <input
                            type="password"
                            required
                            placeholder={t('welcome.passwordPlaceholder')}
                            value={teacherSignUpPassword}
                            onChange={(e) => setTeacherPassword(e.target.value)}
                            className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                          />
                        </div>

                        <p className="text-[11px] text-slate-500 bg-blue-50/60 border border-blue-100 p-2 rounded-xl">
                          {t('welcome.teacherPinNote')}
                        </p>
                      </>
                    )
                  ) : migrationMode ? (
                    <>
                      <p className="text-[11px] text-slate-500 bg-blue-50/60 border border-blue-100 p-2 rounded-xl">
                        {t('welcome.migrationNote')}
                      </p>
                      <div>
                        <label className="block text-xs font-semibold text-text-primary mb-1">
                          {t('welcome.boardRoll')}
                        </label>
                        <input
                          type="text"
                          required
                          placeholder={t('welcome.boardRollPlaceholder')}
                          value={signInRoll}
                          onChange={(e) => setSignInRoll(e.target.value)}
                          className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 font-mono focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-text-primary mb-1">
                          {t('welcome.pin')}
                        </label>
                        <input
                          type="password"
                          required
                          maxLength={6}
                          inputMode="numeric"
                          placeholder={t('welcome.pinPlaceholder')}
                          value={signInPin}
                          onChange={(e) => setSignInPin(e.target.value)}
                          className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 tracking-widest font-mono text-center focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>

                      {selectedRole === 'class_captain' && (
                        <p className="text-[11px] text-teal-700 bg-teal-50/70 border border-teal-200 p-2 rounded-xl">
                          {t('welcome.captainLoginNote')}
                        </p>
                      )}
                    </>
                  ) : (
                    <>
                      <div>
                        <label className="block text-xs font-semibold text-text-primary mb-1">
                          {t('welcome.signInEmail')}
                        </label>
                        <input
                          type="email"
                          required
                          placeholder={t('welcome.signInEmailPlaceholder')}
                          value={signInEmail}
                          onChange={(e) => setSignInEmail(e.target.value)}
                          className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-text-primary mb-1 flex items-center justify-between">
                          <span>{t('welcome.password')}</span>
                          <button
                            type="button"
                            onClick={() => { setForgotMode(true); setForgotEmail(signInEmail); setSignInError(''); }}
                            className="text-[11px] font-semibold text-blue-600 hover:text-blue-800 cursor-pointer"
                          >
                            {t('welcome.forgotPassword')}
                          </button>
                        </label>
                        <input
                          type="password"
                          required
                          placeholder={t('welcome.passwordPlaceholder')}
                          value={signInPassword}
                          onChange={(e) => setSignInPassword(e.target.value)}
                          className="dm-field w-full px-3 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>

                      {selectedRole === 'class_captain' && (
                        <p className="text-[11px] text-teal-700 bg-teal-50/70 border border-teal-200 p-2 rounded-xl">
                          {t('welcome.captainLoginNote')}
                        </p>
                      )}
                    </>
                  )}

                  <button
                    type="button"
                    onClick={() => { setMigrationMode(m => !m); setSignInError(''); }}
                    className="text-[11px] font-semibold text-slate-500 hover:text-text-primary cursor-pointer"
                  >
                    {migrationMode ? t('welcome.useEmailLogin') : t('welcome.useOldLogin')}
                  </button>

                  <TurnstileWidget key={turnstileKey} onToken={setTurnstileToken} />

                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="dm-primary-action w-full py-3 px-4 text-sm font-bold shadow-sm flex items-center justify-center gap-2"
                  >
                    {isSubmitting && <LiquidFillLoader size={18} />}
                    <span>{isSubmitting ? t('welcome.authenticating') : selectedRole === 'teacher' ? t('welcome.signInAsTeacher') : selectedRole === 'class_captain' ? t('welcome.signInAsCaptain') : t('welcome.signInAsStudent')}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>

                  <LegalLinks />
                </form>
              )}

              {/* Social sign-in (only when the OAuth apps are configured) */}
              {!smsChallenge && selectedRole !== 'teacher' && (isGoogleSignInEnabled || isFacebookSignInEnabled) && (
                <div className="mt-5">
                  <div className="flex items-center gap-3 mb-3">
                    <span className="flex-1 h-px bg-slate-200" />
                    <span className="text-[11px] font-semibold text-slate-400">{t('welcome.orContinueWith')}</span>
                    <span className="flex-1 h-px bg-slate-200" />
                  </div>
                  <div className="space-y-2.5">
                    {isGoogleSignInEnabled && (
                      isNativePlatform ? (
                        <button
                          type="button"
                          onClick={handleGoogleNativeLogin}
                          disabled={socialLoading}
                          className="w-full py-2.5 rounded-xl bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 text-sm font-bold shadow-sm flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
                        >
                          {socialLoading ? <LiquidFillLoader size={18} /> : (
                            <svg className="w-4 h-4" viewBox="0 0 48 48" aria-hidden="true">
                              <path fill="#FFC107" d="M43.611,20.083H42V20H24v8h11.303C33.654,32.657,29.223,36,24,36c-6.627,0-12-5.373-12-12s5.373-12,12-12c3.059,0,5.842,1.154,7.961,3.039l5.657-5.657C34.046,6.053,29.268,4,24,4C12.955,4,4,12.955,4,24s8.955,20,20,20s20-8.955,20-20C44,22.659,43.862,21.35,43.611,20.083z" />
                              <path fill="#FF3D00" d="M6.306,14.691l6.571,4.819C14.655,15.108,18.961,12,24,12c3.059,0,5.842,1.154,7.961,3.039l5.657-5.657C34.046,6.053,29.268,4,24,4C16.318,4,9.656,8.337,6.306,14.691z" />
                              <path fill="#4CAF50" d="M24,44c5.166,0,9.86-1.977,13.409-5.192l-6.19-5.238C29.211,35.091,26.715,36,24,36c-5.202,0-9.619-3.317-11.283-7.946l-6.522,5.025C9.505,39.556,16.227,44,24,44z" />
                              <path fill="#1976D2" d="M43.611,20.083H42V20H24v8h11.303c-0.792,2.237-2.231,4.166-4.087,5.571c0.001-0.001,0.002-0.001,0.003-0.002l6.19,5.238C36.971,39.205,44,34,44,24C44,22.659,43.862,21.35,43.611,20.083z" />
                            </svg>
                          )}
                          <span>{t('welcome.continueGoogle')}</span>
                        </button>
                      ) : (
                        <div ref={googleButtonRef} className="flex justify-center [&>div]:w-full [&>div]:flex [&>div]:justify-center" />
                      )
                    )}
                    {isFacebookSignInEnabled && (
                      <button
                        type="button"
                        onClick={handleFacebookLogin}
                        disabled={socialLoading}
                        className="w-full py-2.5 rounded-xl bg-[#1877f2] hover:bg-[#1667d6] text-white text-sm font-bold shadow-sm flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
                      >
                        {socialLoading ? <LiquidFillLoader size={18} /> : <Facebook className="w-4 h-4" />}
                        <span>{t('welcome.continueFacebook')}</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

            </>
          )}

          {/* SIGN UP FORM */}
          {tab === 'signup' && (
            <form onSubmit={handleSignUp} className="space-y-3">
              {selectedRole === 'teacher' ? (
                <>
                  <div>
                    <label className="block text-xs font-semibold text-text-primary mb-1">{t('welcome.fullNameTitle')}</label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. Engr. Md. Mahbubur Rahman"
                      value={teacherName}
                      onChange={(e) => setTeacherName(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
                    />
                  </div>

                  <EmailVerificationSection
                    email={teacherEmail}
                    onEmailChange={(email) => { setTeacherEmail(email); setTeacherEmailVerified(false); }}
                    verified={teacherEmailVerified}
                    onVerified={() => setTeacherEmailVerified(true)}
                  />

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-xs font-semibold text-text-primary mb-1">{t('welcome.passwordLabel')}</label>
                      <input
                        type="password"
                        required
                        placeholder={t('welcome.choosePasswordPlaceholder')}
                        value={teacherSignUpPassword}
                        onChange={(e) => setTeacherPassword(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-text-primary mb-1">{t('welcome.confirmPasswordLabel')}</label>
                      <input
                        type="password"
                        required
                        placeholder={t('welcome.reenterPasswordPlaceholder')}
                        value={teacherSignUpConfirmPassword}
                        onChange={(e) => setTeacherSignUpConfirmPassword(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
                      />
                    </div>
                  </div>

                  <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-[11px] space-y-1">
                    <p className="font-semibold flex items-center gap-1">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                      {t('welcome.verificationNoticeTitle')}
                    </p>
                    <p>
                      {t('welcome.verificationNoticeBodyPrefix')} <strong>Pending Verification</strong>{t('welcome.verificationNoticeBodySuffix')}
                    </p>
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <label className="block text-xs font-semibold text-text-primary mb-1">{t('welcome.studentFullName')}</label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. Tanvir Ahmed"
                      value={signUpName}
                      onChange={(e) => setSignUpName(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
                    />
                  </div>

                  <EmailVerificationSection
                    email={signUpEmail}
                    onEmailChange={(email) => { setSignUpEmail(email); setSignupEmailVerified(false); }}
                    verified={signupEmailVerified}
                    onVerified={() => setSignupEmailVerified(true)}
                  />

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-xs font-semibold text-text-primary mb-1">{t('welcome.passwordLabel')}</label>
                      <input
                        type="password"
                        required
                        placeholder={t('welcome.choosePasswordPlaceholder')}
                        value={signUpPassword}
                        onChange={(e) => setSignUpPassword(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-text-primary mb-1">{t('welcome.confirmPasswordLabel')}</label>
                      <input
                        type="password"
                        required
                        placeholder={t('welcome.reenterPasswordPlaceholder')}
                        value={signUpConfirmPassword}
                        onChange={(e) => setSignUpConfirmPassword(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
                      />
                    </div>
                  </div>
                </>
              )}

              <TurnstileWidget key={turnstileKey} onToken={setTurnstileToken} />

              <ConsentCheckbox
                checked={selectedRole === 'teacher' ? teacherConsentAccepted : consentAccepted}
                onChange={selectedRole === 'teacher' ? setTeacherConsentAccepted : setConsentAccepted}
              />

              {/* v1.0.50: registration stays disabled until the email
                  is verified — the hint says why. */}
              {!(selectedRole === 'teacher' ? teacherEmailVerified : signupEmailVerified) && (
                <p className="text-[11px] text-slate-500 text-center">{t('welcome.verifyEmailToRegister')}</p>
              )}

              <button
                type="submit"
                disabled={isSubmitting || !(selectedRole === 'teacher' ? teacherEmailVerified : signupEmailVerified)}
                className={`w-full py-2.5 rounded-xl text-xs font-bold text-white shadow-xs transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:bg-slate-400 disabled:cursor-not-allowed ${
                  'bg-blue-600 hover:bg-blue-700'
                }`}
              >
                {isSubmitting && <LiquidFillLoader size={18} />}
                <span>{isSubmitting ? t('welcome.registering') : selectedRole === 'teacher' ? t('welcome.completeTeacherRegistration') : t('welcome.completeStudentRegistration')}</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
