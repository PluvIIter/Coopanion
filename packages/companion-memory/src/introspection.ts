/**
 * Weekly Persona & Reflection Memory Introspection (faithful port of N.E.K.O.'s `memory/introspection.py`).
 *
 * Reviews the exact memory block the chat model sees, using numbered annotations (`[1 · MM-DD]`,
 * `[2 RO]`), calls the `memory`-tier LLM with `thinking: true` for up to 3 rounds, and validates
 * every `suppress` / `rewrite` / `merge` action strictly against the rendered map (rejecting
 * readonly, unknown, duplicate, cross-kind, cross-entity, and stale targets).
 */
import { estimateTokens, truncateToTokens, type AuxiliaryModelClient } from 'companion-runtime';
import {
  applyDisputation,
  applyReinforcement,
  CONFIRM_SCORE_THRESHOLD,
  DENY_SCORE_THRESHOLD,
  evaluateEvidence,
  evaluateReflectionLifecycle,
  hasUserBacking,
} from './evidence.ts';
import {
  CATEGORY_LABELS,
  PINNED_BUDGET_TOKENS,
  PERSONA_BUDGET_TOKENS,
  REFLECTION_BUDGET_TOKENS,
  recentlyMentionedPenalty,
} from './renderer.ts';
import type { MemoryStore } from './store.ts';
import type { IntrospectionIssueCode, MemoryEntity, SuppressionMeta } from './types.ts';

export const MEMORY_INTROSPECTION_MAX_ROUNDS = 3;
export const MEMORY_INTROSPECTION_INTERVAL_MS = 7 * 24 * 3600_000;

const VALID_ISSUES = new Set<IntrospectionIssueCode>([
  'contradiction', 'redundant', 'hollow', 'self_rule', 'unclear', 'stale', 'card_conflict', 'self_words',
]);

const RESTATEMENT_BLOCKING_ISSUES = new Set<IntrospectionIssueCode>([
  'hollow', 'redundant', 'self_rule', 'unclear', 'self_words',
]);

/** Returns true when a retired entry's wording defect should block future reflections from restating it. */
export function retirementBlocksRestatement(meta?: SuppressionMeta): boolean {
  if (!meta) return false;
  return (!!meta.issue && RESTATEMENT_BLOCKING_ISSUES.has(meta.issue))
    || Boolean(meta.mergedInto)
    || Boolean(meta.restates);
}

export interface AnnotatedLine {
  number: number;
  kind: 'pinned' | 'persona' | 'reflection';
  entryId: string;
  entity: MemoryEntity | null;
  text: string;
  readonly: boolean;
}

