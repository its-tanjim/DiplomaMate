import React, { useState, useEffect, useRef } from 'react';
import {
  Clock,
  Sun,
  Moon,
  RotateCcw,
  Save,
  X,
  Sliders,
  Coffee,
  Edit3,
  CheckCircle2,
  AlertCircle
} from 'lucide-react';
import { Shift, ShiftScheduleConfig, PeriodSlotConfig, PeriodBreakConfig } from '../../types';
import {
  SHIFT_DEFAULT_START_TIME,
  DEFAULT_PERIOD_DURATION_MINUTES,
  recalculateShiftSchedulePeriods,
  formatTime12h,
  updateIndividualPeriodSlot,
  resetSinglePeriodToSuggested,
  buildDefaultShiftScheduleConfig
} from '../../data/shiftScheduleUtils';
import { TimePicker } from './TimePicker';
import { Modal } from './Modal';
import { useOptionalLanguage } from '../../context/LanguageContext';

interface ShiftScheduleConfigModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialShift: Shift;
  shiftSchedules: Record<Shift, ShiftScheduleConfig>;
  onSaveSchedule: (
    config: Partial<ShiftScheduleConfig> & { shift: Shift; forceResetAllManual?: boolean }
  ) => Promise<ShiftScheduleConfig>;
  onResetSchedule: (shift: Shift, periodNumber?: number) => Promise<ShiftScheduleConfig>;
  onShiftChanged?: (shift: Shift) => void;
  /**
   * Read-only mode: timings stay visible but nothing can be edited and
   * no Save/Reset is offered. The main app always uses this — a
   * system_admin session there is redirected to the separate admin app,
   * so a save from the main app could never reach the server (it stayed
   * local-only and the next launch overwrote it with server defaults).
   * The admin panel passes readOnly={false}.
   */
  readOnly?: boolean;
}

