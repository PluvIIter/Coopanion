/**
 * Prompt-side deterministic AI-slop rewriter (`promptOnly`).
 *
 * Full port of N.E.K.O.'s `slop_filter`:
 * - External JSON ruleset (`../data/slop-rules.json`: 33 ZH + 31 EN = 64 rules, 734 replacement variants).
 * - Supports disabling individual built-in rules AND adding/removing custom user rules safely.
 * - NEVER modifies persisted conversation history or what the user sees on screen.
 * - Starting from occurrence #2 (`SLOP_REPEAT_THRESHOLD = 2`) of each rule, deterministically
 *   replaces it with a natural alternative so the model stops imitating its own stock phrases.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface SlopRule {
  id: string;
  lang?: 'zh' | 'en' | 'custom';
  name: string;
  pattern: string;
  flags?: string;
  replacements: readonly string[];
}

export interface SlopRuleStatus extends SlopRule {
  builtin: boolean;
  enabled: boolean;
}

export const SLOP_REPEAT_THRESHOLD = 2;

const RULES_JSON_PATH = fileURLToPath(new URL('../data/slop-rules.json', import.meta.url));
const MAX_CUSTOM_PATTERN_LEN = 512;

export function loadBuiltinSlopRules(): readonly SlopRule[] {
  try {
    const raw = JSON.parse(readFileSync(RULES_JSON_PATH, 'utf8')) as { rules?: SlopRule[] };
    return Array.isArray(raw.rules) ? raw.rules : [];
  } catch {
    return [];
  }
}

export const BUILTIN_SLOP_RULES: readonly SlopRule[] = loadBuiltinSlopRules();

/** Validates a user-authored custom slop rule (syntax, ReDoS guard, non-empty match). */
export function validateCustomSlopRule(rule: SlopRule): { ok: true } | { ok: false; error: string } {
  if (!rule.name?.trim()) return { ok: false, error: '规则名称不能为空' };
  if (!rule.pattern?.trim()) return { ok: false, error: '匹配正则不能为空' };
  if (rule.pattern.length > MAX_CUSTOM_PATTERN_LEN) return { ok: false, error: `正则长度不能超过 ${MAX_CUSTOM_PATTERN_LEN} 字符` };
  if (!Array.isArray(rule.replacements) || rule.replacements.filter((s) => s.trim()).length === 0) {
    return { ok: false, error: '至少需要填写一条替换词' };
  }
  if (/\([^)]*[+*][^)]*\)[+*]/.test(rule.pattern)) {
    return { ok: false, error: '正则表达式包含嵌套量词，存在性能风险，请简化' };
  }
  try {
    const flags = rule.flags?.includes('g') ? rule.flags : `${rule.flags ?? ''}g`;
    const re = new RegExp(rule.pattern, flags);
    if (re.test('')) return { ok: false, error: '正则不能匹配空字符串' };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `无效的正则表达式：${err instanceof Error ? err.message : String(err)}` };
  }
}

interface CompiledRule {
  id: string;
  regex: RegExp;
  replacements: readonly string[];
}

function deterministicPick(ruleId: string, occurrence: number, matchText: string, pool: readonly string[]): string {
  const hash = createHash('sha256').update(`${ruleId}:${occurrence}:${matchText}`).digest();
  const idx = hash.readUInt32BE(0) % pool.length;
  return pool[idx]!;
}

/**
 * Rewrites repeated AI clichés across a sequence of assistant text strings.
 * Occurrence #1 of each rule is left untouched; occurrence #2+ is deterministically rewritten.
 */
export class SlopFilter {
  private readonly compiled: CompiledRule[];

  constructor(
    customRules: readonly SlopRule[] = [],
    includeBuiltins = true,
    disabledIds: readonly string[] = [],
  ) {
    const disabled = new Set(disabledIds);
    this.compiled = [];

    const compileOne = (r: SlopRule, isCustom: boolean) => {
      if (disabled.has(r.id)) return;
      if (!r.pattern || r.pattern.length > MAX_CUSTOM_PATTERN_LEN || !r.replacements.length) return;
      if (isCustom && /\([^)]*[+*][^)]*\)[+*]/.test(r.pattern)) return;
      try {
        const flags = r.flags?.includes('g') ? r.flags : `${r.flags ?? ''}g`;
        const regex = new RegExp(r.pattern, flags);
        if (regex.test('')) return;
        regex.lastIndex = 0;
        this.compiled.push({ id: r.id, regex, replacements: r.replacements });
      } catch { /* skip malformed regex */ }
    };

    if (includeBuiltins) {
      for (const r of BUILTIN_SLOP_RULES) compileOne(r, false);
    }
    for (const r of customRules) compileOne(r, true);
  }

  get activeRuleCount(): number {
    return this.compiled.length;
  }

  /**
   * Rewrites an ordered list of assistant utterances (oldest to newest), returning new strings
   * and the count of clichés rewritten. Does not mutate the input array.
   */
  rewriteSequence(texts: readonly string[], threshold = SLOP_REPEAT_THRESHOLD): { texts: string[]; rewrites: number } {
    const counts = new Map<string, number>();
    let rewrites = 0;

    const out = texts.map((orig) => {
      let current = orig;
      for (const rule of this.compiled) {
        rule.regex.lastIndex = 0;
        if (!rule.regex.test(current)) continue;
        rule.regex.lastIndex = 0;
        current = current.replace(rule.regex, (...args) => {
          const fullMatch = String(args[0] ?? '');
          const n = (counts.get(rule.id) ?? 0) + 1;
          counts.set(rule.id, n);
          if (n < threshold) return fullMatch;
          rewrites += 1;
          const template = deterministicPick(rule.id, n, fullMatch, rule.replacements);
          return template.replace(/\$(\d)/g, (_, d) => String(args[Number(d)] ?? ''));
        });
      }
      return current;
    });

    return { texts: out, rewrites };
  }
}
