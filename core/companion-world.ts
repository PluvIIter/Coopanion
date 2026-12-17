/**
 * `companion-brain` World & LLM Middleware:
 * Cleanly integrates Layer 1 (`companion-memory`), Layer 2 (`companion-expression`),
 * and Layer 3 (`companion-proactive`) into Cortico without tangling Core internals.
 *
 * Cortico protocol contracts honored:
 * - Declares `promptDocs` with `role: 'envPrompt'` so `renderWorldEnvPrompt()` injects
 *   Pinned Facts, Persona, Reflections, Directives, Habitual Avoid List, and Behavior Notes
 *   into the real system prefix.
 * - Rewrites BOTH `request.input` AND `options.context` (which Cortico's native & responses
 *   transports prioritize) non-destructively (promptOnly).
 * - Scans BOTH `external_event_frame` (`function_call_output`) and `role: 'user'` items for
 *   the latest user utterance, and appends passive memory hints as a protocol-safe `role: 'user'`
 *   message (compatible with DeepSeek/Qwen/Anthropic/Gemini/Responses without invalidating KV cache).
 * - Deduplicates `bus.push` by `event.cursor` and respects `World` start/stop lifecycle.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Core } from 'cortico/core/core.ts';
import type { CoreConfig, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import { message, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import { BackgroundQueue, type AuxiliaryModelClient } from 'companion-runtime';
import { ExpressionGuard, type ExpressionConfig } from 'companion-expression';
import { MemoryEngine, type WorkshopAction } from 'companion-memory';
import { ProactiveEngine, type ProactiveConfig } from 'companion-proactive';

export const COMPANION_BRAIN_ID = 'companion-brain';

const ENV_PROMPT_PATH = fileURLToPath(new URL('./companion-brain-env.md', import.meta.url));
const PROACTIVE_TICK_MS = 60_000;
const REVIEW_INTERVAL_MS = 24 * 3600_000;
const MAX_SEEN_CURSORS = 512;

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

export interface CompanionBrainAssembly {
  deployDir: string;
  /** Lazy resolver returning `loaded.memoryDir` so snapshot/constitution/Git always target the exact same directory. */
  getWorkspaceDir: () => string | null;
  client: AuxiliaryModelClient;
  /** Returns true when desktop-pet is connected and event bus is not paused (safe to deliver proactive outreach). */
  canDeliverProactive?: () => boolean;
  /** Optional Git auto-commit callback for `MEMORY_SNAPSHOT.md`. */
  onSnapshotWritten?: (message: string) => void | Promise<void>;
  /** Reloads Cortico's system prefix after durable memory/expression updates. */
  reloadPrefix: () => Promise<void>;
  /** Optional desktop activity summary (called ONLY when proactive privacyMode is false). */
  readActivitySummary?: () => string | null;
  onActiveChange?: (world: CompanionBrainWorld | null) => void;
}

export class CompanionBrainWorld implements World {
  readonly id = COMPANION_BRAIN_ID;
  readonly memory: MemoryEngine;
  readonly expression: ExpressionGuard;
  readonly proactive: ProactiveEngine;

