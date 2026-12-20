/**
 * Atomic Pluggable World Plugin: `world:expression` (表达守则)
 *
 * Strictly independent from `world:memory`, `world:environment`, and `world:proactive`:
 * - Owns `ExpressionGuard` (`<deployDir>/expression-guard/`), including its bounded persisted
 *   `recent_turns.json` fed by `PersonaLifecycleHook.onAfterSpeak`.
 * - Enforces user directives uniformly via `PersonaLifecycleHook.validateSpeech` whenever
 *   `ctx.turnOrigin === 'autonomous'` (covering `world:proactive`, `world:environment` watches,
 *   alarms, and any future autonomous wake source).
 * - Owns `wrapResponseClientForSlop()` for synchronous, prompt-only assistant cliché rewriting.
 * - Schedules daily habitual phrase mining and weekly code-verified behavior reviews.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ResponseClient } from 'cortico/core/generation.ts';
import type { Language } from 'cortico/core/language.ts';
import { pick } from 'cortico/core/language.ts';
import type { EventEnvelope, RunPhase, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import type { WorldDefinition, WorldDescribe, WorldSection } from 'cortico/world.ts';
import { BackgroundQueue, extractJson, type AuxiliaryModelClient, type ChatCompletionOptions, type PrimaryLlmInvoker } from 'companion-runtime';
import { ExpressionGuard, type ExpressionConfig } from 'companion-expression';

export interface ExpressionSpeechContext {
  turnOrigin: 'user' | 'autonomous';
}

type ExpressionJsonClient = Pick<AuxiliaryModelClient, 'chatJson'>;

function createPrimaryJsonClient(invoker: PrimaryLlmInvoker): ExpressionJsonClient {
  return {
    async chatJson<T = Record<string, unknown>>(opts: ChatCompletionOptions): Promise<T | null> {
      try {
        const res = await invoker({
          slot: opts.slot ?? 'expression.analysis',
          messages: opts.messages,
          maxCompletionTokens: opts.maxCompletionTokens,
          timeoutMs: opts.timeoutMs,
          thinking: opts.thinking ?? false,
          jsonMode: opts.jsonMode ?? true,
          signal: opts.signal,
        });
        if (!res?.text) return null;
        return extractJson<T>(res.text);
      } catch {
        return null;
      }
    },
  };
}

export const EXPRESSION_WORLD_ID = 'expression';

const ENV_PROMPT_PATH = fileURLToPath(new URL('./expression-env.md', import.meta.url));
const REVIEW_TICK_MS = 60_000;
const DAILY_HABITUAL_INTERVAL_MS = 24 * 3600_000;
const WEEKLY_REVIEW_INTERVAL_MS = 7 * 24 * 3600_000;
const REVIEW_RETRY_BACKOFF_MS = 6 * 3600_000;

function stripPetMarkup(raw: string): string {
  return raw.replace(/【[^】]*】|<[^>]*>|＜[^＞]*＞/g, ' ').replace(/\s+/g, ' ').trim();
}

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

export interface ExpressionWorldAssembly {
  deployDir: string;
  getWorkspaceDir: () => string | null;
  client?: AuxiliaryModelClient | null;
  primaryInvoker?: PrimaryLlmInvoker;
  reloadPrefix: () => Promise<void>;
  getSystemIdleMs?: () => number | null;
  language?: () => Language;
  onActiveChange?: (world: ExpressionWorld | null) => void;
}

export class ExpressionWorld implements World {
  readonly id = EXPRESSION_WORLD_ID;
  readonly expression: ExpressionGuard;

  private running = false;
  private loopIdle = true;
  private reviewTimer: ReturnType<typeof setInterval> | null = null;
  private readonly auxQueue = new BackgroundQueue();
  private lastHabitualAt: number;
  private lastBehaviorAt: number;
  private nextHabitualCheckAt = 0;
  private nextBehaviorCheckAt = 0;
  private directiveSeq = 0;

  private readonly runningClient: ExpressionJsonClient | null;

  constructor(private readonly a: ExpressionWorldAssembly) {
    this.runningClient = a.client ?? (a.primaryInvoker ? createPrimaryJsonClient(a.primaryInvoker) : null);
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

  private triggerReloadAsync(): void {
    void this.a.reloadPrefix().catch((err) => {
      console.warn('[expression] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
    });
  }

  envPromptVars(): Record<string, string> | null {
    const parts = this.expression.renderPrefixParts();
    if (!parts.directives && !parts.habitual && !parts.behavior) return null;
    return {
      'expression.directives': parts.directives ? `\n\n${parts.directives}` : '',
      'expression.habitual': parts.habitual ? `\n\n${parts.habitual}` : '',
      'expression.behavior': parts.behavior ? `\n\n${parts.behavior}` : '',
    };
  }

  onRunPhase(phase: RunPhase): void {
    this.loopIdle = phase.state === 'idle';
  }

  tools(): ToolDef[] {
    return [];
  }

  /** Native `Persona.onDelivery` hook: inspects user messages for explicit prohibitions/boundaries. */
  handleDelivery(events: readonly EventEnvelope[]): void {
    if (!this.running || events.length === 0) return;
    for (const ev of events) {
      if (ev.type === 'desktop-pet.message' || ev.type === 'desktop-pet.speech' || ev.type === 'desktop-pet.answer') {
        if (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed === true) continue;
        const metaText = ev.meta && typeof ev.meta.text === 'string' ? ev.meta.text.trim() : '';
        const clean = metaText || extractUserEventText(ev.text);
        if (clean) this.observeUserMessage(clean);
      }
    }
  }

  /** Extracts explicit user boundary directives asynchronously in the background queue. */
  observeUserMessage(text: string): void {
    if (!this.running) return;
    const seq = ++this.directiveSeq;
    this.auxQueue.enqueue(`directive:${seq}`, async (signal) => {
      const added = await this.expression.observeUserMessage(text, this.runningClient as AuxiliaryModelClient | null, signal);
      if (added) this.triggerReloadAsync();
    });
  }

  /** Hard zero-LLM directive gate enforced uniformly on ALL autonomous (non-user-initiated) speech. */
  validateSpeech(text: string, ctx: ExpressionSpeechContext): string | null {
    if (!this.running) return null;
    if (ctx.turnOrigin !== 'autonomous') return null;
    const clean = stripPetMarkup(text);
    if (!clean) return null;
    const check = this.expression.checkProactiveDirectives(clean, Date.now());
    if (check.blocked) {
      return '本次自主发言命中了用户设定的表达禁令，已拦截。请换个完全不同的话题，或直接调用 end_turn 保持安静。';
    }
    return null;
  }

  /** Records delivered assistant speech locally so habitual & behavior reviews stay independent of `world:memory`. */
  onAssistantSpeechDelivered(script: string): void {
    if (!this.running) return;
    const clean = stripPetMarkup(script);
    if (!clean) return;
    this.expression.recordAssistantTurn(clean);
  }

  async runDailyHabitualNow(signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    this.nextHabitualCheckAt = now + REVIEW_RETRY_BACKOFF_MS;
    const turns = this.expression.getRecentAssistantTurns();
    if (turns.length < 3 || !this.expression.getConfig().habitualRadarEnabled) return;
    const changed = await this.expression.runHabitualMining(turns, this.readConstitution(), this.runningClient as AuxiliaryModelClient | null, signal);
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
    const turns = this.expression.getRecentAssistantTurns();
    if (turns.length < 3 || !this.expression.getConfig().behaviorNotesEnabled) return;
    const changed = await this.expression.runBehaviorReview(turns, this.readConstitution(), this.runningClient as AuxiliaryModelClient | null, signal);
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
    const turns = this.expression.getRecentAssistantTurns();
    const changed = await this.expression.runPeriodicReview(turns, this.readConstitution(), this.runningClient as AuxiliaryModelClient | null, signal);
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

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const ui = pick(language, EXPRESSION_UI_LABELS);
    const isZh = language === 'zh' || language === 'zh-Hant';
    return {
      label: ui.label,
      promptDocs: [
        {
          key: 'expression.envPrompt',
          title: ui.envTitle,
          description: ui.envDesc,
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          vars: [
            {
              name: 'expression.directives',
              description: isZh ? '用户明确提出的硬禁令条目。' : 'Explicit user boundary directives.',
              multiline: true,
            },
            {
              name: 'expression.habitual',
              description: isZh ? '近期高频口头禅规避列表。' : 'Recent habitual phrases to avoid.',
              multiline: true,
            },
            {
              name: 'expression.behavior',
              description: isZh ? '每周行为自省软建议。' : 'Weekly behavior review notes.',
              multiline: true,
            },
          ],
        },
      ],
      panels: [
        { id: 'expression', title: ui.panel, getMethods: ['snapshot', 'modelSlots'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'expression') throw new Error(`no panel ${panel}`);
        const exprSnap = () => ({ ...this.expression.getSnapshot(), worldRunning: this.running });
        if (method === 'snapshot') return exprSnap();
        if (method === 'setConfig') {
          await this.expression.saveConfigPatch((args[0] ?? {}) as Partial<ExpressionConfig>);
          this.triggerReloadAsync();
          return exprSnap();
        }
        if (method === 'addDirective') {
          const arg = (args[0] ?? {}) as { rule?: string; keywords?: string[] };
          await this.expression.directives.saveAddManual(String(arg.rule ?? ''), Array.isArray(arg.keywords) ? arg.keywords.map(String) : []);
          this.triggerReloadAsync();
          return exprSnap();
        }
        if (method === 'removeDirective') {
          await this.expression.directives.saveRemove(String(args[0] ?? ''));
          this.triggerReloadAsync();
          return exprSnap();
        }
        if (method === 'setHabitualOverride') {
          const arg = (args[0] ?? {}) as { phrase?: string; action?: 'allow' | 'ban' | 'clear' };
          const act = arg.action === 'allow' || arg.action === 'ban' || arg.action === 'clear' ? arg.action : 'clear';
          await this.expression.habitual.saveOverride(String(arg.phrase ?? ''), act);
          this.triggerReloadAsync();
          return exprSnap();
        }
        if (method === 'removeBehaviorNote') {
          await this.expression.behavior.saveRemove(String(args[0] ?? ''));
          this.triggerReloadAsync();
          return exprSnap();
        }
        if (method === 'toggleSlopRule') {
          const arg = (args[0] ?? {}) as { id?: string; enabled?: boolean };
          if (typeof arg.id === 'string' && arg.id.trim()) {
            await this.expression.saveToggleSlopRule(arg.id.trim(), Boolean(arg.enabled));
          }
          return exprSnap();
        }
        if (method === 'addSlopRule') {
          const arg = (args[0] ?? {}) as { name?: string; pattern?: string; flags?: string; replacements?: string[] };
          await this.expression.saveAddCustomSlopRule({
            name: String(arg.name ?? ''),
            pattern: String(arg.pattern ?? ''),
            flags: typeof arg.flags === 'string' ? arg.flags : undefined,
            replacements: Array.isArray(arg.replacements) ? arg.replacements.map(String) : [],
          });
          return exprSnap();
        }
        if (method === 'removeSlopRule') {
          await this.expression.saveRemoveCustomSlopRule(String(args[0] ?? ''));
          return exprSnap();
        }
        if (method === 'runReviewNow') {
          await this.runExpressionReviewNow();
          await this.expression.flushStrict();
          return exprSnap();
        }
        throw new Error(`no method ${method}`);
      },
    };
  }

  async start(_host: WorldHost): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.auxQueue.resume();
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
    await Promise.all([this.auxQueue.stop(), this.expression.flush()]);
  }
}

