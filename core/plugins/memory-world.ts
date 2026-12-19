/**
 * Atomic Pluggable World Plugin: `world:memory` (长期记忆)
 *
 * Strictly independent from `world:expression`, `world:environment`, and `world:proactive`:
 * - Owns `MemoryEngine` (`<deployDir>/memory-engine/`), `recall_memory` & `manage_memory` tools,
 *   Memory Workshop RPC, and atomic workspace Git snapshot rollback.
 * - Uses native `ctx.turnOrigin === 'user'` from `PersonaLifecycleHook` for `engaged` tracking
 *   (zero cross-World batch polling).
 * - Optionally pulls daily desensitized desktop habit digests via Layer-0 `HabitDigestSource`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BlobInput, EventEnvelope, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import { pick } from 'cortico/core/language.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import type { AuxiliaryModelClient, HabitDigestSource, ModelSlotId } from 'companion-runtime';
import type { PluginModelSlotsBridge } from './model-slots-bridge.ts';
import { MemoryEngine, type PinnedCategory, type PinnedLifetimeDays, type WorkshopAction } from 'companion-memory';
import type { PersonaTurnOrigin } from '../persona.ts';

export const MEMORY_WORLD_ID = 'memory';

const ENV_PROMPT_PATH = fileURLToPath(new URL('./memory-env.md', import.meta.url));
const HABIT_INITIAL_DELAY_MS = 15_000;
const HABIT_CHECK_INTERVAL_MS = 10 * 60_000;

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

export interface MemoryWorldAssembly {
  deployDir: string;
  getWorkspaceDir: () => string | null;
  client: AuxiliaryModelClient;
  /** Optional Layer-0 pull source for daily desensitized desktop habit digests. */
  getHabitDigest?: HabitDigestSource;
  onSnapshotWritten?: (message: string) => void | Promise<void>;
  listGitSnapshots?: () => Promise<GitSnapshotHistoryView> | GitSnapshotHistoryView;
  rollbackGitSnapshot?: (rev: string) => Promise<{ ok: boolean; hash?: string; error?: string }>;
  reloadPrefix: () => Promise<void>;
  modelSlots?: PluginModelSlotsBridge;
  language?: () => Language;
  onActiveChange?: (world: MemoryWorld | null) => void;
}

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

export class MemoryWorld implements World {
  readonly id = MEMORY_WORLD_ID;
  readonly memory: MemoryEngine;

