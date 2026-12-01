// v1.0.50 — shared email verification section (signup + Profile Edit).
// Email input + "Send code" → 6-digit code input + "Verify" → verified
// check. The server holds the code (hash only, 10-minute expiry, 5
// attempts); the client only tracks whether THIS email was verified in
// this session. The parent owns the email value and the verified flag —
// changing the email resets the code state here, and the parent clears
// its verified flag, so a new address always needs a fresh code.
import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { useLanguage } from '../context/LanguageContext';
import { apiFetch } from '../services/apiClient';

interface EmailVerificationSectionProps {
  email: string;
  onEmailChange: (email: string) => void;
  verified: boolean;
  onVerified: () => void;
}

const RESEND_COOLDOWN_SECONDS = 60;

export const EmailVerificationSection: React.FC<EmailVerificationSectionProps> = ({
  email,
  onEmailChange,
  verified,
  onVerified
}) => {
  const { t } = useLanguage();
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [sending, setSending] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [message, setMessage] = useState('');
  const [messageTone, setMessageTone] = useState<'ok' | 'err'>('ok');
  const prevEmailRef = useRef(email);

  // A code belongs to the address it was sent to — editing the email
  // after a send hides the code box until a new code is requested.
  useEffect(() => {
    if (prevEmailRef.current !== email) {
      prevEmailRef.current = email;
      setCodeSent(false);
      setCode('');
      setMessage('');
    }
  }, [email]);

  // Resend cooldown ticker (60s after each send).
  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setInterval(() => setCooldown(c => Math.max(0, c - 1)), 1000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cooldown > 0]);

  const handleSendCode = async () => {
    const clean = email.trim().toLowerCase();
    if (!clean || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
      setMessage(t('welcome.errEmailRequired'));
      setMessageTone('err');
      return;
    }
    setSending(true);
    setMessage('');
    try {
      const res = await apiFetch('/api/auth/email/send-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: clean })
      });
      const data = await res.json().catch(() => ({} as { error?: string }));
      if (!res.ok) {
        setMessage(
          res.status === 503
            ? t('welcome.emailNotConfigured')
            : (data.error || t('welcome.emailSendFailed'))
        );
        setMessageTone('err');
        return;
      }
      setCodeSent(true);
      setCode('');
      setCooldown(RESEND_COOLDOWN_SECONDS);
      setMessage(t('welcome.codeSentHint'));
      setMessageTone('ok');
    } catch {
      setMessage(t('welcome.emailSendFailed'));
      setMessageTone('err');
    } finally {
      setSending(false);
    }
  };

  const handleVerifyCode = async () => {
    const clean = email.trim().toLowerCase();
    if (!/^\d{6}$/.test(code.trim())) {
      setMessage(t('welcome.emailCodeWrong'));
      setMessageTone('err');
      return;
    }
    setVerifying(true);
    setMessage('');
    try {
      const res = await apiFetch('/api/auth/email/verify-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: clean, code: code.trim() })
      });
      if (!res.ok) {
        setMessage(
          res.status === 429 ? t('welcome.emailTooManyAttempts') : t('welcome.emailCodeWrong')
        );
        setMessageTone('err');
        return;
      }
      setMessage(t('welcome.verified'));
      setMessageTone('ok');
      onVerified();
    } catch {
      setMessage(t('welcome.emailCodeWrong'));
      setMessageTone('err');
    } finally {
      setVerifying(false);
    }
  };

  return (
    <div className="space-y-2">
      <div>
        <label className="block text-xs font-semibold text-text-primary mb-1">
          {t('welcome.emailLabel')}
        </label>
        <div className="flex gap-2">
          <input
            type="email"
            required
            value={email}
            onChange={e => onEmailChange(e.target.value)}
            placeholder={t('welcome.emailPlaceholder')}
            className="flex-1 min-w-0 px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800"
          />
          {verified ? (
            <span className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-bold text-green-700 bg-green-50 border border-green-200 rounded-lg">
              <CheckCircle2 className="w-3.5 h-3.5" />
              {t('welcome.verified')}
            </span>
          ) : (
            <button
              type="button"
              onClick={handleSendCode}
              disabled={sending || cooldown > 0}
              className="shrink-0 px-2.5 py-1.5 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:bg-slate-400 rounded-lg transition-colors cursor-pointer disabled:cursor-not-allowed"
            >
              {sending
                ? t('welcome.sendingCode')
                : cooldown > 0
                  ? `${t('welcome.resendCode')} (${cooldown}s)`
                  : codeSent
                    ? t('welcome.resendCode')
                    : t('welcome.sendCode')}
            </button>
          )}
        </div>
      </div>

      {!verified && codeSent && (
        <div>
          <label className="block text-xs font-semibold text-text-primary mb-1">
            {t('welcome.verificationCodeLabel')}
          </label>
          <div className="flex gap-2">
            <input
              type="text"
              inputMode="numeric"
              maxLength={6}
              value={code}
              onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder={t('welcome.verificationCodePlaceholder')}
              className="flex-1 min-w-0 px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800 text-center font-mono tracking-widest"
            />
            <button
              type="button"
              onClick={handleVerifyCode}
              disabled={verifying || code.trim().length !== 6}
              className="shrink-0 px-3 py-1.5 text-xs font-bold text-white bg-teal-600 hover:bg-teal-700 disabled:bg-slate-400 rounded-lg transition-colors cursor-pointer disabled:cursor-not-allowed"
            >
              {verifying ? t('welcome.verifyingCode') : t('welcome.verify')}
            </button>
          </div>
        </div>
      )}

      {message && (
        <p className={`text-[11px] ${messageTone === 'err' ? 'text-red-600' : 'text-green-700'}`}>
          {message}
        </p>
      )}
    </div>
  );
};
