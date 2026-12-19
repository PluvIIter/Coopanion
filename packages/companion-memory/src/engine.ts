/**
 * Unified `MemoryEngine` facade coordinating:
 * - Journal recording (with strict participation gate & monotonic `seq`)
 * - Serialized non-blocking background maintenance (Stage 1 -> Stage 2 -> Synthesis -> Promotion)
 * - System prefix rendering (`renderPrefix` read-only by default + `commitRenderedPrefix` for real session prefix)
 * - Explicit `recall_memory` tool + Passive per-turn recall (`buildPassiveTurnHint` with bounded hot-path latency)
 * - Serialized Memory Workshop UI actions (zero write races with background pipeline; clears stale embeddings on edit)
 */
import { randomUUID } from 'node:crypto';
import { BackgroundQueue, type AuxiliaryModelClient } from 'companion-runtime';
import { tokenize } from './bm25.ts';
import {
  MEMORY_INTROSPECTION_INTERVAL_MS,
  runWeeklyMemoryIntrospection,
  type IntrospectionResult,
} from './introspection.ts';
import {
  backfillEmbeddings,
  REBUTTAL_SCAN_INTERVAL_MS,
  runPeriodicRebuttalScan,
  runPersonaPromotion,
  runReflectionRefine,
  runReflectionSynthesis,
  runStage1Extraction,
} from './pipeline.ts';
import { formatPassiveTurnHint, formatRecallToolOutput, PassiveRecallTracker, recallMemory } from './recall.ts';
import { renderMemoryPrefix, type RenderedMemoryPrefix } from './renderer.ts';
import { MemoryStore, type MemoryStoreOptions } from './store.ts';
import type { MemoryEngineConfig, MemoryWorkshopSnapshot, PinnedCategory, PinnedLifetimeDays } from './types.ts';

export interface MemoryEngineOptions extends MemoryStoreOptions {
  client: AuxiliaryModelClient;
  /** Reads the current CONSTITUTION.md text so pinned-fact arbitration rejects persona contradictions. */
  readConstitution?: () => string;
  /** Called whenever durable prefix-visible memory changes so Core can reload the system prefix. */
  onPrefixUpdated?: () => void | Promise<void>;
  /** When false, defers pending-outbox crash recovery until `start()` is called (used by Worlds that may stay disabled). */
  autoStart?: boolean;
}

export type WorkshopAction =
  | { type: 'setConfig'; patch: Partial<MemoryEngineConfig> }
  | { type: 'editPersona'; id: string; text: string }
  | { type: 'toggleProtectPersona'; id: string }
  | { type: 'suppressPersona'; id: string }
  | { type: 'restorePersonaVersion'; id: string; versionIndex: number }
  | { type: 'editFact'; id: string; text: string }
  | { type: 'archiveFact'; id: string }
  | { type: 'editPinned'; id: string; text: string }
  | { type: 'deletePinned'; id: string }
  | { type: 'addPinned'; text: string; category: PinnedCategory; lifetimeDays: PinnedLifetimeDays }
  | { type: 'suppressReflection'; id: string }
  | { type: 'resolveContradiction'; id: string; keep: 'existing' | 'candidate' }
  | { type: 'runMaintenanceNow' }
  | { type: 'runIntrospectionNow' };

export class MemoryEngine {
  readonly store: MemoryStore;
  private readonly queue: BackgroundQueue;
  private readonly passive: PassiveRecallTracker;
  private readonly exclusiveRejects = new Set<(err: Error) => void>();
  private lastRenderedIds = new Set<string>();

  constructor(private readonly opts: MemoryEngineOptions) {
    this.store = new MemoryStore(opts);
    this.queue = new BackgroundQueue();
    this.passive = new PassiveRecallTracker(this.store.getConfig().passiveCooldownTurns);
    if (opts.autoStart !== false) {
      this.start();
    }
  }

  /** Resumes the background queue and replays any unfinished outbox jobs left over from a prior exit. */
  start(): void {
    this.queue.resume();
    if (this.store.getConfig().enabled && this.store.readPendingOutbox().length > 0) {
      this.scheduleMaintenance();
    }
  }

