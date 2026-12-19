/**
 * User Directives ("别再提 XX" / "以后不要叫我 XX") extraction, persistence, prompt injection,
 * and zero-LLM hard gate for proactive outreach.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { FileWriteQueue, estimateTokens, readFileSafe, truncateToTokens, type AuxiliaryModelClient } from 'companion-runtime';

export interface UserDirective {
  id: string;
  rule: string;
  keywords: string[];
  source: 'auto' | 'manual';
  createdAt: string;
  /** Optional expiry ISO timestamp (`null` for manual permanent directives). */
  expiresAt: string | null;
}

export interface HardGateMatch {
  directiveId: string;
  rule: string;
  keyword: string;
}

export interface HardGateResult {
  blocked: boolean;
  hitCount: number;
  matches: HardGateMatch[];
}

const DEFAULT_AUTO_TTL_DAYS = 90;
const DIRECTIVES_PREFIX_BUDGET_TOKENS = 400;
const MAX_DIRECTIVES = 100;
/** Fast pre-filter: only invoke recognition LLM when user message contains a boundary cue. */
const DIRECTIVE_CUE_RE = /(?:别再|不要再|少提|别提|别叫我|不要叫我|别喊我|以后别|以后不要|少说|别问我|讨厌你(?:提|说|问)|stop\s+(?:mentioning|asking|calling)|don'?t\s+(?:mention|bring\s+up|call\s+me))/i;
const ASCII_WORD_KW_RE = /^[a-z0-9][a-z0-9 _-]*[a-z0-9]$/i;

function isValidKeyword(k: string): boolean {
  return k.trim().length >= 2;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function keywordMatchesText(draftLower: string, rawKw: string): boolean {
  const kw = rawKw.trim().toLowerCase();
  if (kw.length < 2) return false;
  if (ASCII_WORD_KW_RE.test(kw)) {
    return new RegExp(`(?<![a-z0-9])${escapeRegExp(kw)}(?![a-z0-9])`).test(draftLower);
  }
  return draftLower.includes(kw);
}

export class UserDirectivesStore {
  private readonly file: string;
  private readonly writer = new FileWriteQueue();
  private loadBlocked = false;
  private items: UserDirective[];

  constructor(dir: string) {
    this.file = join(dir, 'user_directives.json');
    this.items = this.load();
  }

  isLoadBlocked(): boolean {
    return this.loadBlocked;
  }

  private load(): UserDirective[] {
    try {
      const res = readFileSafe(this.file);
      if (res.readError) {
        this.loadBlocked = true;
        console.error('[companion-expression] startup read error for user_directives.json; blocking overwrite:', res.readError instanceof Error ? res.readError.message : String(res.readError));
        return [];
      }
      if (!res.exists || res.content === null) return [];
      const nowMs = Date.now();
      const raw = JSON.parse(res.content) as unknown;
      return Array.isArray(raw) ? (raw as UserDirective[]).filter((d) => !d.expiresAt || Date.parse(d.expiresAt) > nowMs) : [];
    } catch (err) {
      console.warn('[companion-expression] failed to load user_directives.json:', err instanceof Error ? err.message : String(err));
      return [];
    }
  }

  private save(nowMs = Date.now()): void {
    const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    this.items = this.items.filter((d) => !d.expiresAt || Date.parse(d.expiresAt) > safeNowMs);
    if (this.items.length > MAX_DIRECTIVES) {
      const manual = this.items.filter((d) => d.source === 'manual');
      const auto = this.items.filter((d) => d.source !== 'manual');
      const keepManual = manual.slice(-MAX_DIRECTIVES);
      const keepAuto = auto.slice(-Math.max(0, MAX_DIRECTIVES - keepManual.length));
      this.items = [...keepManual, ...keepAuto];
    }
    if (this.loadBlocked) {
      console.error('[companion-expression] refused to overwrite user_directives.json because startup read failed');
      return;
    }
    void this.writer.writeAtomic(this.file, `${JSON.stringify(this.items, null, 2)}\n`);
  }

  markSeq(): number {
    return this.writer.markSeq();
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }

  flushStrict(): Promise<void> {
    return this.writer.flushStrict();
  }

  flushStrictSince(sinceSeq: number): Promise<void> {
    return this.writer.flushStrictSince(sinceSeq);
  }

  listActive(nowMs = Date.now()): UserDirective[] {
    return this.items.filter((d) => !d.expiresAt || Date.parse(d.expiresAt) > nowMs);
  }

  addManual(rule: string, keywords: string[] = []): UserDirective {
    const cleanRule = rule.trim();
    if (!cleanRule) throw new Error('禁令规则不能为空');
    const cleanKeywords = [...new Set(keywords.map((k) => k.trim()).filter(isValidKeyword))];
    const item: UserDirective = {
      id: `dir_${randomUUID().slice(0, 8)}`,
      rule: cleanRule,
      keywords: cleanKeywords,
      source: 'manual',
      createdAt: new Date().toISOString(),
      expiresAt: null,
    };
    this.items.push(item);
    this.save();
    return item;
  }

  remove(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((d) => d.id !== id);
    if (this.items.length === before) return false;
    this.save();
    return true;
  }

  /** Fast check + `recognition` LLM extraction when the user states a clear boundary/prohibition. */
  async maybeExtractFromUserMessage(
    userMessage: string,
    client: AuxiliaryModelClient | null,
    signal?: AbortSignal,
    nowIso = new Date().toISOString(),
  ): Promise<UserDirective | null> {
    const cueMatch = DIRECTIVE_CUE_RE.exec(userMessage);
    if (!cueMatch) return null;
    if (!client) return null;

    // Center the 400-char slice around the prohibition cue so trailing directives in long messages are never clipped off
    const excerpt = userMessage.length <= 400
      ? userMessage
      : (() => {
          const start = Math.max(0, Math.min(userMessage.length - 400, cueMatch.index - 150));
          return userMessage.slice(start, start + 400);
        })();

    const parsed = await client.chatJson<{
      hasDirective?: boolean;
      rule?: string;
      keywords?: string[];
    }>({
      tier: 'recognition',
      messages: [
        {
          role: 'system',
          content: [
            '判断用户的这句话是否包含明确的沟通禁令或边界要求（例如“别再提加班”“别叫我宝宝”“少用波浪号”）。',
            '返回 JSON：{"hasDirective":true|false,"rule":"简明规则描述","keywords":["触发拦截的关键词1","关键词2"]}',
            '如果没有明确禁令，返回 {"hasDirective":false}。',
          ].join('\n'),
        },
        { role: 'user', content: excerpt },
      ],
      maxCompletionTokens: 160,
      timeoutMs: 10_000,
      signal,
    });

    if (!parsed?.hasDirective || typeof parsed.rule !== 'string' || !parsed.rule.trim()) return null;
    const rule = parsed.rule.trim();
    const keywords = Array.isArray(parsed.keywords)
      ? [...new Set(parsed.keywords.filter((k): k is string => typeof k === 'string' && isValidKeyword(k.trim())).map((k) => k.trim()))]
      : [];

    // Avoid duplicate rule text
    const nowMs = Date.parse(nowIso) || Date.now();
    const active = this.listActive(nowMs);
    const dup = active.find((d) => d.rule === rule);
    if (dup) {
      dup.keywords = [...new Set([...dup.keywords, ...keywords])];
      this.save(nowMs);
      return dup;
    }

    const expiresAt = new Date(nowMs + DEFAULT_AUTO_TTL_DAYS * 86_400_000).toISOString();
    const created: UserDirective = {
      id: `dir_${randomUUID().slice(0, 8)}`,
      rule,
      keywords,
      source: 'auto',
      createdAt: nowIso,
      expiresAt,
    };
    this.items.push(created);
    this.save(nowMs);
    return created;
  }

  /**
   * Hard zero-LLM gate for proactive outreach drafts.
   * Returns `{ blocked, hitCount, matches }` so callers know which directive rule/keyword triggered.
   */
  checkHardGate(draftText: string, nowMs = Date.now()): HardGateResult {
    const lower = draftText.toLowerCase();
    const matches: HardGateMatch[] = [];
    for (const d of this.listActive(nowMs)) {
      const hitKw = d.keywords.find((kw) => keywordMatchesText(lower, kw));
      if (hitKw !== undefined) {
        matches.push({ directiveId: d.id, rule: d.rule, keyword: hitKw });
      }
    }
    return { blocked: matches.length > 0, hitCount: matches.length, matches };
  }

  renderPrefixBlock(nowMs = Date.now()): string {
    const active = this.listActive(nowMs);
    if (active.length === 0) return '';
    const lines: string[] = [];
    let used = 0;
    for (const d of active) {
      const line = `- ${truncateToTokens(d.rule, 80)}`;
      const cost = estimateTokens(line) + 2;
      if (used + cost > DIRECTIVES_PREFIX_BUDGET_TOKENS) break;
      lines.push(line);
      used += cost;
    }
    return lines.length ? `### 对方明确交代的边界（严格遵守）\n${lines.join('\n')}` : '';
  }
}