  private running = false;
  private habitInitTimer: ReturnType<typeof setTimeout> | null = null;
  private habitTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly a: MemoryWorldAssembly) {
    this.memory = new MemoryEngine({
      engineDir: join(a.deployDir, 'memory-engine'),
      workspaceDir: a.getWorkspaceDir,
      client: a.client,
      autoStart: false,
      readConstitution: () => this.readConstitution(),
      onProjectionChanged: a.onSnapshotWritten,
      onPrefixUpdated: () => {
        void this.a.reloadPrefix().catch((err) => {
          console.warn('[memory] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
        });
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

  private triggerReloadAsync(): void {
    void this.a.reloadPrefix().catch((err) => {
      console.warn('[memory] reloadPrefix failed:', err instanceof Error ? err.message : String(err));
    });
  }

  /** Strictly read-only so WebUI prompt preview never mutates `lastRenderedIds`. */
  envPromptVars(): Record<string, string> | null {
    const memoryPart = this.memory.renderPrefixReadOnly();
    return memoryPart ? { 'memory.entries': memoryPart } : null;
  }

  /** Called exclusively when Core actually updates the live session's system message. */
  syncRenderedPrefix(visible = true): void {
    this.memory.commitRenderedPrefix(Date.now(), visible);
  }

  /** Pulls a pending daily habit digest from the optional Layer-0 source when memory is enabled. */
  maybePullHabitDigest(nowMs = Date.now()): boolean {
    if (!this.running || !this.a.getHabitDigest) return false;
    if (!this.memory.store.getConfig().enabled) return false;
    if (this.memory.store.isFileLoadBlocked('journal.ndjson')) return false;
    const digest = this.a.getHabitDigest(nowMs);
    if (!digest) return false;
    const source = `desktop-context.habit:${digest.dateKey}`;
    if (this.memory.store.getJournal().some((r) => r.source === source)) {
      digest.markConsumed();
      return false;
    }
    const ingested = this.memory.ingestHabitDigest(digest.summary, digest.dateKey);
    if (!ingested) return false;
    digest.markConsumed();
    return true;
  }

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
        this.memory.recordUserTurn(u.text, u.source, new Date().toISOString(), { autoSchedule: false });
      }
      const latest = userUtterances[userUtterances.length - 1]!.text;
      const hint = await this.memory.buildPassiveTurnHint(latest, Date.now(), 350).catch(() => null);
      if (hint) {
        injectInternal(hint, 'memory_hint');
      }
    }
  }

  onAssistantSpeechDelivered(script: string, toolName: string, turnOrigin: PersonaTurnOrigin): void {
    if (!this.running) return;
    const clean = stripPetMarkup(script);
    if (!clean) return;
    this.memory.recordAssistantTurn(clean, toolName, turnOrigin === 'user');
  }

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
    const ui = pick(language, MEMORY_UI_LABELS);
    return {
      label: ui.label,
      promptDocs: [
        {
          key: 'memory.envPrompt',
          title: ui.envTitle,
          description: ui.envDesc,
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          vars: [
            {
              name: 'memory.entries',
              description: ui.varDesc,
              multiline: true,
            },
          ],
        },
      ],
      panels: [
        { id: 'memory', title: ui.panel, getMethods: ['snapshot', 'gitHistory', 'modelSlots'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'memory') throw new Error(`no panel ${panel}`);
        if (method === 'snapshot') return { ...this.memory.getWorkshopSnapshot(), worldRunning: this.running };
        if (method === 'action') {
          const res = await this.memory.applyWorkshopAction(args[0] as WorkshopAction);
          return { ...res, worldRunning: this.running };
        }
        if (method === 'gitHistory') return (await this.a.listGitSnapshots?.()) ?? { available: false, commits: [], tags: [] };
        if (method === 'gitRollback') {
          const rev = typeof args[0] === 'string' ? args[0].trim() : '';
          if (!rev) throw new Error('请指定要回滚的版本号');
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
          if (gitChanged) this.triggerReloadAsync();
          return res;
        }
        if (method === 'modelSlots') return this.a.modelSlots?.get() ?? null;
        if (method === 'bindModelSlot') {
          if (!this.a.modelSlots) throw new Error('模型槽位未就绪');
          const arg = (args[0] ?? {}) as { slot?: string; profileId?: string | null };
          return this.a.modelSlots.bind(String(arg.slot ?? '') as ModelSlotId, typeof arg.profileId === 'string' ? arg.profileId : null);
        }
        throw new Error(`no method ${method}`);
      },
    };
  }

  async start(_host: WorldHost): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.memory.start();
    this.a.onActiveChange?.(this);

    if (this.a.getHabitDigest) {
      this.habitInitTimer = setTimeout(() => {
        this.habitInitTimer = null;
        this.maybePullHabitDigest();
      }, HABIT_INITIAL_DELAY_MS);
      this.habitInitTimer.unref?.();

      this.habitTimer = setInterval(() => {
        this.maybePullHabitDigest();
      }, HABIT_CHECK_INTERVAL_MS);
      this.habitTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.habitInitTimer) {
      clearTimeout(this.habitInitTimer);
      this.habitInitTimer = null;
    }
    if (this.habitTimer) {
      clearInterval(this.habitTimer);
      this.habitTimer = null;
    }
    this.a.onActiveChange?.(null);
    await this.memory.stop();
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

const MEMORY_UI_LABELS = {
  zh: {
    label: '长期记忆',
    envTitle: '长期记忆',
    envDesc: '动态注入四层科学记忆（常驻承诺、长期印象、反思），支持按关键词或时间检索。',
    varDesc: '当前待注入的长期记忆段落；无条目时为空。',
    panel: '记忆工坊',
  },
  en: {
    label: 'Long-Term Memory',
    envTitle: 'Long-Term Memory',
    envDesc: 'Injects structured long-term memory (pinned commitments, impressions, reflections).',
    varDesc: 'Long-term memory block injected into the system prefix; empty when none.',
    panel: 'Memory Workshop',
  },
  'zh-Hant': {
    label: '長期記憶',
    envTitle: '長期記憶',
    envDesc: '動態注入四層記憶（常駐承諾、長期印象、反思），支援關鍵詞或時間檢索。',
    varDesc: '目前待注入的長期記憶段落；無條目時為空。',
    panel: '記憶工坊',
  },
  ja: { label: '長期記憶', envTitle: 'Long-Term Memory', envDesc: 'Structured long-term memory.', varDesc: 'Memory block.', panel: '記憶工房' },
  ko: { label: '장기 기억', envTitle: 'Long-Term Memory', envDesc: 'Structured long-term memory.', varDesc: 'Memory block.', panel: '기억 공방' },
  fr: { label: 'Mémoire', envTitle: 'Long-Term Memory', envDesc: 'Structured long-term memory.', varDesc: 'Memory block.', panel: 'Atelier mémoire' },
  de: { label: 'Gedächtnis', envTitle: 'Long-Term Memory', envDesc: 'Structured long-term memory.', varDesc: 'Memory block.', panel: 'Gedächtnis-Werkstatt' },
  'es-419': { label: 'Memoria', envTitle: 'Long-Term Memory', envDesc: 'Structured long-term memory.', varDesc: 'Memory block.', panel: 'Taller de memoria' },
  'pt-BR': { label: 'Memória', envTitle: 'Long-Term Memory', envDesc: 'Structured long-term memory.', varDesc: 'Memory block.', panel: 'Oficina de memória' },
  it: { label: 'Memoria', envTitle: 'Long-Term Memory', envDesc: 'Structured long-term memory.', varDesc: 'Memory block.', panel: 'Laboratorio memoria' },
  ru: { label: 'Память', envTitle: 'Long-Term Memory', envDesc: 'Structured long-term memory.', varDesc: 'Memory block.', panel: 'Мастерская памяти' },
};

export function memoryWorldDefinition(assembly: MemoryWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: MEMORY_WORLD_ID,
    get label() { return pick(assembly.language?.() ?? 'zh', MEMORY_UI_LABELS).label; },
    defaults: () => ({ enabled: false }),
    create: () => {
      assembly.onActiveChange?.(null);
      return new MemoryWorld(assembly);
    },
    describe: DESCRIBE,
  };
}
