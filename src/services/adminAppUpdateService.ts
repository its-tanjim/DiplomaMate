import { Capacitor } from '@capacitor/core';
import { ADMIN_VERSION_CODE, ADMIN_VERSION_NAME } from '../config/adminAppVersion';

// Admin in-app update checker (v1.0.24). Mirrors the main app's checker
// (src/services/appUpdateService.ts), but the admin APK has no GitHub
// release, so the ONLY source is the small JSON file committed to the
// repo: releases/admin-latest.json, read from raw.githubusercontent.com
// (no API rate limit, no login). Every admin release must update
// releases/admin-latest.json to match the new version. The checker never
// offers the main-app APK — the download URL in admin-latest.json always
// points at the admin APK file under releases/.
//
// v1.0.30 — popup modal (AdminUpdateModal), NOT the old easy-to-miss
// banner. Same flaw as the main app: "Later"/X dismissed that version
// FOREVER, so the admin often never saw an update notification. Now
// "Later" only snoozes 24 hours and the last check result is cached, so
// the popup is evaluated on every login while the network check still
// runs at most once a day.

const ADMIN_LATEST_JSON_URL =
  'https://raw.githubusercontent.com/its-tanjim/DiplomaMate/main/releases/admin-latest.json';
const LAST_CHECK_KEY = 'diplomamate_admin_update_last_check';
const LAST_RESULT_KEY = 'diplomamate_admin_update_last_result';
const SNOOZED_UNTIL_KEY = 'diplomamate_admin_update_snoozed_until';
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SNOOZE_MS = 24 * 60 * 60 * 1000;

/** Event the admin manual check dispatches to show the modal at once. */
export const SHOW_ADMIN_UPDATE_EVENT = 'diplomamate:show-admin-update';

export interface AdminUpdateInfo {
  available: boolean;
  latestCode: number;
  tag: string;
  downloadUrl: string | null;
}

export async function fetchLatestAdminRelease(): Promise<AdminUpdateInfo | null> {
  try {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 10000);
    const res = await fetch(ADMIN_LATEST_JSON_URL, { signal: controller.signal });
    window.clearTimeout(timeoutId);
    if (!res.ok) return null;
    const data = await res.json();
    const versionCode = Number(data.versionCode);
    const tag = String(data.tag || '');
    if (!Number.isInteger(versionCode) || versionCode <= 0 || !tag) return null;
    const downloadUrl =
      typeof data.downloadUrl === 'string' && data.downloadUrl
        ? data.downloadUrl
        : `https://raw.githubusercontent.com/its-tanjim/DiplomaMate/main/releases/DiplomaMate-Admin-v1.0.${versionCode}-debug.apk`;
    return {
      available: versionCode > ADMIN_VERSION_CODE,
      latestCode: versionCode,
      tag,
      downloadUrl
    };
  } catch {
    return null;
  }
}

function storeAdminUpdateInfo(info: AdminUpdateInfo): void {
  try {
    localStorage.setItem(LAST_RESULT_KEY, JSON.stringify(info));
  } catch {
    // Ignore storage errors.
  }
}

/** Last check result, so the modal can be evaluated on every login. */
export function getCachedAdminUpdateInfo(): AdminUpdateInfo | null {
  try {
    const raw = localStorage.getItem(LAST_RESULT_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (
      typeof data !== 'object' ||
      data === null ||
      typeof data.available !== 'boolean' ||
      !Number.isInteger(data.latestCode) ||
      typeof data.tag !== 'string' ||
      !data.tag
    ) {
      return null;
    }
    return {
      available: data.available,
      latestCode: data.latestCode,
      tag: data.tag,
      downloadUrl:
        typeof data.downloadUrl === 'string' ? data.downloadUrl : null
    };
  } catch {
    return null;
  }
}

/** True while a "Later" snooze is still active (24h from the tap). */
export function isAdminUpdateSnoozed(): boolean {
  try {
    const until = Number(localStorage.getItem(SNOOZED_UNTIL_KEY) || 0);
    return until > Date.now();
  } catch {
    return false;
  }
}

/** "Later": hide the popup for 24 hours, then it comes back daily. */
export function snoozeAdminUpdate(): void {
  try {
    localStorage.setItem(SNOOZED_UNTIL_KEY, String(Date.now() + SNOOZE_MS));
  } catch {
    // Ignore storage errors.
  }
}

export function clearAdminUpdateSnooze(): void {
  try {
    localStorage.removeItem(SNOOZED_UNTIL_KEY);
  } catch {
    // Ignore storage errors.
  }
}

// Automatic check: native Android only. The NETWORK check still runs at
// most once a day, but when throttled this returns the cached last result
// instead of null — so the popup is evaluated on every login from the
// last known result + snooze state. On the web the admin panel updates
// itself through the Worker deploy, so no check is needed.
export async function checkForAdminAppUpdateAuto(): Promise<AdminUpdateInfo | null> {
  if (!Capacitor.isNativePlatform()) return null;
  try {
    const last = Number(localStorage.getItem(LAST_CHECK_KEY) || 0);
    if (Date.now() - last < CHECK_INTERVAL_MS) {
      const cached = getCachedAdminUpdateInfo();
      return cached?.available ? cached : null;
    }
  } catch {
    // Storage unavailable — still check.
  }
  const info = await fetchLatestAdminRelease();
  try {
    localStorage.setItem(LAST_CHECK_KEY, String(Date.now()));
    if (info) storeAdminUpdateInfo(info);
  } catch {
    // Ignore storage errors.
  }
  return info;
}

/**
 * Show the update popup immediately (admin manual check). Bypasses the
 * 24h network throttle AND the snooze — the caller already fetched a
 * fresh result. The modal listens for this event.
 */
export function requestAdminUpdateModal(info: AdminUpdateInfo): void {
  clearAdminUpdateSnooze();
  try {
    window.dispatchEvent(
      new CustomEvent(SHOW_ADMIN_UPDATE_EVENT, { detail: info })
    );
  } catch {
    // Ignore dispatch errors (e.g. no window).
  }
}

export function currentAdminVersionLabel(): string {
  return `v${ADMIN_VERSION_NAME} (build ${ADMIN_VERSION_CODE})`;
}
