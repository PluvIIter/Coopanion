/**
 * Session media & silent proactive tail hygiene helpers.
 *
 * - `trimSilentProactiveTail`: trims a trailing proactive outreach turn (including `companion_wait`)
 *   when the model only emitted `end_turn` — preserves 100% of preceding prompt cache bytes.
 * - `scrubStaleSessionMedia`: strips `context.blobs` from older records when piggybacking on
 *   an inevitable prefix reset (`handoff` / `prefix-reload`), keeping text fallback lines intact
 *   and keeping the newest `keepLastMediaTurns` media-bearing records untouched.
 */
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';

const PROACTIVE_TAG_PREFIXES = [
  '[主动观察]',
  '[日常陪伴]',
  '[启动问候]',
  '[久坐提醒]',
  '[主动回看]',
] as const;

function extractItemText(item: ContextRecord['item']): string {
  if (item.type === 'message') {
    const content = item.content;
    if (typeof content === 'string') return content;
    return (content ?? []).map((part) => {
      const p = part as { text?: string; refusal?: string };
      return p.text ?? p.refusal ?? '';
    }).join('');
  }
  return '';
}

export function isProactiveUserMessage(rec: ContextRecord): boolean {
  if (rec.item.type !== 'message' || rec.item.role !== 'user') return false;
  const text = extractItemText(rec.item).trimStart();
  return PROACTIVE_TAG_PREFIXES.some((prefix) => text.startsWith(prefix));
}

export function trimSilentProactiveTail(
  records: readonly ContextRecord[],
  opts: { minIndex: number; spoke: boolean },
): ContextRecord[] | null {
  // Gate 1: must be non-spoken, strictly after system prefix, and inside bounds
  if (opts.spoke || opts.minIndex <= 0 || opts.minIndex >= records.length) return null;

  const anchor = records[opts.minIndex];
  // Gate 2: anchor must be a proactive user message with NO external events anywhere in tail
  if (!anchor || !isProactiveUserMessage(anchor)) return null;

  const tail = records.slice(opts.minIndex);
  const endTurnCallIds = new Set<string>();

  for (let i = 0; i < tail.length; i += 1) {
    const rec = tail[i]!;
    if (rec.context.frame?.events && rec.context.frame.events.length > 0) {
      return null;
    }
    if (i === 0) continue;

    const item = rec.item;
    if (item.type === 'reasoning') continue;

    // Gate 3: ONLY `end_turn` tool calls are allowed
    if (item.type === 'function_call') {
      if (item.name !== 'end_turn') return null;
      endTurnCallIds.add(item.call_id);
      continue;
    }

    if (item.type === 'function_call_output') {
      if (!endTurnCallIds.has(item.call_id)) return null;
      continue;
    }

    // Gate 4: any message (assistant text or additional user message) aborts trim
    if (item.type === 'message') {
      return null;
    }

    return null;
  }

  return records.slice(0, opts.minIndex);
}

export function scrubStaleSessionMedia(
  records: readonly ContextRecord[],
  opts?: { keepLastMediaTurns?: number },
): { records: ContextRecord[]; scrubbedCount: number } {
  const keep = Math.max(0, Math.trunc(opts?.keepLastMediaTurns ?? 2));
  const mediaIndices: number[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const blobs = records[i]!.context.blobs;
    if (Array.isArray(blobs) && blobs.length > 0) {
      mediaIndices.push(i);
    }
  }
  const scrubEnd = mediaIndices.length - keep;
  if (scrubEnd <= 0) {
    return { records: records as ContextRecord[], scrubbedCount: 0 };
  }
  const toScrub = new Set(mediaIndices.slice(0, scrubEnd));
  const next = records.map((rec, idx) => {
    if (!toScrub.has(idx)) return rec;
    const { blobs: _removed, ...restContext } = rec.context;
    return { ...rec, context: restContext };
  });
  return { records: next, scrubbedCount: toScrub.size };
}
