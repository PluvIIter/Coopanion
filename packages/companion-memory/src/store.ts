/**
 * Non-blocking serialized atomic JSON + append-only NDJSON storage and transparent Markdown/Git projection.
 *
 * Bridges N.E.K.O.'s structured 4-layer memory engine with Coopanion's transparent workspace:
 * - Structured machine state lives in `<dataDir>/memory-engine/*.json`, `journal.ndjson`, and `outbox.ndjson`.
 * - Runtime mutations flush asynchronously through a single FIFO `FileWriteQueue` so the Electron Core
 *   event loop is never stalled by multi-MB synchronous `writeFileSync` calls.
 * - `journal.ndjson` carries strictly monotonic `seq` IDs so trimming the in-memory ring buffer at
 *   2000 rows NEVER shifts extraction cursors or drops concurrent messages.
 * - Every durable mutation projects a clean human-readable `<workspaceDir>/MEMORY_SNAPSHOT.md`
 *   and invokes `onProjectionChanged(message)` so Coopanion's Git workspace commits a versioned snapshot.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FileWriteQueue } from 'companion-runtime';
import { evaluateEvidence, hasUserBacking } from './evidence.ts';
import {
  defaultMemoryConfig,
  type ContradictionItem,
  type FactRecord,
  type JournalRow,
  type MemoryCursors,
  type MemoryEngineConfig,
  type MemoryEntity,
  type MemoryWorkshopSnapshot,
  type OutboxEntry,
  type PersonaEntry,
  type PinnedFactRecord,
  type ReflectionRecord,
} from './types.ts';

export const MEMORY_SNAPSHOT_FILE = 'MEMORY_SNAPSHOT.md';
const MAX_JOURNAL_IN_MEMORY = 2000;

function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export interface MemoryStoreOptions {
  /** Directory storing structured engine files (`facts.json`, `persona.json`, `journal.ndjson`, etc.). */
  engineDir: string;
  /** Optional Coopanion workspace directory (or lazy resolver) where `MEMORY_SNAPSHOT.md` is projected. */
  workspaceDir?: string | (() => string | null);
  /** Optional callback triggered after `MEMORY_SNAPSHOT.md` updates (e.g. Git auto-commit). */
  onProjectionChanged?: (commitMessage: string) => void | Promise<void>;
}

const ENTITY_LABELS: Record<MemoryEntity, string> = {
  partner: '关于你（伴侣）',
  self: '关于自己（性格与习惯）',
  relationship: '相处方式与关系',
};

export class MemoryStore {
  private readonly engineDir: string;
  private readonly resolveWorkspaceDir: () => string | null;
  private readonly onProjectionChanged?: (msg: string) => void | Promise<void>;
  private readonly writer = new FileWriteQueue();

  private config: MemoryEngineConfig;
  private cursors: MemoryCursors;
  private journal: JournalRow[];
  private facts: FactRecord[];
  private factsArchive: FactRecord[];
  private pinned: PinnedFactRecord[];
  private reflections: ReflectionRecord[];
  private persona: PersonaEntry[];
  private contradictions: ContradictionItem[];

