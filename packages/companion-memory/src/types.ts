/**
 * Domain types for the four-layer scientific memory engine (`packages/companion-memory`).
 *
 * Layers:
 * 1. Journal (`journal.ndjson`): append-only chronological log with monotonic `seq` (never dumped whole into prompts).
 * 2. Facts (`facts.json` + `facts_archive.json`): atomic observations tagged by source (`user` vs `ai_disclosure`).
 * 3. Pinned Facts (`pinned_facts.json`): high-priority items (explicit remember, dated plans, health/safety,
 *    identity changes, AI promises) with bounded TTL (3/14/90/365 days) and revision counters.
 * 4. Reflections (`reflections.json`): synthesized relationship/behavior patterns with dual-clock evidence decay.
 * 5. Persona (`persona.json` + `contradictions.json`): durable entity knowledge (`partner` / `self` / `relationship`)
 *    with version history and permanent suppression.
 */

export type MemoryEntity = 'partner' | 'self' | 'relationship';
export type FactSource = 'user' | 'ai_disclosure';
export type PinnedCategory = 'explicit' | 'plan' | 'health_safety' | 'identity' | 'promise';
export type PinnedLifetimeDays = 3 | 14 | 90 | 365;
export type ReflectionStatus = 'pending' | 'confirmed' | 'promoted' | 'denied' | 'archived';

export interface JournalRow {
  id: string;
  /** Strictly monotonic sequence number across trims & restarts (1, 2, 3, ...). */
  seq: number;
  ts: string;
  role: 'user' | 'assistant';
  text: string;
  /** Origin channel (e.g. `desktop-pet.message`, `desktop-pet.speech`, `proactive`, `pet_say`). */
  source: string;
  /** Participation gate: false for unsolicited proactive utterances with no user reply. */
  engaged: boolean;
}

export interface FactRecord {
  id: string;
  text: string;
  source: FactSource;
  importance: 1 | 2 | 3 | 4 | 5;
  /** Optional ISO date (`YYYY-MM-DD`) when the event took place. */
  eventTime?: string;
  createdAt: string;
  /** Reflection batch ID that absorbed this fact, if any. */
  absorbedBy?: string;
  archived?: boolean;
  /** Optional cached L2-normalized embedding vector when remote embedding API is enabled. */
  embedding?: number[];
}

export interface VersionRecord {
  text: string;
  replacedAt: string;
  reason?: string;
}

export interface PinnedFactRecord {
  id: string;
  text: string;
  category: PinnedCategory;
  createdAt: string;
  expiresAt: string;
  lifetimeDays: PinnedLifetimeDays;
  /** Monotonic revision counter to detect concurrent updates without holding locks across LLM calls. */
  rev: number;
  history: VersionRecord[];
}

export type IntrospectionIssueCode =
  | 'contradiction'
  | 'redundant'
  | 'hollow'
  | 'self_rule'
  | 'unclear'
  | 'stale'
  | 'card_conflict'
  | 'self_words';

export interface SuppressionMeta {
  at: string;
  reason: string;
  issue?: IntrospectionIssueCode;
  mergedInto?: string;
  restates?: string;
}

export interface ReflectionRecord {
  id: string;
  text: string;
  entity: MemoryEntity;
  status: ReflectionStatus;
  batchId: string;
  sourceFactIds: string[];
  /** Number of user-sourced facts backing this reflection (anti-self-reinforcement). */
  userFactCount: number;
  /** Number of AI self-disclosure facts in the batch. */
  aiFactCount: number;
  /** Explicit confirmation or user-sourced reinforcement count. */
  userBackedSignals: number;
  reinforcement: number;
  disputation: number;
  lastReinforcedAt: string;
  lastDisputedAt: string;
  createdAt: string;
  updatedAt: string;
  surfacedCount: number;
  lastSurfacedAt?: string;
  supersedes?: string[];
  supersededBy?: string;
  permanentlySuppressed?: boolean;
  suppressionMeta?: SuppressionMeta;
  embedding?: number[];
}