  private host: WorldHost | null = null;
  private running = false;
  private proactiveTimer: ReturnType<typeof setInterval> | null = null;
  private readonly auxQueue = new BackgroundQueue();
  private lastReviewAt: number;
  private lastTurnWasProactiveOnly = false;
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
      deliver: (payload) => {
        if (!this.host || !this.running) return false;
        if (this.a.canDeliverProactive && !this.a.canDeliverProactive()) return false;
        this.lastTurnWasProactiveOnly = true;
        this.host.pushDeferred({
          type: 'companion-brain.proactive',
          origin: 'internal',
          render: () => `[主动陪伴提示] 请直接经 pet_say 说出以下已通过禁令与防复读审核的台词（可保留你的自然语气与表情动作，但不要偏离主题或引入额外敏感话题）：「${payload.text}」。若此刻不适合打扰，可直接调用 end_turn。`,
        }, { trigger: 'flush' });
        return true;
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

  envPromptVars(): Record<string, string> {
    const parts = [
      this.memory.renderPrefix().text,
      this.expression.renderPrefixBlock(),
    ].filter(Boolean);
    return {
      'brain.section': parts.length > 0 ? `## 情感记忆与表达守则\n\n${parts.join('\n\n')}` : '',
    };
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
        { id: 'memory', title: '记忆工坊', getMethods: ['snapshot'] },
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

  /** Called when a real user utterance arrives on the bus. */
  onUserMessage(text: string, source: string): void {
    if (!this.running) return;
    this.lastTurnWasProactiveOnly = false;
    this.proactive.noteUserEngagement();
    this.memory.recordUserTurn(text, source);
    const seq = ++this.directiveSeq;
    this.auxQueue.enqueue(`directive:${seq}`, async (signal) => {
      const added = await this.expression.observeUserMessage(text, this.a.client, signal);
      if (added) this.triggerReloadAsync();
    });
  }

  /** Called when the assistant speaks via `pet_say`. */
  onAssistantSpeech(text: string): void {
    if (!this.running) return;
    const engaged = !this.lastTurnWasProactiveOnly;
    this.memory.recordAssistantTurn(text, 'pet_say', engaged);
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
      if (Date.now() - this.lastReviewAt >= REVIEW_INTERVAL_MS) {
        this.auxQueue.enqueue('daily-expression-review', async (signal) => {
          await this.runExpressionReviewNow(signal);
        });
      }
    }, PROACTIVE_TICK_MS);
    this.proactiveTimer.unref();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.a.onActiveChange?.(null);
    if (this.proactiveTimer) clearInterval(this.proactiveTimer);
    this.proactiveTimer = null;
    this.host = null;
    await Promise.all([this.memory.stop(), this.auxQueue.stop()]);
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

/** Extracts clean text from a desktop-pet user event line (`[HH:MM] [typed] 伙伴:实际内容`). */
function extractUserEventText(raw: string): string {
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

function readItemText(item: Record<string, unknown>): string {
  if (item.type === 'function_call_output') {
    const out = item.output;
    if (typeof out === 'string') return out;
    if (Array.isArray(out)) {
      return out.map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text?: unknown }).text ?? '') : '')).join('\n');
    }
    return '';
  }
  if (item.type === 'message') {
    const content = item.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text?: unknown }).text ?? '') : '')).join('\n');
    }
  }
  return '';
}

interface SlopTarget {
  index: number;
  kind: 'message' | 'pet_say';
  text: string;
  parsedArgs?: Record<string, unknown>;
}

/** Collects assistant text & `pet_say` tool call targets from an item list and rewrites repeated clichés. */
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
      const text = readItemText(item);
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

/** Finds the latest real user utterance across Cortico's `external_event_frame` (`function_call_output`) or `role: 'user'` items. */
function findLatestUserUtterance<T>(list: readonly T[], getItem: (entry: T) => Record<string, unknown> | null): string {
  for (let i = list.length - 1; i >= 0; i--) {
    const item = getItem(list[i]!);
    if (!item) continue;
    if (item.type === 'function_call_output' || (item.type === 'message' && item.role === 'user')) {
      const raw = readItemText(item);
      const extracted = extractUserEventText(raw);
      if (extracted) return extracted;
    }
  }
  return '';
}

/**
 * Installs decoupled middleware on Cortico Core:
 * 1. Observes `bus.push` (deduplicated by `event.cursor`) for user messages & `toolLog.write` for `pet_say`.
 * 2. Wraps `llm.respond` rewriting BOTH `request.input` AND `options.context` non-destructively (promptOnly)
 *    with SlopFilter + protocol-safe `role: 'user'` Passive Turn Context hint.
 */
