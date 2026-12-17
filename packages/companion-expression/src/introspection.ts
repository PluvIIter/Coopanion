/**
 * Weekly Behavior Notes & Persona Drift Protection.
 *
 * Samples recent assistant turns against `CONSTITUTION.md` and maintains at most 5 short,
 * evidence-counted reminders ("what to do less of and in which direction") with automatic
 * 14-day expiration. NEVER modifies `CONSTITUTION.md`.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFile, truncateToTokens, type AuxiliaryModelClient } from 'companion-runtime';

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

export class BehaviorNotesStore {
  private readonly file: string;
  private state: StoredBehaviorNotes;

  constructor(dir: string) {
    this.file = join(dir, 'behavior_notes.json');
    this.state = this.load();
  }

  private load(): StoredBehaviorNotes {
    if (!existsSync(this.file)) return { lastReviewedAt: null, notes: [] };
    try { return JSON.parse(readFileSync(this.file, 'utf8')) as StoredBehaviorNotes; } catch {
      return { lastReviewedAt: null, notes: [] };
    }
  }

  private save(): void {
    atomicWriteFile(this.file, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  listActive(nowMs = Date.now()): BehaviorNote[] {
    return this.state.notes.filter((n) => Date.parse(n.expiresAt) > nowMs);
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

  /** Reviews a sample of recent assistant utterances against `constitutionText` for persona drift / AI-speak. */
  async reviewBehavior(
    recentAssistantSamples: readonly string[],
    constitutionText: string,
    client: AuxiliaryModelClient | null,
    signal?: AbortSignal,
    nowIso = new Date().toISOString(),
  ): Promise<BehaviorNote[]> {
    if (!client || recentAssistantSamples.length < 3) return this.listActive(Date.parse(nowIso));

    const sampleBlock = recentAssistantSamples
      .slice(-15)
      .map((s, i) => `${i + 1}. ${truncateToTokens(s, 120)}`)
      .join('\n');

    const parsed = await client.chatJson<{
      reminders?: Array<{ text?: string; evidenceCount?: number }>;
    }>({
      tier: 'memory',
      messages: [
        {
          role: 'system',
          content: [
            '你是角色表现与去 AI 味质检员。对照核心人设，检查近期实际发言有没有出现人设漂移、客服套话、说教长文或违背性格的坏习惯。',
            '仅在确实有明显问题时输出最多 3 条简短可执行的「少做什么、朝什么方向收」提醒；表现自然则返回 {"reminders":[]}。',
            '返回 JSON：{"reminders":[{"text":"简短提醒","evidenceCount":证据条数}]}',
          ].join('\n'),
        },
        {
          role: 'user',
          content: `核心人设：\n${truncateToTokens(constitutionText, 500)}\n\n近期发言抽样：\n${sampleBlock}`,
        },
      ],
      maxCompletionTokens: 320,
      timeoutMs: 20_000,
      signal,
    });

    // Do not advance `lastReviewedAt` when the LLM call failed / returned null
    if (!parsed || !Array.isArray(parsed.reminders)) {
      return this.listActive(Date.parse(nowIso) || Date.now());
    }

    const nowMs = Date.parse(nowIso) || Date.now();
    const active = this.listActive(nowMs);
    const expiresAt = new Date(nowMs + NOTE_TTL_DAYS * 86_400_000).toISOString();

    for (const r of parsed.reminders.slice(0, 3)) {
      const text = typeof r?.text === 'string' ? truncateToTokens(r.text.trim(), 80) : '';
      const count = Number(r?.evidenceCount ?? 0);
      if (text.length < 4 || count < 2) continue;
      if (active.some((a) => a.text === text)) continue;
      active.push({
        id: `bn_${randomUUID().slice(0, 8)}`,
        text,
        evidenceCount: Math.min(99, Math.round(count)),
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
