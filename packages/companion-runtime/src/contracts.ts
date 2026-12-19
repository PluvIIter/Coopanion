/**
 * Pure Layer-0 contracts shared across companion Worlds without compile-time cross-World imports.
 */

export interface CompanionGuardrailsSnapshot {
  privacyMode: boolean;
  quietHoursEnabled: boolean;
  quietStartHour: number;
  quietEndHour: number;
}

/** Read-only view of Layer-0 global privacy and quiet-hours guardrails. */
export interface CompanionGuardrailsReader {
  isPrivacyMode(): boolean;
  isQuietHours(hour?: number): boolean;
  getSnapshot(): CompanionGuardrailsSnapshot;
}

/** Single-day desensitized desktop habit digest handed from a producer to `world:memory`. */
export interface DailyHabitDigest {
  dateKey: string;
  summary: string;
  markConsumed: () => void;
}

export type HabitDigestSource = (nowMs?: number) => DailyHabitDigest | null;

/** Checks whether local hour (`0..23`) falls inside `[startHour, endHour)` (supports midnight wrap like 23..8). */
export function isWithinQuietHours(hour: number, startHour: number, endHour: number): boolean {
  if (!Number.isFinite(hour) || !Number.isFinite(startHour) || !Number.isFinite(endHour)) return false;
  if (startHour === endHour) return false;
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}
