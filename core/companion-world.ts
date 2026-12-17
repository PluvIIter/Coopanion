/**
 * `companion-brain` World & Native Cortico Bridge:
 * Cleanly integrates Layer 1 (`companion-memory`), Layer 2 (`companion-expression`),
 * and Layer 3 (`companion-proactive`) using Cortico's NATIVE extension points:
 *
 * - `Persona.systemSegments()` -> commits rendered prefix IDs ONLY when the real session prefix builds
 *   (so WebUI read-only prompt inspection never corrupts `lastRenderedIds`).
 * - `Persona.onDelivery(ctx)` -> observes deduplicated user messages (excluding dismissed `pet_ask`),
 *   user touches, and proactive batches, AND injects passive memory hints ONCE per real user batch
 *   via `core.injectInternal(hint, 'memory_hint')` (zero `bus.push` monkey-patching, zero consecutive
 *   `user` 400s, zero broken `roundReasoning()`, zero multi-round duplicate injection, <=350ms cap).
 * - `Persona.ioTools()` (`pet_say` wrapper) -> validates proactive speech against user directives &
 *   anti-repeat BEFORE display (anti-bypass) and records assistant speech / confirms proactive delivery
 *   ONLY when `pet_say` actually succeeds (zero `toolLog.write` monkey-patching).
 * - `wrapResponseClientForSlop()` -> single-purpose, synchronous, non-destructive assistant-only
 *   SlopFilter decorator (never inserts `user` items or modifies `reasoning`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ResponseClient } from 'cortico/core/generation.ts';
import type { EventEnvelope, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import { BackgroundQueue, type AuxiliaryModelClient } from 'companion-runtime';
import { ExpressionGuard, type ExpressionConfig } from 'companion-expression';
import { MemoryEngine, type WorkshopAction } from 'companion-memory';
import { ProactiveEngine, type ProactiveConfig } from 'companion-proactive';
import type { CompanionBrainBridge } from './persona.ts';

export const COMPANION_BRAIN_ID = 'companion-brain';

const ENV_PROMPT_PATH = fileURLToPath(new URL('./companion-brain-env.md', import.meta.url));
const PROACTIVE_TICK_MS = 60_000;
/** Weekly behavior & memory introspection cadence (7 days). */
const WEEKLY_REVIEW_INTERVAL_MS = 7 * 24 * 3600_000;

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
  /** Returns true when desktop-pet is connected and event bus is not paused (safe to deliver proactive outreach). */
  canDeliverProactive?: () => boolean;
  /** Optional Git auto-commit callback for `MEMORY_SNAPSHOT.md`. */
  onSnapshotWritten?: (message: string) => void | Promise<void>;
  /** Optional Git history & rollback delegates from `CoopanionPersona`. */
  listGitSnapshots?: () => GitSnapshotHistoryView;
  rollbackGitSnapshot?: (rev: string) => Promise<{ ok: boolean; hash?: string; error?: string }>;
  /** Reloads Cortico's system prefix after durable memory/expression updates. */
  reloadPrefix: () => Promise<void>;
  /** Optional desktop activity summary (called ONLY when proactive privacyMode is false). */
  readActivitySummary?: () => string | null;
  /** Optional fullscreen application/game detector. */
  isFullscreenActive?: () => boolean;
  /** Optional user typing/recording busy detector. */
  isUserBusy?: () => boolean;
  onActiveChange?: (world: CompanionBrainWorld | null) => void;
}