/** Renders the exact durable prefix block with `[n · MM-DD]` / `[n RO]` annotations for introspection review. */
export function renderAnnotatedMemoryBlock(
  store: MemoryStore,
  nowMs = Date.now(),
): { text: string; lines: Map<number, AnnotatedLine>; editableCount: number } {
  const lines = new Map<number, AnnotatedLine>();
  const sections: string[] = [];
  let seq = 0;

  const tag = (
    kind: AnnotatedLine['kind'],
    entryId: string,
    entity: MemoryEntity | null,
    text: string,
    readonly: boolean,
    dateIso?: string,
  ): string => {
    const number = ++seq;
    lines.set(number, { number, kind, entryId, entity, text, readonly });
    const ro = readonly ? ' RO' : '';
    const day = dateIso ? ` · ${dateIso.slice(5, 10)}` : '';
    return `[${number}${ro}${day}] `;
  };

  // 1. Live Pinned (read-only context for contradiction comparison; matches renderMemoryPrefix budget accounting)
  const livePinned = store.getLivePinned(nowMs).sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
  if (livePinned.length > 0) {
    const out: string[] = [];
    let used = 0;
    for (const p of livePinned) {
      const prefixLine = `- [${p.id} | ${CATEGORY_LABELS[p.category] ?? p.category}] ${truncateToTokens(p.text, 120)}（记于 ${p.createdAt.slice(0, 10)}，有效至 ${p.expiresAt.slice(0, 10)}）`;
      const cost = estimateTokens(prefixLine) + 2;
      if (used + cost > PINNED_BUDGET_TOKENS) continue;
      const body = `[${p.category}] ${truncateToTokens(p.text, 120)}（有效至 ${p.expiresAt.slice(0, 10)}）`;
      const prefix = tag('pinned', p.id, null, p.text, true);
      used += cost;
      out.push(`- ${prefix}${body}`);
    }
    if (out.length) sections.push(`### 常驻重要事项（只读参照）\n${out.join('\n')}`);
  }

  // 2. Active Persona (matches `renderMemoryPrefix`: non-negative netScore + recentlyMentionedPenalty + prefix token accounting)
  const activePersona = store.getPersona()
    .filter((p) => !p.archived && !p.permanentlySuppressed && (p.protected || evaluateEvidence(p, nowMs).netScore >= 0))
    .sort((a, b) => {
      if (!!a.protected !== !!b.protected) return a.protected ? -1 : 1;
      const scoreA = evaluateEvidence(a, nowMs).netScore - (a.protected ? 0 : recentlyMentionedPenalty(a.lastMentionedAt, nowMs));
      const scoreB = evaluateEvidence(b, nowMs).netScore - (b.protected ? 0 : recentlyMentionedPenalty(b.lastMentionedAt, nowMs));
      return scoreB - scoreA;
    });
  if (activePersona.length > 0) {
    const selectedByEntity: Record<'partner' | 'relationship' | 'self', typeof activePersona> = {
      partner: [],
      relationship: [],
      self: [],
    };
    let used = 0;
    for (const p of activePersona) {
      const prefixLine = `- [${p.id}] ${truncateToTokens(p.text, 120)}`;
      const cost = estimateTokens(prefixLine) + 2;
      if (used + cost > PERSONA_BUDGET_TOKENS) continue;
      selectedByEntity[p.entity].push(p);
      used += cost;
    }
    const out: string[] = [];
    for (const entity of ['partner', 'relationship', 'self'] as const) {
      const group = selectedByEntity[entity];
      if (group.length === 0) continue;
      const gLines: string[] = [];
      for (const p of group) {
        const body = truncateToTokens(p.text, 120);
        const prefix = tag('persona', p.id, p.entity, p.text, !!p.protected, p.updatedAt);
        gLines.push(`- ${prefix}${body}`);
      }
      if (gLines.length) out.push(`**${entity}**\n${gLines.join('\n')}`);
    }
    if (out.length) sections.push(`### 长期沉淀记忆（Persona）\n${out.join('\n')}`);
  }

  // 3. Active Reflections (matches `renderMemoryPrefix`: non-negative netScore + recentlyMentionedPenalty + prefix token accounting)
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
    const out: string[] = [];
    let used = 0;
    for (const r of reflections) {
      const prefixLine = `- [${r.id}${r.status === 'pending' ? ' | 待确认印象' : ''}] ${truncateToTokens(r.text, 120)}`;
      const cost = estimateTokens(prefixLine) + 2;
      if (used + cost > REFLECTION_BUDGET_TOKENS) continue;
      const body = `[${r.entity}] ${truncateToTokens(r.text, 120)}`;
      const prefix = tag('reflection', r.id, r.entity, r.text, false, r.updatedAt);
      used += cost;
      out.push(`- ${prefix}${body}`);
    }
    if (out.length) sections.push(`### 近期相处观察（Reflections）\n${out.join('\n')}`);
  }

  let editableCount = 0;
  for (const line of lines.values()) if (!line.readonly) editableCount += 1;
  return { text: sections.join('\n\n'), lines, editableCount };
}

export interface IntrospectionResult {
  rounds: number;
  suppressed: number;
  rewritten: number;
  merged: number;
  rejected: number;
}

/**
 * Runs weekly memory introspection over the exact injected memory view (up to 3 rounds).
 * Only touches non-readonly entries; clears stale embeddings whenever wording changes.
 */