  /** Records an incoming user utterance (advances participation gate & optionally enqueues background extraction). */
  recordUserTurn(text: string, source: string, ts = new Date().toISOString(), opts: { autoSchedule?: boolean } = {}): void {
    const clean = text.trim();
    if (!clean) return;
    this.store.appendJournal({
      id: `j_${randomUUID().slice(0, 8)}`,
      ts,
      role: 'user',
      text: clean,
      source,
      engaged: true,
    });
    this.passive.noteUserTurn();

    const cfg = this.store.getConfig();
    if (!cfg.enabled) return;
    const cursors = this.store.getCursors();
    const pendingUserTurns = cursors.pendingUserTurns + 1;
    this.store.saveCursors({ ...cursors, pendingUserTurns });

    if (opts.autoSchedule !== false && pendingUserTurns >= cfg.extractEveryUserTurns) {
      this.scheduleMaintenance();
    }
  }

  /** Schedules maintenance when accumulated user turns reach threshold (ideal to call at turn end). */
  scheduleMaintenanceIfDue(): void {
    const cfg = this.store.getConfig();
    if (!cfg.enabled) return;
    if (this.store.getCursors().pendingUserTurns >= cfg.extractEveryUserTurns) {
      this.scheduleMaintenance();
    }
  }

  /**
   * Ingests a daily desktop habit digest into the memory journal so Stage 1 extraction
   * captures routine patterns without inflating user chat turn counts or passive recall.
   */
  ingestHabitDigest(digestText: string, dateKey: string, ts = new Date().toISOString()): boolean {
    const clean = digestText.trim();
    if (!clean || !this.store.getConfig().enabled) return false;
    if (this.store.isFileLoadBlocked('journal.ndjson')) return false;
    const source = `desktop-context.habit:${dateKey}`;
    if (this.store.getJournal().some((r) => r.source === source)) return false;
    this.store.appendJournal({
      id: `j_${randomUUID().slice(0, 8)}`,
      ts,
      role: 'user',
      text: clean,
      source,
      engaged: true,
    });
    this.scheduleMaintenance();
    return true;
  }

  /**
   * Records an assistant utterance and updates surfaced/mention counters on active reflections & persona
   * via fast local BM25 overlap (zero LLM cost, drives prefix 5h mention cooldown rotation).
   * `engaged` MUST be `false` for unsolicited proactive turns that have not received a user reply.
   */
  recordAssistantTurn(text: string, source: string, engaged = true, ts = new Date().toISOString()): void {
    const clean = text.trim();
    if (!clean) return;
    this.store.appendJournal({
      id: `j_${randomUUID().slice(0, 8)}`,
      ts,
      role: 'assistant',
      text: clean,
      source,
      engaged,
    });
    this.noteAssistantSurfacing(clean, ts);
  }

  /** Lightweight token-recall check recording which active reflections / persona memories the assistant just surfaced. */
  private noteAssistantSurfacing(speechText: string, nowIso: string): void {
    if (speechText.length < 6) return;
    const speechTokens = new Set(tokenize(speechText));
    if (speechTokens.size < 3) return;

    const memoryRecallRatio = (memText: string): { ratio: number; matched: number } => {
      const memTokens = [...new Set(tokenize(memText))];
      if (memTokens.length === 0) return { ratio: 0, matched: 0 };
      let matched = 0;
      for (const tok of memTokens) {
        if (speechTokens.has(tok)) matched += 1;
      }
      return { ratio: matched / memTokens.length, matched };
    };

    const activeRefs = this.store.getReflections().filter(
      (r) => !r.permanentlySuppressed && (r.status === 'confirmed' || r.status === 'pending'),
    );
    const activePersona = this.store.getPersona().filter((p) => !p.archived && !p.permanentlySuppressed);
    let refChanged = false;
    let personaChanged = false;

    const refMatches = activeRefs
      .map((r) => ({ ref: r, ...memoryRecallRatio(r.text) }))
      .filter((m) => m.matched >= 3 && m.ratio >= 0.45)
      .sort((a, b) => b.ratio - a.ratio || b.matched - a.matched)
      .slice(0, 3);
    for (const m of refMatches) {
      m.ref.surfacedCount += 1;
      m.ref.lastSurfacedAt = nowIso;
      refChanged = true;
    }

    const perMatches = activePersona
      .map((p) => ({ per: p, ...memoryRecallRatio(p.text) }))
      .filter((m) => m.matched >= 3 && m.ratio >= 0.45)
      .sort((a, b) => b.ratio - a.ratio || b.matched - a.matched)
      .slice(0, 3);
    for (const m of perMatches) {
      m.per.mentionCount += 1;
      m.per.lastMentionedAt = nowIso;
      personaChanged = true;
    }

    // Metadata-only updates (surfacedCount / mentionCount): persist JSON without triggering Markdown/Git churn
    if (refChanged) this.store.saveReflections(undefined, { project: false });
    if (personaChanged) this.store.savePersona(undefined, { project: false });
  }