/** Extracts clean text from a desktop-pet user event line (`[HH:MM] [typed] 伙伴:实际内容`). */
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
  readonly proactive: ProactiveEngine;

  private host: WorldHost | null = null;
  private running = false;
  private proactiveTimer: ReturnType<typeof setInterval> | null = null;
  private readonly auxQueue = new BackgroundQueue();
  private lastReviewAt: number;
  /** Per-batch proactive state: non-null ONLY during a batch woken strictly by `companion-brain.proactive`. */
  private activeProactiveBatch: { spoken: boolean } | null = null;
  private directiveSeq = 0;

  constructor(private readonly a: CompanionBrainAssembly) {
    this.memory = new MemoryEngine({
      engineDir: join(a.deployDir, 'memory-engine'),
      workspaceDir: a.getWorkspaceDir,
      client: a.client,
      readConstitution: () => this.readConstitution(),
      onProjectionChanged: a.onSnapshotWritten,
      onPrefixUpdated: () => { void this.a.reloadPrefix().catch(() => {}); },
    });
    this.expression = new ExpressionGuard(join(a.deployDir, 'expression-guard'));
    const savedReview = this.expression.behavior.getLastReviewedAt();
    this.lastReviewAt = savedReview ? (Date.parse(savedReview) || 0) : 0;

    this.proactive = new ProactiveEngine({
      dir: join(a.deployDir, 'proactive'),
      memory: this.memory,
      expression: this.expression,
      client: a.client,
      readActivitySummary: a.readActivitySummary,
      isFullscreenActive: a.isFullscreenActive,
      isUserBusy: a.isUserBusy,
      deliver: (payload) => {
        if (!this.host || !this.running) return false;
        if (this.a.canDeliverProactive && !this.a.canDeliverProactive()) return false;
        this.host.pushDeferred({
          type: 'companion-brain.proactive',
          origin: 'internal',
          render: () => {
            // Drop silently if preempted by user engagement before delivery!
            if (!this.running || !this.proactive.hasPendingDelivery()) return null;
            return `[主动陪伴提示] 请直接经 pet_say 说出以下已通过禁令与防复读审核的台词（可保留你的自然语气与表情动作，但不要偏离主题或引入额外敏感话题）：「${payload.text}」。若此刻不适合打扰，可直接调用 end_turn。`;
          },
        }, { trigger: 'flush' });
        // Deferred commit: cooldown & anti-repeat are recorded ONLY when `pet_say` actually succeeds!
        return 'queued';
      },
    });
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
    const parts = [
      this.memory.renderPrefixReadOnly(),
      this.expression.renderPrefixBlock(),
    ].filter(Boolean);
    return {
      'brain.section': parts.length > 0 ? `## 情感记忆与表达守则\n\n${parts.join('\n\n')}` : '',
    };
  }

  /** Called exclusively when Core actually updates the live session's system message (never on WebUI preview). */
  syncRenderedPrefix(visible = true): void {
    this.memory.commitRenderedPrefix(Date.now(), visible);
  }

  /** Native `Persona.onDelivery` hook: processes deduplicated batch events and injects passive recall ONCE per user batch. */
  async handleDelivery(
    events: readonly EventEnvelope[],
    injectInternal: (text: string, kind?: string) => void,
  ): Promise<void> {
    if (!this.running || events.length === 0) return;

    const userUtterances: Array<{ text: string; source: string }> = [];
    let sawTouch = false;
    let sawProactive = false;

    for (const ev of events) {
      if (ev.type === 'companion-brain.proactive') {
        sawProactive = true;
        continue;
      }
      if (ev.type === 'desktop-pet.touch') {
        sawTouch = true;
        continue;
      }
      if (ev.type === 'desktop-pet.message' || ev.type === 'desktop-pet.speech' || ev.type === 'desktop-pet.answer') {
        // Ignore dismissed `pet_ask` bubbles (user closed without answering)
        if (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed === true) continue;
        const metaText = ev.meta && typeof ev.meta.text === 'string' ? ev.meta.text.trim() : '';
        const clean = metaText || extractUserEventText(ev.text);
        if (clean) userUtterances.push({ text: clean, source: ev.type });
      }
    }

    if (sawTouch && userUtterances.length === 0) {
      this.proactive.noteUserEngagement();
    }

    if (userUtterances.length > 0) {
      this.activeProactiveBatch = null;
      this.proactive.abortPendingDelivery();
      for (const u of userUtterances) {
        this.onUserMessage(u.text, u.source, false);
      }
      // Inject passive recall hint ONCE for this real user batch (bounded <= 350ms for embedding)
      const latest = userUtterances[userUtterances.length - 1]!.text;
      const hint = await this.memory.buildPassiveTurnHint(latest, Date.now(), 350).catch(() => null);
      if (hint) {
        injectInternal(hint, 'memory_hint');
      }
    } else if (sawProactive) {
      this.activeProactiveBatch = { spoken: false };
    }
  }

  /** Anti-bypass guard run inside `pet_say` BEFORE showing speech on a proactive outreach turn. */
  validateProactiveSpeech(script: string): string | null {
    if (!this.activeProactiveBatch) return null;
    const check = this.proactive.validateOutboundSpeech(script);
    if (!check.ok) {
      return check.reason === 'blocked_directive'
        ? '[blocked] 这句主动搭话触发了用户设定的禁令词，已拦截。请直接调用 end_turn 保持安静。'
        : '[blocked] 这句主动搭话与近期内容过于重复，已拦截。请直接调用 end_turn 保持安静。';
    }
    return null;
  }

  /** Called ONLY after `pet_say` succeeds without `failed: true`. */
  onAssistantSpeechDelivered(script: string): void {
    if (!this.running) return;
    const isProactive = this.activeProactiveBatch !== null;
    if (isProactive) {
      this.activeProactiveBatch!.spoken = true;
      this.proactive.confirmPendingDelivery(script);
    }
    this.memory.recordAssistantTurn(script, 'pet_say', !isProactive);
  }

  /** Resets per-batch proactive state cleanly at turn/batch end and triggers due extraction AFTER assistant finishes replying. */
  onBatchOrTurnEnded(): void {
    if (this.activeProactiveBatch && !this.activeProactiveBatch.spoken) {
      this.proactive.abortPendingDelivery();
    }
    this.activeProactiveBatch = null;
    if (this.running) {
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
    ];
  }

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    return {
      label: '情感与记忆',
      promptDocs: [
        {
          key: 'companion-brain.envPrompt',
          title: '情感记忆与表达守则',
          description: '动态注入四层科学记忆（常驻承诺、长期印象、反思）与表达守则（用户禁令、口头禅规避、行为提醒）。',
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
        },
      ],
      panels: [
        { id: 'memory', title: '记忆工坊', getMethods: ['snapshot', 'gitHistory'] },
        { id: 'expression', title: '表达与防崩', getMethods: ['snapshot'] },
        { id: 'proactive', title: '主动陪伴', getMethods: ['status'] },
      ],
      invoke: async (panel, method, args) => this.invokePanel(panel, method, args),
    };
  }

  private triggerReloadAsync(): void {
    void this.a.reloadPrefix().catch(() => {});
  }

  private async invokePanel(panel: string, method: string, args: unknown[]): Promise<unknown> {
    if (panel === 'memory') {
      if (method === 'snapshot') return this.memory.getWorkshopSnapshot();
      if (method === 'action') return this.memory.applyWorkshopAction(args[0] as WorkshopAction);
      if (method === 'gitHistory') return this.a.listGitSnapshots?.() ?? { available: false, commits: [], tags: [] };
      if (method === 'gitRollback') {
        const rev = typeof args[0] === 'string' ? args[0].trim() : '';
        if (!rev) throw new Error('请指定要回滚的版本号');
        const res = await (this.a.rollbackGitSnapshot?.(rev) ?? Promise.resolve({ ok: false, error: 'Git 快照未启用' }));
        if (res.ok) this.triggerReloadAsync();
        return res;
      }
      throw new Error(`no method ${method}`);
    }
    if (panel === 'expression') {
      if (method === 'snapshot') return this.expression.getSnapshot();
      if (method === 'setConfig') {
        this.expression.updateConfig((args[0] ?? {}) as Partial<ExpressionConfig>);
        this.triggerReloadAsync();
        return this.expression.getSnapshot();
      }
      if (method === 'addDirective') {
        const arg = (args[0] ?? {}) as { rule?: string; keywords?: string[] };
        this.expression.directives.addManual(String(arg.rule ?? ''), Array.isArray(arg.keywords) ? arg.keywords.map(String) : []);
        this.triggerReloadAsync();
        return this.expression.getSnapshot();
      }
      if (method === 'removeDirective') {
        this.expression.directives.remove(String(args[0] ?? ''));
        this.triggerReloadAsync();
        return this.expression.getSnapshot();
      }
      if (method === 'setHabitualOverride') {
        const arg = (args[0] ?? {}) as { phrase?: string; action?: 'allow' | 'ban' | 'clear' };
        const act = arg.action === 'allow' || arg.action === 'ban' || arg.action === 'clear' ? arg.action : 'clear';
        this.expression.habitual.setOverride(String(arg.phrase ?? ''), act);
        this.triggerReloadAsync();
        return this.expression.getSnapshot();
      }
      if (method === 'removeBehaviorNote') {
        this.expression.behavior.remove(String(args[0] ?? ''));
        this.triggerReloadAsync();
        return this.expression.getSnapshot();
      }
      if (method === 'toggleSlopRule') {
        const arg = (args[0] ?? {}) as { id?: string; enabled?: boolean };
        if (typeof arg.id === 'string' && arg.id.trim()) {
          this.expression.toggleSlopRule(arg.id.trim(), Boolean(arg.enabled));
        }
        return this.expression.getSnapshot();
      }
      if (method === 'addSlopRule') {
        const arg = (args[0] ?? {}) as { name?: string; pattern?: string; flags?: string; replacements?: string[] };
        this.expression.addCustomSlopRule({
          name: String(arg.name ?? ''),
          pattern: String(arg.pattern ?? ''),
          flags: typeof arg.flags === 'string' ? arg.flags : undefined,
          replacements: Array.isArray(arg.replacements) ? arg.replacements.map(String) : [],
        });
        return this.expression.getSnapshot();
      }
      if (method === 'removeSlopRule') {
        this.expression.removeCustomSlopRule(String(args[0] ?? ''));
        return this.expression.getSnapshot();
      }
      if (method === 'runReviewNow') {
        await this.runExpressionReviewNow();
        return this.expression.getSnapshot();
      }
      throw new Error(`no method ${method}`);
    }
    if (panel === 'proactive') {
      if (method === 'status') return this.proactive.getStatus();
      if (method === 'save') {
        this.proactive.updateConfig((args[0] ?? {}) as Partial<ProactiveConfig>);
        return this.proactive.getStatus();
      }
      if (method === 'triggerNow') return this.proactive.maybeTrigger({ force: true });
      throw new Error(`no method ${method}`);
    }
    throw new Error(`no panel ${panel}`);
  }

  /** Called when a real user utterance arrives. */
  onUserMessage(text: string, source: string, autoSchedule = true): void {
    if (!this.running) return;
    this.proactive.noteUserEngagement();
    this.memory.recordUserTurn(text, source, new Date().toISOString(), { autoSchedule });
    const seq = ++this.directiveSeq;
    this.auxQueue.enqueue(`directive:${seq}`, async (signal) => {
      const added = await this.expression.observeUserMessage(text, this.a.client, signal);
      if (added) this.triggerReloadAsync();
    });
  }

  async runExpressionReviewNow(signal?: AbortSignal): Promise<void> {
    const assistantTurns = this.memory.store
      .getJournal()
      .filter((r) => r.role === 'assistant')
      .slice(-120)
      .map((r) => ({ ts: r.ts, text: r.text }));
    await this.expression.runPeriodicReview(assistantTurns, this.readConstitution(), this.a.client, signal);
    const reviewed = this.expression.behavior.getLastReviewedAt();
    if (reviewed) this.lastReviewAt = Date.parse(reviewed) || Date.now();
    this.triggerReloadAsync();
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.running = true;
    this.a.onActiveChange?.(this);
    this.proactiveTimer = setInterval(() => {
      if (!this.running) return;
      void this.proactive.maybeTrigger();
      if (Date.now() - this.lastReviewAt >= WEEKLY_REVIEW_INTERVAL_MS) {
        this.auxQueue.enqueue('weekly-expression-review', async (signal) => {
          await this.runExpressionReviewNow(signal);
        });
      }
    }, PROACTIVE_TICK_MS);
    this.proactiveTimer.unref();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.activeProactiveBatch = null;
    this.a.onActiveChange?.(null);
    if (this.proactiveTimer) clearInterval(this.proactiveTimer);
    this.proactiveTimer = null;
    this.host = null;
    await Promise.all([this.memory.stop(), this.auxQueue.stop(), this.expression.flush(), this.proactive.flush()]);
  }
}

