/**
 * `companion-brain` World & Native Cortico Bridge:
 * Cleanly integrates Layer 1 (`companion-memory`) and Layer 2 (`companion-expression`)
 * using Cortico's NATIVE extension points:
 *
 * - `Persona.systemSegments()` -> commits rendered prefix IDs ONLY when the real session prefix builds
 *   (so WebUI read-only prompt inspection never corrupts `lastRenderedIds`).
 * - `Persona.onDelivery(ctx)` -> observes deduplicated user messages (excluding dismissed `pet_ask`)
 *   and injects passive memory hints ONCE per real user batch via `core.injectInternal(hint, 'memory_hint')`.
 * - `Persona.ioTools()` (`pet_say` / `pet_ask` wrapper) -> records assistant speech ONLY on success.
 * - `wrapResponseClientForSlop()` -> single-purpose, synchronous, non-destructive assistant-only
 *   SlopFilter decorator (never inserts `user` items or modifies `reasoning`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ResponseClient } from 'cortico/core/generation.ts';
import type { BlobInput, EventEnvelope, RunPhase, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import { pick } from 'cortico/core/language.ts';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import { BackgroundQueue, type AuxiliaryModelClient } from 'companion-runtime';
import { ExpressionGuard, type ExpressionConfig } from 'companion-expression';
import { MemoryEngine, type PinnedCategory, type PinnedLifetimeDays, type WorkshopAction } from 'companion-memory';
import type { CompanionBrainBridge } from './persona.ts';

export const COMPANION_BRAIN_ID = 'companion-brain';

const ENV_PROMPT_PATH = fileURLToPath(new URL('./companion-brain-env.md', import.meta.url));
const REVIEW_TICK_MS = 60_000;
/** Daily habitual phrase mining cadence (24 hours, gated on idle). */
const DAILY_HABITUAL_INTERVAL_MS = 24 * 3600_000;
/** Weekly behavior introspection cadence (7 days). */
const WEEKLY_REVIEW_INTERVAL_MS = 7 * 24 * 3600_000;
/** Backoff when a periodic review skips or encounters a transient LLM error (prevents 60s spin loops). */
const REVIEW_RETRY_BACKOFF_MS = 6 * 3600_000;

export const RECALL_MEMORY_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'recall_memory',
  tags: ['read'],
  description: 'Search long-term memory (facts, archived facts, reflections, and persona entries not currently shown in the system prefix) by keyword query, natural time window (e.g. "昨天", "上周", "2026-12"), or both.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Natural language keywords or topic to recall.' },
      time: { type: 'string', description: 'Optional time expression like "昨天", "上周", "最近7天", or "YYYY-MM-DD".' },
      limit: { type: 'integer', minimum: 1, maximum: 12, description: 'Maximum hits to return (default 8).' },
    },
    required: [],
  },
};

export const MANAGE_MEMORY_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'manage_memory',
  tags: ['write'],
  description: 'Correct, retire, or pin entries in the auto-extracted structured memory shown in the system prefix or returned by recall_memory. Use whenever a structured memory entry is outdated, wrong, or contradicted by the user.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['edit', 'delete', 'pin'],
        description: 'Action to perform: edit an entry text by ID, delete/retire an outdated or wrong entry by ID, or pin a new durable commitment/fact.',
      },
      target: {
        type: 'string',
        enum: ['persona', 'fact', 'reflection', 'pinned'],
        description: 'Memory layer for edit/delete (required for edit and delete; edit supports persona, fact, pinned).',
      },
      id: { type: 'string', description: 'Entry ID shown in brackets (e.g. p_xxxx, f_xxxx, r_xxxx, pin_xxxx); required for edit and delete.' },
      text: { type: 'string', description: 'Updated text (for edit) or commitment text (for pin).' },
      category: {
        type: 'string',
        enum: ['explicit', 'plan', 'health_safety', 'identity', 'promise'],
        description: 'Optional category for pin (default explicit).',
      },
      lifetimeDays: {
        type: 'integer',
        enum: [3, 14, 90, 365],
        description: 'Optional retention days for pin (default 14).',
      },
    },
    required: ['action'],
  },
};

export interface GitSnapshotHistoryView {
  available: boolean;
  commits: Array<{ hash: string; fullHash: string; author: string; date: string; message: string }>;
  tags: Array<{ name: string; hash: string; date: string; message: string }>;
}

export interface CompanionBrainAssembly {
  deployDir: string;
  /** Lazy resolver returning `loaded.memoryDir` so snapshot/constitution/Git always target the exact same directory. */
  getWorkspaceDir: () => string | null;
  client: AuxiliaryModelClient;
  /** Optional Git auto-commit callback for `MEMORY_SNAPSHOT.md`. */
  onSnapshotWritten?: (message: string) => void | Promise<void>;
  /** Optional Git history & rollback delegates from `CoopanionPersona`. */
  listGitSnapshots?: () => Promise<GitSnapshotHistoryView> | GitSnapshotHistoryView;
  rollbackGitSnapshot?: (rev: string) => Promise<{ ok: boolean; hash?: string; error?: string }>;
  /** Reloads Cortico's system prefix after durable memory/expression updates. */
  reloadPrefix: () => Promise<void>;
  /** Optional OS keyboard/mouse/gamepad idle duration in ms (used to gate idle habitual mining). */
  getSystemIdleMs?: () => number | null;
  language?: () => Language;
  onActiveChange?: (world: CompanionBrainWorld | null) => void;
}