  constructor(opts: MemoryStoreOptions) {
    this.engineDir = opts.engineDir;
    const ws = opts.workspaceDir;
    this.resolveWorkspaceDir = typeof ws === 'function' ? ws : () => ws ?? null;
    this.onProjectionChanged = opts.onProjectionChanged;
    mkdirSync(this.engineDir, { recursive: true });

    this.config = { ...defaultMemoryConfig(), ...readJson<Partial<MemoryEngineConfig>>(this.path('config.json'), {}) };
    const loadedCursors = readJson<Partial<MemoryCursors>>(this.path('cursors.json'), {});
    const { rows, maxSeq } = this.loadJournal();
    this.journal = rows;

    // Migrate legacy index-based cursors seamlessly to monotonic seq
    const migratedLastSeq = typeof loadedCursors.lastExtractedSeq === 'number'
      ? loadedCursors.lastExtractedSeq
      : (typeof loadedCursors.lastExtractedJournalIndex === 'number'
        ? Math.min(maxSeq, Math.max(0, loadedCursors.lastExtractedJournalIndex))
        : 0);
    const nextSeq = Math.max(
      maxSeq + 1,
      typeof loadedCursors.nextJournalSeq === 'number' ? loadedCursors.nextJournalSeq : 1,
    );

    this.cursors = {
      lastExtractedSeq: migratedLastSeq,
      nextJournalSeq: nextSeq,
      pendingUserTurns: loadedCursors.pendingUserTurns ?? 0,
      lastSynthesisAt: loadedCursors.lastSynthesisAt ?? null,
      lastIntrospectionAt: loadedCursors.lastIntrospectionAt ?? null,
      lastRebuttalScanAt: loadedCursors.lastRebuttalScanAt ?? null,
    };

    this.facts = readJson<FactRecord[]>(this.path('facts.json'), []);
    this.factsArchive = readJson<FactRecord[]>(this.path('facts_archive.json'), []);
    this.pinned = readJson<PinnedFactRecord[]>(this.path('pinned_facts.json'), []);
    this.reflections = readJson<ReflectionRecord[]>(this.path('reflections.json'), []);
    this.persona = readJson<PersonaEntry[]>(this.path('persona.json'), []);
    this.contradictions = readJson<ContradictionItem[]>(this.path('contradictions.json'), []);
  }

  private path(name: string): string {
    return join(this.engineDir, name);
  }

