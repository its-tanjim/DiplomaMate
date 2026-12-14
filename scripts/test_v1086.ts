// v1.0.86 harness — Class Reminder fix.
//
// Diagnosis (2026-12-14): the reminder looked broken on real phones
// because (1) the exact-alarm grant was never requested, so alerts
// were inexact and Doze could hold them past the class start;
// (2) only TODAY's periods were scheduled, and only when the app was
// opened that day before (start − lead); (3) enabling the toggle
// inside the lead window silently skipped that class; (4) Settings
// never showed when the next alert would fire.
//
// Fix: exact-alarm check/request at toggle time, allowWhileIdle
// scheduling, a 7-day planner with a ~1-minute catch-up inside the
// lead window, a "Next alert" readout in Settings, and the missing
// beep.wav channel sound dropped.
//
// Checks: static source checks (nativeService, SettingsScreen,
// i18n) + the pure planner matrix on fixed dates.
//
// Run: npx tsx scripts/test_v1086.ts (exit 0 = all green).
import { readFileSync } from 'node:fs';
import {
  planRoutineAlerts,
  nextRoutineAlert,
  routineAlertId,
  ROUTINE_ALERT_HORIZON_DAYS,
  ROUTINE_ALERT_CATCHUP_MS,
  type RoutineReminderInput
} from '../src/services/routineReminderService';
import type { RoutinePeriod } from '../src/types';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('Static checks');
const nativeSrc = readFileSync('src/services/nativeService.ts', 'utf-8');
check('exact-alarm check wired', nativeSrc.includes('checkExactNotificationSetting'));
check('exact-alarm request wired', nativeSrc.includes('changeExactNotificationSetting'));
check('allowWhileIdle scheduling', nativeSrc.includes('allowWhileIdle: true'));
check('missing beep.wav dropped', !nativeSrc.includes("sound: 'beep.wav'"));

const settingsSrc = readFileSync('src/components/screens/SettingsScreen.tsx', 'utf-8');
check('toggle asks exact-alarm grant', settingsSrc.includes('checkExactAlarmPermission') && settingsSrc.includes('requestExactAlarmPermission'));
check('next-alert readout wired', settingsSrc.includes('nextRoutineAlert') && settingsSrc.includes('nextAlertLabel'));

const stringsSrc = readFileSync('src/i18n/strings.ts', 'utf-8');
for (const key of ['settings.exactAlarmNeeded', 'settings.exactAlarmStillOff', 'settings.nextClassAlert', 'settings.noUpcomingAlert']) {
  const occurrences = stringsSrc.split(`'${key}'`).length - 1;
  check(`i18n ${key} in EN + BN`, occurrences === 2, `found ${occurrences}`);
}

console.log('Planner matrix');
// 2026-12-14 is a Monday; 2026-12-18 is a Friday.
function period(partial: Partial<RoutinePeriod>): RoutinePeriod {
  return {
    id: 'p1',
    day: 'Monday',
    periodNumber: 1,
    startTime: '1:30 PM',
    endTime: '2:15 PM',
    subjectName: 'Java Programming',
    teacherName: 'Test Teacher',
    room: '338',
    shift: 'Day',
    section: 'A2',
    semester: 4,
    publication_status: 'published',
    ...partial
  } as RoutinePeriod;
}
function input(partial: Partial<RoutineReminderInput>): RoutineReminderInput {
  return {
    routine: [period({})],
    shift: 'Day',
    section: 'A2',
    semester: 4,
    leadMinutes: 30,
    enabled: true,
    ...partial
  };
}
const mon = (h: number, m: number) => new Date(2026, 11, 14, h, m).getTime();

// Before the lead window: fires at start − lead.
{
  const plan = planRoutineAlerts(input({}), mon(12, 0));
  check('pre-window: Monday alert planned', plan.length >= 1 && plan[0].period.day === 'Monday');
  check('pre-window: fires 13:00', plan[0].fireAt.getTime() === mon(13, 0), plan[0].fireAt.toString());
}
// Inside the lead window (the 2026-12-14 morning bug): catch-up.
{
  const plan = planRoutineAlerts(input({}), mon(13, 20));
  check('in-window: catch-up alert planned', plan.length >= 1 && plan[0].period.day === 'Monday');
  check('in-window: fires ~1 min out', plan[0].fireAt.getTime() === mon(13, 20) + ROUTINE_ALERT_CATCHUP_MS, plan[0].fireAt.toString());
}
// Class already started: no alert for it today.
{
  const plan = planRoutineAlerts(input({}), mon(13, 35));
  check('started: today skipped', plan.every(a => a.fireAt.getTime() > mon(13, 35)));
  // Only-Monday fixture: next Monday (21st) is beyond the 7-day
  // horizon, so the plan is empty rather than stale.
  check('started: nothing stale planned', plan.length === 0, `plan=${plan.length}`);
}
// 7-day horizon with a class every academic day; Friday skipped.
{
  const days = ['Saturday', 'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday'] as const;
  const routine = days.map((d, i) => period({ id: `p${i}`, day: d, periodNumber: i + 1 }));
  const plan = planRoutineAlerts(input({ routine }), mon(12, 0));
  const dates = new Set(plan.map(a => a.date.getDate()));
  // 7 calendar days (14th–20th); Friday the 18th has no classes,
  // so 6 dates carry alerts.
  check('horizon: 6 class dates in 7-day window', dates.size === 6 && !dates.has(18), `dates=${[...dates].join(',')}`);
  check('horizon: no Friday alert', plan.every(a => a.date.getDay() !== 5));
  check('horizon: sorted by fire time', plan.every((a, i) => i === 0 || plan[i - 1].fireAt.getTime() <= a.fireAt.getTime()));
}
// Disabled toggle: nothing planned.
check('disabled: empty plan', planRoutineAlerts(input({ enabled: false }), mon(12, 0)).length === 0);
// Cohort filter: other section / unpublished excluded.
{
  const routine = [
    period({ id: 'ok' }),
    period({ id: 'other-section', section: 'B2', periodNumber: 2 }),
    period({ id: 'draft', publication_status: 'draft', periodNumber: 3 })
  ];
  const plan = planRoutineAlerts(input({ routine }), mon(12, 0));
  check('cohort: only own published period', plan.every(a => a.period.id === 'ok') && plan.length >= 1);
}
// nextRoutineAlert = earliest planned; null when disabled.
{
  const next = nextRoutineAlert(input({}), mon(12, 0));
  check('next: earliest alert', next !== null && next.fireAt.getTime() === mon(13, 0));
  check('next: null when disabled', nextRoutineAlert(input({ enabled: false }), mon(12, 0)) === null);
}
// Stable ids: same date+period → same id; next week → different id.
{
  const p = period({});
  const a = routineAlertId(new Date(2026, 11, 14), p);
  const b = routineAlertId(new Date(2026, 11, 14), p);
  const c = routineAlertId(new Date(2026, 11, 21), p);
  check('ids: stable per date+period', a === b && a !== c);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