const DESCRIBE: WorldDescribe = {
  tools: [],
  events: [],
};

const EXPRESSION_UI_LABELS = {
  zh: {
    label: '表达守则',
    envTitle: '表达守则',
    envDesc: '注入用户禁令、高频口头禅规避与行为自省提醒，并在自主唤醒开口时统一执行禁令校验。',
    panel: '表达与防崩',
  },
  en: {
    label: 'Expression Guard',
    envTitle: 'Expression Guidelines',
    envDesc: 'Injects user directives, habitual phrase avoidance, and behavior notes, and gates autonomous speech.',
    panel: 'Expression Guard',
  },
  'zh-Hant': {
    label: '表達守則',
    envTitle: '表達守則',
    envDesc: '注入使用者禁令、高頻口頭禪規避與行為自省提醒，並在自主喚醒開口時統一執行禁令校驗。',
    panel: '表達與防崩',
  },
  ja: { label: '表現ガード', envTitle: 'Expression Guidelines', envDesc: 'Expression guard rules.', panel: '表現ガード' },
  ko: { label: '표현 가드', envTitle: 'Expression Guidelines', envDesc: 'Expression guard rules.', panel: '표현 가드' },
  fr: { label: 'Garde d’expression', envTitle: 'Expression Guidelines', envDesc: 'Expression guard rules.', panel: 'Garde d’expression' },
  de: { label: 'Ausdrucksschutz', envTitle: 'Expression Guidelines', envDesc: 'Expression guard rules.', panel: 'Ausdrucksschutz' },
  'es-419': { label: 'Control de expresión', envTitle: 'Expression Guidelines', envDesc: 'Expression guard rules.', panel: 'Control de expresión' },
  'pt-BR': { label: 'Guarda de expressão', envTitle: 'Expression Guidelines', envDesc: 'Expression guard rules.', panel: 'Guarda de expressão' },
  it: { label: 'Controllo espressione', envTitle: 'Expression Guidelines', envDesc: 'Expression guard rules.', panel: 'Controllo espressione' },
  ru: { label: 'Контроль речи', envTitle: 'Expression Guidelines', envDesc: 'Expression guard rules.', panel: 'Контроль речи' },
};

