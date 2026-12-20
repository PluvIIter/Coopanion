/**
 * In-memory ring buffer storing white-box Decision Model & local gate records.
 *
 * Records both local guardrail blocks (`stage: 'local_gate'`) and remote Decisions API
 * calls (`stage: 'decision_api'`), including latency, frame counts, truncated input summary,
 * structured question answers, chosen routes, and explicit errors (never silently dropped).
 */
import { randomUUID } from 'node:crypto';
import type { DecisionAnswer } from './client.ts';

export const MAX_DECISION_LOGS = 100;
export const MAX_DECISION_INPUT_SUMMARY_CHARS = 400;

export type DecisionCallSource = 'proactive' | 'context-router' | 'diagnostic' | 'probe';
export type DecisionLogOutcome = 'speak' | 'react_only' | 'silent' | 'routed' | 'blocked' | 'error';
export type DecisionLogStage = 'local_gate' | 'decision_api';

export interface DecisionRouteSelected {
  visual?: string;
  blocks?: string[];
  petMove?: string;
  petVibe?: string;
}

export interface DecisionLogEntry {
  id: string;
  at: string;
  ts: number;
  source: DecisionCallSource;
  triggerReason: string;
  outcome: DecisionLogOutcome;
  reason: string;
  stage: DecisionLogStage;
  model?: string;
  profileId?: string;
  latencyMs?: number;
  inputTokens?: number;
  imageCount?: number;
  longFrameCount?: number;
  shortFrameCount?: number;
  inputSummary?: string;
  answers?: Record<string, DecisionAnswer>;
  routeSelected?: DecisionRouteSelected;
  error?: string;
}

export type DecisionLogInput = Omit<DecisionLogEntry, 'id' | 'at' | 'ts'> & {
  id?: string;
  at?: string;
  ts?: number;
};

export interface DecisionLogPatch {
  outcome?: DecisionLogOutcome;
  reason?: string;
  routeSelected?: DecisionRouteSelected;
  error?: string;
}

export interface DecisionLogFilter {
  source?: DecisionCallSource;
  outcome?: DecisionLogOutcome;
  limit?: number;
}

function truncateSummary(text: string | undefined): string | undefined {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_DECISION_INPUT_SUMMARY_CHARS
    ? `${trimmed.slice(0, MAX_DECISION_INPUT_SUMMARY_CHARS)}…`
    : trimmed;
}

function cloneAnswer(ans: DecisionAnswer): DecisionAnswer {
  if (ans.type === 'noul') return { type: 'noul', probability: ans.probability, confidence: ans.confidence };
  if (ans.type === 'choice') {
    return { type: 'choice', choice: ans.choice, probabilities: { ...ans.probabilities }, confidence: ans.confidence };
  }
  return { type: 'score', score: ans.score, probabilities: { ...ans.probabilities }, confidence: ans.confidence };
}

function cloneEntry(entry: DecisionLogEntry): DecisionLogEntry {
  const out: DecisionLogEntry = {
    id: entry.id,
    at: entry.at,
    ts: entry.ts,
    source: entry.source,
    triggerReason: entry.triggerReason,
    outcome: entry.outcome,
    reason: entry.reason,
    stage: entry.stage,
  };
  if (entry.model !== undefined) out.model = entry.model;
  if (entry.profileId !== undefined) out.profileId = entry.profileId;
  if (entry.latencyMs !== undefined) out.latencyMs = entry.latencyMs;
  if (entry.inputTokens !== undefined) out.inputTokens = entry.inputTokens;
  if (entry.imageCount !== undefined) out.imageCount = entry.imageCount;
  if (entry.longFrameCount !== undefined) out.longFrameCount = entry.longFrameCount;
  if (entry.shortFrameCount !== undefined) out.shortFrameCount = entry.shortFrameCount;
  if (entry.inputSummary !== undefined) out.inputSummary = entry.inputSummary;
  if (entry.answers !== undefined) {
    const clonedAnswers: Record<string, DecisionAnswer> = {};
    for (const [k, v] of Object.entries(entry.answers)) clonedAnswers[k] = cloneAnswer(v);
    out.answers = clonedAnswers;
  }
  if (entry.routeSelected !== undefined) {
    out.routeSelected = {
      ...(entry.routeSelected.visual !== undefined ? { visual: entry.routeSelected.visual } : {}),
      ...(entry.routeSelected.blocks !== undefined ? { blocks: [...entry.routeSelected.blocks] } : {}),
      ...(entry.routeSelected.petMove !== undefined ? { petMove: entry.routeSelected.petMove } : {}),
      ...(entry.routeSelected.petVibe !== undefined ? { petVibe: entry.routeSelected.petVibe } : {}),
    };
  }
  if (entry.error !== undefined) out.error = entry.error;
  return out;
}

