/**
 * Unified `ExpressionGuard` facade combining:
 * 1. Prompt-only deterministic SlopFilter (64 built-in N.E.K.O ZH+EN rules + user custom rules + per-rule toggle)
 * 2. Local N-gram Habitual Phrase Radar (ZH + EN + Mixed) + user allow/ban overrides
 * 3. User Directives (prefix injection + hard proactive gate)
 * 4. Weekly Behavior Notes (code-verified persona drift protection without touching CONSTITUTION.md)
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SerializedJsonStore, type AuxiliaryModelClient } from 'companion-runtime';
import { UserDirectivesStore, type UserDirective } from './directives.ts';
import { HabitualPhraseStore, type HabitualOverride, type HabitualPhraseRecord, type HabitualTurn } from './habitual.ts';
import { BehaviorNotesStore, type BehaviorNote } from './introspection.ts';
import {
  BUILTIN_SLOP_RULES,
  normalizeSlopFlags,
  SlopFilter,
  validateCustomSlopRule,
  type SlopRule,
  type SlopRuleStatus,
} from './slop-filter.ts';

export interface ExpressionConfig {
  slopFilterEnabled: boolean;
  habitualRadarEnabled: boolean;
  behaviorNotesEnabled: boolean;
  directivesEnabled: boolean;
  disabledSlopRuleIds: string[];
  customSlopRules: SlopRule[];
}

export function defaultExpressionConfig(): ExpressionConfig {
  return {
    /** Opt-in fallback for cliché-prone models; frontier models stay untouched by default. */
    slopFilterEnabled: false,
    habitualRadarEnabled: true,
    behaviorNotesEnabled: true,
    directivesEnabled: true,
    disabledSlopRuleIds: [],
    customSlopRules: [],
  };
}

export interface ExpressionSnapshot {
  config: ExpressionConfig;
  avoidPhrases: string[];
  habitualRecords: HabitualPhraseRecord[];
  habitualOverrides: HabitualOverride[];
  directives: UserDirective[];
  behaviorNotes: BehaviorNote[];
  lastBehaviorReviewAt: string | null;
  slopStats: {
    builtinTotal: number;
    customTotal: number;
    activeTotal: number;
  };
  slopRules: SlopRuleStatus[];
}

const MAX_RECENT_TURNS = 120;

