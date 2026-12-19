/**
 * Token-budgeted system prefix renderer for durable memory layers.
 *
 * Strictly enforces:
 * - Pinned facts (<= 600 tokens): live non-expired items with date & expiry.
 * - Persona (<= 1200 tokens): protected + active non-suppressed entries grouped by entity.
 * - Reflections (<= 600 tokens): confirmed + user-backed pending entries (NEVER unbacked ai_disclosure-only).
 * - Returns `renderedIds` so explicit & passive recall skip entries already in front of the model.
 */
import { estimateTokens, truncateToTokens } from 'companion-runtime';
import { evaluateEvidence, hasUserBacking } from './evidence.ts';
import type { MemoryStore } from './store.ts';
import type { MemoryEntity } from './types.ts';

export const PINNED_BUDGET_TOKENS = 600;
export const PERSONA_BUDGET_TOKENS = 1200;
export const REFLECTION_BUDGET_TOKENS = 600;
/** Gentle 5-hour mention cooldown: recently surfaced non-protected memories rotate behind fresh ones. */
export const MENTION_COOLDOWN_MS = 5 * 3600_000;

export function recentlyMentionedPenalty(lastIso: string | undefined, nowMs: number): number {
  if (!lastIso) return 0;
  const elapsed = nowMs - (Date.parse(lastIso) || 0);
  if (elapsed >= 0 && elapsed < MENTION_COOLDOWN_MS) return 1.0;
  return 0;
}

export interface RenderedMemoryPrefix {
  text: string;
  renderedIds: Set<string>;
}

const ENTITY_TITLES: Record<MemoryEntity, string> = {
  partner: '关于对方',
  self: '关于自己',
  relationship: '彼此相处',
};

export const CATEGORY_LABELS: Record<string, string> = {
  explicit: '明确交代',
  plan: '日程安排',
  health_safety: '健康安全',
  identity: '身份变化',
  promise: '我的承诺',
};

function takeWithinBudget<T extends { id: string }>(
  items: readonly T[],
  format: (item: T) => string,
  budgetTokens: number,
  renderedIds: Set<string>,
): string[] {
  const lines: string[] = [];
  let used = 0;
  for (const item of items) {
    const line = format(item);
    const cost = estimateTokens(line) + 2;
    if (used + cost > budgetTokens) continue;
    lines.push(line);
    used += cost;
    renderedIds.add(item.id);
  }
  return lines;
}

export function renderMemoryPrefix(store: MemoryStore, nowMs = Date.now()): RenderedMemoryPrefix {
  const renderedIds = new Set<string>();
  const sections: string[] = [];

  // 1. Live Pinned Facts
  const livePinned = store.getLivePinned(nowMs)
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
  if (livePinned.length > 0) {
    const lines = takeWithinBudget(
      livePinned,
      (p) => `- [${p.id} | ${CATEGORY_LABELS[p.category] ?? p.category}] ${truncateToTokens(p.text, 120)}（记于 ${p.createdAt.slice(0, 10)}，有效至 ${p.expiresAt.slice(0, 10)}）`,
      PINNED_BUDGET_TOKENS,
      renderedIds,
    );
    if (lines.length > 0) {
      sections.push(`### 常驻重要事项与承诺\n${lines.join('\n')}`);
    }
  }

  // 2. Durable Persona: allocate budget globally by priority (`protected` first across ALL entities, then highest effective score)
  //    so high-volume `partner` entries can NEVER starve `relationship` or `self` (especially locked entries)!
  const activePersona = store.getPersona()
    .filter((p) => !p.archived && !p.permanentlySuppressed && (p.protected || evaluateEvidence(p, nowMs).netScore >= 0))
    .sort((a, b) => {
      if (!!a.protected !== !!b.protected) return a.protected ? -1 : 1;
      const scoreA = evaluateEvidence(a, nowMs).netScore - (a.protected ? 0 : recentlyMentionedPenalty(a.lastMentionedAt, nowMs));
      const scoreB = evaluateEvidence(b, nowMs).netScore - (b.protected ? 0 : recentlyMentionedPenalty(b.lastMentionedAt, nowMs));
      return scoreB - scoreA;
    });
  if (activePersona.length > 0) {
    const selectedByEntity: Record<'partner' | 'relationship' | 'self', string[]> = {
      partner: [],
      relationship: [],
      self: [],
    };
    let used = 0;
    for (const p of activePersona) {
      const line = `- [${p.id}] ${truncateToTokens(p.text, 120)}`;
      const cost = estimateTokens(line) + 2;
      if (used + cost > PERSONA_BUDGET_TOKENS) continue;
      selectedByEntity[p.entity].push(line);
      used += cost;
      renderedIds.add(p.id);
    }
    const personaLines: string[] = [];
    for (const entity of ['partner', 'relationship', 'self'] as const) {
      const groupLines = selectedByEntity[entity];
      if (groupLines.length > 0) {
        personaLines.push(`**${ENTITY_TITLES[entity]}**\n${groupLines.join('\n')}`);
      }
    }
    if (personaLines.length > 0) {
      sections.push(`### 长期沉淀记忆\n${personaLines.join('\n')}`);
    }
  }

  // 3. Reflections (confirmed + user-backed tentative with non-negative net evidence only)
  const reflections = store.getReflections()
    .filter((r) => !r.permanentlySuppressed
      && (r.status === 'confirmed' || (r.status === 'pending' && hasUserBacking(r)))
      && evaluateEvidence(r, nowMs).netScore >= 0)
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === 'confirmed' ? -1 : 1;
      const scoreA = evaluateEvidence(a, nowMs).netScore - recentlyMentionedPenalty(a.lastSurfacedAt, nowMs);
      const scoreB = evaluateEvidence(b, nowMs).netScore - recentlyMentionedPenalty(b.lastSurfacedAt, nowMs);
      return scoreB - scoreA;
    });
  if (reflections.length > 0) {
    const lines = takeWithinBudget(
      reflections,
      (r) => `- [${r.id}${r.status === 'pending' ? ' | 待确认印象' : ''}] ${truncateToTokens(r.text, 120)}`,
      REFLECTION_BUDGET_TOKENS,
      renderedIds,
    );
    if (lines.length > 0) {
      sections.push(`### 近期相处观察\n${lines.join('\n')}`);
    }
  }

  return { text: sections.join('\n\n'), renderedIds };
}
