import React, { useEffect, useRef, useState } from 'react';
import { useApp } from '../../context/AppContext';
import { useLanguage } from '../../context/LanguageContext';
import { apiFetch } from '../../services/apiClient';
import { formatTime12h, parseTime12hToMinutes } from '../../data/shiftScheduleUtils';
import { pickNextClass, weekdayOf } from '../../utils/nextClass';
import { Capacitor } from '@capacitor/core';
import { 
  FileText, 
  GraduationCap, 
  ChevronRight, 
  Clock, 
  MapPin, 
  User, 
  ShieldCheck, 
  Megaphone, 
  PlusCircle, 
  CheckCircle2, 
  AlertCircle,
  Sparkles,
  BookOpen,
  ArrowUpRight,
  PhoneCall,
  Briefcase,
  X
} from 'lucide-react';
import { BtebOfficialNotice, RoutinePeriod, ScreenType, WeekDay } from '../../types';
import { Modal } from '../common/Modal';

const BTEB_HOME_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

export const HomeScreen: React.FC = () => {
  const { 
    userProfile, 
    accountType, 
    setActiveScreen, 
    setUserProfile,
    authToken,
    showToast,
    openNotesSection,
    routine, 
    assignments, 
    announcements,
    addAnnouncement,
    switchAccountType,
    notifications,
    jobs
  } = useApp();
  const { t } = useLanguage();

  // v1.0.49 — live clock for Today's Next Class: the card used to
  // show the first period of a hardcoded Saturday all day. It now
  // re-computes every 30s (and on focus/return) from the real day
  // and the real time.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNowMs(Date.now());
    const timer = window.setInterval(tick, 30_000);
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', tick);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);

  // Class Captain Notice Modal state
  const [showNoticeModal, setShowNoticeModal] = useState(false);
  const [noticeTitle, setNoticeTitle] = useState('');
  const [noticeContent, setNoticeContent] = useState('');
  const [noticePriority, setNoticePriority] = useState<'Important' | 'Normal'>('Important');
  const [btebNotices, setBtebNotices] = useState<BtebOfficialNotice[]>([]);
  const [isLoadingBtebNotices, setIsLoadingBtebNotices] = useState(true);
  const [btebNoticeError, setBtebNoticeError] = useState<string | null>(null);

  useEffect(() => {
    let isActive = true;
    let isFetching = false;
    let lastRequestedAt = 0;

    const fetchLatestBtebNotices = async (ignoreThrottle = false) => {
      if (isFetching || (!ignoreThrottle && Date.now() - lastRequestedAt < 60_000)) return;
      isFetching = true;
      lastRequestedAt = Date.now();

      try {
        const response = await apiFetch('/api/notices/bteb?page=1&pageSize=2');
        const data: {
          success?: boolean;
          error?: string;
          syncError?: string | null;
          notices?: BtebOfficialNotice[];
        } = await response.json();

        if (!response.ok || !data.success) {
          throw new Error(data.error || 'Failed to load official BTEB notices.');
        }

        if (isActive) {
          setBtebNotices(Array.isArray(data.notices) ? data.notices.slice(0, 2) : []);
          setBtebNoticeError(data.syncError ? t('home.btebSavedNotices') : null);
        }
      } catch {
        if (isActive) {
          setBtebNoticeError(t('home.btebRefreshFailed'));
        }
      } finally {
        isFetching = false;
        if (isActive) {
          setIsLoadingBtebNotices(false);
        }
      }
    };

    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') {
        void fetchLatestBtebNotices();
      }
    };

    void fetchLatestBtebNotices(true);
    const refreshInterval = window.setInterval(
      () => void fetchLatestBtebNotices(true),
      BTEB_HOME_REFRESH_INTERVAL_MS
    );
    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    // v1.0.56 — pull-to-refresh re-runs the BTEB fetch (throttle bypassed).
    const onPullRefresh = () => { void fetchLatestBtebNotices(true); };
    window.addEventListener('diplomamate:pull-refresh', onPullRefresh);

    return () => {
      isActive = false;
      window.clearInterval(refreshInterval);
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.removeEventListener('diplomamate:pull-refresh', onPullRefresh);
    };
  }, []);

  // v1.0.49 — live Next Class (pure helper, unit-tested in
  // scripts/test_v1049.ts): the real weekday from the device date
  // (academic days Saturday–Thursday; Friday has no classes) and the
  // next period whose END is still in the future — the current period
  // counts as "now". When nothing is left today, the next academic
  // day's first class is shown, labelled with that day. Recomputed
  // from `nowMs`, which ticks every 30s (see above).
  const cohort = {
    shift: userProfile.shift,
    section: userProfile.section,
    semester: Number(userProfile.semester)
  };
  const nextClass = pickNextClass(routine, cohort, nowMs);
  const todayName = weekdayOf(new Date(nowMs));
  const nowMinutes = new Date(nowMs).getHours() * 60 + new Date(nowMs).getMinutes();
  const dayLabel = (d: WeekDay): string =>
    ({
      Saturday: t('routine.daySaturday'),
      Sunday: t('routine.daySunday'),
      Monday: t('routine.dayMonday'),
      Tuesday: t('routine.dayTuesday'),
      Wednesday: t('routine.dayWednesday'),
      Thursday: t('routine.dayThursday')
    })[d];

  // v1.0.49 — profile completeness (same checklist as ProfileScreen):
  // any missing item shows the banner until it is filled.
  const missingProfileItems: string[] =
    accountType === 'student' || accountType === 'class_captain'
      ? [
          ...(!(userProfile.regNumber || '').trim() ? [t('profile.missingRegNumber')] : []),
          ...(!(userProfile.phone || '').trim() ? [t('profile.missingPhone')] : []),
          // v1.0.50: email counts as complete ONLY when verified —
          // a missing address shows "Email address", an unverified
          // one shows "Verify your email".
          ...(!(userProfile.email || '').trim()
            ? [t('profile.missingEmail')]
            : !userProfile.emailVerified
              ? [t('profile.missingEmailVerify')]
              : []),
          ...(!(userProfile.enrolledSubjects || []).length ? [t('profile.missingSubjects')] : []),
        ]
      : [];

  // v1.0.49 — web starting-soon alert: on the web there is no
  // background delivery, so while the app is open a class that starts
  // within the lead time shows an in-app banner (and a Web
  // Notification when permission was granted). Native gets the real
  // LocalNotification from the reminder scheduler instead.
  const leadMinutes = notifications.routineLeadMinutes ?? 30;
  let startingSoonPeriod: RoutinePeriod | null = null;
  if (nextClass && nextClass.isToday && !nextClass.isOngoing) {
    const minsToStart =
      parseTime12hToMinutes(nextClass.period.startTime, userProfile.shift) - nowMinutes;
    if (minsToStart > 0 && minsToStart <= leadMinutes) startingSoonPeriod = nextClass.period;
  }
  const [soonDismissedKey, setSoonDismissedKey] = useState('');
  const soonNotifiedRef = useRef('');
  useEffect(() => {
    if (Capacitor.isNativePlatform() || !startingSoonPeriod) return;
    const key = `${new Date(nowMs).toDateString()}:${startingSoonPeriod.id}`;
    if (soonNotifiedRef.current === key) return;
    soonNotifiedRef.current = key;
    if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(
          t('reminders.classStartingIn').replace('{minutes}', String(leadMinutes)),
          { body: `${startingSoonPeriod.subjectName} · ${formatTime12h(startingSoonPeriod.startTime)}` }
        );
      } catch {
        // Some browsers block notifications without a user gesture.
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startingSoonPeriod?.id]);

  const pendingAssignments = assignments.filter(a => a.status === 'Pending');

  const profileInitials = (userProfile.name || '?')
    .split(' ')
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase();

  // v1.0.72 — profile photo: tap the hero avatar to choose / remove a
  // photo. The file is downscaled client-side (max 512px long edge,
  // JPEG 0.85) so the upload stays small; the server validates the
  // bytes again (image-only, ≤5 MB) and stores one photo per user.
  const [showPhotoMenu, setShowPhotoMenu] = useState(false);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const photoInputRef = useRef<HTMLInputElement | null>(null);

  const downscalePhotoToJpeg = async (file: File): Promise<string> => {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('Could not read the photo.'));
      reader.readAsDataURL(file);
    });
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Could not read the photo.'));
      image.src = dataUrl;
    });
    const maxEdge = 512;
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not read the photo.');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.85);
  };

  const handlePhotoFile = async (file: File | undefined | null) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      showToast(t('home.photoNotImage'));
      return;
    }
    setUploadingPhoto(true);
    try {
      const jpegDataUrl = await downscalePhotoToJpeg(file);
      const res = await apiFetch('/api/profile/photo', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({ base64_data: jpegDataUrl, fileName: file.name }),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || data.success !== true || typeof data.photoUrl !== 'string') {
        showToast(typeof data.error === 'string' && data.error ? data.error : t('home.photoUploadFailed'));
        return;
      }
      setUserProfile((prev) => ({ ...prev, photoUrl: data.photoUrl as string }));
      showToast(t('home.photoSaved'));
    } catch {
      showToast(t('home.photoUploadFailed'));
    } finally {
      setUploadingPhoto(false);
      setShowPhotoMenu(false);
      if (photoInputRef.current) photoInputRef.current.value = '';
    }
  };

  const handleRemovePhoto = async () => {
    setUploadingPhoto(true);
    try {
      const res = await apiFetch('/api/profile/photo', {
        method: 'DELETE',
        headers: { ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || data.success !== true) {
        showToast(typeof data.error === 'string' && data.error ? data.error : t('home.photoUploadFailed'));
        return;
      }
      setUserProfile((prev) => ({ ...prev, photoUrl: null }));
      showToast(t('home.photoRemoved'));
    } catch {
      showToast(t('home.photoUploadFailed'));
    } finally {
      setUploadingPhoto(false);
      setShowPhotoMenu(false);
    }
  };

  const handlePostNotice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!noticeTitle.trim() || !noticeContent.trim()) return;
    const res = await addAnnouncement(noticeTitle, noticeContent, noticePriority);
    if (!res.success) return; // form stays open with the error toast
    setNoticeTitle('');
    setNoticeContent('');
    setShowNoticeModal(false);
  };

  return (
    <div className="space-y-6 pb-6">
      {/* Student Profile Hero Card (mockup style: avatar + pills + solid white button) */}
      <div className="bg-brand-blue rounded-3xl p-5 sm:p-7 text-white shadow-[0_10px_24px_-14px_rgba(37,99,235,0.5)] relative overflow-hidden">
        <div className="grid grid-cols-[auto_1fr] sm:grid-cols-[auto_1fr_auto] gap-4 sm:gap-5 items-center relative z-10">
          <button
            type="button"
            onClick={() => setShowPhotoMenu(true)}
            aria-label={t('home.changePhoto')}
            title={t('home.changePhoto')}
            className="grid h-[60px] w-[60px] sm:h-[76px] sm:w-[76px] shrink-0 cursor-pointer place-items-center overflow-hidden rounded-full border-2 border-white/30 bg-white/20 text-xl sm:text-[26px] font-extrabold tracking-wide text-white transition-transform hover:scale-[1.03] focus-visible:outline-2 focus-visible:outline-white"
          >
            {userProfile.photoUrl ? (
              <img src={userProfile.photoUrl} alt="" className="h-full w-full object-cover" />
            ) : (
              profileInitials
            )}
          </button>

          <div>
            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-white/80">
              <span>{t('home.greeting')}</span>
              {accountType === 'class_captain' ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-white/30 bg-white/15 px-2.5 py-1 text-xs font-bold text-white">
                  <ShieldCheck aria-hidden="true" className="w-3.5 h-3.5 text-white" />
                  {t('home.classCaptain')}
                </span>
              ) : (
                <span className="text-white/80 text-sm">· {t('home.diplomaStudent')}</span>
              )}
            </div>

            <h1 className="mt-2 text-[26px] sm:text-4xl leading-[1.1] font-bold tracking-tight text-white">
              {userProfile.name}
            </h1>

            <div className="mt-1.5 text-[15px] font-semibold text-white">
              {userProfile.department}
            </div>

            <div className="mt-2.5 flex flex-wrap gap-2">
              <span className="rounded-lg bg-white/15 px-2.5 py-1 text-xs font-semibold text-white">
                {t('welcome.semester')} {userProfile.semester}
              </span>
              <span className="rounded-lg bg-white/15 px-2.5 py-1 text-xs font-semibold text-white">
                {userProfile.shift} {t('welcome.shift')} ({t('home.sectionShort')} {userProfile.section})
              </span>
            </div>

            <div className="mt-3 flex flex-wrap gap-x-3.5 gap-y-1 font-mono text-[13px] font-semibold text-white/80">
              <span>{t('home.roll')} <b className="font-bold text-white">{userProfile.boardRoll}</b></span>
              <span>{t('home.reg')} <b className="font-bold text-white">{userProfile.regNumber}</b></span>
            </div>
          </div>

          <button
            onClick={() => setActiveScreen('profile')}
            className="col-span-2 sm:col-span-1 inline-flex min-h-[46px] w-full sm:w-auto items-center justify-center gap-2 whitespace-nowrap rounded-[14px] bg-white px-[18px] text-[15px] font-bold text-[#1d4ed8] shadow-lg shadow-black/25 transition-all hover:-translate-y-px cursor-pointer"
          >
            <span>{t('home.viewProfile')}</span>
            <ChevronRight aria-hidden="true" className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* v1.0.72 — profile photo picker (hidden file input + chooser) */}
      <input
        ref={photoInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(e) => { void handlePhotoFile(e.target.files?.[0]); }}
      />
      {showPhotoMenu && (
        <Modal
          onClose={() => setShowPhotoMenu(false)}
          labelledBy="home-photo-title"
          panelClassName="bg-surface rounded-2xl max-w-xs w-full p-5 shadow-xl border border-slate-200 animate-in fade-in zoom-in-95 duration-150"
          overlayClassName="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4"
          showCloseButton={false}
        >
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <h3 id="home-photo-title" className="font-bold text-text-primary text-base">{t('home.photoTitle')}</h3>
            <button
              onClick={() => setShowPhotoMenu(false)}
              className="text-slate-400 hover:text-slate-600 p-1 rounded-md"
              aria-label="Close"
            >
              ✕
            </button>
          </div>
          <div className="mt-4 space-y-2">
            <button
              onClick={() => photoInputRef.current?.click()}
              disabled={uploadingPhoto}
              className="w-full rounded-xl bg-brand-blue px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-60 cursor-pointer"
            >
              {uploadingPhoto ? t('home.photoUploading') : t('home.choosePhoto')}
            </button>
            {userProfile.photoUrl ? (
              <button
                onClick={() => void handleRemovePhoto()}
                disabled={uploadingPhoto}
                className="w-full rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-sm font-semibold text-red-600 transition-colors hover:bg-red-100 disabled:opacity-60 cursor-pointer"
              >
                {t('home.removePhoto')}
              </button>
            ) : null}
          </div>
        </Modal>
      )}

      {/* Class Captain Quick Broadcast Bar (If CR) */}
      {accountType === 'class_captain' && (
        <div className="bg-teal-50 border border-teal-200/90 rounded-2xl p-3.5 sm:p-4">
          <div className="flex items-center justify-between gap-2 mb-2">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-brand-teal text-white flex items-center justify-center shadow-xs">
                <ShieldCheck aria-hidden="true" className="w-4 h-4" />
              </div>
              <div>
                <h3 className="text-xs sm:text-sm font-bold text-text-primary">
                  {t('home.captainControlCenter')}
                </h3>
              </div>
            </div>
            <button
              onClick={() => openNotesSection('notices')}
              className="bg-brand-teal hover:bg-teal-700 text-white text-xs font-semibold px-3 py-1.5 rounded-lg shadow-xs flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Megaphone aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{t('home.publishGroupNotice')}</span>
            </button>
          </div>
          
          <div className="grid grid-cols-2 gap-2 pt-1">
            <button
              onClick={() => setActiveScreen('routine')}
              className="text-left p-2 rounded-lg bg-surface border border-teal-200/60 hover:border-teal-400 transition-colors cursor-pointer"
            >
              <span className="text-xs font-semibold text-slate-800 block">{t('home.editClassRoutine')}</span>
              <span className="text-[10px] text-slate-500">{t('home.editClassRoutineDesc')}</span>
            </button>
            <button
              onClick={() => openNotesSection('assignments')}
              className="text-left p-2 rounded-lg bg-surface border border-teal-200/60 hover:border-teal-400 transition-colors cursor-pointer"
            >
              <span className="text-xs font-semibold text-slate-800 block">{t('home.addClassAssignment')}</span>
              <span className="text-[10px] text-slate-500">{t('home.addClassAssignmentDesc')}</span>
            </button>
          </div>
        </div>
      )}

      {/* v1.0.49 — profile incomplete banner (students/captains only):
          any missing item (reg, phone, email, subjects) shows here
          until it is filled; tapping opens Profile. */}
      {missingProfileItems.length > 0 && (
        <button
          type="button"
          onClick={() => setActiveScreen('profile')}
          className="w-full text-left dm-card p-4 border-amber-200 bg-amber-50 flex items-center justify-between gap-3 cursor-pointer"
        >
          <div className="min-w-0">
            <p className="text-sm font-bold text-text-primary">{t('home.profileIncomplete')}</p>
            <p className="text-xs text-slate-600 mt-0.5">
              {t('home.profileIncompleteDesc')} {missingProfileItems.join(' · ')}
            </p>
          </div>
          <span className="shrink-0 text-xs font-semibold text-brand-blue">{t('home.completeNow')}</span>
        </button>
      )}

      {/* v1.0.49 — class starting soon (web only; native gets a real
          system notification from the reminder scheduler). */}
      {!Capacitor.isNativePlatform() &&
        startingSoonPeriod &&
        soonDismissedKey !== `${new Date(nowMs).toDateString()}:${startingSoonPeriod.id}` && (
          <div className="dm-card p-4 border-blue-200 bg-blue-50 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-bold text-text-primary">
                {t('reminders.classStartingIn').replace('{minutes}', String(leadMinutes))}
              </p>
              <p className="text-xs text-slate-600 mt-0.5">
                {startingSoonPeriod.subjectName} · {formatTime12h(startingSoonPeriod.startTime)}
                {startingSoonPeriod.room ? ` · ${t('home.room')} ${startingSoonPeriod.room}` : ''}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setSoonDismissedKey(`${new Date(nowMs).toDateString()}:${startingSoonPeriod.id}`)}
              className="shrink-0 p-2 rounded-lg text-slate-500 hover:bg-blue-100 transition-colors cursor-pointer"
              aria-label={t('common.close')}
            >
              <X aria-hidden="true" className="w-4 h-4" />
            </button>
          </div>
        )}

      {/* Up Next Class Alert Banner — v1.0.49: live. The current period
          shows as "Now", the next one as "Next"; when nothing is left
          today (or it is Friday) the next academic day's first class
          is shown instead. */}
      {nextClass && (
        <div className="dm-card p-4 sm:p-5">
          <div className="flex items-center justify-between text-xs text-slate-500 mb-2">
            <div className="flex items-center gap-1.5 font-medium text-brand-blue">
              <Clock aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{nextClass.isToday ? t('home.todaysNextClass') : t('home.noClassesToday')} · {formatTime12h(nextClass.period.startTime)} - {formatTime12h(nextClass.period.endTime)}</span>
            </div>
            <span className="text-slate-400 text-[11px]">
              {nextClass.isToday
                ? nextClass.isOngoing
                  ? t('home.now')
                  : t('home.next')
                : dayLabel(nextClass.day)} · {t('home.period')} #{nextClass.period.periodNumber}
            </span>
          </div>

          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="font-bold text-sm sm:text-base text-text-primary">
                {nextClass.period.subjectName}
              </h3>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 mt-1">
                <span className="inline-flex items-center gap-1">
                  <User aria-hidden="true" className="w-3.5 h-3.5 text-slate-400" />
                  {nextClass.period.teacherName}
                </span>
                <span className="inline-flex items-center gap-1">
                  <MapPin aria-hidden="true" className="w-3.5 h-3.5 text-slate-400" />
                  {nextClass.period.room}
                </span>
              </div>
            </div>
            <button
              onClick={() => setActiveScreen('routine')}
              className="shrink-0 p-2 rounded-lg bg-blue-50 text-brand-blue hover:bg-blue-100 transition-colors"
              aria-label={t('home.fullRoutine')}
              title={t('home.fullRoutine')}
            >
              <ChevronRight aria-hidden="true" className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Announcements / Notice Board */}
      {(announcements.length > 0 || btebNotices.length > 0 || isLoadingBtebNotices || btebNoticeError) && (
        <div className="space-y-2">
          <div className="flex items-center justify-between px-1">
            <h2 className="text-xs font-bold text-text-primary uppercase tracking-wider">
              {t('home.noticeBoard')}
            </h2>
          </div>
          <div className="dm-card p-4 space-y-3">
            {announcements.slice(0, 2).map((ann) => (
              <div key={ann.id} className="border-b border-slate-100 last:border-0 pb-2.5 last:pb-0">
                <div className="flex items-center justify-between gap-2 mb-1">
                  <span className="text-xs font-bold text-text-primary">{ann.title}</span>
                  <span className="text-[10px] text-slate-400 font-medium shrink-0">{ann.postedAt}</span>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {ann.content}
                </p>
                <div className="text-[10px] text-slate-400 mt-1">
                  {t('home.postedBy')} <span className="font-semibold text-slate-600">{ann.authorName}</span>
                </div>
              </div>
            ))}
            {btebNotices.map((notice) => (
              <div key={notice.id} className="border-b border-slate-100 last:border-0 pb-2.5 last:pb-0">
                <div className="flex items-center justify-between gap-2 mb-1">
                  <a
                    href={notice.noticeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-bold text-text-primary hover:text-brand-blue"
                  >
                    {notice.title}
                  </a>
                  <span className="text-[10px] text-slate-400 font-medium shrink-0">{notice.publishedDateDisplay}</span>
                </div>
                <div className="text-[10px] text-slate-400 mt-1">
                  {notice.sourceLabel} · {notice.category}
                  {notice.pdfUrl && (
                    <>
                      {' · '}
                      <a href={notice.pdfUrl} target="_blank" rel="noopener noreferrer" className="font-semibold text-brand-blue hover:underline">
                        {t('home.viewPdf')}
                      </a>
                    </>
                  )}
                </div>
              </div>
            ))}
            {isLoadingBtebNotices && btebNotices.length === 0 && (
              <p className="text-xs text-slate-500">{t('home.loadingBtebNotices')}</p>
            )}
            {btebNoticeError && (
              <p className="text-xs text-amber-700">{btebNoticeError}</p>
            )}
            {!isLoadingBtebNotices && btebNotices.length === 0 && !btebNoticeError && (
              <p className="text-xs text-slate-500">{t('home.noBtebNotices')}</p>
            )}
          </div>
        </div>
      )}

      {/* Core Screens Cards Section */}
      <div className="space-y-3">
        <div className="flex items-center justify-between px-1">
          <h2 className="text-sm font-bold text-text-primary tracking-tight">
            {t('home.academicModules')}
          </h2>
          <span className="text-xs text-slate-500">{t('welcome.semester')} {userProfile.semester}</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {/* Card 3: Diploma Job Circulars */}
          <button
            onClick={() => openNotesSection('jobs')}
            className="dm-card group p-4 sm:p-5 text-left hover:border-brand-teal hover:shadow-md hover:-translate-y-0.5 transition-all relative overflow-hidden cursor-pointer"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="w-10 h-10 rounded-xl bg-teal-50 text-brand-teal flex items-center justify-center group-hover:bg-brand-teal group-hover:text-white transition-colors">
                <Briefcase aria-hidden="true" className="w-5 h-5" />
              </div>
              <span className="text-xs font-semibold text-brand-teal group-hover:translate-x-0.5 transition-transform flex items-center gap-0.5">
                {t('home.browseJobs')} <ChevronRight aria-hidden="true" className="w-3.5 h-3.5" />
              </span>
            </div>
            <div className="mt-3">
              <h3 className="font-bold text-base text-text-primary">{t('home.jobCirculars')}</h3>
              <p className="text-xs text-slate-500 mt-0.5 line-clamp-1">
                {t('home.jobCircularsDesc')}
              </p>
              <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center gap-2 text-[11px] text-slate-600">
                <span className="font-semibold text-brand-teal">{jobs.length} {t('home.circulars')}</span>
                <span className="text-slate-300">·</span>
                <span>{t('home.govtPrivate')}</span>
              </div>
            </div>
          </button>

          {/* Card 4: Assignments & Lecture Notes */}
          <button
            onClick={() => openNotesSection('assignments')}
            className="dm-card group p-4 sm:p-5 text-left hover:border-brand-teal hover:shadow-md hover:-translate-y-0.5 transition-all relative overflow-hidden cursor-pointer"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="w-10 h-10 rounded-xl bg-teal-50 text-brand-teal flex items-center justify-center group-hover:bg-brand-teal group-hover:text-white transition-colors">
                <FileText aria-hidden="true" className="w-5 h-5" />
              </div>
              <span className="text-xs font-semibold text-brand-teal group-hover:translate-x-0.5 transition-transform flex items-center gap-0.5">
                {t('home.open')} <ChevronRight aria-hidden="true" className="w-3.5 h-3.5" />
              </span>
            </div>
            <div className="mt-3">
              <h3 className="font-bold text-base text-text-primary">{t('home.notesAssignments')}</h3>
              <p className="text-xs text-slate-500 mt-0.5 line-clamp-1">
                {t('home.notesAssignmentsDesc')}
              </p>
              <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center gap-2 text-[11px] text-slate-600">
                <span className="font-semibold text-amber-600">{pendingAssignments.length} {t('home.assignmentsDue')}</span>
                <span className="text-slate-300">·</span>
                <span className="text-brand-teal font-semibold">{t('home.subjectNotes')}</span>
              </div>
            </div>
          </button>

          {/* Card 4: My Semester */}
          <button
            onClick={() => setActiveScreen('semester')}
            className="group bg-surface rounded-2xl border border-slate-200/90 p-4 text-left shadow-xs hover:border-brand-blue hover:shadow-md transition-all relative overflow-hidden"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="w-10 h-10 rounded-xl bg-sky-50 text-sky-600 flex items-center justify-center group-hover:bg-sky-600 group-hover:text-white transition-colors">
                <GraduationCap aria-hidden="true" className="w-5 h-5" />
              </div>
              <span className="text-xs font-semibold text-sky-600 group-hover:translate-x-0.5 transition-transform flex items-center gap-0.5">
                {t('home.details')} <ChevronRight aria-hidden="true" className="w-3.5 h-3.5" />
              </span>
            </div>
            <div className="mt-3">
              <h3 className="font-bold text-base text-text-primary">{t('home.mySemester')}</h3>
              <p className="text-xs text-slate-500 mt-0.5 line-clamp-1">
                {t('home.mySemesterDesc')}
              </p>
              <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center gap-2 text-[11px] text-slate-600">
                <span className="font-semibold text-sky-700">{t('home.coreSubjects')}</span>
                <span className="text-slate-300">·</span>
                <span>{t('home.totalCredits')}</span>
              </div>
            </div>
          </button>

          {/* Card 5: BTEB Exam Results & Group Analytics */}
          <button
            onClick={() => setActiveScreen('bteb_results')}
            className="group bg-surface rounded-2xl border border-slate-200/90 p-4 text-left shadow-xs hover:border-brand-blue hover:shadow-md transition-all relative overflow-hidden cursor-pointer"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="w-10 h-10 rounded-xl bg-blue-50 text-brand-blue flex items-center justify-center group-hover:bg-brand-blue group-hover:text-white transition-colors">
                <BookOpen aria-hidden="true" className="w-5 h-5" />
              </div>
              <span className="text-xs font-semibold text-brand-blue group-hover:translate-x-0.5 transition-transform flex items-center gap-0.5">
                {t('common.search')} <ChevronRight aria-hidden="true" className="w-3.5 h-3.5" />
              </span>
            </div>
            <div className="mt-3">
              <h3 className="font-bold text-base text-text-primary">{t('home.btebResults')}</h3>
              <p className="text-xs text-slate-500 mt-0.5 line-clamp-1">
                {t('home.btebResultsDesc')}
              </p>
              <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center gap-2 text-[11px] text-slate-600">
                <span className="font-semibold text-brand-blue">{t('home.individualGroup')}</span>
                <span className="text-slate-300">·</span>
                <span>{t('home.rollRangeLookup')}</span>
              </div>
            </div>
          </button>

          {/* Card 7: Book List & Curriculum Catalog */}
          <button
            onClick={() => setActiveScreen('book_list')}
            className="group bg-surface rounded-2xl border border-slate-200/90 p-4 text-left shadow-xs hover:border-blue-600 hover:shadow-md transition-all relative overflow-hidden cursor-pointer sm:col-span-2"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center group-hover:bg-blue-600 group-hover:text-white transition-colors">
                <BookOpen aria-hidden="true" className="w-5 h-5" />
              </div>
              <span className="text-xs font-semibold text-blue-600 group-hover:translate-x-0.5 transition-transform flex items-center gap-0.5">
                {t('home.openBookList')} <ChevronRight aria-hidden="true" className="w-3.5 h-3.5" />
              </span>
            </div>
            <div className="mt-3">
              <h3 className="font-bold text-base text-text-primary">{t('home.bookList')}</h3>
              <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center gap-2 text-[11px] text-slate-600">
                <span className="font-semibold text-blue-600">{t('home.technologies19')}</span>
                <span className="text-slate-300">·</span>
                <span>{t('home.regulations')}</span>
                <span className="text-slate-300">·</span>
                <span>{t('home.semesters18')}</span>
              </div>
            </div>
          </button>

          {/* Card 8: AI Study Assistant */}
          <button
            onClick={() => setActiveScreen('ai_study')}
            className="group bg-surface rounded-2xl border border-slate-200/90 p-4 text-left shadow-xs hover:border-violet-600 hover:shadow-md transition-all relative overflow-hidden cursor-pointer sm:col-span-2"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="w-10 h-10 rounded-xl bg-violet-50 text-violet-600 flex items-center justify-center group-hover:bg-violet-600 group-hover:text-white transition-colors">
                <Sparkles aria-hidden="true" className="w-5 h-5" />
              </div>
              <span className="text-xs font-semibold text-violet-600 group-hover:translate-x-0.5 transition-transform flex items-center gap-0.5">
                Ask AI <ChevronRight aria-hidden="true" className="w-3.5 h-3.5" />
              </span>
            </div>
            <div className="mt-3">
              <h3 className="font-bold text-base text-text-primary">AI Study Assistant</h3>
              <p className="text-xs text-slate-500 mt-0.5 line-clamp-1">
                Ask anything about your subjects — answers in Bangla or English
              </p>
              <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center gap-2 text-[11px] text-slate-600">
                <span className="font-semibold text-violet-600">Chat with AI</span>
                <span className="text-slate-300">·</span>
                <span>Concepts, problems &amp; syllabus help</span>
              </div>
            </div>
          </button>
        </div>
      </div>

      {/* Class Captain Modal: Post Notice */}
      {showNoticeModal && (
        <Modal
          onClose={() => setShowNoticeModal(false)}
          labelledBy="home-notice-title"
          panelClassName="bg-surface rounded-2xl max-w-md w-full p-5 shadow-xl border border-slate-200 animate-in fade-in zoom-in-95 duration-150"
          overlayClassName="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4"
          showCloseButton={false}
        >
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-teal-50 text-brand-teal flex items-center justify-center">
                  <Megaphone aria-hidden="true" className="w-4 h-4" />
                </div>
                <h3 id="home-notice-title" className="font-bold text-text-primary text-base">{t('home.broadcastNotice')}</h3>
              </div>
              <button 
                onClick={() => setShowNoticeModal(false)}
                className="text-slate-400 hover:text-slate-600 p-1 rounded-md"
               aria-label="Close">
                ✕
              </button>
            </div>

            <form onSubmit={handlePostNotice} className="space-y-3.5 mt-3">
              <div>
                <label className="block text-xs font-semibold text-text-primary mb-1">{t('home.noticeTitle')}</label>
                <input
                  type="text"
                  required
                  placeholder={t('home.noticeTitlePlaceholder')}
                  value={noticeTitle}
                  onChange={(e) => setNoticeTitle(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg text-text-primary focus:outline-none focus:ring-2 focus:ring-brand-teal"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-text-primary mb-1">{t('home.announcementMessage')}</label>
                <textarea
                  required
                  rows={3}
                  placeholder={t('home.announcementPlaceholder')}
                  value={noticeContent}
                  onChange={(e) => setNoticeContent(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg text-text-primary focus:outline-none focus:ring-2 focus:ring-brand-teal"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-text-primary mb-1">{t('home.priority')}</label>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setNoticePriority('Important')}
                    className={`flex-1 py-1.5 px-3 rounded-lg border text-xs font-semibold transition-all ${
                      noticePriority === 'Important' 
                        ? 'bg-rose-50 border-rose-300 text-rose-700' 
                        : 'bg-slate-50 border-slate-200 text-slate-600'
                    }`}
                  >
                    {t('home.priorityImportant')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setNoticePriority('Normal')}
                    className={`flex-1 py-1.5 px-3 rounded-lg border text-xs font-semibold transition-all ${
                      noticePriority === 'Normal' 
                        ? 'bg-teal-50 border-teal-300 text-teal-700' 
                        : 'bg-slate-50 border-slate-200 text-slate-600'
                    }`}
                  >
                    {t('home.priorityNormal')}
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowNoticeModal(false)}
                  className="flex-1 py-2 px-3 rounded-xl border border-slate-200 text-slate-600 text-xs font-semibold hover:bg-slate-50 transition-colors cursor-pointer"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2 px-3 rounded-xl bg-brand-teal text-white text-xs font-semibold hover:bg-teal-700 transition-colors shadow-xs cursor-pointer"
                >
                  {t('home.postToNoticeBoard')}
                </button>
              </div>
            </form>
        </Modal>
      )}
    </div>
  );
};
