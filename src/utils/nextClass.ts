import { parseTime12hToMinutes } from '../data/shiftScheduleUtils';
import type { RoutinePeriod, Section, Shift, WeekDay } from '../types';

// v1.0.49 — the pure Next Class selection, extracted so the node test
// harness can unit-test it directly (HomeScreen renders this result).
// Academic days are Saturday–Thursday; Friday has no classes.

export const ACADEMIC_DAYS: WeekDay[] = ['Saturday', 'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday'];

export function weekdayOf(date: Date): WeekDay | 'Friday' {
  const d = date.getDay(); // 0 Sun … 6 Sat
  return d === 5 ? 'Friday' : ACADEMIC_DAYS[(d + 1) % 7];
}

export interface RoutineCohort {
  shift: Shift;
  section: Section;
  semester: number;
}

export interface NextClassResult {
  period: RoutinePeriod;
  day: WeekDay;
  isToday: boolean;
  isOngoing: boolean;
}

function cohortRoutines(routine: RoutinePeriod[], cohort: RoutineCohort): RoutinePeriod[] {
  return routine.filter(
    r =>
      (r.publication_status === 'published' || !r.publication_status) &&
      r.shift === cohort.shift &&
      r.section === cohort.section &&
      Number(r.semester) === Number(cohort.semester)
  );
}

export function classesForDay(routine: RoutinePeriod[], cohort: RoutineCohort, day: WeekDay): RoutinePeriod[] {
  return [...cohortRoutines(routine, cohort).filter(r => r.day === day)].sort(
    (a, b) =>
      parseTime12hToMinutes(a.startTime, cohort.shift) - parseTime12hToMinutes(b.startTime, cohort.shift)
  );
}

/**
 * The next period whose END is still in the future — the current
 * period counts as "now". When nothing is left today (or it is
 * Friday), the next academic day's first class is returned,
 * labelled with that day. Null when the cohort has no periods at all.
 */
export function pickNextClass(
  routine: RoutinePeriod[],
  cohort: RoutineCohort,
  nowMs: number
): NextClassResult | null {
  const todayName = weekdayOf(new Date(nowMs));
  const nowMinutes = new Date(nowMs).getHours() * 60 + new Date(nowMs).getMinutes();
  if (todayName !== 'Friday') {
    const upcoming = classesForDay(routine, cohort, todayName).find(
      p => parseTime12hToMinutes(p.endTime, cohort.shift) > nowMinutes
    );
    if (upcoming) {
      return {
        period: upcoming,
        day: todayName,
        isToday: true,
        isOngoing: parseTime12hToMinutes(upcoming.startTime, cohort.shift) <= nowMinutes
      };
    }
  }
  // Nothing left today (or Friday): the next academic day's first class.
  const startIdx = todayName === 'Friday' ? 0 : ACADEMIC_DAYS.indexOf(todayName) + 1;
  for (let i = 0; i < ACADEMIC_DAYS.length; i++) {
    const day = ACADEMIC_DAYS[(startIdx + i) % ACADEMIC_DAYS.length];
    const classes = classesForDay(routine, cohort, day);
    if (classes.length > 0) {
      return { period: classes[0], day, isToday: false, isOngoing: false };
    }
  }
  return null;
}