  /** Runs a serialized job on the memory background queue and awaits ONLY this job's own settlement + strict disk flush. */
  private enqueueExclusive<T>(
    key: string,
    fn: (signal: AbortSignal) => Promise<T>,
    opts?: { checkFlush?: boolean },
  ): Promise<T> {
    const uniqueKey = `${key}:${randomUUID().slice(0, 8)}`;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const settleResolve = (val: T) => {
        if (settled) return;
        settled = true;
        this.exclusiveRejects.delete(settleReject);
        resolve(val);
      };
      const settleReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        this.exclusiveRejects.delete(settleReject);
        reject(err);
      };
      this.exclusiveRejects.add(settleReject);
      const accepted = this.queue.enqueue(uniqueKey, async (signal) => {
        try {
          await this.store.flush();
          const sinceSeq = this.store.markSeq();
          const out = await fn(signal);
          if (opts?.checkFlush !== false) {
            await this.store.flushStrictSince(sinceSeq);
          }
          settleResolve(out);
        } catch (err) {
          settleReject(err);
        }
      });
      if (!accepted) {
        settleReject(new Error('记忆后台任务队列已停止或繁忙，请稍后重试'));
      }
    });
  }

  /** Runs an exclusive async operation serialized on the memory background queue (no maintenance can interleave). */
  async runExclusive<T>(key: string, fn: () => Promise<T>, opts?: { checkFlush?: boolean }): Promise<T> {
    return this.enqueueExclusive(key, () => fn(), opts);
  }

  /** Serialized structured-memory restore called immediately after a Git workspace rollback. */
  async restoreFromWorkspaceSnapshot(): Promise<boolean> {
    return this.runExclusive('workspace-rollback-restore', async () => {
      const restored = await this.store.restoreFromWorkspaceSnapshot();
      if (restored) this.lastRenderedIds = new Set();
      return restored;
    }, { checkFlush: false });
  }

  /** Schedules a serialized background maintenance pass (deduplicated). */
  scheduleMaintenance(): void {
    this.queue.enqueue('memory-maintenance', async (signal) => {
      await this.runMaintenancePass(signal);
    });
  }

  /** Runs Stage 1 -> Stage 2 -> Synthesis -> Refine -> Promotion -> Rebuttal Scan -> Weekly Introspection -> Backfill. */
  async runMaintenancePass(signal?: AbortSignal, nowIso = new Date().toISOString()): Promise<{
    addedFacts: number;
    synthesized: number;
    refined: number;
    promoted: number;
    disputed: number;
    backfilled: number;
    introspection?: IntrospectionResult;
  }> {
    if (signal?.aborted) return { addedFacts: 0, synthesized: 0, refined: 0, promoted: 0, disputed: 0, backfilled: 0 };
    const sinceSeq = this.store.markSeq();
    const outboxId = `ob_${randomUUID().slice(0, 8)}`;
    this.store.appendOutbox({ id: outboxId, op: 'stage1_facts', ts: nowIso, status: 'pending' });

    const constitution = this.opts.readConstitution?.() ?? '';
    const nowMs = Date.parse(nowIso) || Date.now();
    const s1 = await runStage1Extraction(this.store, this.opts.client, constitution, signal, nowIso);
    if (signal?.aborted) return { addedFacts: s1.addedFacts.length, synthesized: 0, refined: 0, promoted: 0, disputed: 0, backfilled: 0 };

    const synthesized = await runReflectionSynthesis(this.store, this.opts.client, signal, nowIso);
    if (signal?.aborted) return { addedFacts: s1.addedFacts.length, synthesized: synthesized.length, refined: 0, promoted: 0, disputed: 0, backfilled: 0 };

    const refined = await runReflectionRefine(this.store, this.opts.client, signal, nowIso);
    if (signal?.aborted) return { addedFacts: s1.addedFacts.length, synthesized: synthesized.length, refined, promoted: 0, disputed: 0, backfilled: 0 };

    const promoted = await runPersonaPromotion(this.store, this.opts.client, signal, nowIso);
    if (signal?.aborted) return { addedFacts: s1.addedFacts.length, synthesized: synthesized.length, refined, promoted, disputed: 0, backfilled: 0 };

    // Periodic rebuttal scan (every 6h when due); skip user rows already evaluated by Stage 2 in this same pass
    const cursors = this.store.getCursors();
    const lastRebuttalMs = cursors.lastRebuttalScanAt ? (Date.parse(cursors.lastRebuttalScanAt) || 0) : 0;
    const stage2SeqSet = s1.stage2EvaluatedUserSeqs.length > 0 ? new Set(s1.stage2EvaluatedUserSeqs) : undefined;
    const disputed = nowMs - lastRebuttalMs >= REBUTTAL_SCAN_INTERVAL_MS
      ? await runPeriodicRebuttalScan(this.store, this.opts.client, signal, nowIso, stage2SeqSet ? { excludeSeqs: stage2SeqSet } : undefined)
      : 0;
    if (signal?.aborted) return { addedFacts: s1.addedFacts.length, synthesized: synthesized.length, refined, promoted, disputed, backfilled: 0 };

    // Weekly memory introspection (every 7 days once memories are at least 7 days old)
    const lastIntroMs = cursors.lastIntrospectionAt ? (Date.parse(cursors.lastIntrospectionAt) || 0) : 0;
    const oldestMemoryMs = [
      ...this.store.getPersona().filter((p) => !p.archived && !p.permanentlySuppressed).map((p) => Date.parse(p.createdAt) || nowMs),
      ...this.store.getReflections().filter((r) => !r.permanentlySuppressed).map((r) => Date.parse(r.createdAt) || nowMs),
    ].reduce((min, v) => Math.min(min, v), nowMs);
    const introDue = lastIntroMs > 0
      ? nowMs - lastIntroMs >= MEMORY_INTROSPECTION_INTERVAL_MS
      : nowMs - oldestMemoryMs >= MEMORY_INTROSPECTION_INTERVAL_MS;
    const introspection = introDue
      ? await runWeeklyMemoryIntrospection(this.store, this.opts.client, constitution, signal, nowIso)
      : undefined;
    if (signal?.aborted) return { addedFacts: s1.addedFacts.length, synthesized: synthesized.length, refined, promoted, disputed, backfilled: 0, introspection };

    // Historical embedding backfill (auto-upgrades old memories when remote embedding API is enabled)
    const backfilled = await backfillEmbeddings(this.store, this.opts.client, signal, 16);

    if (!signal?.aborted) {
      this.store.appendOutbox({ id: outboxId, op: 'stage1_facts', ts: nowIso, status: 'done' });
      this.store.compactOutbox();
      await this.store.flushStrictSince(sinceSeq);
    }
    const introChanged = !!introspection && (introspection.suppressed + introspection.rewritten + introspection.merged > 0);
    if (!signal?.aborted && (s1.pinnedChanged || synthesized.length > 0 || refined > 0 || promoted > 0 || disputed > 0 || introChanged)) {
      await Promise.resolve(this.opts.onPrefixUpdated?.()).catch((err) => {
        console.warn('[companion-memory] onPrefixUpdated failed after maintenance:', err instanceof Error ? err.message : String(err));
      });
    }
    return { addedFacts: s1.addedFacts.length, synthesized: synthesized.length, refined, promoted, disputed, backfilled, introspection };
  }

  /** Runs weekly memory introspection immediately (serialized through the background queue). */
  async runIntrospectionSerialized(nowIso = new Date().toISOString()): Promise<IntrospectionResult> {
    const key = `memory-introspection-${randomUUID().slice(0, 6)}`;
    return this.enqueueExclusive(key, async (signal) => {
      const result = await runWeeklyMemoryIntrospection(
        this.store,
        this.opts.client,
        this.opts.readConstitution?.() ?? '',
        signal,
        nowIso,
      );
      if (!signal?.aborted && (result.suppressed + result.rewritten + result.merged > 0)) {
        await Promise.resolve(this.opts.onPrefixUpdated?.()).catch((err) => {
          console.warn('[companion-memory] onPrefixUpdated failed after introspection:', err instanceof Error ? err.message : String(err));
        });
      }
      return result;
    });
  }

  /**
   * Renders the token-budgeted durable memory block for the main system prefix.
   * Pass `{ recordRendered: false }` for read-only previews (e.g. WebUI prompt inspector)
   * so `lastRenderedIds` only tracks what is actually active in the session prefix.
   */
  renderPrefix(nowMs = Date.now(), opts: { recordRendered?: boolean } = {}): RenderedMemoryPrefix {
    const res = renderMemoryPrefix(this.store, nowMs);
    if (opts.recordRendered !== false) {
      this.lastRenderedIds = res.renderedIds;
    }
    return res;
  }

  /** Read-only prefix render without mutating `lastRenderedIds` (for WebUI preview & proactive drafts). */
  renderPrefixReadOnly(nowMs = Date.now()): string {
    return renderMemoryPrefix(this.store, nowMs).text;
  }

  /** Commits the current prefix's rendered IDs when Core writes the live session system message. */
  commitRenderedPrefix(nowMs = Date.now(), visible = true): void {
    this.lastRenderedIds = visible ? renderMemoryPrefix(this.store, nowMs).renderedIds : new Set<string>();
  }

  /** Runs explicit hybrid recall (`recall_memory` tool). */
  async recall(opts: { query?: string; time?: string; limit?: number }): Promise<string> {
    const { hits, outsideTimeWindow } = await recallMemory(
      this.store,
      this.lastRenderedIds,
      this.opts.client,
      opts,
    );
    if (hits.length > 0) this.passive.markExplicitlyRecalled(hits.map((h) => h.id));
    return formatRecallToolOutput(hits, outsideTimeWindow);
  }

  /**
   * Runs high-bar silent passive recall for a single incoming user turn (returns `null` if nothing clears bar).
   * Bounds remote embedding latency (`maxEmbeddingWaitMs`, default 350ms) so main chat never stalls.
   */
  async buildPassiveTurnHint(
    userMessage: string,
    nowMs = Date.now(),
    maxEmbeddingWaitMs = 350,
  ): Promise<string | null> {
    if (!this.store.getConfig().passiveTurnRecall) return null;
    const hits = await this.passive.selectForTurn(
      userMessage,
      this.store,
      this.lastRenderedIds,
      this.opts.client,
      nowMs,
      maxEmbeddingWaitMs,
    );
    return formatPassiveTurnHint(hits);
  }

  /** Returns live snapshot for the「记忆工坊」WebUI panel. */
  getWorkshopSnapshot(): MemoryWorkshopSnapshot {
    return this.store.getWorkshopSnapshot();
  }

  /** Runs maintenance serialized through the background queue so manual & automatic passes never race. */
  async runMaintenanceSerialized(nowIso = new Date().toISOString()): Promise<{
    addedFacts: number;
    synthesized: number;
    refined: number;
    promoted: number;
    disputed: number;
    backfilled: number;
    introspection?: IntrospectionResult;
  }> {
    const key = `memory-maintenance-manual-${randomUUID().slice(0, 6)}`;
    return this.enqueueExclusive(key, (signal) => this.runMaintenancePass(signal, nowIso));
  }

  /**
   * Executes a manual user action from the「记忆工坊」panel, serialized through the engine's
   * background queue so WebUI mutations NEVER race with concurrent pipeline runs.
   */
  async applyWorkshopAction(action: WorkshopAction): Promise<MemoryWorkshopSnapshot> {
    if (!action || typeof action !== 'object' || typeof action.type !== 'string') {
      throw new Error('无效的记忆工坊操作');
    }
    if (action.type === 'runMaintenanceNow') {
      await this.runMaintenanceSerialized();
      return this.getWorkshopSnapshot();
    }
    if (action.type === 'runIntrospectionNow') {
      await this.runIntrospectionSerialized();
      return this.getWorkshopSnapshot();
    }

    const key = `workshop-${action.type}-${randomUUID().slice(0, 6)}`;
    return this.enqueueExclusive(key, async () => {
      const nowIso = new Date().toISOString();
      let prefixDirty = false;

      switch (action.type) {
        case 'setConfig': {
          const updated = this.store.setConfig(action.patch ?? {});
          this.passive.setCooldownTurns(updated.passiveCooldownTurns);
          break;
        }
        case 'editPersona': {
          const entry = this.store.getPersona().find((p) => p.id === action.id);
          const nextText = typeof action.text === 'string' ? action.text.trim() : '';
          if (entry && nextText && nextText !== entry.text) {
            entry.versionHistory.push({ text: entry.text, replacedAt: nowIso, reason: '用户手动编辑' });
            if (entry.versionHistory.length > 8) entry.versionHistory.splice(0, entry.versionHistory.length - 8);
            entry.text = nextText;
            delete entry.embedding; // Clear stale vector so semantic search doesn't match old wording
            entry.updatedAt = nowIso;
            this.store.savePersona('User edited persona memory');
            prefixDirty = true;
          }
          break;
        }
        case 'toggleProtectPersona': {
          const entry = this.store.getPersona().find((p) => p.id === action.id);
          if (entry) {
            entry.protected = !entry.protected;
            entry.updatedAt = nowIso;
            this.store.savePersona('User toggled persona memory lock');
          }
          break;
        }
        case 'suppressPersona': {
          const entry = this.store.getPersona().find((p) => p.id === action.id);
          if (entry) {
            entry.permanentlySuppressed = true;
            entry.updatedAt = nowIso;
            this.store.savePersona('User suppressed persona memory');
            prefixDirty = true;
          }
          break;
        }
        case 'restorePersonaVersion': {
          const entry = this.store.getPersona().find((p) => p.id === action.id);
          const target = entry?.versionHistory[action.versionIndex];
          if (entry && target) {
            entry.versionHistory.push({ text: entry.text, replacedAt: nowIso, reason: '恢复历史版本' });
            if (entry.versionHistory.length > 8) entry.versionHistory.splice(0, entry.versionHistory.length - 8);
            entry.text = target.text;
            delete entry.embedding; // Clear stale vector
            entry.updatedAt = nowIso;
            this.store.savePersona('User restored persona memory version');
            prefixDirty = true;
          }
          break;
        }
        case 'editFact': {
          const fact = this.store.getFacts().find((f) => f.id === action.id);
          const nextText = typeof action.text === 'string' ? action.text.trim() : '';
          if (fact && nextText && nextText !== fact.text) {
            fact.text = nextText;
            delete fact.embedding; // Clear stale vector
            this.store.saveFacts('User edited fact');
          }
          break;
        }
        case 'archiveFact': {
          const facts = this.store.getFacts();
          const idx = facts.findIndex((f) => f.id === action.id);
          if (idx >= 0) {
            const [removed] = facts.splice(idx, 1);
            const { embedding: _dropVec, ...stripped } = removed!;
            this.store.getFactsArchive().push({ ...stripped, archived: true });
            this.store.saveFacts('User archived fact', { archiveChanged: true });
          }
          break;
        }
        case 'editPinned': {
          const pin = this.store.getPinned().find((p) => p.id === action.id);
          const nextText = typeof action.text === 'string' ? action.text.trim() : '';
          if (pin && nextText && nextText !== pin.text) {
            pin.history.push({ text: pin.text, replacedAt: nowIso });
            if (pin.history.length > 8) pin.history.splice(0, pin.history.length - 8);
            pin.text = nextText;
            pin.rev += 1;
            this.store.savePinned('Edited pinned fact');
            prefixDirty = true;
          }
          break;
        }
        case 'deletePinned': {
          const pin = this.store.getPinned().find((p) => p.id === action.id);
          if (pin) {
            pin.expiresAt = nowIso;
            pin.rev += 1;
            this.store.savePinned('User removed pinned fact');
            prefixDirty = true;
          }
          break;
        }
        case 'addPinned': {
          const clean = typeof action.text === 'string' ? action.text.trim() : '';
          const allowedDays = [3, 14, 90, 365] as const;
          const days = allowedDays.includes(action.lifetimeDays) ? action.lifetimeDays : 14;
          const allowedCats = ['explicit', 'plan', 'health_safety', 'identity', 'promise'] as const;
          const cat = allowedCats.includes(action.category) ? action.category : 'explicit';
          if (clean) {
            const expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
            this.store.getPinned().push({
              id: `pin_${randomUUID().slice(0, 8)}`,
              text: clean,
              category: cat,
              createdAt: nowIso,
              expiresAt,
              lifetimeDays: days,
              rev: 1,
              history: [],
            });
            this.store.savePinned('User added pinned fact');
            prefixDirty = true;
          }
          break;
        }
        case 'suppressReflection': {
          const ref = this.store.getReflections().find((r) => r.id === action.id);
          if (ref) {
            ref.permanentlySuppressed = true;
            ref.updatedAt = nowIso;
            this.store.saveReflections('User suppressed reflection');
            prefixDirty = true;
          }
          break;
        }
        case 'resolveContradiction': {
          const item = this.store.getContradictions().find((c) => c.id === action.id && !c.resolved);
          if (item) {
            item.resolved = true;
            if (action.keep === 'candidate') {
              const entry = this.store.getPersona().find((p) => p.id === item.existingEntryId && !p.permanentlySuppressed);
              if (entry) {
                entry.versionHistory.push({ text: entry.text, replacedAt: nowIso, reason: '矛盾仲裁采纳新记忆' });
                if (entry.versionHistory.length > 8) entry.versionHistory.splice(0, entry.versionHistory.length - 8);
                entry.text = item.candidateText;
                if (entry.archived) {
                  entry.archived = false;
                  entry.disputation = 0;
                  entry.lastDisputedAt = nowIso;
                  if (entry.reinforcement < 1.0) {
                    entry.reinforcement = 1.0;
                    entry.lastReinforcedAt = nowIso;
                  }
                }
                delete entry.embedding; // Clear stale vector
                entry.updatedAt = nowIso;
                this.store.savePersona('Resolved contradiction in favor of new memory');
                prefixDirty = true;
              }
            }
            this.store.saveContradictions('Resolved memory contradiction');
          }
          break;
        }
      }

      if (prefixDirty) {
        void Promise.resolve(this.opts.onPrefixUpdated?.()).catch((err) => {
          console.warn('[companion-memory] onPrefixUpdated failed:', err instanceof Error ? err.message : String(err));
        });
      }
      return this.getWorkshopSnapshot();
    });
  }

  /** Waits for any queued background memory maintenance & pending disk writes to settle. */
  async drain(): Promise<void> {
    await this.queue.drain();
    await this.store.flush();
  }

  /** Stops background maintenance cleanly and flushes pending disk writes on shutdown. */
  async stop(): Promise<void> {
    await this.queue.stop();
    const stopErr = new Error('记忆后台任务队列已停止');
    for (const rejectPending of [...this.exclusiveRejects]) {
      rejectPending(stopErr);
    }
    this.exclusiveRejects.clear();
    await this.store.flush();
  }
}