export async function runWeeklyMemoryIntrospection(
  store: MemoryStore,
  client: AuxiliaryModelClient,
  constitutionText: string,
  signal?: AbortSignal,
  nowIso = new Date().toISOString(),
): Promise<IntrospectionResult> {
  const result: IntrospectionResult = { rounds: 0, suppressed: 0, rewritten: 0, merged: 0, rejected: 0 };
  const cfg = store.getConfig();
  if (!cfg.enabled || !cfg.powerfulMemory || signal?.aborted) return result;

  const nowMs = Date.parse(nowIso) || Date.now();
  let anyChanged = false;

  for (let round = 0; round < MEMORY_INTROSPECTION_MAX_ROUNDS; round += 1) {
    if (signal?.aborted) break;
    const view = renderAnnotatedMemoryBlock(store, nowMs);
    if (view.editableCount < 2) break;

    const parsed = await client.chatJson<{
      actions?: Array<{
        action?: 'suppress' | 'rewrite' | 'merge';
        target?: number;
        mergeInto?: number;
        newText?: string;
        issue?: string;
        reason?: string;
      }>;
    }>({
      slot: 'memory.synthesis',
      thinking: true,
      messages: [
        {
          role: 'system',
          content: [
            '你是每周长期记忆自省审查员。下面展示的是对话模型每次真正看到的长期记忆块。',
            '标记 `[n RO]` 的条目是只读参照，绝对不能修改或压制。',
            '请找出以下有问题的可编辑条目并给出精简、准确的操作：',
            '- `hollow`：空泛鸡汤/套话（如“彼此建立了深厚羁绊”）',
            '- `redundant`：与另一条意思几乎重复',
            '- `contradiction`：与更高优先级或较新条目矛盾',
            '- `self_words`：把 AI 自己随口说的话误记成对方性格',
            '- `self_rule`：把 AI 一次妥协写成死板规则',
            '- `unclear` / `stale` / `card_conflict`：指代不明、明显过时、与核心人设冲突',
            '严格返回 JSON（最多 8 条操作；若无明显问题返回 {"actions":[]}）：',
            '{"actions":[{"action":"suppress|rewrite|merge","target":编号,"mergeInto":合并目标编号(仅merge),"newText":"改写或合并后文本(仅rewrite/merge)","issue":"问题码","reason":"简短原因"}]}',
            '注意：merge 时 target 和 mergeInto 必须是同类型且同 entity；不要凭空编造编号。',
          ].join('\n'),
        },
        {
          role: 'user',
          content: `当前日期：${nowIso.slice(0, 10)}\n\n核心人设摘要：\n${truncateToTokens(constitutionText, 350)}\n\n当前注入记忆块：\n${view.text}`,
        },
      ],
      maxCompletionTokens: 2048,
      timeoutMs: 30_000,
      maxMessageInputTokens: 3200,
      signal,
    });

    if (signal?.aborted || !parsed || !Array.isArray(parsed.actions)) break;
    result.rounds += 1;

    const touched = new Set<number>();
    let roundApplied = 0;
    let personaChanged = false;
    let reflectionsChanged = false;

    for (const act of parsed.actions.slice(0, 8)) {
      if (signal?.aborted) break;
      const num = typeof act?.target === 'number' ? act.target : Number(act?.target);
      const line = view.lines.get(num);
      if (!line || line.readonly || touched.has(num)) {
        result.rejected += 1;
        continue;
      }

      const reason = typeof act.reason === 'string' && act.reason.trim()
        ? truncateToTokens(act.reason.trim(), 120)
        : '每周记忆自省清理';
      const issue = typeof act.issue === 'string' && VALID_ISSUES.has(act.issue as IntrospectionIssueCode)
        ? act.issue as IntrospectionIssueCode
        : undefined;

      if (act.action === 'suppress') {
        if (line.kind === 'persona') {
          const entry = store.getPersona().find((p) => p.id === line.entryId && !p.protected && !p.permanentlySuppressed);
          if (!entry || entry.text !== line.text) { result.rejected += 1; continue; }
          entry.permanentlySuppressed = true;
          entry.suppressionMeta = { at: nowIso, reason, ...(issue ? { issue } : {}) };
          entry.updatedAt = nowIso;
          personaChanged = true;
        } else if (line.kind === 'reflection') {
          const ref = store.getReflections().find((r) => r.id === line.entryId && !r.permanentlySuppressed);
          if (!ref || ref.text !== line.text) { result.rejected += 1; continue; }
          ref.permanentlySuppressed = true;
          ref.suppressionMeta = { at: nowIso, reason, ...(issue ? { issue } : {}) };
          ref.updatedAt = nowIso;
          reflectionsChanged = true;
        } else {
          result.rejected += 1;
          continue;
        }
        touched.add(num);
        result.suppressed += 1;
        roundApplied += 1;
        continue;
      }

      if (act.action === 'rewrite') {
        const nextText = typeof act.newText === 'string' ? truncateToTokens(act.newText.trim(), 120) : '';
        if (nextText.length < 4 || nextText === line.text) { result.rejected += 1; continue; }
        if (line.kind === 'persona') {
          const entry = store.getPersona().find((p) => p.id === line.entryId && !p.protected && !p.permanentlySuppressed);
          if (!entry || entry.text !== line.text) { result.rejected += 1; continue; }
          entry.versionHistory.push({ text: entry.text, replacedAt: nowIso, reason });
          if (entry.versionHistory.length > 8) entry.versionHistory.splice(0, entry.versionHistory.length - 8);
          entry.text = nextText;
          delete entry.embedding;
          entry.updatedAt = nowIso;
          personaChanged = true;
        } else if (line.kind === 'reflection') {
          const ref = store.getReflections().find((r) => r.id === line.entryId && !r.permanentlySuppressed);
          if (!ref || ref.text !== line.text) { result.rejected += 1; continue; }
          ref.text = nextText;
          delete ref.embedding;
          ref.updatedAt = nowIso;
          reflectionsChanged = true;
        } else {
          result.rejected += 1;
          continue;
        }
        touched.add(num);
        result.rewritten += 1;
        roundApplied += 1;
        continue;
      }

      if (act.action === 'merge') {
        const intoNum = typeof act.mergeInto === 'number' ? act.mergeInto : Number(act.mergeInto);
        const intoLine = view.lines.get(intoNum);
        const nextText = typeof act.newText === 'string' ? truncateToTokens(act.newText.trim(), 120) : '';
        if (
          !intoLine || intoLine.readonly || intoNum === num || touched.has(intoNum)
          || intoLine.kind !== line.kind || intoLine.entity !== line.entity || nextText.length < 4
        ) {
          result.rejected += 1;
          continue;
        }
        if (line.kind === 'persona') {
          const src = store.getPersona().find((p) => p.id === line.entryId && !p.protected && !p.permanentlySuppressed);
          const dst = store.getPersona().find((p) => p.id === intoLine.entryId && !p.protected && !p.permanentlySuppressed);
          if (!src || !dst || src.text !== line.text || dst.text !== intoLine.text) { result.rejected += 1; continue; }
          src.permanentlySuppressed = true;
          src.suppressionMeta = { at: nowIso, reason, issue: issue ?? 'redundant', mergedInto: dst.id };
          src.updatedAt = nowIso;
          dst.versionHistory.push({ text: dst.text, replacedAt: nowIso, reason: `合并精简（含 ${src.id}）` });
          if (dst.versionHistory.length > 8) dst.versionHistory.splice(0, dst.versionHistory.length - 8);
          dst.text = nextText;
          delete dst.embedding;
          dst.updatedAt = nowIso;
          personaChanged = true;
        } else if (line.kind === 'reflection') {
          const src = store.getReflections().find((r) => r.id === line.entryId && !r.permanentlySuppressed && r.status !== 'archived');
          const dst = store.getReflections().find((r) => r.id === intoLine.entryId && !r.permanentlySuppressed && r.status !== 'archived');
          if (!src || !dst || src.text !== line.text || dst.text !== intoLine.text) { result.rejected += 1; continue; }
          const wasConfirmed = src.status === 'confirmed' || dst.status === 'confirmed';
          const srcEv = evaluateEvidence(src, nowMs);
          const dstEv = evaluateEvidence(dst, nowMs);
          // Archive `src` cleanly (without `permanentlySuppressed`) so `dst.supersedes` stays readable in recall
          // and `retirementBlocksRestatement` does not block future refinements of `dst`'s own topic.
          src.status = 'archived';
          src.supersededBy = dst.id;
          src.updatedAt = nowIso;
          dst.supersedes = [...new Set([...(dst.supersedes ?? []), src.id])];
          dst.sourceFactIds = [...new Set([...dst.sourceFactIds, ...src.sourceFactIds])];
          dst.userFactCount = Math.max(dst.userFactCount, src.userFactCount);
          dst.userBackedSignals += src.userBackedSignals;
          const reinforceDelta = Math.max(
            Math.min(0.6, srcEv.effectiveReinforcement * 0.4),
            srcEv.effectiveReinforcement - dstEv.effectiveReinforcement,
          );
          if (reinforceDelta > 0) applyReinforcement(dst, reinforceDelta, nowIso);
          if (srcEv.effectiveDisputation > 0.05) applyDisputation(dst, srcEv.effectiveDisputation, nowIso);
          dst.text = nextText;
          delete dst.embedding;
          dst.updatedAt = nowIso;
          evaluateReflectionLifecycle(dst, nowMs);
          if (wasConfirmed && dst.status === 'pending' && hasUserBacking(dst)) {
            const mergedEv = evaluateEvidence(dst, nowMs);
            if (mergedEv.netScore > DENY_SCORE_THRESHOLD) {
              const needed = Math.max(0, CONFIRM_SCORE_THRESHOLD - mergedEv.netScore);
              if (needed > 0) applyReinforcement(dst, needed + 0.01, nowIso);
              evaluateReflectionLifecycle(dst, nowMs);
            }
          }
          reflectionsChanged = true;
        } else {
          result.rejected += 1;
          continue;
        }
        touched.add(num);
        touched.add(intoNum);
        result.merged += 1;
        roundApplied += 1;
        continue;
      }

      result.rejected += 1;
    }

    if (personaChanged) store.savePersona('Weekly memory introspection updated persona');
    if (reflectionsChanged) store.saveReflections('Weekly memory introspection updated reflections');
    if (roundApplied > 0) anyChanged = true;
    else break;
  }

  if (!signal?.aborted && (result.rounds > 0 || anyChanged)) {
    store.saveCursors({ ...store.getCursors(), lastIntrospectionAt: nowIso });
  }
  return result;
}
