import { Capacitor } from '@capacitor/core';
import { APP_VERSION_CODE, APP_VERSION_NAME } from '../config/appVersion';

// In-app update checker. The latest APK is published as a GitHub Release
// (tag v1.0.<build>, APK attached as an asset). The app asks the public
// GitHub Releases API for the latest release and compares its build number
// with this binary's build number. No login or token is needed — the repo
// is public — and a failed check simply returns null so the app never
// breaks because an update could not be checked.
//
// v1.0.47 — popup modal (AppUpdateModal), NOT the old easy-to-miss banner.
// Why the banner failed: the network check ran at most once a day, and
// tapping "Later"/X dismissed that version FOREVER (dismissTag), so a
// user who tapped Later once — or opened the app on a slow network —
// never saw the update again. The modal fixes all three:
//  - "Later" only SNOOZES 24 hours (diplomamate_update_snoozed_until);
//    the popup comes back daily until the user updates.
//  - The last check RESULT is cached (diplomamate_update_last_result),
//    so the popup is evaluated on every app open even though the NETWORK
//    check still runs at most once a day (GitHub API rate limits).
//  - A manual "Check for Update" in Settings dispatches
//    SHOW_UPDATE_EVENT and shows the popup immediately, bypassing the
//    throttle and the snooze.

const LATEST_RELEASE_URL =
  'https://api.github.com/repos/its-tanjim/DiplomaMate/releases/latest';
// Fallback source: a small JSON file committed to the repo. The GitHub
// Releases API is unauthenticated (60 req/hour per IP) and fails on shared
// mobile IPs, so when it fails the app reads this file from
// raw.githubusercontent.com instead — raw file serving has no API rate
// limit. Every release must update releases/latest.json to match the new
// version (see the release habit doc).
const LATEST_JSON_URL =
  'https://raw.githubusercontent.com/its-tanjim/DiplomaMate/main/releases/latest.json';
const LAST_CHECK_KEY = 'diplomamate_update_last_check';
const LAST_RESULT_KEY = 'diplomamate_update_last_result';
const SNOOZED_UNTIL_KEY = 'diplomamate_update_snoozed_until';
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SNOOZE_MS = 24 * 60 * 60 * 1000;

/** Event the Settings manual check dispatches to show the modal at once. */
export const SHOW_UPDATE_EVENT = 'diplomamate:show-update';

export interface AppUpdateInfo {
  available: boolean;
  latestCode: number;
  tag: string;
  downloadUrl: string | null;
  notes: string;
}

export function parseReleaseTag(tag: string): number | null {
  const match = /v?1\.0\.(\d+)\s*$/.exec(tag.trim());
  return match ? Number(match[1]) : null;
}

export async function fetchLatestRelease(): Promise<AppUpdateInfo | null> {
  try {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 10000);
    const res = await fetch(LATEST_RELEASE_URL, {
      signal: controller.signal,
      headers: { Accept: 'application/vnd.github+json' }
    });
    window.clearTimeout(timeoutId);
    if (!res.ok) return fetchLatestReleaseFromRepoFile();
    const data = await res.json();
    const latestCode = parseReleaseTag(String(data.tag_name || ''));
    if (latestCode === null) return fetchLatestReleaseFromRepoFile();
    const apk = Array.isArray(data.assets)
      ? data.assets.find(
          (asset: any) =>
            typeof asset?.name === 'string' && asset.name.endsWith('.apk')
        )
      : null;
    // Download source: the attached release asset when there is one,
    // otherwise the APK file committed to the repo under releases/
    // (release assets need uploads.github.com, which the GitHub token
    // used for publishing does not cover — the repo file is the reliable
    // path, and the release tag is the version marker).
    const downloadUrl =
      apk?.browser_download_url ||
      `https://raw.githubusercontent.com/its-tanjim/DiplomaMate/main/releases/DiplomaMate-v1.0.${latestCode}-debug.apk`;
    return {
      available: latestCode > APP_VERSION_CODE,
      latestCode,
      tag: String(data.tag_name || ''),
      downloadUrl,
      notes: String(data.body || '')
    };
  } catch {
    return fetchLatestReleaseFromRepoFile();
  }
}