const DESCRIBE: WorldDescribe = {
  tools: describeTools([RECALL_MEMORY_TOOL_DECL], {
    recall_memory: {
      zh: '按关键词或时间范围检索长期历史记忆（BM25 关键词 + 可选向量混合召回）。',
      en: 'Search long-term memory by keyword and/or time window.',
    },
  }),
  events: [
    {
      type: 'companion-brain.proactive',
      description: { zh: '主动陪伴引擎通过全部防打扰与禁令门控后投递的一次主动搭话提示。', en: 'Approved proactive companion prompt.' },
      trigger: 'flush',
    },
  ],
};

export function companionBrainDefinition(assembly: CompanionBrainAssembly): WorldDefinition<WorldSection> {
  return {
    id: COMPANION_BRAIN_ID,
    label: '情感与记忆',
    defaults: () => ({ enabled: true }),
    create: () => new CompanionBrainWorld(assembly),
    describe: DESCRIBE,
  };
}

function readAssistantItemText(item: Record<string, unknown>): string {
  if (item.type !== 'message') return '';
  const content = item.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text?: unknown }).text ?? '') : '')).join('\n');
  }
  return '';
}

interface SlopTarget {
  index: number;
  kind: 'message' | 'pet_say';
  text: string;
  parsedArgs?: Record<string, unknown>;
}

