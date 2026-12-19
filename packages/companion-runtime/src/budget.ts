/**
 * Deterministic token estimation, prompt-budget truncation, and LLM JSON extraction helpers.
 *
 * All auxiliary LLM calls pass their dynamic inputs through `truncateToTokens` or
 * `truncateHeadTailTokens` so background jobs never blow up context windows or cost.
 */

const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/;

/**
 * Conservative, zero-dependency token estimate for mixed CJK + Latin text.
 * - CJK ideographs/kana/hangul count as ~1.4 tokens each (safe upper bound for BPE tokenizers).
 * - ASCII / Latin characters count as ~0.30 tokens each (~3.3 chars/token).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    units += CJK_RE.test(text[i]!) ? 1.4 : 0.3;
  }
  return Math.max(1, Math.ceil(units));
}

/** Truncates `text` to stay strictly within `maxTokens`, appending `ellipsis` if trimmed. */
export function truncateToTokens(text: string, maxTokens: number, ellipsis = '…'): string {
  if (!text || !Number.isFinite(maxTokens) || maxTokens <= 0) return '';
  if (estimateTokens(text) <= maxTokens) return text;

  const suffixUnits = ellipsis ? estimateTokens(ellipsis) : 0;
  const effectiveEllipsis = suffixUnits < maxTokens ? ellipsis : '';
  const budget = Math.max(0.3, maxTokens - (effectiveEllipsis ? suffixUnits : 0));
  let units = 0;
  let cut = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const cost = CJK_RE.test(ch) ? 1.4 : 0.3;
    if (units + cost > budget) break;
    units += cost;
    cut = i + 1;
  }
  // Avoid splitting surrogate pairs (emoji)
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return text.slice(0, cut).trimEnd() + effectiveEllipsis;
}

/**
 * Keeps both the opening and closing portions of long text within `maxTokens`,
 * inserting `separator` in the middle when truncated.
 */
export function truncateHeadTailTokens(
  text: string,
  maxTokens: number,
  headRatio = 0.65,
  separator = '\n…[已截断]…\n',
): string {
  if (!text || !Number.isFinite(maxTokens) || maxTokens <= 0) return '';
  if (estimateTokens(text) <= maxTokens) return text;

  const sepTokens = estimateTokens(separator);
  if (maxTokens <= sepTokens + 2) return truncateToTokens(text, maxTokens);
  const usable = maxTokens - sepTokens;
  const safeRatio = Number.isFinite(headRatio) ? headRatio : 0.65;
  const headBudget = Math.max(1, Math.floor(usable * Math.min(0.85, Math.max(0.15, safeRatio))));
  const tailBudget = Math.max(1, usable - headBudget);

  const head = truncateToTokens(text, headBudget, '');
  let tailUnits = 0;
  let start = text.length;
  for (let i = text.length - 1; i >= head.length; i--) {
    const cost = CJK_RE.test(text[i]!) ? 1.4 : 0.3;
    if (tailUnits + cost > tailBudget) break;
    tailUnits += cost;
    start = i;
  }
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  const tail = text.slice(start).trimStart();
  return `${head.trimEnd()}${separator}${tail}`;
}

/** Strips `<think>...</think>` and `<thought>...</thought>` blocks (including unclosed trailing ones). */
export function stripThinkingBlocks(raw: string): string {
  return raw
    .replace(/<(think|thought)>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(?:think|thought)>[\s\S]*$/gi, '')
    .trim();
}

/** Scans `cleaned` for balanced JSON object/array slices starting from each `{` or `[`. */
function scanBalancedJson<T>(cleaned: string): T | null {
  for (let start = 0; start < cleaned.length; start++) {
    const open = cleaned[start];
    if (open !== '{' && open !== '[') continue;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(cleaned.slice(start, i + 1)) as T; } catch { break; }
        }
      }
    }
  }
  return null;
}

/**
 * Extracts and parses the first valid JSON object or array from an LLM reply,
 * tolerating reasoning tags, preamble text with brackets, and multiple markdown fences.
 */
export function extractJson<T = unknown>(raw: string): T | null {
  const cleaned = stripThinkingBlocks(raw);
  if (!cleaned) return null;

  // 1. Direct parse
  try { return JSON.parse(cleaned) as T; } catch { /* continue */ }

  // 2. All markdown code fences
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(cleaned)) !== null) {
    const inner = match[1]?.trim();
    if (!inner) continue;
    try { return JSON.parse(inner) as T; } catch { /* try next fence */ }
  }

  // 3. Scan every candidate {...} or [...] slice
  return scanBalancedJson<T>(cleaned);
}
