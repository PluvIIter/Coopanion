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
import { FileWriteQueue, readFileSafe, type AuxiliaryModelClient } from 'companion-runtime';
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

export class ExpressionGuard {
  private readonly cfgFile: string;
  private readonly writer = new FileWriteQueue();
  private configLoadBlocked = false;
  private config: ExpressionConfig;
  private slopFilter: SlopFilter;
  readonly habitual: HabitualPhraseStore;
  readonly directives: UserDirectivesStore;
  readonly behavior: BehaviorNotesStore;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.cfgFile = join(dir, 'expression_config.json');
    this.config = this.loadConfig();
    this.slopFilter = new SlopFilter(this.config.customSlopRules, true, this.config.disabledSlopRuleIds);
    this.habitual = new HabitualPhraseStore(dir);
    this.directives = new UserDirectivesStore(dir);
    this.behavior = new BehaviorNotesStore(dir);
  }

  private loadConfig(): ExpressionConfig {
    const def = defaultExpressionConfig();
    try {
      const res = readFileSafe(this.cfgFile);
      if (res.readError) {
        this.configLoadBlocked = true;
        console.error('[companion-expression] startup read error for expression_config.json; blocking overwrite:', res.readError instanceof Error ? res.readError.message : String(res.readError));
        return def;
      }
      if (!res.exists || res.content === null) return def;
      const parsed = JSON.parse(res.content) as Partial<ExpressionConfig>;
      return {
        slopFilterEnabled: typeof parsed.slopFilterEnabled === 'boolean' ? parsed.slopFilterEnabled : def.slopFilterEnabled,
        habitualRadarEnabled: typeof parsed.habitualRadarEnabled === 'boolean' ? parsed.habitualRadarEnabled : def.habitualRadarEnabled,
        behaviorNotesEnabled: typeof parsed.behaviorNotesEnabled === 'boolean' ? parsed.behaviorNotesEnabled : def.behaviorNotesEnabled,
        directivesEnabled: typeof parsed.directivesEnabled === 'boolean' ? parsed.directivesEnabled : def.directivesEnabled,
        disabledSlopRuleIds: Array.isArray(parsed.disabledSlopRuleIds) ? parsed.disabledSlopRuleIds.map(String) : [],
        customSlopRules: Array.isArray(parsed.customSlopRules) ? parsed.customSlopRules : [],
      };
    } catch (err) {
      console.warn('[companion-expression] failed to load expression_config.json; using defaults:', err instanceof Error ? err.message : String(err));
      return def;
    }
  }

  private rebuildSlopFilter(): void {
    this.slopFilter = new SlopFilter(this.config.customSlopRules, true, this.config.disabledSlopRuleIds);
  }

  private saveConfig(): void {
    if (this.configLoadBlocked) {
      console.error('[companion-expression] refused to overwrite expression_config.json because startup read failed');
      return;
    }
    void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(this.config, null, 2)}\n`);
  }

  async flush(): Promise<void> {
    await Promise.all([
      this.writer.flush(),
      this.habitual.flush(),
      this.directives.flush(),
      this.behavior.flush(),
    ]);
  }

  async flushStrict(): Promise<void> {
    await Promise.all([
      this.writer.flushStrict(),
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

  updateConfig(patch: Partial<ExpressionConfig>): ExpressionConfig {
    const next: ExpressionConfig = {
      ...this.config,
      ...(typeof patch.slopFilterEnabled === 'boolean' ? { slopFilterEnabled: patch.slopFilterEnabled } : {}),
      ...(typeof patch.habitualRadarEnabled === 'boolean' ? { habitualRadarEnabled: patch.habitualRadarEnabled } : {}),
      ...(typeof patch.behaviorNotesEnabled === 'boolean' ? { behaviorNotesEnabled: patch.behaviorNotesEnabled } : {}),
      ...(typeof patch.directivesEnabled === 'boolean' ? { directivesEnabled: patch.directivesEnabled } : {}),
      ...(Array.isArray(patch.disabledSlopRuleIds) ? { disabledSlopRuleIds: [...new Set(patch.disabledSlopRuleIds.map(String))] } : {}),
      ...(Array.isArray(patch.customSlopRules) ? { customSlopRules: patch.customSlopRules } : {}),
    };
    this.config = next;
    this.saveConfig();
    if (patch.customSlopRules || patch.disabledSlopRuleIds) this.rebuildSlopFilter();
    return this.getConfig();
  }

  /** Enables or disables any built-in or custom slop rule by ID. */
  toggleSlopRule(ruleId: string, enabled: boolean): ExpressionConfig {
    const set = new Set(this.config.disabledSlopRuleIds);
    if (enabled) set.delete(ruleId);
    else set.add(ruleId);
    return this.updateConfig({ disabledSlopRuleIds: [...set] });
  }

  /** Adds a validated custom slop rule. */
  addCustomSlopRule(input: { name: string; pattern: string; flags?: string; replacements: string[] }): SlopRule {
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
    const rule: SlopRule = {
      ...candidate,
      flags: normalizeSlopFlags(rawFlags),
    };
    this.updateConfig({ customSlopRules: [...this.config.customSlopRules, rule] });
    return rule;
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

  /** Renders active expression guardrails (user directives, habitual avoid list, behavior notes) for the system prefix. */
  renderPrefixBlock(nowMs = Date.now()): string {
    const parts: string[] = [];
    if (this.config.directivesEnabled) {
      const d = this.directives.renderPrefixBlock(nowMs);
      if (d) parts.push(d);
    }
    if (this.config.habitualRadarEnabled) {
      const avoid = this.habitual.getAvoidList();
      if (avoid.length > 0) {
        parts.push(`### 近期高频口头禅规避（请换更自然的表达）\n- 尽量少用：${avoid.map((p) => `「${p}」`).join('、')}`);
      }
    }
    if (this.config.behaviorNotesEnabled) {
      const b = this.behavior.renderPrefixBlock(nowMs);
      if (b) parts.push(b);
    }
    return parts.join('\n\n');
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
