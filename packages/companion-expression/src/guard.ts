/**
 * Unified `ExpressionGuard` facade combining:
 * 1. Prompt-only deterministic SlopFilter (breaks AI cliché self-imitation loop without altering history)
 * 2. Local N-gram Habitual Phrase Radar + overrides
 * 3. User Directives (prefix injection + hard proactive gate)
 * 4. Weekly Behavior Notes (persona drift protection without touching CONSTITUTION.md)
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFile, type AuxiliaryModelClient } from 'companion-runtime';
import { UserDirectivesStore, type UserDirective } from './directives.ts';
import { HabitualPhraseStore, type HabitualTurn } from './habitual.ts';
import { BehaviorNotesStore, type BehaviorNote } from './introspection.ts';
import { SlopFilter, type SlopRule } from './slop-filter.ts';

export interface ExpressionConfig {
  slopFilterEnabled: boolean;
  habitualRadarEnabled: boolean;
  behaviorNotesEnabled: boolean;
  directivesEnabled: boolean;
  customSlopRules: SlopRule[];
}

export function defaultExpressionConfig(): ExpressionConfig {
  return {
    slopFilterEnabled: true,
    habitualRadarEnabled: true,
    behaviorNotesEnabled: true,
    directivesEnabled: true,
    customSlopRules: [],
  };
}

export interface ExpressionSnapshot {
  config: ExpressionConfig;
  avoidPhrases: string[];
  directives: UserDirective[];
  behaviorNotes: BehaviorNote[];
}

export class ExpressionGuard {
  private readonly cfgFile: string;
  private config: ExpressionConfig;
  private slopFilter: SlopFilter;
  readonly habitual: HabitualPhraseStore;
  readonly directives: UserDirectivesStore;
  readonly behavior: BehaviorNotesStore;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.cfgFile = join(dir, 'expression_config.json');
    this.config = this.loadConfig();
    this.slopFilter = new SlopFilter(this.config.customSlopRules, true);
    this.habitual = new HabitualPhraseStore(dir);
    this.directives = new UserDirectivesStore(dir);
    this.behavior = new BehaviorNotesStore(dir);
  }

  private loadConfig(): ExpressionConfig {
    const def = defaultExpressionConfig();
    if (!existsSync(this.cfgFile)) return def;
    try {
      return { ...def, ...(JSON.parse(readFileSync(this.cfgFile, 'utf8')) as Partial<ExpressionConfig>) };
    } catch {
      return def;
    }
  }

  getConfig(): ExpressionConfig {
    return { ...this.config, customSlopRules: [...this.config.customSlopRules] };
  }

  updateConfig(patch: Partial<ExpressionConfig>): ExpressionConfig {
    const next = { ...this.config, ...patch };
    atomicWriteFile(this.cfgFile, `${JSON.stringify(next, null, 2)}\n`);
    this.config = next;
    if (patch.customSlopRules) this.slopFilter = new SlopFilter(this.config.customSlopRules, true);
    return this.getConfig();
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
    return this.directives.checkHardGate(draftText, nowMs);
  }

  /** Inspects a user message for explicit boundaries/prohibitions. */
  async observeUserMessage(userMessage: string, client: AuxiliaryModelClient | null, signal?: AbortSignal): Promise<UserDirective | null> {
    if (!this.config.directivesEnabled) return null;
    return this.directives.maybeExtractFromUserMessage(userMessage, client, signal);
  }

  /** Runs periodic habitual phrase mining + behavior drift check in background. */
  async runPeriodicReview(
    assistantTurns: readonly HabitualTurn[],
    constitutionText: string,
    client: AuxiliaryModelClient | null,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.config.habitualRadarEnabled) {
      await this.habitual.recompute(assistantTurns, constitutionText, client, signal);
    }
    if (this.config.behaviorNotesEnabled) {
      await this.behavior.reviewBehavior(assistantTurns.map((t) => t.text), constitutionText, client, signal);
    }
  }

  getSnapshot(nowMs = Date.now()): ExpressionSnapshot {
    return {
      config: this.getConfig(),
      avoidPhrases: this.habitual.getAvoidList(),
      directives: this.directives.listActive(nowMs),
      behaviorNotes: this.behavior.listActive(nowMs),
    };
  }
}