export function expressionWorldDefinition(assembly: ExpressionWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: EXPRESSION_WORLD_ID,
    get label() { return pick(assembly.language?.() ?? 'zh', EXPRESSION_UI_LABELS).label; },
    defaults: () => ({ enabled: false }),
    create: () => {
      assembly.onActiveChange?.(null);
      return new ExpressionWorld(assembly);
    },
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

function rewriteItemListSlop<T, I extends SlopInspectItem>(
  list: readonly T[],
  getItem: (entry: T) => I | null,
  replaceItem: (entry: T, nextItem: I) => T,
  world: ExpressionWorld,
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

  const { texts, rewrites } = world.expression.rewriteAssistantHistory(targets.map((t) => t.text));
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
 */
export function wrapResponseClientForSlop(
  base: ResponseClient,
  getWorld: () => ExpressionWorld | null,
  isVisible?: () => boolean,
): ResponseClient {
  const apply = (
    request: Parameters<ResponseClient['respond']>[0],
    options: Parameters<ResponseClient['respond']>[1],
  ) => {
    const world = getWorld();
    if (!world || !world.isRunning || (isVisible && !isVisible())) return { request, options };
    const hasContext = Array.isArray(options?.context);
    const hasInput = Array.isArray(request.input);
    if (!hasContext && !hasInput) return { request, options };

    if (
      hasContext && hasInput
      && options!.context!.length === (request.input as unknown[]).length
      && options!.context!.every((rec, idx) => (rec.item as unknown) === (request.input as unknown[])[idx])
    ) {
      const res = rewriteItemListSlop<ContextRecord, ContextRecord['item']>(
        options!.context!,
        (rec) => rec.item,
        (rec, nextItem) => ({ ...rec, item: nextItem }),
        world,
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
          world,
        )
      : undefined;

    const nextInput = hasInput
      ? rewriteItemListSlop<unknown, SlopInspectItem>(
          request.input as unknown[],
          (it) => (it && typeof it === 'object' ? (it as SlopInspectItem) : null),
          (_it, nextItem) => nextItem,
          world,
        )
      : undefined;

    return {
      request: nextInput?.changed ? { ...request, input: nextInput.items as typeof request.input } : request,
      options: nextContext?.changed ? { ...options, context: nextContext.items } : options,
    };
  };

  return {
    bind: base.bind ? () => wrapResponseClientForSlop(base.bind!(), getWorld, isVisible) : undefined,
    respond: async (request, options) => {
      const { request: nextReq, options: nextOpts } = apply(request, options);
      return base.respond(nextReq, nextOpts);
    },
  };
}