/** Synchronously & non-destructively rewrites repeated AI clichés in assistant text & `pet_say` args only. */
function rewriteItemListSlop<T>(
  list: readonly T[],
  getItem: (entry: T) => Record<string, unknown> | null,
  replaceItem: (entry: T, nextItem: Record<string, unknown>) => T,
  brain: CompanionBrainWorld,
): T[] {
  const targets: SlopTarget[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = getItem(list[i]!);
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message' && item.role === 'assistant') {
      const text = readAssistantItemText(item);
      if (text) targets.push({ index: i, kind: 'message', text });
    } else if (item.type === 'function_call' && item.name === 'pet_say' && typeof item.arguments === 'string') {
      try {
        const parsed = JSON.parse(item.arguments) as Record<string, unknown>;
        if (typeof parsed.script === 'string' && parsed.script.length > 0) {
          targets.push({ index: i, kind: 'pet_say', text: parsed.script, parsedArgs: parsed });
        }
      } catch { /* ignore malformed args */ }
    }
  }
  if (targets.length === 0) return [...list];

  const { texts, rewrites } = brain.expression.rewriteAssistantHistory(targets.map((t) => t.text));
  if (rewrites === 0) return [...list];

  const next = [...list];
  for (let k = 0; k < targets.length; k++) {
    const t = targets[k]!;
    const rewritten = texts[k]!;
    if (rewritten === t.text) continue;
    const origEntry = next[t.index]!;
    const origItem = getItem(origEntry)!;
    if (t.kind === 'pet_say' && t.parsedArgs) {
      next[t.index] = replaceItem(origEntry, {
        ...origItem,
        arguments: JSON.stringify({ ...t.parsedArgs, script: rewritten }),
      });
    } else if (t.kind === 'message') {
      const nextContent = typeof origItem.content === 'string'
        ? rewritten
        : [{ type: 'output_text', text: rewritten, annotations: [] }];
      next[t.index] = replaceItem(origEntry, { ...origItem, content: nextContent });
    }
  }
  return next;
}

