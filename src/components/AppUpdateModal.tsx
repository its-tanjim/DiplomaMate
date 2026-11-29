import React, { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Download, RefreshCw } from 'lucide-react';
import {
  SHOW_UPDATE_EVENT,
  checkForAppUpdateAuto,
  clearUpdateSnooze,
  fetchLatestRelease,
  isUpdateSnoozed,
  snoozeUpdate,
  type AppUpdateInfo
} from '../services/appUpdateService';
import { evaluateVersionControl, getAppConfig } from '../services/appConfigService';
import { nativeService } from '../services/nativeService';
import { Modal } from './common/Modal';

// Update popup modal (v1.0.47 — replaces the old AppUpdateBanner).
// The banner was easy to miss (an inline strip under the header) and,
// worse, tapping "Later"/X dismissed that version FOREVER, so most users
// never saw an update notification at all. This is a centred iOS-style
// alert that pops up on app open (after login, native Android only)
// whenever a newer APK is available:
//  - "Download Update" opens the APK in the system browser, as before
//    (one tap to install after the download, same as any APK outside
//    the Play Store).
//  - "Later" only SNOOZES 24 hours — the popup comes back daily until
//    the user updates. There is no permanent dismiss any more.
//  - Server version control (GET /api/app-config): below minVersionCode
//    with forceUpdate the full-screen ForceUpdatePrompt owns it (this
//    modal stays hidden); below minVersionCode without force the modal
//    is required — Download only, no Later, no X, no Escape-dismiss.
//  - The Settings manual check dispatches SHOW_UPDATE_EVENT and the
//    modal opens immediately, bypassing the throttle and the snooze.
export const AppUpdateModal: React.FC = () => {
  const [update, setUpdate] = useState<AppUpdateInfo | null>(null);
  const [required, setRequired] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!Capacitor.isNativePlatform()) return;
      const [info, config] = await Promise.all([
        checkForAppUpdateAuto(),
        getAppConfig()
      ]);
      if (cancelled) return;
      const vc = evaluateVersionControl(config?.appVersionControl ?? null);
      if (vc && vc.status === 'forced') {
        // The full-screen prompt owns this case; no modal.
        return;
      }
      if (vc && vc.status === 'required') {
        // Strong prompt: prefer the GitHub release when it is newer,
        // otherwise build the prompt from the server version control.
        if (info?.available && info.downloadUrl) {
          setUpdate(info);
        } else {
          const release = await fetchLatestRelease();
          if (cancelled) return;
          setUpdate({
            available: true,
            latestCode: vc.latestVersionCode,
            tag: `v1.0.${vc.latestVersionCode}`,
            downloadUrl:
              vc.updateUrl ||
              release?.downloadUrl ||
              `https://raw.githubusercontent.com/its-tanjim/DiplomaMate/main/releases/DiplomaMate-v1.0.${vc.latestVersionCode}-debug.apk`,
            notes: ''
          });
        }
        setRequired(true);
        return;
      }
      if (info?.available && info.tag && !isUpdateSnoozed()) {
        setUpdate(info);
      }
    })();

    // Settings manual "Check for Update": open at once, bypassing the
    // throttle and the snooze (the check already fetched a fresh result).
    const onShowUpdate = (event: Event) => {
      const info = (event as CustomEvent<AppUpdateInfo>).detail;
      if (!info?.available || !info.downloadUrl) return;
      clearUpdateSnooze();
      setRequired(false);
      setUpdate(info);
    };
    window.addEventListener(SHOW_UPDATE_EVENT, onShowUpdate);
    return () => {
      cancelled = true;
      window.removeEventListener(SHOW_UPDATE_EVENT, onShowUpdate);
    };
  }, []);

  if (!update) return null;

  const downloadUpdate = async () => {
    if (!update.downloadUrl) return;
    try {
      await nativeService.openExternalUrl(update.downloadUrl);
    } catch {
      window.open(update.downloadUrl, '_blank', 'noopener,noreferrer');
    }
    // Close without snoozing: if the user comes back without installing,
    // the popup shows again on the next app open until they update.
    setUpdate(null);
  };

  const snooze = () => {
    snoozeUpdate();
    setUpdate(null);
  };

  const accent = required
    ? { iconBg: 'bg-amber-500', button: 'bg-amber-600 hover:bg-amber-700', title: 'text-amber-900', body: 'text-amber-800' }
    : { iconBg: 'bg-teal-600', button: 'bg-teal-600 hover:bg-teal-700', title: 'text-teal-900', body: 'text-teal-800' };

  return (
    <Modal
      onClose={required ? () => {} : snooze}
      labelledBy="app-update-title"
      showCloseButton={!required}
      panelClassName="dm-modal-panel dm-modal-alert bg-surface rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200"
    >
      <div className="text-center space-y-3">
        <div className={`w-12 h-12 rounded-2xl ${accent.iconBg} text-white flex items-center justify-center mx-auto`}>
          <RefreshCw aria-hidden="true" className="w-6 h-6" />
        </div>
        <div>
          <h2 id="app-update-title" className={`text-base font-bold ${accent.title}`}>
            {required ? `Update required — ${update.tag}` : `A new update is available — ${update.tag}`}
          </h2>
          <p className={`text-xs ${accent.body} leading-relaxed mt-1.5`}>
            {required
              ? 'Your version is below the minimum supported version. Please update to keep using DiplomaMate.'
              : 'A newer version of DiplomaMate is ready with the latest improvements and fixes.'}
          </p>
        </div>
        <div className="space-y-2 pt-1">
          <button
            type="button"
            onClick={() => void downloadUpdate()}
            className={`w-full py-3 px-4 rounded-xl ${accent.button} text-white text-sm font-bold flex items-center justify-center gap-2 cursor-pointer`}
          >
            <Download aria-hidden="true" className="w-4 h-4" />
            <span>Download Update</span>
          </button>
          {!required && (
            <button
              type="button"
              onClick={snooze}
              className="w-full py-2.5 px-4 rounded-xl text-teal-900 text-xs font-semibold cursor-pointer hover:bg-teal-50"
            >
              Later
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
};
