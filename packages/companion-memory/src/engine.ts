/**
 * Unified `MemoryEngine` facade coordinating:
 * - Journal recording (with strict participation gate)
 * - Serialized non-blocking background maintenance (Stage 1 -> Stage 2 -> Synthesis -> Promotion)
 * - System prefix rendering (`renderPrefix`)
 * - Explicit `recall_memory` tool + Passive per-turn recall (`passiveTurnHint`)
 * - Memory Workshop UI actions (edit, lock/unlock, archive, suppress, restore previous version, resolve contradiction)
 */
import { randomUUID } from 'node:crypto';
import { BackgroundQueue, type AuxiliaryModelClient } from 'companion-runtime';
import { runPersonaPromotion, runReflectionSynthesis, runStage1Extraction } from './pipeline.ts';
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
}

export type WorkshopAction =
  | { type: 'setConfig'; patch: Partial<MemoryEngineConfig> }
  | { type: 'editPersona'; id: string; text: string }
  | { type: 'toggleProtectPersona'; id: string }
  | { type: 'suppressPersona'; id: string }
  | { type: 'restorePersonaVersion'; id: string; versionIndex: number }
  | { type: 'editFact'; id: string; text: string }
  | { type: 'archiveFact'; id: string }
  | { type: 'deletePinned'; id: string }
  | { type: 'addPinned'; text: string; category: PinnedCategory; lifetimeDays: PinnedLifetimeDays }
  | { type: 'suppressReflection'; id: string }
  | { type: 'resolveContradiction'; id: string; keep: 'existing' | 'candidate' }
  | { type: 'runMaintenanceNow' };

export class MemoryEngine {
  readonly store: MemoryStore;
  private readonly queue: BackgroundQueue;
  private readonly passive: PassiveRecallTracker;
  private lastRenderedIds = new Set<string>();

  constructor(private readonly opts: MemoryEngineOptions) {
    this.store = new MemoryStore(opts);
    this.queue = new BackgroundQueue();
    this.passive = new PassiveRecallTracker(this.store.getConfig().passiveCooldownTurns);
  }

  /** Records an incoming user utterance (advances participation gate & may enqueue background extraction). */
  recordUserTurn(text: string, source: string, ts = new Date().toISOString()): void {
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

    if (pendingUserTurns >= cfg.extractEveryUserTurns) {
      this.scheduleMaintenance();
    }
  }

  /**
   * Records an assistant utterance.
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
  }

  /** Schedules a serialized background maintenance pass (deduplicated). */
  scheduleMaintenance(): void {
    this.queue.enqueue('memory-maintenance', async (signal) => {
      await this.runMaintenancePass(signal);
    });
  }

  /** Runs Stage 1 -> Stage 2 -> Reflection Synthesis -> Persona Promotion immediately. */
  async runMaintenancePass(signal?: AbortSignal, nowIso = new Date().toISOString()): Promise<{
    addedFacts: number;
    synthesized: number;
    promoted: number;
  }> {
    const constitution = this.opts.readConstitution?.() ?? '';
    const s1 = await runStage1Extraction(this.store, this.opts.client, constitution, signal, nowIso);
    const synthesized = await runReflectionSynthesis(this.store, this.opts.client, signal, nowIso);
    const promoted = await runPersonaPromotion(this.store, this.opts.client, signal, nowIso);

    if (s1.pinnedChanged || synthesized.length > 0 || promoted > 0) {
      await Promise.resolve(this.opts.onPrefixUpdated?.()).catch(() => {});
    }
    return { addedFacts: s1.addedFacts.length, synthesized: synthesized.length, promoted };
  }

  /** Renders the token-budgeted durable memory block for the main system prefix (records `lastRenderedIds`). */
  renderPrefix(nowMs = Date.now()): RenderedMemoryPrefix {
    const res = renderMemoryPrefix(this.store, nowMs);
    this.lastRenderedIds = res.renderedIds;
    return res;
  }

  /** Read-only prefix render for secondary consumers (e.g. proactive draft) without mutating `lastRenderedIds`. */
  renderPrefixReadOnly(nowMs = Date.now()): string {
    return renderMemoryPrefix(this.store, nowMs).text;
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

  /** Runs high-bar silent passive recall for a single incoming user turn (returns `null` if nothing clears bar). */
  async buildPassiveTurnHint(userMessage: string, nowMs = Date.now()): Promise<string | null> {
    if (!this.store.getConfig().passiveTurnRecall) return null;
    const hits = await this.passive.selectForTurn(
      userMessage,
      this.store,
      this.lastRenderedIds,
      this.opts.client,
      nowMs,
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
    promoted: number;
  }> {
    let result = { addedFacts: 0, synthesized: 0, promoted: 0 };
    const key = `memory-maintenance-manual-${randomUUID().slice(0, 6)}`;
    this.queue.enqueue(key, async (signal) => {
      result = await this.runMaintenancePass(signal, nowIso);
    });
    await this.queue.drain();
    return result;
  }

  /** Executes a manual user action from the「记忆工坊」panel with runtime validation & immediate persistence. */
  async applyWorkshopAction(action: WorkshopAction): Promise<MemoryWorkshopSnapshot> {
    if (!action || typeof action !== 'object' || typeof action.type !== 'string') {
      throw new Error('无效的记忆工坊操作');
    }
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
          entry.text = nextText;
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
          entry.text = target.text;
          entry.updatedAt = nowIso;
          this.store.savePersona('User restored persona memory version');
          prefixDirty = true;
        }
        break;
      }
      case 'editFact': {
        const fact = this.store.getFacts().find((f) => f.id === action.id);
        const nextText = typeof action.text === 'string' ? action.text.trim() : '';
        if (fact && nextText) {
          fact.text = nextText;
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
          this.store.saveFacts('User archived fact');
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
              entry.text = item.candidateText;
              entry.updatedAt = nowIso;
              this.store.savePersona('Resolved contradiction in favor of new memory');
              prefixDirty = true;
            }
          }
          this.store.saveContradictions('Resolved memory contradiction');
        }
        break;
      }
      case 'runMaintenanceNow':
        await this.runMaintenanceSerialized();
        break;
    }

    if (prefixDirty) {
      void Promise.resolve(this.opts.onPrefixUpdated?.()).catch(() => {});
    }
    return this.getWorkshopSnapshot();
  }

  /** Waits for any queued background memory maintenance to settle. */
  drain(): Promise<void> {
    return this.queue.drain();
  }

  /** Stops background maintenance cleanly on shutdown. */
  stop(): Promise<void> {
    return this.queue.stop();
  }
}