/** Strips desktop-pet inline action/expression tags (`【...】`, `<...>`, `＜...＞`) for clean memory/guard text. */
function stripPetMarkup(raw: string): string {
  return raw.replace(/【[^】]*】|<[^>]*>|＜[^＞]*＞/g, ' ').replace(/\s+/g, ' ').trim();
}
export function extractUserEventText(raw: string): string {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!/\[(?:voice|typed|answer)\]/i.test(line)) continue;
    const stripped = line
      .replace(/^\[[^\]]+\]\s*/g, '')
      .replace(/^\[(?:voice|typed|answer)\]\s*/i, '')
      .replace(/^[^:：\n]{1,24}[:：]\s*/, '')
      .replace(/\[blob\s+[^\]]+\]/gi, '')
      .trim();
    if (stripped) return stripped;
  }
  return '';
}

export class CompanionBrainWorld implements World, CompanionBrainBridge {
  readonly id = COMPANION_BRAIN_ID;
  readonly memory: MemoryEngine;
  readonly expression: ExpressionGuard;

  private host: WorldHost | null = null;
  private running = false;
  private loopIdle = true;
  private reviewTimer: ReturnType<typeof setInterval> | null = null;
  private readonly auxQueue = new BackgroundQueue();
  private lastHabitualAt: number;
  private lastBehaviorAt: number;
  private nextHabitualCheckAt = 0;
  private nextBehaviorCheckAt = 0;
  private directiveSeq = 0;

