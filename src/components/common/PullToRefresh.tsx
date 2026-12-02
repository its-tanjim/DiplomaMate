import React, { useEffect, useRef, useState } from 'react';
import { useLanguage } from '../../context/LanguageContext';

// v1.0.56 — pull-to-refresh. The app scrolls the window (there is no
// per-screen scroll container), so this listens for touch gestures on
// the window and only engages on a mostly-downward pull that starts
// while the page is already at the very top (scrollY === 0). Past the
// threshold it calls onRefresh and shows an iOS-style spinner until
// the refresh resolves. Normal scrolling is untouched: the gesture
// only arms after a downward move, and the browser's native
// pull-to-refresh is disabled while this component is mounted (see
// the .dm-ptr-active rule in index.css) so the two never fight.
// The gesture itself cannot be tested headlessly — the refresh logic
// is covered by scripts/test_v1056.ts and the user tests the pull on
// a real phone.
const PULL_THRESHOLD_PX = 75;
const MAX_PULL_PX = 120;

export const PullToRefresh: React.FC<{
  onRefresh: () => Promise<void>;
  disabled?: boolean;
  children: React.ReactNode;
}> = ({ onRefresh, disabled = false, children }) => {
  const { t } = useLanguage();
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const pullRef = useRef(0);
  const refreshingRef = useRef(false);
  const trackingRef = useRef<{ startY: number; startX: number; active: boolean } | null>(null);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  // Scope the native-pull-to-refresh opt-out to this app shell only.
  useEffect(() => {
    document.documentElement.classList.add('dm-ptr-active');
    return () => {
      document.documentElement.classList.remove('dm-ptr-active');
    };
  }, []);

  useEffect(() => {
    if (disabled) return;
    const setPullBoth = (value: number) => {
      pullRef.current = value;
      setPull(value);
    };
    const onTouchStart = (e: TouchEvent) => {
      if (refreshingRef.current) return;
      const target = e.target as HTMLElement | null;
      // Never hijack a pull that starts inside a form field or a modal.
      if (target?.closest('input, textarea, select, [role="dialog"], [data-no-ptr]')) return;
      if (window.scrollY > 0) return;
      const touch = e.touches[0];
      trackingRef.current = { startY: touch.clientY, startX: touch.clientX, active: false };
    };
    const onTouchMove = (e: TouchEvent) => {
      const tr = trackingRef.current;
      if (!tr || refreshingRef.current) return;
      const touch = e.touches[0];
      const dy = touch.clientY - tr.startY;
      const dx = Math.abs(touch.clientX - tr.startX);
      if (!tr.active) {
        if (dy > 8 && dy > dx * 1.5 && window.scrollY <= 0) {
          tr.active = true;
        } else if (dy < -8 || dx > 16) {
          trackingRef.current = null;
        }
        return;
      }
      if (dy <= 0) {
        setPullBoth(0);
        return;
      }
      // Resistance: the indicator trails the finger at half speed.
      setPullBoth(Math.min(dy * 0.5, MAX_PULL_PX));
    };
    const onTouchEnd = async () => {
      const tr = trackingRef.current;
      trackingRef.current = null;
      if (!tr?.active) {
        setPullBoth(0);
        return;
      }
      if (pullRef.current >= PULL_THRESHOLD_PX) {
        refreshingRef.current = true;
        setRefreshing(true);
        setPullBoth(0);
        try {
          await onRefreshRef.current();
        } finally {
          refreshingRef.current = false;
          setRefreshing(false);
        }
      } else {
        setPullBoth(0);
      }
    };
    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: true });
    window.addEventListener('touchend', onTouchEnd, { passive: true });
    return () => {
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
    };
  }, [disabled]);

  const showIndicator = refreshing || pull > 0;
  const offsetY = refreshing ? 0 : Math.min(pull * 0.6, 48);
  return (
    <>
      {showIndicator && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed left-1/2 top-16 z-[90]"
          style={{
            transform: `translate(-50%, ${offsetY}px)`,
            opacity: refreshing ? 1 : Math.min(1, pull / 40),
            transition: refreshing || pull === 0 ? 'transform 200ms ease, opacity 200ms ease' : 'none'
          }}
        >
          <div className="flex items-center gap-2 rounded-full border border-slate-200 bg-surface px-3 py-1.5 text-xs font-semibold text-text-primary shadow-md">
            <span className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-slate-300 border-t-blue-600" />
            <span>
              {refreshing
                ? t('common.refreshing')
                : pull >= PULL_THRESHOLD_PX
                  ? t('common.releaseToRefresh')
                  : t('common.pullToRefresh')}
            </span>
          </div>
        </div>
      )}
      {children}
    </>
  );
};
