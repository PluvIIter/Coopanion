/**
 * Weekly Behavior Notes & Persona Drift Protection (with code-side evidence verification).
 *
 * Samples recent assistant turns against `CONSTITUTION.md` and maintains at most 5 short,
 * evidence-verified reminders ("what to do less of and in which direction") with automatic
 * 14-day expiration. NEVER modifies `CONSTITUTION.md`.
 *
 * Evidence verification invariant:
 * - Never blindly trusts LLM-fabricated `evidenceCount`.
 * - Requires the LLM to cite concrete `evidenceQuotes` (or sample indices/substrings) and
 *   verifies in code how many distinct recent assistant turns actually contain those quotes
 *   (requiring >= 2 verified turns; or >= 3 when sample size >= 8) before admitting a note.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { SerializedJsonStore, truncateToTokens, type AuxiliaryModelClient } from 'companion-runtime';

export interface BehaviorNote {
  id: string;
  text: string;
  evidenceCount: number;
  createdAt: string;
  expiresAt: string;
}

interface StoredBehaviorNotes {
  lastReviewedAt: string | null;
  notes: BehaviorNote[];
}

const MAX_NOTES = 5;
const NOTE_TTL_DAYS = 14;

const MIN_EVIDENCE_QUOTE_LEN = 4;

/** Counts how many distinct assistant turns actually contain at least one meaningful (>= 4-char) cited quote/phrase. */
export function verifyBehaviorEvidence(
  samples: readonly string[],
  quotes: readonly string[],
): number {
  const cleanQuotes = quotes
    .map((q) => q.trim().toLowerCase())
    .filter((q) => Array.from(q).length >= MIN_EVIDENCE_QUOTE_LEN);
  if (cleanQuotes.length === 0) return 0;
  let matchedTurns = 0;
  for (const s of samples) {
    const lower = s.toLowerCase();
    if (cleanQuotes.some((q) => lower.includes(q))) {
      matchedTurns += 1;
    }
  }
  return matchedTurns;
}

export class BehaviorNotesStore {
  private readonly store: SerializedJsonStore<StoredBehaviorNotes>;
  private get state(): StoredBehaviorNotes {
    return this.store.get();
  }

  constructor(dir: string) {
    this.store = new SerializedJsonStore<StoredBehaviorNotes>({
      file: join(dir, 'behavior_notes.json'),
      label: 'companion-expression',
      createDefault: () => ({ lastReviewedAt: null, notes: [] }),
      parse: (raw) => {
        const parsed = raw as Partial<StoredBehaviorNotes>;
        return {
          ok: true,
          value: {
            lastReviewedAt: typeof parsed.lastReviewedAt === 'string' ? parsed.lastReviewedAt : null,
            notes: Array.isArray(parsed.notes) ? parsed.notes : [],
          },
        };
      },
      serialize: (s) => `${JSON.stringify(s, null, 2)}\n`,
    });
  }

  isLoadBlocked(): boolean {
    return this.store.isLoadBlocked();
  }

  private save(): void {
    if (this.store.isLoadBlocked()) {
      console.error('[companion-expression] refused to overwrite behavior_notes.json because startup read failed');
      return;
    }
    void this.store.enqueueSave().catch(() => {});
  }

  markSeq(): number {
    return this.store.markSeq();
  }

  flush(): Promise<void> {
    return this.store.flush();
  }

  flushStrict(): Promise<void> {
    return this.store.flushStrict();
  }

  flushStrictSince(sinceSeq: number): Promise<void> {
    return this.store.flushStrictSince(sinceSeq);
  }

  listActive(nowMs = Date.now()): BehaviorNote[] {
    return this.state.notes.filter((n) => Date.parse(n.expiresAt) > nowMs).map((n) => ({ ...n }));
  }

  getLastReviewedAt(): string | null {
    return this.state.lastReviewedAt;
  }

  remove(id: string): boolean {
    const before = this.state.notes.length;
    this.state.notes = this.state.notes.filter((n) => n.id !== id);
    if (this.state.notes.length === before) return false;
    this.save();
    return true;
  }