export interface PersonaEntry {
  id: string;
  entity: MemoryEntity;
  text: string;
  /** Protected entries (e.g. manually locked by user or core card) never decay or auto-archive. */
  protected?: boolean;
  reinforcement: number;
  disputation: number;
  lastReinforcedAt: string;
  lastDisputedAt: string;
  createdAt: string;
  updatedAt: string;
  versionHistory: VersionRecord[];
  permanentlySuppressed?: boolean;
  suppressionMeta?: SuppressionMeta;
  archived?: boolean;
  mentionCount: number;
  lastMentionedAt?: string;
  embedding?: number[];
}

export interface ContradictionItem {
  id: string;
  candidateText: string;
  existingEntryId: string;
  existingText: string;
  entity: MemoryEntity;
  reason: string;
  createdAt: string;
  resolved?: boolean;
}

export interface MemoryCursors {
  /** Monotonic `seq` of the last journal row processed by Stage 1 fact extraction. */
  lastExtractedSeq: number;
  /** Next monotonic `seq` to assign on journal append. */
  nextJournalSeq: number;
  /** Legacy index kept only for migrating pre-seq cursors.json files. */
  lastExtractedJournalIndex?: number;
  /** User turns accumulated since last extraction (participation gate counter). */
  pendingUserTurns: number;
  /** Timestamp of last reflection synthesis pass. */
  lastSynthesisAt: string | null;
  /** Timestamp of last weekly introspection pass. */
  lastIntrospectionAt: string | null;
  /** Timestamp of last periodic rebuttal scan pass. */
  lastRebuttalScanAt: string | null;
  /** Pair keys (`idA|idB`) explicitly judged `shouldMerge: false` by `runReflectionRefine` (prevents repeat token burn). */
  rejectedRefinePairs?: string[];
  /** Reflection IDs whose promotion LLM output was unresolvable (e.g. merged into protected/missing target). */
  skippedPromotionIds?: string[];
}

export interface OutboxEntry {
  id: string;
  op: 'stage1_facts' | 'synthesis' | 'promotion' | 'introspection';
  ts: string;
  status: 'pending' | 'done';
  payload?: Record<string, unknown>;
}

export interface RecallHit {
  id: string;
  tier: 'fact' | 'fact_archive' | 'reflection' | 'persona' | 'pinned';
  entity?: MemoryEntity;
  text: string;
  date?: string;
  score: number;
  /** Prior wording(s) replaced by this entry (`versionHistory` / `supersedes`). */
  priorLines: string[];
}

export interface MemoryEngineConfig {
  /** Master toggle for background LLM memory extraction & synthesis. */
  enabled: boolean;
  /** Enable full evidence-driven promotion, contradiction arbitration & weekly introspection. */
  powerfulMemory: boolean;
  /** Enable passive per-turn memory recall before main LLM replies. */
  passiveTurnRecall: boolean;
  /** User turns required to trigger a batched Stage-1 extraction pass. */
  extractEveryUserTurns: number;
  /** Minimum unabsorbed facts required to synthesize reflections. */
  synthesisMinFacts: number;
  /** Cooldown turns before a passively recalled memory can resurface. */
  passiveCooldownTurns: number;
}

export function defaultMemoryConfig(): MemoryEngineConfig {
  return {
    enabled: true,
    powerfulMemory: true,
    passiveTurnRecall: true,
    extractEveryUserTurns: 4,
    synthesisMinFacts: 4,
    passiveCooldownTurns: 8,
  };
}

export interface MemoryWorkshopSnapshot {
  config: MemoryEngineConfig;
  stats: {
    journalCount: number;
    activeFacts: number;
    archivedFacts: number;
    livePinned: number;
    activeReflections: number;
    activePersona: number;
    openContradictions: number;
    lastSynthesisAt: string | null;
    lastIntrospectionAt: string | null;
    lastRebuttalScanAt: string | null;
  };
  pinned: PinnedFactRecord[];
  persona: PersonaEntry[];
  reflections: ReflectionRecord[];
  facts: FactRecord[];
  contradictions: ContradictionItem[];
}
