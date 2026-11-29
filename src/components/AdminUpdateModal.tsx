import React, { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Download, RefreshCw } from 'lucide-react';
import {
  SHOW_ADMIN_UPDATE_EVENT,
  checkForAdminAppUpdateAuto,
  clearAdminUpdateSnooze,
  isAdminUpdateSnoozed,
  snoozeAdminUpdate,
  type AdminUpdateInfo
} from '../services/adminAppUpdateService';
import { nativeService } from '../services/nativeService';
import { Modal } from './common/Modal';

// Admin update popup modal (v1.0.30 — replaces the old AdminUpdateBanner).
// Same fix as the main app's AppUpdateModal: the banner was easy to miss
// and "Later"/X dismissed that version FOREVER, so the admin often never
// saw an update notification. This centred iOS-style alert pops up on
// login (native Android only) whenever a newer ADMIN APK is available
// (releases/admin-latest.json only — it never offers the main-app APK):
//  - "Download Update" opens the admin APK in the system browser.
//  - "Later" only SNOOZES 24 hours — the popup comes back daily until
//    the admin updates. There is no permanent dismiss any more.
//  - The admin manual "Check for Update" dispatches
//    SHOW_ADMIN_UPDATE_EVENT and the modal opens immediately.
export const AdminUpdateModal: React.FC = () => {
  const [update, setUpdate] = useState<AdminUpdateInfo | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!Capacitor.isNativePlatform()) return;
      const info = await checkForAdminAppUpdateAuto();
      if (cancelled) return;
      if (info?.available && info.tag && !isAdminUpdateSnoozed()) {
        setUpdate(info);
      }
    })();

    // Admin manual "Check for Update": open at once, bypassing the
    // throttle and the snooze (the check already fetched a fresh result).
    const onShowUpdate = (event: Event) => {
      const info = (event as CustomEvent<AdminUpdateInfo>).detail;
      if (!info?.available || !info.downloadUrl) return;
      clearAdminUpdateSnooze();
      setUpdate(info);
    };
    window.addEventListener(SHOW_ADMIN_UPDATE_EVENT, onShowUpdate);
    return () => {
      cancelled = true;
      window.removeEventListener(SHOW_ADMIN_UPDATE_EVENT, onShowUpdate);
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
    // Close without snoozing: if the admin comes back without
    // installing, the popup shows again on the next login until updated.
    setUpdate(null);
  };

  const snooze = () => {
    snoozeAdminUpdate();
    setUpdate(null);
  };

  return (
    <Modal
      onClose={snooze}
      labelledBy="admin-update-title"
      panelClassName="dm-modal-panel dm-modal-alert bg-surface rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200"
    >
      <div className="text-center space-y-3">
        <div className="w-12 h-12 rounded-2xl bg-teal-600 text-white flex items-center justify-center mx-auto">
          <RefreshCw aria-hidden="true" className="w-6 h-6" />
        </div>
        <div>
          <h2 id="admin-update-title" className="text-base font-bold text-teal-900">
            A new admin update is available — {update.tag}
          </h2>
          <p className="text-xs text-teal-800 leading-relaxed mt-1.5">
            A newer version of the DiplomaMate admin app is ready with the latest improvements and fixes.
          </p>
        </div>
        <div className="space-y-2 pt-1">
          <button
            type="button"
            onClick={() => void downloadUpdate()}
            className="w-full py-3 px-4 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-sm font-bold flex items-center justify-center gap-2 cursor-pointer"
          >
            <Download aria-hidden="true" className="w-4 h-4" />
            <span>Download Update</span>
          </button>
          <button
            type="button"
            onClick={snooze}
            className="w-full py-2.5 px-4 rounded-xl text-teal-900 text-xs font-semibold cursor-pointer hover:bg-teal-50"
          >
            Later
          </button>
        </div>
      </div>
    </Modal>
  );
};