// Fallback when the GitHub Releases API fails (e.g. its unauthenticated
// 60 req/hour per-IP rate limit on shared mobile IPs): read the small
// releases/latest.json file from raw.githubusercontent.com, which has no
// API rate limit. Returns null only when this source fails too.
async function fetchLatestReleaseFromRepoFile(): Promise<AppUpdateInfo | null> {
  try {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 10000);
    const res = await fetch(LATEST_JSON_URL, { signal: controller.signal });
    window.clearTimeout(timeoutId);
    if (!res.ok) return null;
    const data = await res.json();
    const versionCode = Number(data.versionCode);
    const tag = String(data.tag || '');
    if (!Number.isInteger(versionCode) || versionCode <= 0 || !tag) return null;
    const downloadUrl =
      typeof data.downloadUrl === 'string' && data.downloadUrl
        ? data.downloadUrl
        : `https://raw.githubusercontent.com/its-tanjim/DiplomaMate/main/releases/DiplomaMate-v1.0.${versionCode}-debug.apk`;
    return {
      available: versionCode > APP_VERSION_CODE,
      latestCode: versionCode,
      tag,
      downloadUrl,
      notes: ''
    };
  } catch {
    return null;
  }
}

function storeUpdateInfo(info: AppUpdateInfo): void {
  try {
    localStorage.setItem(LAST_RESULT_KEY, JSON.stringify(info));
  } catch {
    // Ignore storage errors.
  }
}

/** Last check result, so the modal can be evaluated on every app open. */
export function getCachedUpdateInfo(): AppUpdateInfo | null {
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
        typeof data.downloadUrl === 'string' ? data.downloadUrl : null,
      notes: typeof data.notes === 'string' ? data.notes : ''
    };
  } catch {
    return null;
  }
}

/** True while a "Later" snooze is still active (24h from the tap). */
export function isUpdateSnoozed(): boolean {
  try {
    const until = Number(localStorage.getItem(SNOOZED_UNTIL_KEY) || 0);
    return until > Date.now();
  } catch {
    return false;
  }
}

/** "Later": hide the popup for 24 hours, then it comes back daily. */
export function snoozeUpdate(): void {
  try {
    localStorage.setItem(SNOOZED_UNTIL_KEY, String(Date.now() + SNOOZE_MS));
  } catch {
    // Ignore storage errors.
  }
}

export function clearUpdateSnooze(): void {
  try {
    localStorage.removeItem(SNOOZED_UNTIL_KEY);
  } catch {
    // Ignore storage errors.
  }
}

// Automatic check: native Android only. The NETWORK check still runs at
// most once a day (GitHub rate limits), but when throttled this returns
// the cached last result instead of null — so the popup is evaluated on
// every app open from the last known result + snooze state. On the web
// the app updates itself through the Render deploy, so no check is needed.
export async function checkForAppUpdateAuto(): Promise<AppUpdateInfo | null> {
  if (!Capacitor.isNativePlatform()) return null;
  try {
    const last = Number(localStorage.getItem(LAST_CHECK_KEY) || 0);
    if (Date.now() - last < CHECK_INTERVAL_MS) {
      const cached = getCachedUpdateInfo();
      return cached?.available ? cached : null;
    }
  } catch {
    // Storage unavailable — still check.
  }
  const info = await fetchLatestRelease();
  try {
    localStorage.setItem(LAST_CHECK_KEY, String(Date.now()));
    if (info) storeUpdateInfo(info);
  } catch {
    // Ignore storage errors.
  }
  return info;
}

/**
 * Show the update popup immediately (Settings manual check). Bypasses the
 * 24h network throttle AND the snooze — the caller already fetched a
 * fresh result. The modal listens for this event.
 */
export function requestUpdateModal(info: AppUpdateInfo): void {
  clearUpdateSnooze();
  try {
    window.dispatchEvent(
      new CustomEvent(SHOW_UPDATE_EVENT, { detail: info })
    );
  } catch {
    // Ignore dispatch errors (e.g. no window).
  }
}

export function currentVersionLabel(): string {
  return `v${APP_VERSION_NAME} (build ${APP_VERSION_CODE})`;
}
