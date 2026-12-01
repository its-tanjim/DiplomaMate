import { Capacitor } from '@capacitor/core';
import { nativeService } from './nativeService';
import { parseTime12hToMinutes } from '../data/shiftScheduleUtils';
import { weekdayOf } from '../utils/nextClass';
import type { RoutinePeriod, Section, Shift } from '../types';

// v1.0.49 — the Class Routine Reminder never worked: the Settings
// toggle saved a preference nothing consumed, and schedulePeriodAlert
// had zero callers (and fired a 5s sample with a random id). This is
// the real scheduler: one LocalNotification per TODAY'S period at
// (period start − lead minutes), on channel bteb_routine_alerts.
// Native Android only — on the web there is no background delivery,
// so Home shows the in-app starting-soon alert instead.

/**
 * Stable notification id per date + period, in the 2_100_000 range
 * (assignment reminders use small ids; this keeps the two apart).
 * Same date + period always maps to the same id, so cancelling
 * today's ids before rescheduling replaces instead of duplicating.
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

/**
 * Cancels today's (and yesterday's, in case the app was closed)
 * pending period alerts for this cohort, then schedules one alert
 * per remaining period of today at (start − leadMinutes). Returns
 * how many alerts were scheduled. No-ops on the web and when the
 * toggle is off. Friday has no classes, so nothing is scheduled.
 */
export async function rescheduleRoutineReminders(input: RoutineReminderInput): Promise<number> {
  const today = new Date();
  const todayName = weekdayOf(today);
  const cohort = input.routine.filter(
    r =>
      (r.publication_status === 'published' || !r.publication_status) &&
      r.shift === input.shift &&
      r.section === input.section &&
      Number(r.semester) === Number(input.semester)
  );

  // Cancel anything that could still be pending for today or
  // yesterday before scheduling — a routine edit, a lead-time
  // change or a new day must never stack duplicates.
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const cancelIds = new Set<number>();
  for (const p of cohort) {
    if (p.day === todayName) cancelIds.add(routineAlertId(today, p));
    if (p.day === weekdayOf(yesterday)) cancelIds.add(routineAlertId(yesterday, p));
  }
  await nativeService.cancelScheduledNotifications([...cancelIds]);

  if (!input.enabled || todayName === 'Friday') return 0;
  if (!Capacitor.isNativePlatform()) return 0;

  const now = Date.now();
  let scheduled = 0;
  for (const p of cohort.filter(r => r.day === todayName)) {
    const startMin = parseTime12hToMinutes(p.startTime, input.shift);
    const fireAt = new Date(today);
    fireAt.setHours(0, 0, 0, 0);
    fireAt.setMinutes(startMin - input.leadMinutes);
    if (fireAt.getTime() <= now) continue; // already started — no alert
    const ok = await nativeService.schedulePeriodAlert(p, input.leadMinutes, fireAt, routineAlertId(today, p));
    if (ok) scheduled++;
  }
  return scheduled;
}
