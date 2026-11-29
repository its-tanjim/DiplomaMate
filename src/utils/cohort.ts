import type { Section, Shift } from '../types';

/**
 * Section ↔ shift rule (v1.0.41, user-confirmed 2026-11-29):
 * Morning shift = sections A1 + B1 only; Day shift = sections A2 + B2
 * only. Every department, every semester. A section always belongs to
 * exactly one shift, so a Morning + A2 (or Day + A1) combination is
 * impossible. Every section picker in the app must derive its options
 * from `sectionsForShift` — never hardcode the pair in a screen.
 */
export const ALL_SECTIONS: Section[] = ['A1', 'B1', 'A2', 'B2'];

export const SECTIONS_BY_SHIFT: Record<Shift, Section[]> = {
  Morning: ['A1', 'B1'],
  Day: ['A2', 'B2']
};

/** Sections a shift may use. 'Both' (teachers who teach both shifts) → all 4. */
export function sectionsForShift(shift: Shift | 'Both' | undefined | null): Section[] {
  if (shift === 'Day') return [...SECTIONS_BY_SHIFT.Day];
  if (shift === 'Morning') return [...SECTIONS_BY_SHIFT.Morning];
  return [...ALL_SECTIONS];
}

/** The one shift a section belongs to. */
export function shiftForSection(section: Section): Shift {
  return section === 'A2' || section === 'B2' ? 'Day' : 'Morning';
}

/** True when the section belongs to the shift ('Both' accepts any section). */
export function isSectionInShift(section: string, shift: Shift | 'Both' | undefined | null): boolean {
  if (!shift || shift === 'Both') return (ALL_SECTIONS as string[]).includes(section);
  return sectionsForShift(shift).includes(section as Section);
}

/**
 * Coerce a section into a shift: returns the section unchanged when it
 * already belongs to the shift, otherwise the first section of the shift
 * (used when the shift changes under an existing section selection).
 */
export function coerceSectionToShift(section: Section, shift: Shift | 'Both'): Section {
  if (isSectionInShift(section, shift)) return section;
  return sectionsForShift(shift)[0];
}

/** Human label for a section selection: 'A1', or 'A1 + B1' when both. */
export function sectionsLabel(sections: Section[]): string {
  return sections.join(' + ');
}