  constructor(private readonly a: CompanionBrainAssembly) {
    this.memory = new MemoryEngine({
      engineDir: join(a.deployDir, 'memory-engine'),
      workspaceDir: a.getWorkspaceDir,
      client: a.client,
      autoStart: false,
      readConstitution: () => this.readConstitution(),
      onProjectionChanged: a.onSnapshotWritten,
      onPrefixUpdated: () => {
        void this.a.reloadPrefix().catch((err) => {
          console.warn('[companion-brain] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
        });
      },
    });
    this.expression = new ExpressionGuard(join(a.deployDir, 'expression-guard'));
    const savedHabitual = this.expression.habitual.getLastUpdatedAt();
    this.lastHabitualAt = savedHabitual ? (Date.parse(savedHabitual) || 0) : 0;
    const savedReview = this.expression.behavior.getLastReviewedAt();
    this.lastBehaviorAt = savedReview ? (Date.parse(savedReview) || 0) : 0;
  }

  get isRunning(): boolean {
    return this.running;
  }

  private readConstitution(): string {
    const ws = this.a.getWorkspaceDir();
    if (!ws) return '';
    const file = join(ws, 'CONSTITUTION.md');
    if (!existsSync(file)) return '';
    try { return readFileSync(file, 'utf8'); } catch { return ''; }
  }

  /** Strictly read-only so WebUI prompt preview never mutates `lastRenderedIds`. */
  envPromptVars(): Record<string, string> {
    const memoryPart = this.memory.renderPrefixReadOnly();
    const exprPart = this.expression.renderPrefixBlock();
    const parts: string[] = [];
    if (memoryPart) {
      parts.push(
        '> 说明：下方条目由后台自动从历史对话提炼，与工作区文件（PARTNER.md、todo.md 等）分工互补。已在此出现的条目无需重复抄写入工作区；若发现某条过时、有误或与用户刚说的内容矛盾，请直接调用 `manage_memory` 按方括号内的 ID 修正或移除。',
        memoryPart,
      );
    }
    if (exprPart) parts.push(exprPart);
    return {
      'brain.section': parts.length > 0 ? `## 情感记忆与表达守则\n\n${parts.join('\n\n')}` : '',
    };
  }

  /** Called exclusively when Core actually updates the live session's system message (never on WebUI preview). */
  syncRenderedPrefix(visible = true): void {
    this.memory.commitRenderedPrefix(Date.now(), visible);
  }

  onRunPhase(phase: RunPhase): void {
    this.loopIdle = phase.state === 'idle';
  }

  /** Native `Persona.onDelivery` hook: processes deduplicated user messages and injects passive recall ONCE per user batch. */
  async handleDelivery(
    events: readonly EventEnvelope[],
    injectInternal: (text: string, kind?: string, blobs?: BlobInput[]) => void,
  ): Promise<void> {
    if (!this.running || events.length === 0) return;

    const userUtterances: Array<{ text: string; source: string }> = [];
    for (const ev of events) {
      if (ev.type === 'desktop-pet.message' || ev.type === 'desktop-pet.speech' || ev.type === 'desktop-pet.answer') {
        if (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed === true) continue;
        const metaText = ev.meta && typeof ev.meta.text === 'string' ? ev.meta.text.trim() : '';
        const clean = metaText || extractUserEventText(ev.text);
        if (clean) userUtterances.push({ text: clean, source: ev.type });
      }
    }

    if (userUtterances.length > 0) {
      for (const u of userUtterances) {
        this.onUserMessage(u.text, u.source, false);
      }
      // Inject passive recall hint ONCE for this real user batch (bounded <= 350ms for embedding)
      const latest = userUtterances[userUtterances.length - 1]!.text;
      const hint = await this.memory.buildPassiveTurnHint(latest, Date.now(), 350).catch(() => null);
      if (hint) {
        injectInternal(hint, 'memory_hint');
      }
    }
  }

  /** Called ONLY after `pet_say` / `pet_ask` succeeds without `failed: true`. */
  onAssistantSpeechDelivered(script: string, toolName = 'pet_say', opts?: { engaged?: boolean }): void {
    if (!this.running) return;
    const clean = stripPetMarkup(script);
    if (!clean) return;
    this.memory.recordAssistantTurn(clean, toolName, opts?.engaged ?? true);
  }

  /** Triggers due memory maintenance AFTER assistant finishes replying. */
  onBatchOrTurnEnded(scheduleMaintenance = true): void {
    if (scheduleMaintenance && this.running) {
      this.memory.scheduleMaintenanceIfDue();
    }
  }

  tools(): ToolDef[] {
    return [
      {
        ...RECALL_MEMORY_TOOL_DECL,
        handler: async (args) => {
          const query = typeof args.query === 'string' ? args.query : undefined;
          const time = typeof args.time === 'string' ? args.time : undefined;
          const limit = typeof args.limit === 'number' ? args.limit : undefined;
          return this.memory.recall({ query, time, limit });
        },
      },
      {
        ...MANAGE_MEMORY_TOOL_DECL,
        handler: async (args) => this.handleManageMemoryTool(args),
      },
    ];
  }

  private async handleManageMemoryTool(args: Record<string, unknown>): Promise<string | { text: string; failed: true }> {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    const target = typeof args.target === 'string' ? args.target.trim() : '';
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const text = typeof args.text === 'string' ? args.text.trim() : '';

    if (action === 'pin') {
      if (!text) return { text: 'Missing non-empty text for pin action.', failed: true };
      const allowedCats = ['explicit', 'plan', 'health_safety', 'identity', 'promise'] as const;
      const cat: PinnedCategory = allowedCats.includes(args.category as PinnedCategory)
        ? (args.category as PinnedCategory)
        : 'explicit';
      const allowedDays = [3, 14, 90, 365] as const;
      const days: PinnedLifetimeDays = allowedDays.includes(args.lifetimeDays as PinnedLifetimeDays)
        ? (args.lifetimeDays as PinnedLifetimeDays)
        : 14;
      await this.memory.applyWorkshopAction({ type: 'addPinned', text, category: cat, lifetimeDays: days });
      return `Pinned structured memory (${cat}, ${days}d): ${text}`;
    }

    if (action === 'edit') {
      if (!id || !text) return { text: 'Both id and non-empty text are required for edit.', failed: true };
      if (target === 'persona') {
        if (!this.memory.store.getPersona().some((p) => p.id === id)) {
          return { text: `Persona memory ${id} not found.`, failed: true };
        }
        await this.memory.applyWorkshopAction({ type: 'editPersona', id, text });
        return `Updated persona memory ${id}.`;
      }
      if (target === 'fact') {
        if (!this.memory.store.getFacts().some((f) => f.id === id)) {
          return { text: `Active fact ${id} not found.`, failed: true };
        }
        await this.memory.applyWorkshopAction({ type: 'editFact', id, text });
        return `Updated fact ${id}.`;
      }
      if (target === 'pinned') {
        if (!this.memory.store.getPinned().some((p) => p.id === id)) {
          return { text: `Pinned memory ${id} not found.`, failed: true };
        }
        await this.memory.applyWorkshopAction({ type: 'editPinned', id, text });
        return `Updated pinned memory ${id}.`;
      }
      return { text: `Unsupported edit target "${target}". Use persona, fact, or pinned.`, failed: true };
    }

    if (action === 'delete') {
      if (!id) return { text: 'Entry id is required for delete.', failed: true };
      if (target === 'persona') {
        if (!this.memory.store.getPersona().some((p) => p.id === id)) {
          return { text: `Persona memory ${id} not found.`, failed: true };
        }
        await this.memory.applyWorkshopAction({ type: 'suppressPersona', id });
        return `Retired persona memory ${id}.`;
      }
      if (target === 'fact') {
        if (!this.memory.store.getFacts().some((f) => f.id === id)) {
          return { text: `Active fact ${id} not found.`, failed: true };
        }
        await this.memory.applyWorkshopAction({ type: 'archiveFact', id });
        return `Archived fact ${id}.`;
      }
      if (target === 'reflection') {
        if (!this.memory.store.getReflections().some((r) => r.id === id)) {
          return { text: `Reflection ${id} not found.`, failed: true };
        }
        await this.memory.applyWorkshopAction({ type: 'suppressReflection', id });
        return `Retired reflection ${id}.`;
      }
      if (target === 'pinned') {
        if (!this.memory.store.getPinned().some((p) => p.id === id)) {
          return { text: `Pinned memory ${id} not found.`, failed: true };
        }
        await this.memory.applyWorkshopAction({ type: 'deletePinned', id });
        return `Removed pinned memory ${id}.`;
      }
      return { text: `Unsupported delete target "${target}". Use persona, fact, reflection, or pinned.`, failed: true };
    }

    return { text: `Unsupported action "${action}". Use edit, delete, or pin.`, failed: true };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const ui = pick(language, BRAIN_UI_LABELS);
    return {
      label: ui.label,
      promptDocs: [
        {
          key: 'companion-brain.envPrompt',
          title: ui.envTitle,
          description: ui.envDesc,
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          vars: [
            {
              name: 'brain.section',
              description: ui.varDesc,
              multiline: true,
            },
          ],
        },
      ],
      panels: [
        { id: 'memory', title: ui.memory, getMethods: ['snapshot', 'gitHistory'] },
        { id: 'expression', title: ui.expression, getMethods: ['snapshot'] },
      ],
      invoke: async (panel, method, args) => this.invokePanel(panel, method, args),
    };
  }

  private triggerReloadAsync(): void {
    void this.a.reloadPrefix().catch((err) => {
      console.warn('[companion-brain] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
    });
  }

  private async invokePanel(panel: string, method: string, args: unknown[]): Promise<unknown> {
    if (panel === 'memory') {
      if (method === 'snapshot') return { ...this.memory.getWorkshopSnapshot(), worldRunning: this.running };
      if (method === 'action') {
        const res = await this.memory.applyWorkshopAction(args[0] as WorkshopAction);
        return { ...res, worldRunning: this.running };
      }
      if (method === 'gitHistory') return (await this.a.listGitSnapshots?.()) ?? { available: false, commits: [], tags: [] };
      if (method === 'gitRollback') {
        const rev = typeof args[0] === 'string' ? args[0].trim() : '';
        if (!rev) throw new Error('请指定要回滚的版本号');
        // Run Git tree reset AND structured memory restore atomically inside MemoryEngine's exclusive queue
        // so no in-flight maintenance pass can overwrite `.companion-state/memory-state.json` between the two steps!
        let gitChanged = false;
        const res = await this.memory.runExclusive('workspace-git-rollback', async () => {
          const r = await (this.a.rollbackGitSnapshot?.(rev) ?? Promise.resolve({ ok: false, error: 'Git 快照未启用' }));
          if (r.ok) {
            gitChanged = true;
            const restored = await this.memory.store.restoreFromWorkspaceSnapshot();
            if (!restored) {
              return { ok: false, hash: r.hash, error: '工作区已回滚，但结构化记忆快照恢复失败，请检查 .companion-state/memory-state.json' };
            }
            this.memory.commitRenderedPrefix(Date.now(), false);
          }
          return r;
        }, { checkFlush: false });
        // Always reload system prefix whenever Git rolled back workspace files, even if structured snapshot restore failed
        if (gitChanged) this.triggerReloadAsync();
        return res;
      }
      throw new Error(`no method ${method}`);
    }
    if (panel === 'expression') {
      const exprSnap = () => ({ ...this.expression.getSnapshot(), worldRunning: this.running });
      if (method === 'snapshot') return exprSnap();
      if (method === 'setConfig') {
        this.expression.updateConfig((args[0] ?? {}) as Partial<ExpressionConfig>);
        await this.expression.flushStrict();
        this.triggerReloadAsync();
        return exprSnap();
      }
      if (method === 'addDirective') {
        const arg = (args[0] ?? {}) as { rule?: string; keywords?: string[] };
        this.expression.directives.addManual(String(arg.rule ?? ''), Array.isArray(arg.keywords) ? arg.keywords.map(String) : []);
        await this.expression.flushStrict();
        this.triggerReloadAsync();
        return exprSnap();
      }
      if (method === 'removeDirective') {
        this.expression.directives.remove(String(args[0] ?? ''));
        await this.expression.flushStrict();
        this.triggerReloadAsync();
        return exprSnap();
      }
      if (method === 'setHabitualOverride') {
        const arg = (args[0] ?? {}) as { phrase?: string; action?: 'allow' | 'ban' | 'clear' };
        const act = arg.action === 'allow' || arg.action === 'ban' || arg.action === 'clear' ? arg.action : 'clear';
        this.expression.habitual.setOverride(String(arg.phrase ?? ''), act);
        await this.expression.flushStrict();
        this.triggerReloadAsync();
        return exprSnap();
      }
      if (method === 'removeBehaviorNote') {
        this.expression.behavior.remove(String(args[0] ?? ''));
        await this.expression.flushStrict();
        this.triggerReloadAsync();
        return exprSnap();
      }
      if (method === 'toggleSlopRule') {
        const arg = (args[0] ?? {}) as { id?: string; enabled?: boolean };
        if (typeof arg.id === 'string' && arg.id.trim()) {
          this.expression.toggleSlopRule(arg.id.trim(), Boolean(arg.enabled));
          await this.expression.flushStrict();
        }
        return exprSnap();
      }
      if (method === 'addSlopRule') {
        const arg = (args[0] ?? {}) as { name?: string; pattern?: string; flags?: string; replacements?: string[] };
        this.expression.addCustomSlopRule({
          name: String(arg.name ?? ''),
          pattern: String(arg.pattern ?? ''),
          flags: typeof arg.flags === 'string' ? arg.flags : undefined,
          replacements: Array.isArray(arg.replacements) ? arg.replacements.map(String) : [],
        });
        await this.expression.flushStrict();
        return exprSnap();
      }
      if (method === 'removeSlopRule') {
        this.expression.removeCustomSlopRule(String(args[0] ?? ''));
        await this.expression.flushStrict();
        return exprSnap();
      }
      if (method === 'runReviewNow') {
        await this.runExpressionReviewNow();
        await this.expression.flushStrict();
        return exprSnap();
      }
      throw new Error(`no method ${method}`);
    }
    throw new Error(`no panel ${panel}`);
  }

  /** Called when a real user utterance arrives. */
  onUserMessage(text: string, source: string, autoSchedule = true): void {
    if (!this.running) return;
    this.memory.recordUserTurn(text, source, new Date().toISOString(), { autoSchedule });
    const seq = ++this.directiveSeq;
    this.auxQueue.enqueue(`directive:${seq}`, async (signal) => {
      const added = await this.expression.observeUserMessage(text, this.a.client, signal);
      if (added) this.triggerReloadAsync();
    });
  }

  private recentAssistantTurns() {
    return this.memory.store
      .getJournal()
      .filter((r) => r.role === 'assistant')
      .slice(-120)
      .map((r) => ({ ts: r.ts, text: r.text }));
  }

  async runDailyHabitualNow(signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    this.nextHabitualCheckAt = now + REVIEW_RETRY_BACKOFF_MS;
    const turns = this.recentAssistantTurns();
    if (turns.length < 3 || !this.expression.getConfig().habitualRadarEnabled) {
      return;
    }
    const changed = await this.expression.runHabitualMining(turns, this.readConstitution(), this.a.client, signal);
    const updated = this.expression.habitual.getLastUpdatedAt();
    if (updated) {
      const parsedTs = Date.parse(updated) || 0;
      if (parsedTs > this.lastHabitualAt) {
        this.lastHabitualAt = parsedTs;
        this.nextHabitualCheckAt = this.lastHabitualAt + DAILY_HABITUAL_INTERVAL_MS;
      }
    }
    if (changed) this.triggerReloadAsync();
  }

  async runWeeklyBehaviorNow(signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    this.nextBehaviorCheckAt = now + REVIEW_RETRY_BACKOFF_MS;
    const turns = this.recentAssistantTurns();
    if (turns.length < 3 || !this.expression.getConfig().behaviorNotesEnabled) {
      return;
    }
    const changed = await this.expression.runBehaviorReview(turns, this.readConstitution(), this.a.client, signal);
    const reviewed = this.expression.behavior.getLastReviewedAt();
    if (reviewed) {
      const parsedTs = Date.parse(reviewed) || 0;
      if (parsedTs > this.lastBehaviorAt) {
        this.lastBehaviorAt = parsedTs;
        this.nextBehaviorCheckAt = this.lastBehaviorAt + WEEKLY_REVIEW_INTERVAL_MS;
      }
    }
    if (changed) this.triggerReloadAsync();
  }

  async runExpressionReviewNow(signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    this.nextHabitualCheckAt = now + REVIEW_RETRY_BACKOFF_MS;
    this.nextBehaviorCheckAt = now + REVIEW_RETRY_BACKOFF_MS;
    const turns = this.recentAssistantTurns();
    const changed = await this.expression.runPeriodicReview(turns, this.readConstitution(), this.a.client, signal);
    const updated = this.expression.habitual.getLastUpdatedAt();
    if (updated) {
      const parsedTs = Date.parse(updated) || 0;
      if (parsedTs > this.lastHabitualAt) {
        this.lastHabitualAt = parsedTs;
        this.nextHabitualCheckAt = this.lastHabitualAt + DAILY_HABITUAL_INTERVAL_MS;
      }
    }
    const reviewed = this.expression.behavior.getLastReviewedAt();
    if (reviewed) {
      const parsedTs = Date.parse(reviewed) || 0;
      if (parsedTs > this.lastBehaviorAt) {
        this.lastBehaviorAt = parsedTs;
        this.nextBehaviorCheckAt = this.lastBehaviorAt + WEEKLY_REVIEW_INTERVAL_MS;
      }
    }
    if (changed) this.triggerReloadAsync();
  }

  async start(host: WorldHost): Promise<void> {
    if (this.running) {
      this.host = host;
      return;
    }
    this.host = host;
    this.running = true;
    this.auxQueue.resume();
    this.memory.start();
    this.a.onActiveChange?.(this);
    const now0 = Date.now();
    this.nextHabitualCheckAt = this.lastHabitualAt > 0 ? this.lastHabitualAt + DAILY_HABITUAL_INTERVAL_MS : now0 + 5 * 60_000;
    this.nextBehaviorCheckAt = this.lastBehaviorAt > 0 ? this.lastBehaviorAt + WEEKLY_REVIEW_INTERVAL_MS : now0 + 10 * 60_000;
    if (this.reviewTimer) clearInterval(this.reviewTimer);
    this.reviewTimer = setInterval(() => {
      if (!this.running) return;
      const now = Date.now();
      const idleMs = this.a.getSystemIdleMs?.() ?? null;
      const isIdleForAux = this.loopIdle && (idleMs === null || idleMs >= 10_000);
      if (isIdleForAux && now >= this.nextHabitualCheckAt && now - this.lastHabitualAt >= DAILY_HABITUAL_INTERVAL_MS) {
        this.nextHabitualCheckAt = now + REVIEW_RETRY_BACKOFF_MS;
        this.auxQueue.enqueue('daily-habitual-mining', async (signal) => {
          await this.runDailyHabitualNow(signal);
        });
      }
      if (isIdleForAux && now >= this.nextBehaviorCheckAt && now - this.lastBehaviorAt >= WEEKLY_REVIEW_INTERVAL_MS) {
        this.nextBehaviorCheckAt = now + REVIEW_RETRY_BACKOFF_MS;
        this.auxQueue.enqueue('weekly-behavior-review', async (signal) => {
          await this.runWeeklyBehaviorNow(signal);
        });
      }
    }, REVIEW_TICK_MS);
    this.reviewTimer.unref();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.a.onActiveChange?.(null);
    if (this.reviewTimer) clearInterval(this.reviewTimer);
    this.reviewTimer = null;
    this.host = null;
    await Promise.all([this.memory.stop(), this.auxQueue.stop(), this.expression.flush()]);
  }
}

const DESCRIBE: WorldDescribe = {
  tools: describeTools([RECALL_MEMORY_TOOL_DECL, MANAGE_MEMORY_TOOL_DECL], {
    recall_memory: {
      zh: '按关键词或时间范围检索长期历史记忆（BM25 关键词 + 可选向量混合召回）。',
      en: 'Search long-term memory by keyword and/or time window.',
    },
    manage_memory: {
      zh: '修正、移除过时或有误的结构化长期记忆条目，或钉选重要事项。',
      en: 'Correct, retire, or pin entries in structured long-term memory.',
    },
  }),
  events: [],
};

const BRAIN_UI_LABELS = {
  zh: {
    label: '情感与记忆',
    envTitle: '情感记忆与表达守则',
    envDesc: '动态注入四层科学记忆（常驻承诺、长期印象、反思）与表达守则（用户禁令、口头禅规避、行为提醒）。',
    varDesc: '当前待注入的长期记忆与表达守则段落；无条目时为空。',
    memory: '记忆工坊',
    expression: '表达与防崩',
  },
  en: {
    label: 'Memory & Mood',
    envTitle: 'Memory & Expression Guidelines',
    envDesc: 'Injects structured long-term memory (pinned commitments, impressions, reflections) and expression rules (user directives, habitual phrases, behavior notes).',
    varDesc: 'Long-term memory and expression rules injected into the system prefix; empty when none.',
    memory: 'Memory Workshop',
    expression: 'Expression Guard',
  },
  'zh-Hant': {
    label: '情感與記憶',
    envTitle: '情感記憶與表達守則',
    envDesc: '動態注入四層記憶（常駐承諾、長期印象、反思）與表達守則（使用者禁令、口頭禪規避、行為提醒）。',
    varDesc: '目前待注入的長期記憶與表達守則段落；無條目時為空。',
    memory: '記憶工坊',
    expression: '表達與防崩',
  },
  ja: {
    label: '感情と記憶',
    envTitle: '感情記憶と表現ルール',
    envDesc: '長期記憶（固定の約束・印象・振り返り）と表現ルール（ユーザー禁止事項・口癖回避・行動メモ）を注入します。',
    varDesc: 'システムプレフィックスに注入する長期記憶と表現ルール。項目がない場合は空になります。',
    memory: '記憶工房',
    expression: '表現ガード',
  },
  ko: {
    label: '감정과 기억',
    envTitle: '감정 기억 및 표현 규칙',
    envDesc: '장기 기억(고정 약속, 인상, 회고)과 표현 규칙(사용자 금지 사항, 말버릇 회피, 행동 메모)을 주입합니다.',
    varDesc: '시스템 접두사에 주입되는 장기 기억과 표현 규칙. 항목이 없으면 비어 있습니다.',
    memory: '기억 공방',
    expression: '표현 가드',
  },
  fr: {
    label: 'Mémoire et humeur',
    envTitle: 'Mémoire et règles d’expression',
    envDesc: 'Injecte la mémoire à long terme (engagements épinglés, impressions, réflexions) et les règles d’expression (consignes, tics de langage, notes).',
    varDesc: 'Bloc mémoire et règles d’expression injecté dans le préfixe système ; vide s’il n’y a aucune entrée.',
    memory: 'Atelier mémoire',
    expression: 'Garde d’expression',
  },
  de: {
    label: 'Gedächtnis & Stimmung',
    envTitle: 'Gedächtnis- & Ausdrucksregeln',
    envDesc: 'Fügt Langzeitgedächtnis (angeheftete Zusagen, Eindrücke, Reflexionen) und Ausdrucksregeln (Vorgaben, Floskeln, Verhaltenshinweise) ein.',
    varDesc: 'Langzeitgedächtnis und Ausdrucksregeln für den System-Präfix; leer, wenn keine Einträge vorhanden sind.',
    memory: 'Gedächtnis-Werkstatt',
    expression: 'Ausdrucksschutz',
  },
  'es-419': {
    label: 'Memoria y ánimo',
    envTitle: 'Memoria y reglas de expresión',
    envDesc: 'Inyecta memoria a largo plazo (compromisos fijados, impresiones, reflexiones) y reglas de expresión (directivas, muletillas, notas).',
    varDesc: 'Bloque de memoria y reglas de expresión inyectado en el prefijo del sistema; vacío si no hay entradas.',
    memory: 'Taller de memoria',
    expression: 'Control de expresión',
  },
  'pt-BR': {
    label: 'Memória e humor',
    envTitle: 'Memória e regras de expressão',
    envDesc: 'Injeta memória de longo prazo (compromissos fixados, impressões, reflexões) e regras de expressão (diretivas, vícios de linguagem, notas).',
    varDesc: 'Bloco de memória e regras de expressão injetado no prefixo do sistema; vazio quando não há itens.',
    memory: 'Oficina de memória',
    expression: 'Guarda de expressão',
  },
  it: {
    label: 'Memoria e umore',
    envTitle: 'Memoria e regole di espressione',
    envDesc: 'Inserisce memoria a lungo termine (impegni fissati, impressioni, riflessioni) e regole di espressione (direttive, intercalari, note).',
    varDesc: 'Blocco di memoria e regole di espressione inserito nel prefisso di sistema; vuoto se non ci sono voci.',
    memory: 'Laboratorio memoria',
    expression: 'Controllo espressione',
  },
  ru: {
    label: 'Память и настрой',
    envTitle: 'Память и правила речи',
    envDesc: 'Подставляет долгосрочную память (закреплённые обещания, впечатления, размышления) и правила речи (запреты, слова-паразиты, заметки).',
    varDesc: 'Блок долгосрочной памяти и правил речи для системного префикса; пусто, если записей нет.',
    memory: 'Мастерская памяти',
    expression: 'Контроль речи',
  },
};

export function companionBrainDefinition(assembly: CompanionBrainAssembly): WorldDefinition<WorldSection> {
  return {
    id: COMPANION_BRAIN_ID,
    get label() { return pick(assembly.language?.() ?? 'zh', BRAIN_UI_LABELS).label; },
    defaults: () => ({ enabled: false }),
    create: () => new CompanionBrainWorld(assembly),
    describe: DESCRIBE,
  };
}

interface SlopTarget {
  index: number;
  kind: 'message' | 'pet_say' | 'pet_ask';
  partIndex?: number;
  text: string;
  parsedArgs?: Record<string, unknown>;
}

interface SlopInspectItem {
  type?: unknown;
  role?: unknown;
  name?: unknown;
  arguments?: unknown;
  content?: unknown;
}

/** Synchronously & non-destructively rewrites repeated AI clichés in assistant text, `pet_say`, and `pet_ask` args only (preserving annotations & non-text parts). */
function rewriteItemListSlop<T, I extends SlopInspectItem>(
  list: readonly T[],
  getItem: (entry: T) => I | null,
  replaceItem: (entry: T, nextItem: I) => T,
  brain: CompanionBrainWorld,
): { items: T[]; changed: boolean } {
  const targets: SlopTarget[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = getItem(list[i]!);
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message' && item.role === 'assistant') {
      if (typeof item.content === 'string') {
        if (item.content) targets.push({ index: i, kind: 'message', text: item.content });
      } else if (Array.isArray(item.content)) {
        for (let p = 0; p < item.content.length; p++) {
          const part = item.content[p];
          if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' && (part as { text: string }).text) {
            targets.push({ index: i, kind: 'message', partIndex: p, text: (part as { text: string }).text });
          }
        }
      }
    } else if (item.type === 'function_call' && (item.name === 'pet_say' || item.name === 'pet_ask') && typeof item.arguments === 'string') {
      try {
        const parsed = JSON.parse(item.arguments) as Record<string, unknown>;
        const field = item.name === 'pet_say' ? 'script' : 'question';
        const val = parsed[field];
        if (typeof val === 'string' && val.length > 0) {
          targets.push({ index: i, kind: item.name, text: val, parsedArgs: parsed });
        }
      } catch { /* ignore malformed args */ }
    }
  }
  if (targets.length === 0) return { items: [...list], changed: false };

