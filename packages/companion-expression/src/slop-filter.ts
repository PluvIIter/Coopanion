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
const MAX_CUSTOM_INPUT_LEN = 16_384;

export function loadBuiltinSlopRules(): readonly SlopRule[] {
  try {
    const raw = JSON.parse(readFileSync(RULES_JSON_PATH, 'utf8')) as { rules?: SlopRule[] };
    return Array.isArray(raw.rules) ? raw.rules : [];
  } catch (err) {
    console.warn('[companion-expression] failed to load builtin slop-rules.json:', err instanceof Error ? err.message : String(err));
    return [];
  }
}

export const BUILTIN_SLOP_RULES: readonly SlopRule[] = loadBuiltinSlopRules();

/**
 * Static structural ReDoS detector for user-authored custom regexes:
 * rejects nested quantifiers (including nested parens `((a)+)+` and bounded `{m,n}` repeats),
 * quantified alternations `(a|aa)+`, and backreferences inside quantified groups.
 */
export function hasReDoSRisk(pattern: string): boolean {
  const stack: Array<{ hasQuantifier: boolean; hasAlt: boolean; hasBackref: boolean }> = [];
  let inClass = false;
  let escaped = false;

  const isQuantifierAt = (idx: number): boolean => {
    const ch = pattern[idx];
    if (ch === '+' || ch === '*') return true;
    if (ch === '{') {
      const m = pattern.slice(idx).match(/^\{(\d+)(?:,(\d*))?\}/);
      if (m) {
        const max = m[2] === '' ? Infinity : Number(m[2] ?? m[1]);
        return max >= 2;
      }
    }
    return false;
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (escaped) {
      if (/[1-9]/.test(ch) && stack.length > 0) {
        for (const f of stack) f.hasBackref = true;
      }
      escaped = false;
      continue;
    }
    if (ch === '\\') { escaped = true; continue; }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlt: false, hasBackref: false });
      continue;
    }
    if (ch === '|') {
      if (stack.length > 0) stack[stack.length - 1]!.hasAlt = true;
      continue;
    }
    if (ch === ')') {
      const frame = stack.pop();
      if (!frame) continue;
      const quantified = isQuantifierAt(i + 1);
      if (quantified && (frame.hasQuantifier || frame.hasAlt || frame.hasBackref)) {
        return true;
      }
      if (stack.length > 0) {
        const parent = stack[stack.length - 1]!;
        if (frame.hasQuantifier || quantified) parent.hasQuantifier = true;
        if (frame.hasBackref) parent.hasBackref = true;
      }
      continue;
    }
    if ((ch === '+' || ch === '*' || ch === '{') && isQuantifierAt(i)) {
      if (stack.length > 0) stack[stack.length - 1]!.hasQuantifier = true;
    }
  }
  return false;
}

export function normalizeSlopFlags(raw?: string): string {
  const clean = (raw ?? '').trim().toLowerCase().replace(/[^gimu]/g, '');
  const deduped = [...new Set(clean.split(''))].join('');
  return deduped.includes('g') ? deduped : `${deduped}g`;
}

/** Validates a user-authored custom slop rule (syntax, ReDoS guard, non-empty match). */
export function validateCustomSlopRule(rule: SlopRule): { ok: true } | { ok: false; error: string } {
  if (!rule.name?.trim()) return { ok: false, error: '规则名称不能为空' };
  if (!rule.pattern?.trim()) return { ok: false, error: '匹配正则不能为空' };
  if (rule.pattern.length > MAX_CUSTOM_PATTERN_LEN) return { ok: false, error: `正则长度不能超过 ${MAX_CUSTOM_PATTERN_LEN} 字符` };
  if (!Array.isArray(rule.replacements) || rule.replacements.filter((s) => s.trim()).length === 0) {
    return { ok: false, error: '至少需要填写一条替换词' };
  }
  if (hasReDoSRisk(rule.pattern)) {
    return { ok: false, error: '正则表达式包含嵌套量词或高回溯风险结构，请简化' };
  }
  if (rule.flags && !/^[gimu]*$/i.test(rule.flags.trim())) {
    return { ok: false, error: '正则标志仅允许 g / i / m / u（不支持 sticky y 标志）' };
  }
  try {
    const flags = normalizeSlopFlags(rule.flags);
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
  isCustom: boolean;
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
      if (isCustom && hasReDoSRisk(r.pattern)) return;
      try {
        const flags = isCustom ? normalizeSlopFlags(r.flags) : ((r.flags ?? '').includes('g') ? (r.flags ?? '') : `${r.flags ?? ''}g`);
        const regex = new RegExp(r.pattern, flags);
        if (regex.test('')) return;
        regex.lastIndex = 0;
        this.compiled.push({ id: r.id, regex, replacements: r.replacements, isCustom });
      } catch (err) {
        console.warn(`[companion-expression] skipping invalid slop rule ${r.id}:`, err instanceof Error ? err.message : String(err));
      }
    };

    if (includeBuiltins) {
      for (const r of BUILTIN_SLOP_RULES) compileOne(r, false);
    }
    for (const r of customRules) compileOne(r, true);
  }

  get activeRuleCount(): number {
    return this.compiled.length;
  }

  hasActiveRule(id: string): boolean {
    return this.compiled.some((r) => r.id === id);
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
        if (rule.isCustom && current.length > MAX_CUSTOM_INPUT_LEN) continue;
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
          // JS passes `[fullMatch, ...groups, offset: number, wholeString: string, namedGroups?: object]`
          const trailing = typeof args[args.length - 1] === 'object' ? 3 : 2;
          const maxGroup = Math.max(0, args.length - 1 - trailing);
          return template.replace(/\$(\d+)/g, (_, d) => {
            const idx = Number(d);
            if (idx === 0) return fullMatch;
            if (idx >= 1 && idx <= maxGroup) return String(args[idx] ?? '');
            return '';
          });
        });
      }
      return current;
    });

    return { texts: out, rewrites };
  }
}