export class ExpressionGuard {
  private readonly cfgStore: SerializedJsonStore<ExpressionConfig>;
  private readonly turnsStore: SerializedJsonStore<HabitualTurn[]>;
  private get config(): ExpressionConfig {
    return this.cfgStore.get();
  }
  private set config(next: ExpressionConfig) {
    this.cfgStore.set(next);
  }
  private slopFilter: SlopFilter;
  readonly habitual: HabitualPhraseStore;
  readonly directives: UserDirectivesStore;
  readonly behavior: BehaviorNotesStore;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    const def = defaultExpressionConfig();
    this.cfgStore = new SerializedJsonStore<ExpressionConfig>({
      file: join(dir, 'expression_config.json'),
      label: 'companion-expression',
      createDefault: () => defaultExpressionConfig(),
      parse: (raw) => {
        const parsed = raw as Partial<ExpressionConfig>;
        return {
          ok: true,
          value: {
            slopFilterEnabled: typeof parsed.slopFilterEnabled === 'boolean' ? parsed.slopFilterEnabled : def.slopFilterEnabled,
            habitualRadarEnabled: typeof parsed.habitualRadarEnabled === 'boolean' ? parsed.habitualRadarEnabled : def.habitualRadarEnabled,
            behaviorNotesEnabled: typeof parsed.behaviorNotesEnabled === 'boolean' ? parsed.behaviorNotesEnabled : def.behaviorNotesEnabled,
            directivesEnabled: typeof parsed.directivesEnabled === 'boolean' ? parsed.directivesEnabled : def.directivesEnabled,
            disabledSlopRuleIds: Array.isArray(parsed.disabledSlopRuleIds) ? parsed.disabledSlopRuleIds.map(String) : [],
            customSlopRules: Array.isArray(parsed.customSlopRules) ? parsed.customSlopRules : [],
          },
        };
      },
      serialize: (cfg) => `${JSON.stringify(cfg, null, 2)}\n`,
    });
    this.turnsStore = new SerializedJsonStore<HabitualTurn[]>({
      file: join(dir, 'recent_turns.json'),
      label: 'companion-expression',
      allowNonObject: true,
      createDefault: () => [],
      parse: (raw) => {
        if (!Array.isArray(raw)) return { ok: false, error: 'expected array in recent_turns.json' };
        const turns = raw
          .filter((t): t is HabitualTurn => Boolean(t) && typeof t === 'object' && typeof (t as HabitualTurn).ts === 'string' && typeof (t as HabitualTurn).text === 'string')
          .slice(-MAX_RECENT_TURNS);
        return { ok: true, value: turns };
      },
      serialize: (items) => `${JSON.stringify(items, null, 2)}\n`,
    });
    this.slopFilter = new SlopFilter(this.config.customSlopRules, true, this.config.disabledSlopRuleIds);
    this.habitual = new HabitualPhraseStore(dir);
    this.directives = new UserDirectivesStore(dir);
    this.behavior = new BehaviorNotesStore(dir);
  }

  /** Appends a delivered assistant turn to the bounded local ring buffer used by habitual & behavior reviews. */
  recordAssistantTurn(text: string, ts = new Date().toISOString()): void {
    const clean = text.trim();
    if (!clean) return;
    const list = this.turnsStore.get();
    list.push({ ts, text: clean });
    if (list.length > MAX_RECENT_TURNS) {
      list.splice(0, list.length - MAX_RECENT_TURNS);
    }
    if (!this.turnsStore.isLoadBlocked()) {
      void this.turnsStore.enqueueSave().catch(() => {});
    }
  }

  /** Returns persisted recent assistant turns (at most 120) without depending on `world:memory`. */
  getRecentAssistantTurns(): HabitualTurn[] {
    return this.turnsStore.get().map((t) => ({ ts: t.ts, text: t.text }));
  }

  private rebuildSlopFilter(): void {
    this.slopFilter = new SlopFilter(this.config.customSlopRules, true, this.config.disabledSlopRuleIds);
  }

  private saveConfig(): void {
    if (this.cfgStore.isLoadBlocked()) {
      console.error('[companion-expression] refused to overwrite expression_config.json because startup read failed');
      return;
    }
    void this.cfgStore.enqueueSave().catch(() => {});
  }

  async flush(): Promise<void> {
    await Promise.all([
      this.cfgStore.flush(),
      this.turnsStore.flush(),
      this.habitual.flush(),
      this.directives.flush(),
      this.behavior.flush(),
    ]);
  }

  async flushStrict(): Promise<void> {
    await Promise.all([
      this.cfgStore.flushStrict(),
      this.turnsStore.flushStrict(),
      this.habitual.flushStrict(),
      this.directives.flushStrict(),
      this.behavior.flushStrict(),
    ]);
  }

  getConfig(): ExpressionConfig {
    return {
      ...this.config,
      disabledSlopRuleIds: [...this.config.disabledSlopRuleIds],
      customSlopRules: this.config.customSlopRules.map((r) => ({ ...r, replacements: [...r.replacements] })),
    };
  }

  /** Throws if any expression store was blocked on startup read so RPC writes fail loudly instead of silently dropping. */
  assertWritable(target: 'config' | 'directives' | 'habitual' | 'behavior' | 'all' = 'all'): void {
    if ((target === 'config' || target === 'all') && this.cfgStore.isLoadBlocked()) {
      throw new Error('表达守则配置文件启动读取失败，已阻止覆盖以保护原有数据');
    }
    if ((target === 'directives' || target === 'all') && this.directives.isLoadBlocked()) {
      throw new Error('用户禁令文件启动读取失败，已阻止覆盖以保护原有数据');
    }
    if ((target === 'habitual' || target === 'all') && this.habitual.isLoadBlocked()) {
      throw new Error('口头禅记录文件启动读取失败，已阻止覆盖以保护原有数据');
    }
    if ((target === 'behavior' || target === 'all') && this.behavior.isLoadBlocked()) {
      throw new Error('行为自省记录文件启动读取失败，已阻止覆盖以保护原有数据');
    }
  }

  private cloneConfig(cfg: ExpressionConfig): ExpressionConfig {
    return {
      ...cfg,
      disabledSlopRuleIds: [...cfg.disabledSlopRuleIds],
      customSlopRules: cfg.customSlopRules.map((r) => ({ ...r, replacements: [...r.replacements] })),
    };
  }

  private mergeConfig(base: ExpressionConfig, patch: Partial<ExpressionConfig>): ExpressionConfig {
    return {
      ...base,
      ...(typeof patch.slopFilterEnabled === 'boolean' ? { slopFilterEnabled: patch.slopFilterEnabled } : {}),
      ...(typeof patch.habitualRadarEnabled === 'boolean' ? { habitualRadarEnabled: patch.habitualRadarEnabled } : {}),
      ...(typeof patch.behaviorNotesEnabled === 'boolean' ? { behaviorNotesEnabled: patch.behaviorNotesEnabled } : {}),
      ...(typeof patch.directivesEnabled === 'boolean' ? { directivesEnabled: patch.directivesEnabled } : {}),
      ...(Array.isArray(patch.disabledSlopRuleIds) ? { disabledSlopRuleIds: [...new Set(patch.disabledSlopRuleIds.map(String))] } : {}),
      ...(Array.isArray(patch.customSlopRules) ? { customSlopRules: patch.customSlopRules } : {}),
    };
  }

  updateConfig(patch: Partial<ExpressionConfig>): ExpressionConfig {
    this.assertWritable('config');
    this.config = this.mergeConfig(this.config, patch);
    this.saveConfig();
    if (patch.customSlopRules || patch.disabledSlopRuleIds) this.rebuildSlopFilter();
    return this.getConfig();
  }

  /** Serialized, rollback-safe config save for RPC calls. */
  saveConfigPatch(patch: Partial<ExpressionConfig>): Promise<ExpressionConfig> {
    const patchKeys = (Object.keys(patch) as Array<keyof ExpressionConfig>).filter((k) => patch[k] !== undefined);
    return this.cfgStore.transact((cur) => {
      const prev = this.cloneConfig(cur);
      const next = this.mergeConfig(cur, patch);
      Object.assign(cur, next);
      if (patch.customSlopRules || patch.disabledSlopRuleIds) this.rebuildSlopFilter();
      return {
        result: this.cloneConfig(cur),
        snapshot: (live) => this.cloneConfig(live),
        rollback: (live) => {
          const mutable = live as unknown as Record<string, unknown>;
          const prevRec = prev as unknown as Record<string, unknown>;
          for (const key of patchKeys) {
            if (key in prevRec) mutable[key] = prevRec[key];
          }
          if (patch.customSlopRules || patch.disabledSlopRuleIds) this.rebuildSlopFilter();
        },
      };
    });
  }

  /** Enables or disables any built-in or custom slop rule by ID. */
  toggleSlopRule(ruleId: string, enabled: boolean): ExpressionConfig {
    const set = new Set(this.config.disabledSlopRuleIds);
    if (enabled) set.delete(ruleId);
    else set.add(ruleId);
    return this.updateConfig({ disabledSlopRuleIds: [...set] });
  }

  /** Serialized, rollback-safe slop rule toggle for RPC calls (targeted per-rule rollback). */
  saveToggleSlopRule(ruleId: string, enabled: boolean): Promise<ExpressionConfig> {
    return this.cfgStore.transact((cur) => {
      const wasDisabled = cur.disabledSlopRuleIds.includes(ruleId);
      const set = new Set(cur.disabledSlopRuleIds);
      if (enabled) set.delete(ruleId);
      else set.add(ruleId);
      cur.disabledSlopRuleIds = [...set];
      this.rebuildSlopFilter();
      return {
        result: this.cloneConfig(cur),
        snapshot: (live) => this.cloneConfig(live),
        rollback: (live) => {
          const nextSet = new Set(live.disabledSlopRuleIds);
          if (wasDisabled) nextSet.add(ruleId);
          else nextSet.delete(ruleId);
          live.disabledSlopRuleIds = [...nextSet];
          this.rebuildSlopFilter();
        },
      };
    });
  }

  /** Adds a validated custom slop rule. */
  addCustomSlopRule(input: { name: string; pattern: string; flags?: string; replacements: string[] }): SlopRule {
    const rule = this.buildValidatedCustomSlopRule(input);
    this.updateConfig({ customSlopRules: [...this.config.customSlopRules, rule] });
    return rule;
  }

  /** Serialized, rollback-safe custom slop rule addition for RPC calls (targeted per-rule rollback). */
  saveAddCustomSlopRule(input: { name: string; pattern: string; flags?: string; replacements: string[] }): Promise<SlopRule> {
    const rule = this.buildValidatedCustomSlopRule(input);
    return this.cfgStore.transact((cur) => {
      cur.customSlopRules = [...cur.customSlopRules, rule];
      this.rebuildSlopFilter();
      return {
        result: { ...rule, replacements: [...rule.replacements] },
        snapshot: (live) => this.cloneConfig(live),
        rollback: (live) => {
          live.customSlopRules = live.customSlopRules.filter((r) => r.id !== rule.id);
          this.rebuildSlopFilter();
        },
      };
    });
  }

  private buildValidatedCustomSlopRule(input: { name: string; pattern: string; flags?: string; replacements: string[] }): SlopRule {
    const rawFlags = input.flags?.trim();
    const candidate: SlopRule = {
      id: `CUSTOM_${randomUUID().slice(0, 6).toUpperCase()}`,
      lang: 'custom',
      name: input.name.trim(),
      pattern: input.pattern.trim(),
      ...(rawFlags ? { flags: rawFlags } : {}),
      replacements: input.replacements.map((s) => s.trim()).filter(Boolean),
    };
    const check = validateCustomSlopRule(candidate);
    if (!check.ok) throw new Error(check.error);
    return {
      ...candidate,
      flags: normalizeSlopFlags(rawFlags),
    };
  }

  /** Removes a user-authored custom slop rule by ID. */
  removeCustomSlopRule(ruleId: string): boolean {
    const before = this.config.customSlopRules.length;
    const next = this.config.customSlopRules.filter((r) => r.id !== ruleId);
    if (next.length === before) return false;
    const disabled = this.config.disabledSlopRuleIds.filter((id) => id !== ruleId);
    this.updateConfig({ customSlopRules: next, disabledSlopRuleIds: disabled });
    return true;
  }

  /** Serialized, rollback-safe custom slop rule removal for RPC calls (targeted per-rule rollback). */
  saveRemoveCustomSlopRule(ruleId: string): Promise<boolean> {
    return this.cfgStore.transact((cur) => {
      const idx = cur.customSlopRules.findIndex((r) => r.id === ruleId);
      if (idx < 0) {
        return { result: false, skipWrite: true, rollback: () => {} };
      }
      const removed = cur.customSlopRules[idx]!;
      const removedSnapshot = { ...removed, replacements: [...removed.replacements] };
      const wasDisabled = cur.disabledSlopRuleIds.includes(ruleId);
      cur.customSlopRules = cur.customSlopRules.filter((r) => r.id !== ruleId);
      cur.disabledSlopRuleIds = cur.disabledSlopRuleIds.filter((id) => id !== ruleId);
      this.rebuildSlopFilter();
      return {
        result: true,
        snapshot: (live) => this.cloneConfig(live),
        rollback: (live) => {
          if (!live.customSlopRules.some((r) => r.id === removedSnapshot.id)) {
            const copy = live.customSlopRules.slice();
            copy.splice(Math.min(idx, copy.length), 0, removedSnapshot);
            live.customSlopRules = copy;
          }
          if (wasDisabled && !live.disabledSlopRuleIds.includes(ruleId)) {
            live.disabledSlopRuleIds = [...live.disabledSlopRuleIds, ruleId];
          }
          this.rebuildSlopFilter();
        },
      };
    });
  }

  /** Lists all built-in + custom slop rules with their compiled active state (SSOT with `activeTotal`). */
  listSlopRules(): SlopRuleStatus[] {
    return [
      ...BUILTIN_SLOP_RULES.map((r): SlopRuleStatus => ({
        ...r,
        replacements: [...r.replacements],
        builtin: true,
        enabled: this.slopFilter.hasActiveRule(r.id),
      })),
      ...this.config.customSlopRules.map((r): SlopRuleStatus => ({
        ...r,
        replacements: [...r.replacements],
        builtin: false,
        enabled: this.slopFilter.hasActiveRule(r.id),
      })),
    ];
  }

  /**
   * Prompt-only rewrite of assistant texts in outgoing requests (never mutates persisted history).
   * Returns rewritten texts in order + number of clichés softened.
   */
  rewriteAssistantHistory(assistantTexts: readonly string[]): { texts: string[]; rewrites: number } {
    if (!this.config.slopFilterEnabled || assistantTexts.length === 0) {
      return { texts: [...assistantTexts], rewrites: 0 };
    }
    return this.slopFilter.rewriteSequence(assistantTexts);
  }

  /** Renders each active expression guardrail layer separately for template composition. */
  renderPrefixParts(nowMs = Date.now()): { directives: string; habitual: string; behavior: string } {
    const directives = this.config.directivesEnabled
      ? this.directives.renderPrefixBlock(nowMs)
      : '';
    let habitual = '';
    if (this.config.habitualRadarEnabled) {
      const avoid = this.habitual.getAvoidList();
      if (avoid.length > 0) {
        habitual = `### 近期高频口头禅规避（请换更自然的表达）\n- 尽量少用：${avoid.map((p) => `「${p}」`).join('、')}`;
      }
    }
    const behavior = this.config.behaviorNotesEnabled
      ? this.behavior.renderPrefixBlock(nowMs)
      : '';
    return { directives, habitual, behavior };
  }

  /** Renders active expression guardrails (user directives, habitual avoid list, behavior notes) for the system prefix. */
  renderPrefixBlock(nowMs = Date.now()): string {
    const parts = this.renderPrefixParts(nowMs);
    return [parts.directives, parts.habitual, parts.behavior].filter(Boolean).join('\n\n');
  }

  /** Hard zero-LLM directive check for proactive drafts (returns only blocked flag & hit count). */
  checkProactiveDirectives(draftText: string, nowMs = Date.now()): { blocked: boolean; hitCount: number } {
    if (!this.config.directivesEnabled) return { blocked: false, hitCount: 0 };
    const { blocked, hitCount } = this.directives.checkHardGate(draftText, nowMs);
    return { blocked, hitCount };
  }

  /** Inspects a user message for explicit boundaries/prohibitions. */
  async observeUserMessage(userMessage: string, client: AuxiliaryModelClient | null, signal?: AbortSignal): Promise<UserDirective | null> {
    if (!this.config.directivesEnabled) return null;
    return this.directives.maybeExtractFromUserMessage(userMessage, client, signal);
  }

  /** Runs daily local N-gram habitual phrase mining + LLM verdict classification. Returns true if prefix changed. */
  async runHabitualMining(
    assistantTurns: readonly HabitualTurn[],
    constitutionText: string,
    client: AuxiliaryModelClient | null,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.config.habitualRadarEnabled) return false;
    const before = this.renderPrefixBlock();
    const mark = this.habitual.markSeq();
    await this.habitual.recompute(assistantTurns, constitutionText, client, signal);
    await this.habitual.flushStrictSince(mark);
    return this.renderPrefixBlock() !== before;
  }

  /** Runs weekly code-verified behavior drift review. Returns true if prefix changed. */
  async runBehaviorReview(
    assistantTurns: readonly HabitualTurn[],
    constitutionText: string,
    client: AuxiliaryModelClient | null,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.config.behaviorNotesEnabled) return false;
    const before = this.renderPrefixBlock();
    const mark = this.behavior.markSeq();
    await this.behavior.reviewBehavior(assistantTurns.map((t) => t.text), constitutionText, client, signal);
    await this.behavior.flushStrictSince(mark);
    return this.renderPrefixBlock() !== before;
  }

  /** Runs both habitual phrase mining + code-verified behavior drift check (manual trigger / tests). */
  async runPeriodicReview(
    assistantTurns: readonly HabitualTurn[],
    constitutionText: string,
    client: AuxiliaryModelClient | null,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const before = this.renderPrefixBlock();
    if (this.config.habitualRadarEnabled) {
      const mark = this.habitual.markSeq();
      await this.habitual.recompute(assistantTurns, constitutionText, client, signal);
      await this.habitual.flushStrictSince(mark);
    }
    if (this.config.behaviorNotesEnabled) {
      const mark = this.behavior.markSeq();
      await this.behavior.reviewBehavior(assistantTurns.map((t) => t.text), constitutionText, client, signal);
      await this.behavior.flushStrictSince(mark);
    }
    return this.renderPrefixBlock() !== before;
  }

  getSnapshot(nowMs = Date.now()): ExpressionSnapshot {
    const slopRules = this.listSlopRules();
    return {
      config: this.getConfig(),
      avoidPhrases: this.habitual.getAvoidList(),
      habitualRecords: [...this.habitual.getRecords()],
      habitualOverrides: [...this.habitual.getOverrides()],
      directives: this.directives.listActive(nowMs),
      behaviorNotes: this.behavior.listActive(nowMs),
      lastBehaviorReviewAt: this.behavior.getLastReviewedAt(),
      slopStats: {
        builtinTotal: BUILTIN_SLOP_RULES.length,
        customTotal: this.config.customSlopRules.length,
        activeTotal: this.slopFilter.activeRuleCount,
      },
      slopRules,
    };
  }
}