  /** Serialized, rollback-safe behavior note removal for RPC calls. */
  saveRemove(id: string): Promise<boolean> {
    return this.store.transact((cur) => {
      const idx = cur.notes.findIndex((n) => n.id === id);
      const removed = idx >= 0 ? cur.notes.splice(idx, 1)[0]! : null;
      return {
        result: removed !== null,
        skipWrite: removed === null,
        snapshot: (live) => ({ lastReviewedAt: live.lastReviewedAt, notes: live.notes.map((n) => ({ ...n })) }),
        rollback: (live) => {
          if (removed && !live.notes.some((n) => n.id === removed.id)) {
            live.notes.splice(Math.min(idx, live.notes.length), 0, removed);
          }
        },
      };
    });
  }

  /** Reviews a sample of recent assistant utterances against `constitutionText` for persona drift / AI-speak. */
  async reviewBehavior(
    recentAssistantSamples: readonly string[],
    constitutionText: string,
    client: AuxiliaryModelClient | null,
    signal?: AbortSignal,
    nowIso = new Date().toISOString(),
  ): Promise<BehaviorNote[]> {
    if (!client || recentAssistantSamples.length < 3 || signal?.aborted) {
      return this.listActive(Date.parse(nowIso));
    }

    const windowSamples = recentAssistantSamples.slice(-25);
    const sampleBlock = windowSamples
      .map((s, i) => `${i + 1}. ${truncateToTokens(s, 120)}`)
      .join('\n');

    const parsed = await client.chatJson<{
      reminders?: Array<{ text?: string; evidenceQuotes?: unknown; evidenceCount?: number }>;
    }>({
      slot: 'expression.analysis',
      thinking: true,
      messages: [
        {
          role: 'system',
          content: [
            '你是角色表现与去 AI 味质检员。对照核心人设，检查近期实际发言有没有反复出现人设漂移、客服套话、说教长文或违背性格的坏习惯。',
            '仅在确实有明显重复问题时输出最多 3 条简短可执行的「少做什么、朝什么方向收」提醒；表现自然则返回 {"reminders":[]}。',
            '每条提醒必须附带 `evidenceQuotes`（从下面真实发言中摘录的 2~4 个原词/短语，每个至少 4 字，系统会在代码侧核验真实出现次数）。',
            '返回 JSON：{"reminders":[{"text":"简短提醒","evidenceQuotes":["原句片段1","原句片段2"]}]}',
          ].join('\n'),
        },
        {
          role: 'user',
          content: `核心人设：\n${truncateToTokens(constitutionText, 500)}\n\n近期发言抽样：\n${sampleBlock}`,
        },
      ],
      maxCompletionTokens: 1536,
      timeoutMs: 25_000,
      signal,
    });

    if (signal?.aborted || !parsed || !Array.isArray(parsed.reminders)) {
      return this.listActive(Date.parse(nowIso) || Date.now());
    }

    const nowMs = Date.parse(nowIso) || Date.now();
    const active = this.listActive(nowMs);
    const expiresAt = new Date(nowMs + NOTE_TTL_DAYS * 86_400_000).toISOString();
    const minVerified = windowSamples.length >= 8 ? 3 : 2;

    for (const r of parsed.reminders.slice(0, 3)) {
      const text = typeof r?.text === 'string' ? truncateToTokens(r.text.trim(), 80) : '';
      if (text.length < 4) continue;
      const quotes = Array.isArray(r?.evidenceQuotes)
        ? r.evidenceQuotes.filter((q): q is string => typeof q === 'string' && Array.from(q.trim()).length >= MIN_EVIDENCE_QUOTE_LEN)
        : [];
      // Code-side verification: NEVER trust LLM self-reported evidenceCount without verified quotes!
      const verifiedCount = verifyBehaviorEvidence(windowSamples, quotes);
      if (verifiedCount < minVerified) continue;
      if (active.some((a) => a.text === text)) continue;
      active.push({
        id: `bn_${randomUUID().slice(0, 8)}`,
        text,
        evidenceCount: verifiedCount,
        createdAt: nowIso,
        expiresAt,
      });
    }

    this.state.notes = active.slice(-MAX_NOTES);
    this.state.lastReviewedAt = nowIso;
    this.save();
    return this.listActive(nowMs);
  }

  renderPrefixBlock(nowMs = Date.now()): string {
    const active = this.listActive(nowMs);
    if (active.length === 0) return '';
    return `### 近期说话习惯提醒（保持自然人设）\n${active.map((n) => `- ${n.text}`).join('\n')}`;
  }
}