  const { texts, rewrites } = brain.expression.rewriteAssistantHistory(targets.map((t) => t.text));
  if (rewrites === 0) return { items: [...list], changed: false };

  const next = [...list];
  const clonedContentByItem = new Map<number, unknown[]>();
  for (let k = 0; k < targets.length; k++) {
    const t = targets[k]!;
    const rewritten = texts[k]!;
    if (rewritten === t.text) continue;
    const origEntry = next[t.index]!;
    const origItem = getItem(origEntry)!;
    if ((t.kind === 'pet_say' || t.kind === 'pet_ask') && t.parsedArgs) {
      const field = t.kind === 'pet_say' ? 'script' : 'question';
      next[t.index] = replaceItem(origEntry, {
        ...origItem,
        arguments: JSON.stringify({ ...t.parsedArgs, [field]: rewritten }),
      });
    } else if (t.kind === 'message') {
      if (t.partIndex !== undefined && Array.isArray(origItem.content)) {
        let parts = clonedContentByItem.get(t.index);
        if (!parts) {
          parts = [...origItem.content];
          clonedContentByItem.set(t.index, parts);
        }
        const origPart = parts[t.partIndex] as Record<string, unknown>;
        parts[t.partIndex] = { ...origPart, text: rewritten };
        next[t.index] = replaceItem(origEntry, { ...origItem, content: parts });
      } else {
        next[t.index] = replaceItem(origEntry, { ...origItem, content: rewritten });
      }
    }
  }
  return { items: next, changed: true };
}