/**
 * Single-purpose, synchronous, protocol-safe ResponseClient decorator for prompt-only SlopFilter.
 * Never adds/removes messages, never touches `role: 'user'` or `reasoning` items, and never performs I/O.
 */
export function wrapResponseClientForSlop(
  base: ResponseClient,
  getBrain: () => CompanionBrainWorld | null,
): ResponseClient {
  const apply = (
    request: Parameters<ResponseClient['respond']>[0],
    options: Parameters<ResponseClient['respond']>[1],
  ) => {
    const brain = getBrain();
    if (!brain || !brain.isRunning) return { request, options };
    const hasContext = Array.isArray(options?.context);
    const hasInput = Array.isArray(request.input);
    if (!hasContext && !hasInput) return { request, options };

    const nextContext: ContextRecord[] | undefined = hasContext
      ? rewriteItemListSlop(
          options!.context!,
          (rec) => rec.item as unknown as Record<string, unknown>,
          (rec, nextItem) => ({ ...rec, item: nextItem as unknown as ContextRecord['item'] }),
          brain,
        )
      : undefined;

    const nextInput = hasInput
      ? rewriteItemListSlop(
          request.input as unknown[],
          (it) => (it && typeof it === 'object' ? it as Record<string, unknown> : null),
          (_it, nextItem) => nextItem,
          brain,
        )
      : undefined;

    return {
      request: nextInput ? { ...request, input: nextInput as typeof request.input } : request,
      options: nextContext ? { ...options, context: nextContext } : options,
    };
  };

  return {
    bind: base.bind ? () => wrapResponseClientForSlop(base.bind!(), getBrain) : undefined,
    respond: async (request, options) => {
      const { request: nextReq, options: nextOpts } = apply(request, options);
      return base.respond(nextReq, nextOpts);
    },
  };
}