export const ShiftScheduleConfigModal: React.FC<ShiftScheduleConfigModalProps> = ({
  isOpen,
  onClose,
  initialShift,
  shiftSchedules,
  onSaveSchedule,
  onResetSchedule,
  onShiftChanged,
  readOnly = false
}) => {
  // The modal is shared with the admin app, which has no
  // LanguageProvider: useOptionalLanguage falls back to English there.
  const { t } = useOptionalLanguage();

  // Display name for a shift in the current language; the stored
  // value stays English (it is data).
  const shiftName = (s: Shift): string => (s === 'Morning' ? t('routine.shiftMorning') : t('routine.shiftDay'));
  const [editingShift, setEditingShift] = useState<Shift>(initialShift);
  const [draftConfig, setDraftConfig] = useState<ShiftScheduleConfig>(() =>
    shiftSchedules[initialShift] || buildDefaultShiftScheduleConfig(initialShift)
  );
  const [isSaving, setIsSaving] = useState(false);

  // Tracks the last server value the draft was synced from, so a late
  // fetch can re-sync the draft without wiping in-progress edits.
  const prevOpenRef = useRef(false);
  const lastSourceRef = useRef('');

  // Sync draft when the modal opens, and re-sync when the server values
  // arrive while it is open (shiftSchedules was missing from the deps
  // before: opening the modal before the fetch landed showed defaults,
  // and saving then overwrote the real schedule with defaults).
  // A re-sync only happens while the user has not edited the draft yet.
  useEffect(() => {
    const justOpened = isOpen && !prevOpenRef.current;
    prevOpenRef.current = isOpen;
    if (!isOpen) return;
    if (justOpened) {
      setEditingShift(initialShift);
      const source = shiftSchedules[initialShift] || buildDefaultShiftScheduleConfig(initialShift);
      const sourceJson = JSON.stringify(source);
      setDraftConfig(JSON.parse(sourceJson));
      lastSourceRef.current = sourceJson;
      return;
    }
    const source = shiftSchedules[editingShift] || buildDefaultShiftScheduleConfig(editingShift);
    const sourceJson = JSON.stringify(source);
    if (sourceJson !== lastSourceRef.current && JSON.stringify(draftConfig) === lastSourceRef.current) {
      setDraftConfig(JSON.parse(sourceJson));
      lastSourceRef.current = sourceJson;
    }
    // editingShift/draftConfig are read from the render that triggered
    // this effect; they are intentionally not deps (see comment above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialShift, shiftSchedules]);

  const handleSwitchShiftTab = (targetShift: Shift) => {
    setEditingShift(targetShift);
    const source = shiftSchedules[targetShift] || buildDefaultShiftScheduleConfig(targetShift);
    setDraftConfig(JSON.parse(JSON.stringify(source)));
    lastSourceRef.current = JSON.stringify(source);
    if (onShiftChanged) {
      onShiftChanged(targetShift);
    }
  };

  if (!isOpen) return null;

  const rebuildDraftPeriods = (
    nextStartTime: string,
    nextDuration: number,
    nextCount: number,
    nextBreaks: PeriodBreakConfig[],
    existingPeriods: PeriodSlotConfig[],
    forceResetManual = false
  ) => {
    const updatedPeriods = recalculateShiftSchedulePeriods({
      firstPeriodStartTime: nextStartTime,
      defaultDurationMinutes: nextDuration,
      numberOfPeriods: nextCount,
      existingPeriods,
      breaks: nextBreaks,
      forceResetAllManual: forceResetManual
    });

    setDraftConfig(prev => ({
      ...prev,
      firstPeriodStartTime: nextStartTime,
      defaultDurationMinutes: nextDuration,
      numberOfPeriods: nextCount,
      breaks: nextBreaks,
      periods: updatedPeriods
    }));
  };

  const handleFirstPeriodStartChange = (newStart: string) => {
    rebuildDraftPeriods(
      newStart,
      draftConfig.defaultDurationMinutes,
      draftConfig.numberOfPeriods,
      draftConfig.breaks || [],
      draftConfig.periods,
      false
    );
  };

  const handleDefaultDurationChange = (newDuration: number) => {
    const clamped = Math.max(5, Math.min(300, Number(newDuration) || DEFAULT_PERIOD_DURATION_MINUTES));
    rebuildDraftPeriods(
      draftConfig.firstPeriodStartTime,
      clamped,
      draftConfig.numberOfPeriods,
      draftConfig.breaks || [],
      draftConfig.periods,
      false
    );
  };

  const handlePeriodCountChange = (newCount: number) => {
    const clamped = Math.max(1, Math.min(12, Number(newCount) || 7));
    rebuildDraftPeriods(
      draftConfig.firstPeriodStartTime,
      draftConfig.defaultDurationMinutes,
      clamped,
      draftConfig.breaks || [],
      draftConfig.periods,
      false
    );
  };

  const handleBreakChange = (afterPeriodNumber: number, minutes: number) => {
    const clamped = Math.max(0, Math.min(180, Number(minutes) || 0));
    const existingBreaks = (draftConfig.breaks || []).filter(
      b => b.afterPeriodNumber !== afterPeriodNumber
    );
    const nextBreaks: PeriodBreakConfig[] =
      clamped > 0
        ? [...existingBreaks, { afterPeriodNumber, durationMinutes: clamped, label: 'Break' }]
        : existingBreaks;

    // Also update period slot's breakAfterMinutes
    const updatedExisting = draftConfig.periods.map(p =>
      p.periodNumber === afterPeriodNumber ? { ...p, breakAfterMinutes: clamped } : p
    );

    rebuildDraftPeriods(
      draftConfig.firstPeriodStartTime,
      draftConfig.defaultDurationMinutes,
      draftConfig.numberOfPeriods,
      nextBreaks,
      updatedExisting,
      false
    );
  };

  const handleIndividualPeriodTimeEdit = (
    periodNumber: number,
    updates: { startTime?: string; endTime?: string }
  ) => {
    const updated = updateIndividualPeriodSlot(draftConfig, periodNumber, updates);
    setDraftConfig(updated);
  };

  const handleResetSinglePeriod = (periodNumber: number) => {
    const updated = resetSinglePeriodToSuggested(draftConfig, periodNumber);
    setDraftConfig(updated);
  };

  const handleResetFullShiftToDefaults = async () => {
    setIsSaving(true);
    try {
      const fresh = await onResetSchedule(editingShift);
      const freshJson = JSON.stringify(fresh);
      setDraftConfig(JSON.parse(freshJson));
      lastSourceRef.current = freshJson;
    } finally {
      setIsSaving(false);
    }
  };

  const handleSave = async () => {
    setIsSaving(true);
    try {
      await onSaveSchedule({
        ...draftConfig,
        shift: editingShift
      });
      onClose();
    } finally {
      setIsSaving(false);
    }
  };

  const manualOverrideCount = draftConfig.periods.filter(p => p.isManuallyEdited).length;

  return (
    <Modal
      onClose={onClose}
      labelledBy="shift-schedule-title"
      panelClassName="bg-surface w-full max-w-2xl rounded-t-3xl sm:rounded-3xl p-5 max-h-[92vh] flex flex-col shadow-2xl animate-in slide-in-from-bottom duration-200"
      overlayClassName="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-50 flex items-end sm:items-center justify-center p-0 sm:p-4"
      showCloseButton={false}
    >
        {/* Header */}
        <div className="flex justify-between items-start pb-3 border-b border-slate-100">
          <div className="flex items-center space-x-2.5">
            <div className="w-10 h-10 rounded-xl bg-blue-50 border border-blue-100 flex items-center justify-center text-blue-700">
              <Sliders aria-hidden="true" size={20} />
            </div>
            <div>
              <h3 id="shift-schedule-title" className="text-base font-bold text-slate-900">
                {t('schedule.title')}
              </h3>
              <p className="text-[11px] text-slate-500">
                {t('schedule.subtitle')}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100"
          >
            <X aria-hidden="true" size={18} />
          </button>
        </div>

        {/* Shift Selector Tabs */}
        <div className="grid grid-cols-2 gap-2 my-3 bg-slate-100 p-1 rounded-xl">
          <button
            type="button"
            onClick={() => handleSwitchShiftTab('Morning')}
            className={`py-2 px-3 rounded-lg text-xs font-bold flex items-center justify-center space-x-1.5 transition-all ${
              editingShift === 'Morning'
                ? 'bg-surface text-blue-950 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Sun aria-hidden="true" size={14} className={editingShift === 'Morning' ? 'text-amber-500' : 'text-slate-400'} />
            <span>{t('schedule.morningTab')}</span>
          </button>
          <button
            type="button"
            onClick={() => handleSwitchShiftTab('Day')}
            className={`py-2 px-3 rounded-lg text-xs font-bold flex items-center justify-center space-x-1.5 transition-all ${
              editingShift === 'Day'
                ? 'bg-surface text-blue-950 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Moon aria-hidden="true" size={14} className={editingShift === 'Day' ? 'text-blue-600' : 'text-slate-400'} />
            <span>{t('schedule.dayTab')}</span>
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="overflow-y-auto flex-1 space-y-4 pr-1">
          {readOnly && (
            <div className="bg-blue-50/90 border border-blue-200 rounded-xl p-2.5 flex items-start gap-2 text-[11px] text-blue-900">
              <AlertCircle aria-hidden="true" size={14} className="text-blue-600 shrink-0 mt-px" />
              <span>
                <strong>{t('schedule.viewOnly')}</strong> {t('schedule.viewOnlyRest')}
              </span>
            </div>
          )}
          <fieldset disabled={readOnly} className="space-y-4 border-0 m-0 p-0 min-w-0">
          {/* Global Shift Controls */}
          <div className="bg-slate-50 rounded-2xl p-3.5 border border-slate-200/80 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                <Clock aria-hidden="true" size={13} className="text-blue-600" />
                {shiftName(editingShift)} {t('schedule.baseParamsSuffix')}
              </span>
              {!readOnly && (
                <button
                  type="button"
                  onClick={handleResetFullShiftToDefaults}
                  disabled={isSaving}
                  className="text-[11px] font-bold text-rose-600 hover:text-rose-700 bg-rose-50 hover:bg-rose-100 px-2.5 py-1 rounded-lg border border-rose-200 flex items-center gap-1 transition-colors"
                >
                  <RotateCcw aria-hidden="true" size={11} />
                  <span>{t('schedule.resetDefaults').replace('{shift}', shiftName(editingShift))}</span>
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {/* 1. First Period Start Time */}
              <div>
                <TimePicker
                  label={t('schedule.firstPeriodStart')}
                  value={draftConfig.firstPeriodStartTime}
                  onChange={handleFirstPeriodStartChange}
                />
                <p className="text-[10px] text-slate-500 mt-1">
                  {t('schedule.defaultFor').replace('{shift}', shiftName(editingShift))} <strong>{SHIFT_DEFAULT_START_TIME[editingShift]}</strong>
                </p>
              </div>

              {/* 2. Default Period Duration */}
              <div>
                <label className="text-xs font-semibold text-slate-600 block mb-1">
                  {t('schedule.durationLabel')}
                </label>
                <div className="flex items-center space-x-1.5">
                  <input
                    type="number"
                    min={5}
                    max={240}
                    value={draftConfig.defaultDurationMinutes}
                    onChange={e => handleDefaultDurationChange(Number(e.target.value))}
                    className="w-full p-2.5 rounded-xl border border-slate-200 bg-surface text-sm font-bold text-slate-900 focus:outline-none focus:border-blue-600"
                  />
                </div>
                <div className="flex flex-wrap gap-1 mt-1.5">
                  {[35, 40, 45, 50, 60].map(mins => (
                    <button
                      key={mins}
                      type="button"
                      onClick={() => handleDefaultDurationChange(mins)}
                      className={`px-2 py-0.5 rounded-md text-[10px] font-bold border transition-colors ${
                        draftConfig.defaultDurationMinutes === mins
                          ? 'bg-blue-900 text-white border-blue-900'
                          : 'bg-surface text-slate-600 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {mins}{t('schedule.minShort')}{mins === 45 ? ' ' + t('schedule.defaultTag') : ''}
                    </button>
                  ))}
                </div>
              </div>

              {/* 3. Number of Periods */}
              <div>
                <label className="text-xs font-semibold text-slate-600 block mb-1">
                  {t('schedule.periodCountLabel')}
                </label>
                <select
                  value={draftConfig.numberOfPeriods}
                  onChange={e => handlePeriodCountChange(Number(e.target.value))}
                  className="w-full p-2.5 rounded-xl border border-slate-200 bg-surface text-sm font-bold text-slate-900 focus:outline-none focus:border-blue-600"
                >
                  {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(cnt => (
                    <option key={cnt} value={cnt}>
                      {cnt} {cnt === 1 ? t('schedule.periodSingular') : t('schedule.periodsPlural')} {cnt === 7 ? t('schedule.standardTag') : ''}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {manualOverrideCount > 0 && (
              <div className="bg-amber-50/90 border border-amber-200 rounded-xl p-2.5 flex items-center justify-between text-[11px] text-amber-900">
                <div className="flex items-center space-x-2">
                  <AlertCircle aria-hidden="true" size={14} className="text-amber-600 shrink-0" />
                  <span>
                    {t('schedule.manualOverrides').replace('{count}', String(manualOverrideCount))}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Individual Period Slots & Breaks */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between px-1">
              <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wider">
                {t('schedule.periodTimings')} ({draftConfig.periods.length} {t('schedule.periodsWord')})
              </h4>
            </div>

            {draftConfig.periods.map((slot, index) => {
              const isLastPeriod = index === draftConfig.periods.length - 1;
              return (
                <div
                  key={slot.periodNumber}
                  className={`rounded-2xl p-3 border transition-all ${
                    slot.isManuallyEdited
                      ? 'bg-amber-50/40 border-amber-300'
                      : 'bg-surface border-slate-200'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div className="flex items-center space-x-2">
                      <span className="px-2.5 py-0.5 rounded-lg bg-blue-950 text-white text-xs font-bold">
                        {t('schedule.periodWord')} {slot.periodNumber}
                      </span>
                      <span className="text-xs font-semibold text-slate-700">
                        {formatTime12h(slot.startTime)} – {formatTime12h(slot.endTime)}
                      </span>
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-slate-100 text-slate-600">
                        {slot.durationMinutes} {t('schedule.minWord')}
                      </span>
                      {slot.isManuallyEdited ? (
                        <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-md bg-amber-100 text-amber-800 border border-amber-300">
                          <Edit3 aria-hidden="true" size={10} /> {t('schedule.manualOverride')}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-md bg-green-50 text-green-700 border border-green-200">
                          <CheckCircle2 aria-hidden="true" size={10} /> {t('schedule.autoCalculated')}
                        </span>
                      )}
                    </div>

                    {slot.isManuallyEdited && (
                      <button
                        type="button"
                        onClick={() => handleResetSinglePeriod(slot.periodNumber)}
                        className="text-[11px] font-bold text-blue-700 hover:text-blue-900 bg-blue-50 hover:bg-blue-100 px-2.5 py-1 rounded-lg border border-blue-200 flex items-center gap-1"
                      >
                        <RotateCcw aria-hidden="true" size={11} />
                        <span>{t('schedule.resetPeriod').replace('{n}', String(slot.periodNumber))}</span>
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-end">
                    <TimePicker
                      label={'P' + slot.periodNumber + ' ' + t('schedule.startTime')}
                      value={slot.startTime}
                      onChange={val =>
                        handleIndividualPeriodTimeEdit(slot.periodNumber, { startTime: val })
                      }
                    />
                    <TimePicker
                      label={'P' + slot.periodNumber + ' ' + t('schedule.endTime')}
                      value={slot.endTime}
                      onChange={val =>
                        handleIndividualPeriodTimeEdit(slot.periodNumber, { endTime: val })
                      }
                    />
                    {!isLastPeriod ? (
                      <div>
                        <label className="text-xs font-semibold text-slate-600 flex items-center gap-1 mb-1">
                          <Coffee aria-hidden="true" size={11} className="text-amber-600" />
                          <span>{t('schedule.breakAfter').replace('{n}', String(slot.periodNumber))}</span>
                        </label>
                        <div className="flex items-center space-x-1">
                          <input
                            type="number"
                            min={0}
                            max={120}
                            value={slot.breakAfterMinutes || 0}
                            onChange={e =>
                              handleBreakChange(slot.periodNumber, Number(e.target.value))
                            }
                            placeholder="0"
                            className="w-full p-2.5 rounded-xl border border-slate-200 bg-slate-50 text-xs font-bold text-slate-800 focus:outline-none focus:border-blue-600"
                          />
                          {[0, 15, 20, 30].map(bm => (
                            <button
                              key={bm}
                              type="button"
                              onClick={() => handleBreakChange(slot.periodNumber, bm)}
                              className={`px-2 py-2 rounded-lg text-[10px] font-bold border ${
                                (slot.breakAfterMinutes || 0) === bm
                                  ? 'bg-amber-600 text-white border-amber-600'
                                  : 'bg-surface text-slate-600 border-slate-200 hover:bg-slate-50'
                              }`}
                            >
                              {bm}{t('schedule.minShort')}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="text-[11px] text-slate-400 italic pb-2">
                        {t('schedule.finalPeriod').replace('{shift}', shiftName(editingShift))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          </fieldset>
        </div>

        {/* Footer Actions */}
        <div className="pt-3 mt-3 border-t border-slate-100 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2.5 rounded-xl border border-slate-200 text-xs font-bold text-slate-600 hover:bg-slate-50"
          >
            {t('teacher.cancel')}
          </button>
          {!readOnly && (
            <button
              type="button"
              onClick={handleSave}
              disabled={isSaving}
              className="px-5 py-2.5 rounded-xl bg-blue-950 hover:bg-blue-900 text-white text-xs font-bold flex items-center space-x-2 shadow-md transition-all"
            >
              <Save aria-hidden="true" size={15} />
              <span>{isSaving ? t('schedule.saving') : t('schedule.saveShift').replace('{shift}', shiftName(editingShift))}</span>
            </button>
          )}
        </div>
    </Modal>
  );
};