/**
 * Single-purpose, synchronous, protocol-safe ResponseClient decorator for prompt-only SlopFilter.
 * Runs a SINGLE pass when `options.context` and `request.input` mirror the same item list,
 * never touches `role: 'user'` or `reasoning` items, and preserves multi-part annotations.
 */
export function wrapResponseClientForSlop(
  base: ResponseClient,
  getBrain: () => CompanionBrainWorld | null,
  isVisible?: () => boolean,
): ResponseClient {
  const apply = (
    request: Parameters<ResponseClient['respond']>[0],
    options: Parameters<ResponseClient['respond']>[1],
  ) => {
    const brain = getBrain();
    if (!brain || !brain.isRunning || (isVisible && !isVisible())) return { request, options };
    const hasContext = Array.isArray(options?.context);
    const hasInput = Array.isArray(request.input);
    if (!hasContext && !hasInput) return { request, options };

    // Fast single-pass path when `request.input` mirrors `options.context.map(r => r.item)` (Cortico standard)
    if (
      hasContext && hasInput
      && options!.context!.length === (request.input as unknown[]).length
      && options!.context!.every((rec, idx) => (rec.item as unknown) === (request.input as unknown[])[idx])
    ) {
      const res = rewriteItemListSlop<ContextRecord, ContextRecord['item']>(
        options!.context!,
        (rec) => rec.item,
        (rec, nextItem) => ({ ...rec, item: nextItem }),
        brain,
      );
      if (!res.changed) return { request, options };
      return {
        request: { ...request, input: res.items.map((r) => r.item) as typeof request.input },
        options: { ...options, context: res.items },
      };
    }

    const nextContext = hasContext
      ? rewriteItemListSlop<ContextRecord, ContextRecord['item']>(
          options!.context!,
          (rec) => rec.item,
          (rec, nextItem) => ({ ...rec, item: nextItem }),
          brain,
        )
      : undefined;

    const nextInput = hasInput
      ? rewriteItemListSlop<unknown, SlopInspectItem>(
          request.input as unknown[],
          (it) => (it && typeof it === 'object' ? (it as SlopInspectItem) : null),
          (_it, nextItem) => nextItem,
          brain,
        )
      : undefined;

    return {
      request: nextInput?.changed ? { ...request, input: nextInput.items as typeof request.input } : request,
      options: nextContext?.changed ? { ...options, context: nextContext.items } : options,
    };
  };

  return {
    bind: base.bind ? () => wrapResponseClientForSlop(base.bind!(), getBrain, isVisible) : undefined,
    respond: async (request, options) => {
      const { request: nextReq, options: nextOpts } = apply(request, options);
      return base.respond(nextReq, nextOpts);
    },
  };
}
