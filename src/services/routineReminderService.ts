import { Capacitor } from '@capacitor/core';
import { nativeService } from './nativeService';
import { parseTime12hToMinutes } from '../data/shiftScheduleUtils';
import { weekdayOf } from '../utils/nextClass';
import type { RoutinePeriod, Section, Shift } from '../types';

// v1.0.49 — the Class Routine Reminder never worked: the Settings
// toggle saved a preference nothing consumed, and schedulePeriodAlert
// had zero callers (and fired a 5s sample with a random id). This is
// the real scheduler: one LocalNotification per period at (period
// start − lead minutes), on channel bteb_routine_alerts. Native
// Android only — on the web there is no background delivery, so Home
// shows the in-app starting-soon alert instead.
//
// v1.0.86 — the reminder still looked broken on real phones:
//   1. only TODAY's periods were scheduled, and only when the app
//      happened to be opened that day before (start − lead);
//   2. enabling the toggle inside the lead window silently skipped
//      that class (fireAt already past);
//   3. the exact-alarm grant was never requested (nativeService now
//      asks at toggle time), so alerts were inexact and Doze could
//      hold them past the class start.
// The planner below schedules the next 7 academic days, fires a
// catch-up alert ~1 minute out when the toggle is enabled inside a
// lead window, and is a pure function so the harness can test it
// without a device.

/**
 * Stable notification id per date + period, in the 2_100_000 range
 * (assignment reminders use small ids; this keeps the two apart).
 * Same date + period always maps to the same id, so cancelling
 * before rescheduling replaces instead of duplicating.
 */
export function routineAlertId(date: Date, period: RoutinePeriod): number {
  const mmdd = (date.getMonth() + 1) * 100 + date.getDate();
  return 2_100_000 + mmdd * 100 + period.periodNumber;
}

export interface RoutineReminderInput {
  routine: RoutinePeriod[];
  shift: Shift;
  section: Section;
  semester: number;
  leadMinutes: number;
  enabled: boolean;
}

export interface PlannedRoutineAlert {
  date: Date;
  period: RoutinePeriod;
  fireAt: Date;
}

/** How many days ahead alerts are scheduled (today + 6). */
export const ROUTINE_ALERT_HORIZON_DAYS = 7;

/** Catch-up delay when enabling inside a lead window. */
export const ROUTINE_ALERT_CATCHUP_MS = 60_000;

function cohortPeriods(input: RoutineReminderInput): RoutinePeriod[] {
  return input.routine.filter(
    r =>
      (r.publication_status === 'published' || !r.publication_status) &&
      r.shift === input.shift &&
      r.section === input.section &&
      Number(r.semester) === Number(input.semester)
  );
}

function startOfDayPlus(base: Date, dayOffset: number): Date {
  const d = new Date(base);
  d.setDate(d.getDate() + dayOffset);
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * Pure planner: every alert that should be pending for this cohort
 * over the next ROUTINE_ALERT_HORIZON_DAYS days. Friday has no
 * classes. A period whose class has already started gets no alert;
 * a period inside its lead window (fire time past, class not yet
 * started) gets a catch-up alert ~1 minute out instead of being
 * silently skipped. Sorted by fire time.
 */
export function planRoutineAlerts(
  input: RoutineReminderInput,
  nowMs: number = Date.now()
): PlannedRoutineAlert[] {
  if (!input.enabled) return [];
  const cohort = cohortPeriods(input);
  const planned: PlannedRoutineAlert[] = [];
  for (let offset = 0; offset < ROUTINE_ALERT_HORIZON_DAYS; offset++) {
    const date = startOfDayPlus(new Date(nowMs), offset);
    const dayName = weekdayOf(date);
    if (dayName === 'Friday') continue;
    for (const p of cohort.filter(r => r.day === dayName)) {
      const startMin = parseTime12hToMinutes(p.startTime, input.shift);
      const startAt = new Date(date);
      startAt.setMinutes(startMin);
      if (startAt.getTime() <= nowMs) continue; // class already started
      const fireAt = new Date(startAt.getTime() - input.leadMinutes * 60_000);
      planned.push({
        date,
        period: p,
        fireAt: fireAt.getTime() <= nowMs ? new Date(nowMs + ROUTINE_ALERT_CATCHUP_MS) : fireAt
      });
    }
  }
  return planned.sort((a, b) => a.fireAt.getTime() - b.fireAt.getTime());
}

/** The next alert that will fire, or null when none is planned. */
export function nextRoutineAlert(
  input: RoutineReminderInput,
  nowMs: number = Date.now()
): PlannedRoutineAlert | null {
  return planRoutineAlerts(input, nowMs)[0] ?? null;
}

/**
 * Cancels every pending period alert in the scheduling window
 * (yesterday through the horizon, so alerts left by the old
 * today-only scheduler are cleaned up too), then schedules the
 * planned alerts. Returns how many were scheduled. No-ops on the
 * web and when the toggle is off.
 */
export async function rescheduleRoutineReminders(input: RoutineReminderInput): Promise<number> {
  const now = new Date();
  const cohort = cohortPeriods(input);

  const cancelIds = new Set<number>();
  for (let offset = -1; offset < ROUTINE_ALERT_HORIZON_DAYS; offset++) {
    const date = startOfDayPlus(now, offset);
    const dayName = weekdayOf(date);
    for (const p of cohort) {
      if (p.day === dayName) cancelIds.add(routineAlertId(date, p));
    }
  }
  await nativeService.cancelScheduledNotifications([...cancelIds]);

  if (!input.enabled) return 0;
  if (!Capacitor.isNativePlatform()) return 0;

  let scheduled = 0;
  for (const alert of planRoutineAlerts(input)) {
    const ok = await nativeService.schedulePeriodAlert(
      alert.period,
      input.leadMinutes,
      alert.fireAt,
      routineAlertId(alert.date, alert.period)
    );
    if (ok) scheduled++;
  }
  return scheduled;
}