  private loadJournal(): { rows: JournalRow[]; maxSeq: number } {
    const file = this.path('journal.ndjson');
    if (!existsSync(file)) return { rows: [], maxSeq: 0 };
    try {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
      const out: JournalRow[] = [];
      let maxSeq = 0;
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as Partial<JournalRow>;
          const seq = typeof parsed.seq === 'number' && Number.isInteger(parsed.seq) && parsed.seq > 0
            ? parsed.seq
            : maxSeq + 1;
          if (seq > maxSeq) maxSeq = seq;
          out.push({
            id: String(parsed.id ?? `j_${seq}`),
            seq,
            ts: String(parsed.ts ?? new Date().toISOString()),
            role: parsed.role === 'assistant' ? 'assistant' : 'user',
            text: String(parsed.text ?? ''),
            source: String(parsed.source ?? 'unknown'),
            engaged: parsed.engaged !== false,
          });
        } catch { /* skip corrupt tail line */ }
      }
      const trimmed = out.length > MAX_JOURNAL_IN_MEMORY ? out.slice(-MAX_JOURNAL_IN_MEMORY) : out;
      return { rows: trimmed, maxSeq };
    } catch {
      return { rows: [], maxSeq: 0 };
    }
  }

  /** Awaits all pending asynchronous disk writes in FIFO order. */
  flush(): Promise<void> {
    return this.writer.flush();
  }

  getConfig(): MemoryEngineConfig { return { ...this.config }; }
  setConfig(patch: Partial<MemoryEngineConfig>): MemoryEngineConfig {
    this.config = { ...this.config, ...patch };
    void this.writer.writeAtomic(this.path('config.json'), `${JSON.stringify(this.config, null, 2)}\n`);
    return this.getConfig();
  }

  getCursors(): MemoryCursors { return { ...this.cursors }; }
  saveCursors(next: MemoryCursors): void {
    this.cursors = { ...next };
    void this.writer.writeAtomic(this.path('cursors.json'), `${JSON.stringify(this.cursors, null, 2)}\n`);
  }

  /** Appends a journal row, assigning a strictly monotonic `seq` unaffected by in-memory ring-buffer trims. */
  appendJournal(row: Omit<JournalRow, 'seq'> & { seq?: number }): JournalRow {
    const seq = typeof row.seq === 'number' && row.seq >= this.cursors.nextJournalSeq
      ? row.seq
      : this.cursors.nextJournalSeq;
    const full: JournalRow = { ...row, seq };
    this.cursors.nextJournalSeq = seq + 1;
    this.journal.push(full);
    void this.writer.append(this.path('journal.ndjson'), `${JSON.stringify(full)}\n`);
    if (this.journal.length > MAX_JOURNAL_IN_MEMORY) {
      const drop = this.journal.length - MAX_JOURNAL_IN_MEMORY;
      this.journal.splice(0, drop);
    }
    return full;
  }

  /** Appends an outbox record for crash-safe background job recovery. */
  appendOutbox(entry: OutboxEntry): void {
    void this.writer.append(this.path('outbox.ndjson'), `${JSON.stringify(entry)}\n`);
  }

  /** Reads unfinished (`pending` without matching `done`) outbox entries left over from a prior crash. */
  readPendingOutbox(): OutboxEntry[] {
    const file = this.path('outbox.ndjson');
    if (!existsSync(file)) return [];
    try {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
      const pending = new Map<string, OutboxEntry>();
      for (const line of lines) {
        try {
          const item = JSON.parse(line) as OutboxEntry;
          if (!item?.id) continue;
          if (item.status === 'done') pending.delete(item.id);
          else pending.set(item.id, item);
        } catch { /* skip corrupt tail line */ }
      }
      return [...pending.values()];
    } catch {
      return [];
    }
  }

  /** Compacts `outbox.ndjson` once pending entries have been recovered. */
  compactOutbox(remaining: readonly OutboxEntry[] = []): void {
    const content = remaining.map((e) => JSON.stringify(e)).join('\n') + (remaining.length ? '\n' : '');
    void this.writer.writeAtomic(this.path('outbox.ndjson'), content);
  }

  getJournal(): readonly JournalRow[] { return this.journal; }
  getFacts(): FactRecord[] { return this.facts; }
  getFactsArchive(): FactRecord[] { return this.factsArchive; }
  getPinned(): PinnedFactRecord[] { return this.pinned; }
  getReflections(): ReflectionRecord[] { return this.reflections; }
  getPersona(): PersonaEntry[] { return this.persona; }
  getContradictions(): ContradictionItem[] { return this.contradictions; }

  /** Returns currently non-expired pinned facts. */
  getLivePinned(nowMs = Date.now()): PinnedFactRecord[] {
    return this.pinned.filter((p) => {
      const exp = Date.parse(p.expiresAt);
      return Number.isFinite(exp) && exp > nowMs;
    });
  }

  saveFacts(commitMsg?: string, opts?: { archiveChanged?: boolean }): void {
    // Compact JSON prevents multi-MB pretty-printed embedding arrays; skip archive write unless mutated
    const factsSnapshot = JSON.stringify(this.facts);
    void this.writer.writeAtomic(this.path('facts.json'), factsSnapshot);
    if (opts?.archiveChanged) {
      const archiveSnapshot = JSON.stringify(this.factsArchive);
      void this.writer.writeAtomic(this.path('facts_archive.json'), archiveSnapshot);
    }
    if (commitMsg) this.projectMarkdown(commitMsg);
  }

  savePinned(commitMsg = 'Update pinned memory facts'): void {
    const snap = `${JSON.stringify(this.pinned, null, 2)}\n`;
    void this.writer.writeAtomic(this.path('pinned_facts.json'), snap);
    this.projectMarkdown(commitMsg);
  }

  saveReflections(commitMsg = 'Update memory reflections'): void {
    const snap = JSON.stringify(this.reflections);
    void this.writer.writeAtomic(this.path('reflections.json'), snap);
    this.projectMarkdown(commitMsg);
  }

  savePersona(commitMsg = 'Update long-term persona memory'): void {
    const snap = JSON.stringify(this.persona);
    void this.writer.writeAtomic(this.path('persona.json'), snap);
    this.projectMarkdown(commitMsg);
  }

  saveContradictions(commitMsg?: string): void {
    const snap = `${JSON.stringify(this.contradictions, null, 2)}\n`;
    void this.writer.writeAtomic(this.path('contradictions.json'), snap);
    if (commitMsg) this.projectMarkdown(commitMsg);
  }

  /** Renders a transparent, human-readable Markdown mirror of all durable memory layers. */
  renderMarkdownSnapshot(nowMs = Date.now()): string {
    const lines: string[] = [
      '# 长期记忆快照（MEMORY_SNAPSHOT）',
      '',
      '> 本文件由四层科学记忆引擎自动同步生成并纳入 Git 版本记录，方便你随时查阅与追溯。',
      '',
    ];

    const livePinned = this.getLivePinned(nowMs);
    lines.push('## 一、常驻重要事项与承诺（Pinned Facts）');
    if (livePinned.length === 0) {
      lines.push('- （暂无）');
    } else {
      for (const p of livePinned) {
        lines.push(`- [${p.category}] ${p.text}（记于 ${p.createdAt.slice(0, 10)}，到期 ${p.expiresAt.slice(0, 10)}）`);
      }
    }
    lines.push('');

    lines.push('## 二、长期印象与关系（Persona）');
    const activePersona = this.persona.filter((e) => !e.archived && !e.permanentlySuppressed);
    if (activePersona.length === 0) {
      lines.push('- （暂无）');
    } else {
      for (const entity of ['partner', 'self', 'relationship'] as const) {
        const group = activePersona.filter((e) => e.entity === entity);
        if (group.length === 0) continue;
        lines.push(`### ${ENTITY_LABELS[entity]}`);
        for (const e of group) {
          const lockTag = e.protected ? ' [已锁定]' : '';
          lines.push(`- ${e.text}${lockTag}`);
        }
      }
    }
    lines.push('');

    lines.push('## 三、近期相处反思（Reflections）');
    const activeRefs = this.reflections.filter(
      (r) => !r.permanentlySuppressed && (r.status === 'confirmed' || (r.status === 'pending' && hasUserBacking(r))),
    );
    if (activeRefs.length === 0) {
      lines.push('- （暂无）');
    } else {
      for (const r of activeRefs) {
        const score = evaluateEvidence(r, nowMs).netScore.toFixed(2);
        lines.push(`- [${r.status === 'confirmed' ? '已确认' : '待验证'} | 证据分 ${score}] ${r.text}`);
      }
    }
    lines.push('');

    const openContradictions = this.contradictions.filter((c) => !c.resolved);
    if (openContradictions.length > 0) {
      lines.push('## 四、待审记忆矛盾');
      for (const c of openContradictions) {
        lines.push(`- 旧：${c.existingText} ｜ 新：${c.candidateText}（${c.reason}）`);
      }
      lines.push('');
    }

    return lines.join('\n');
  }

  /** Asynchronously writes `MEMORY_SNAPSHOT.md` into the workspace and triggers optional Git commit hook. */
  projectMarkdown(commitMessage: string): void {
    const ws = this.resolveWorkspaceDir();
    if (!ws) return;
    const content = this.renderMarkdownSnapshot();
    void this.writer.writeAtomic(join(ws, MEMORY_SNAPSHOT_FILE), content).then(() => {
      if (this.onProjectionChanged) {
        void Promise.resolve(this.onProjectionChanged(commitMessage)).catch(() => {});
      }
    }).catch(() => { /* projection failure must never break structured memory persistence */ });
  }

  getWorkshopSnapshot(nowMs = Date.now()): MemoryWorkshopSnapshot {
    const livePinned = this.getLivePinned(nowMs).map((p) => ({ ...p, history: [...p.history] }));
    const activeFacts = this.facts.filter((f) => !f.archived);
    const activeReflections = this.reflections
      .filter((r) => !r.permanentlySuppressed && r.status !== 'archived' && r.status !== 'denied' && r.status !== 'promoted')
      .map(({ embedding: _vec, ...rest }) => ({ ...rest }));
    const activePersona = this.persona
      .filter((p) => !p.archived && !p.permanentlySuppressed)
      .map(({ embedding: _vec, ...rest }) => ({ ...rest, versionHistory: [...rest.versionHistory] }));
    const openContradictions = this.contradictions.filter((c) => !c.resolved).map((c) => ({ ...c }));

    return {
      config: this.getConfig(),
      stats: {
        journalCount: this.journal.length,
        activeFacts: activeFacts.length,
        archivedFacts: this.factsArchive.length,
        livePinned: livePinned.length,
        activeReflections: activeReflections.length,
        activePersona: activePersona.length,
        openContradictions: openContradictions.length,
        lastSynthesisAt: this.cursors.lastSynthesisAt,
        lastIntrospectionAt: this.cursors.lastIntrospectionAt,
        lastRebuttalScanAt: this.cursors.lastRebuttalScanAt,
      },
      pinned: livePinned,
      persona: activePersona,
      reflections: activeReflections,
      facts: activeFacts.slice(-100).reverse().map(({ embedding: _vec, ...rest }) => ({ ...rest })),
      contradictions: openContradictions,
    };
  }
}