export function installCompanionMiddleware(
  core: Core<CoreConfig>,
  getBrain: () => CompanionBrainWorld | null,
): void {
  const seenCursors = new Set<number>();

  // 1. Observe user input events on WakeBus (deduplicated by cursor)
  const origPush = core.bus.push.bind(core.bus);
  core.bus.push = (item, opts) => {
    const brain = getBrain();
    if (brain && brain.isRunning && item.event) {
      const cursor = item.event.cursor;
      const isNew = typeof cursor !== 'number' || !seenCursors.has(cursor);
      if (isNew) {
        if (typeof cursor === 'number') {
          seenCursors.add(cursor);
          if (seenCursors.size > MAX_SEEN_CURSORS) {
            const first = seenCursors.values().next().value;
            if (first !== undefined) seenCursors.delete(first);
          }
        }
        const type = item.event.type;
        if (type === 'desktop-pet.message' || type === 'desktop-pet.speech' || type === 'desktop-pet.answer') {
          const metaText = item.event.meta && typeof item.event.meta.text === 'string' ? item.event.meta.text.trim() : '';
          const clean = metaText || extractUserEventText(item.event.text);
          if (clean) brain.onUserMessage(clean, type);
        } else if (type === 'desktop-pet.touch') {
          brain.proactive.noteUserEngagement();
        }
      }
    }
    origPush(item, opts);
  };

  // 2. Observe assistant speaking tool (`pet_say`)
  const origToolWrite = core.toolLog.write.bind(core.toolLog);
  core.toolLog.write = (input) => {
    const brain = getBrain();
    if (brain && brain.isRunning && input.tool === 'pet_say' && input.args && typeof input.args === 'object') {
      const script = (input.args as { script?: unknown }).script;
      if (typeof script === 'string' && script.trim()) {
        brain.onAssistantSpeech(script);
      }
    }
    return origToolWrite(input);
  };

  // 3. Non-destructive prompt-only SlopFilter + Passive Turn Context on BOTH `options.context` AND `request.input`
  const origRespond = core.llm.respond.bind(core.llm);
  core.llm.respond = async (request, options) => {
    const brain = getBrain();
    if (!brain || !brain.isRunning) {
      return origRespond(request, options);
    }

    const hasContext = Array.isArray(options?.context);
    const hasInput = Array.isArray(request.input);
    if (!hasContext && !hasInput) {
      return origRespond(request, options);
    }

    let nextContext: ContextRecord[] | undefined = hasContext
      ? rewriteItemListSlop(
          options!.context!,
          (rec) => rec.item as unknown as Record<string, unknown>,
          (rec, nextItem) => ({ ...rec, item: nextItem as unknown as ContextRecord['item'] }),
          brain,
        )
      : undefined;

    let nextInput = hasInput
      ? rewriteItemListSlop(
          request.input as unknown[],
          (it) => (it && typeof it === 'object' ? it as Record<string, unknown> : null),
          (_it, nextItem) => nextItem,
          brain,
        )
      : undefined;

    // Extract latest real user utterance from Cortico's `external_event_frame` or `user` message
    const latestUserText = nextContext
      ? findLatestUserUtterance(nextContext, (rec) => rec.item as unknown as Record<string, unknown>)
      : nextInput
        ? findLatestUserUtterance(nextInput, (it) => (it && typeof it === 'object' ? it as Record<string, unknown> : null))
        : '';

    if (latestUserText) {
      const hint = await brain.memory.buildPassiveTurnHint(latestUserText).catch(() => null);
      if (hint) {
        const hintRecord = message('user', hint, { ephemeral: true });
        if (nextContext) nextContext.push(hintRecord);
        if (nextInput) nextInput.push(hintRecord.item);
      }
    }

    const nextReq = nextInput ? { ...request, input: nextInput as typeof request.input } : request;
    const nextOpts = nextContext ? { ...options, context: nextContext } : options;
    return origRespond(nextReq, nextOpts);
  };
}