export class DecisionLogStore {
  private readonly maxEntries: number;
  private readonly entries: DecisionLogEntry[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;

  constructor(opts: { maxEntries?: number; now?: () => number } = {}) {
    this.maxEntries = Math.max(10, Math.min(500, Math.trunc(opts.maxEntries ?? MAX_DECISION_LOGS)));
    this.now = opts.now ?? Date.now;
  }

  private notify(): void {
    for (const fn of this.listeners) {
      try { fn(); } catch { /* isolate listener failure */ }
    }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  record(input: DecisionLogInput): DecisionLogEntry {
    const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : this.now();
    const entry: DecisionLogEntry = {
      id: input.id?.trim() || `dl-${ts.toString(36)}-${randomUUID().slice(0, 6)}`,
      at: input.at ?? new Date(ts).toISOString(),
      ts,
      source: input.source,
      triggerReason: input.triggerReason,
      outcome: input.outcome,
      reason: input.reason,
      stage: input.stage,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
      ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
      ...(input.inputTokens !== undefined ? { inputTokens: input.inputTokens } : {}),
      ...(input.imageCount !== undefined ? { imageCount: input.imageCount } : {}),
      ...(input.longFrameCount !== undefined ? { longFrameCount: input.longFrameCount } : {}),
      ...(input.shortFrameCount !== undefined ? { shortFrameCount: input.shortFrameCount } : {}),
      ...(input.inputSummary !== undefined ? { inputSummary: truncateSummary(input.inputSummary) } : {}),
      ...(input.answers !== undefined ? { answers: input.answers } : {}),
      ...(input.routeSelected !== undefined ? { routeSelected: input.routeSelected } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
    };
    const stored = cloneEntry(entry);
    this.entries.push(stored);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    this.notify();
    return cloneEntry(stored);
  }

  /** Updates final routing/outcome fields on an existing log entry returned by `decide()`. */
  patch(id: string, update: DecisionLogPatch): DecisionLogEntry | null {
    const target = this.entries.find((e) => e.id === id);
    if (!target) return null;
    if (update.outcome !== undefined) target.outcome = update.outcome;
    if (update.reason !== undefined) target.reason = update.reason;
    if (update.error !== undefined) target.error = update.error;
    if (update.routeSelected !== undefined) {
      target.routeSelected = {
        ...(update.routeSelected.visual !== undefined ? { visual: update.routeSelected.visual } : {}),
        ...(update.routeSelected.blocks !== undefined ? { blocks: [...update.routeSelected.blocks] } : {}),
        ...(update.routeSelected.petMove !== undefined ? { petMove: update.routeSelected.petMove } : {}),
        ...(update.routeSelected.petVibe !== undefined ? { petVibe: update.routeSelected.petVibe } : {}),
      };
    }
    this.notify();
    return cloneEntry(target);
  }

  /** Returns newest-first deep-cloned log entries matching optional filters. */
  list(filter: DecisionLogFilter = {}): DecisionLogEntry[] {
    const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit)
      ? Math.max(1, Math.min(this.maxEntries, Math.trunc(filter.limit)))
      : this.maxEntries;
    const out: DecisionLogEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const e = this.entries[i]!;
      if (filter.source && e.source !== filter.source) continue;
      if (filter.outcome && e.outcome !== filter.outcome) continue;
      out.push(cloneEntry(e));
      if (out.length >= limit) break;
    }
    return out;
  }

  get size(): number {
    return this.entries.length;
  }

  clear(): void {
    if (this.entries.length === 0) return;
    this.entries.length = 0;
    this.notify();
  }
}
