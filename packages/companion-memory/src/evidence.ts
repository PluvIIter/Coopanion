/**
 * Dual-clock evidence decay, scoring, and anti-self-reinforcement rules.
 *
 * Mirrors N.E.K.O.'s evidence model:
 * - Reinforcement and disputation decay independently using separate half-lives.
 * - Reinforcement is hard-capped (`EVIDENCE_REINFORCEMENT_CAP`) so even deeply entrenched
 *   beliefs can be overturned by a few clear user rebuttals.
 * - Anti-self-reinforcement: a reflection resting purely on `ai_disclosure` facts (zero
 *   `userFactCount` and zero `userBackedSignals`) can NEVER auto-confirm or promote into Persona.
 */
import type { PersonaEntry, ReflectionRecord } from './types.ts';

export const EVIDENCE_REINFORCEMENT_CAP = 5.0;
export const EVIDENCE_DISPUTATION_CAP = 6.0;
export const REINFORCEMENT_HALF_LIFE_DAYS = 60;
export const DISPUTATION_HALF_LIFE_DAYS = 45;

export const CONFIRM_SCORE_THRESHOLD = 1.2;
export const PROMOTE_SCORE_THRESHOLD = 2.2;
export const DENY_SCORE_THRESHOLD = -0.5;
/** Age-based fallback promotion window when `powerfulMemory` (Stage 2) is turned off. */
export const FALLBACK_PROMOTE_AGE_DAYS = 3;

const MS_PER_DAY = 86_400_000;

export function decayedValue(value: number, lastIso: string, halfLifeDays: number, nowMs: number): number {
  if (value <= 0 || !Number.isFinite(nowMs)) return 0;
  const lastMs = Date.parse(lastIso);
  if (!Number.isFinite(lastMs) || nowMs <= lastMs) return value;
  const elapsedDays = (nowMs - lastMs) / MS_PER_DAY;
  return value * Math.pow(0.5, elapsedDays / halfLifeDays);
}

export interface DualClockRecord {
  reinforcement: number;
  disputation: number;
  lastReinforcedAt: string;
  lastDisputedAt: string;
}

/** Computes effective (reinforcement, disputation, net) at `nowMs`. */
export function evaluateEvidence(rec: DualClockRecord, nowMs = Date.now()): {
  effectiveReinforcement: number;
  effectiveDisputation: number;
  netScore: number;
} {
  const effectiveReinforcement = decayedValue(rec.reinforcement, rec.lastReinforcedAt, REINFORCEMENT_HALF_LIFE_DAYS, nowMs);
  const effectiveDisputation = decayedValue(rec.disputation, rec.lastDisputedAt, DISPUTATION_HALF_LIFE_DAYS, nowMs);
  return {
    effectiveReinforcement,
    effectiveDisputation,
    netScore: effectiveReinforcement - effectiveDisputation,
  };
}

/** Applies a positive reinforcement delta (with decay projection + cap). */
export function applyReinforcement(rec: DualClockRecord, delta: number, nowIso: string): void {
  const nowMs = Date.parse(nowIso);
  const decayed = decayedValue(rec.reinforcement, rec.lastReinforcedAt, REINFORCEMENT_HALF_LIFE_DAYS, nowMs);
  rec.reinforcement = Math.min(EVIDENCE_REINFORCEMENT_CAP, Number((decayed + Math.max(0, delta)).toFixed(4)));
  rec.lastReinforcedAt = nowIso;
}

/** Applies a negative disputation delta (with decay projection + cap). */
export function applyDisputation(rec: DualClockRecord, delta: number, nowIso: string): void {
  const nowMs = Date.parse(nowIso);
  const decayed = decayedValue(rec.disputation, rec.lastDisputedAt, DISPUTATION_HALF_LIFE_DAYS, nowMs);
  rec.disputation = Math.min(EVIDENCE_DISPUTATION_CAP, Number((decayed + Math.max(0, delta)).toFixed(4)));
  rec.lastDisputedAt = nowIso;
}

/** Returns true iff the reflection has real user evidence (not solely AI self-disclosure). */
export function hasUserBacking(ref: ReflectionRecord): boolean {
  return ref.userFactCount > 0 || ref.userBackedSignals > 0;
}

/**
 * Evaluates and advances a reflection's lifecycle state given its current evidence.
 * Returns whether the status changed and whether it is now eligible for Persona promotion.
 * When `allowAgeFallback` is true (used when `powerfulMemory` / Stage 2 is disabled), confirmed
 * user-backed reflections that survive `FALLBACK_PROMOTE_AGE_DAYS` with zero disputation also promote.
 */
export function evaluateReflectionLifecycle(
  ref: ReflectionRecord,
  nowMs = Date.now(),
  allowAgeFallback = false,
): { changed: boolean; readyToPromote: boolean } {
  if (ref.permanentlySuppressed || ref.status === 'promoted' || ref.status === 'archived') {
    return { changed: false, readyToPromote: false };
  }
  const { netScore } = evaluateEvidence(ref, nowMs);
  const backed = hasUserBacking(ref);
  let changed = false;

  if (netScore <= DENY_SCORE_THRESHOLD) {
    if (ref.status !== 'denied') {
      ref.status = 'denied';
      changed = true;
    }
    return { changed, readyToPromote: false };
  }

  if (ref.status === 'pending' && backed && netScore >= CONFIRM_SCORE_THRESHOLD) {
    ref.status = 'confirmed';
    changed = true;
  }

  const ageDays = (nowMs - (Date.parse(ref.createdAt) || nowMs)) / MS_PER_DAY;
  const fallbackEligible = allowAgeFallback
    && ref.status === 'confirmed'
    && backed
    && ref.disputation === 0
    && ageDays >= FALLBACK_PROMOTE_AGE_DAYS
    && netScore >= CONFIRM_SCORE_THRESHOLD * 0.85;

  const readyToPromote = (ref.status === 'confirmed' && backed && netScore >= PROMOTE_SCORE_THRESHOLD) || fallbackEligible;
  return { changed, readyToPromote };
}

/** Returns true if a non-protected persona entry has been decisively overturned by disputation. */
export function shouldArchivePersona(entry: PersonaEntry, nowMs = Date.now()): boolean {
  if (entry.protected || entry.archived || entry.permanentlySuppressed) return false;
  return evaluateEvidence(entry, nowMs).netScore <= DENY_SCORE_THRESHOLD;
}
