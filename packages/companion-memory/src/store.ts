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
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FileWriteQueue, readFileSafe } from 'companion-runtime';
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

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function isRetryableFsError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && RETRYABLE_FS_CODES.has(code);
}

async function readFileAsyncWithRetry(file: string, maxAttempts = 5): Promise<string> {
  for (let i = 0; ; i++) {
    try {
      return await readFile(file, 'utf8');
    } catch (err) {
      if (i + 1 >= maxAttempts || !isRetryableFsError(err)) throw err;
      await new Promise((r) => setTimeout(r, 20 * (i + 1)));
    }
  }
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (val === null || val === undefined || typeof val === 'boolean') return fallback;
  if (typeof val === 'string' && val.trim() === '') return fallback;
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function finiteNonNegInt(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null;
  return Math.floor(val);
}

function sanitizeMemoryConfig(base: MemoryEngineConfig, patch?: Partial<MemoryEngineConfig>): MemoryEngineConfig {
  if (!patch) return { ...base };
  return {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : base.enabled,
    powerfulMemory: typeof patch.powerfulMemory === 'boolean' ? patch.powerfulMemory : base.powerfulMemory,
    passiveTurnRecall: typeof patch.passiveTurnRecall === 'boolean' ? patch.passiveTurnRecall : base.passiveTurnRecall,
    extractEveryUserTurns: clampInt(patch.extractEveryUserTurns, 1, 20, base.extractEveryUserTurns),
    synthesisMinFacts: clampInt(patch.synthesisMinFacts, 2, 30, base.synthesisMinFacts),
    passiveCooldownTurns: clampInt(patch.passiveCooldownTurns, 1, 20, base.passiveCooldownTurns),
  };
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
  private readonly loadBlockedFiles = new Set<string>();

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

    this.config = sanitizeMemoryConfig(defaultMemoryConfig(), this.readJson<Partial<MemoryEngineConfig>>('config.json', {}));
    const loadedCursors = this.readJson<Partial<MemoryCursors>>('cursors.json', {});
    const { rows, maxSeq } = this.loadJournal();
    this.journal = rows;

    // Migrate legacy index-based cursors seamlessly to monotonic seq (guard against NaN/non-finite corruption)
    const rawLastSeq = finiteNonNegInt(loadedCursors.lastExtractedSeq);
    const rawLegacyIdx = finiteNonNegInt(loadedCursors.lastExtractedJournalIndex);
    const migratedLastSeq = rawLastSeq !== null
      ? rawLastSeq
      : (rawLegacyIdx !== null ? Math.min(maxSeq, rawLegacyIdx) : 0);
    const rawNextSeq = finiteNonNegInt(loadedCursors.nextJournalSeq);
    const nextSeq = Math.max(maxSeq + 1, rawNextSeq !== null && rawNextSeq >= 1 ? rawNextSeq : 1);
    const pendingUserTurns = finiteNonNegInt(loadedCursors.pendingUserTurns) ?? 0;

    this.cursors = {
      lastExtractedSeq: migratedLastSeq,
      nextJournalSeq: nextSeq,
      pendingUserTurns,
      lastSynthesisAt: typeof loadedCursors.lastSynthesisAt === 'string' ? loadedCursors.lastSynthesisAt : null,
      lastIntrospectionAt: typeof loadedCursors.lastIntrospectionAt === 'string' ? loadedCursors.lastIntrospectionAt : null,
      lastRebuttalScanAt: typeof loadedCursors.lastRebuttalScanAt === 'string' ? loadedCursors.lastRebuttalScanAt : null,
      ...(Array.isArray(loadedCursors.rejectedRefinePairs)
        ? { rejectedRefinePairs: loadedCursors.rejectedRefinePairs.filter((s): s is string => typeof s === 'string').slice(-120) }
        : {}),
      ...(Array.isArray(loadedCursors.skippedPromotionIds)
        ? { skippedPromotionIds: loadedCursors.skippedPromotionIds.filter((s): s is string => typeof s === 'string').slice(-100) }
        : {}),
    };

    this.facts = this.readJson<FactRecord[]>('facts.json', []);
    this.factsArchive = this.readJson<FactRecord[]>('facts_archive.json', []);
    this.pinned = this.readJson<PinnedFactRecord[]>('pinned_facts.json', []);
    this.reflections = this.readJson<ReflectionRecord[]>('reflections.json', []);
    this.persona = this.readJson<PersonaEntry[]>('persona.json', []);
    this.contradictions = this.readJson<ContradictionItem[]>('contradictions.json', []);
  }

  private path(name: string): string {
    return join(this.engineDir, name);
  }

  /** True when `name` encountered a filesystem read error at startup and is write-protected against empty-default clobbering. */
  isFileLoadBlocked(name: string): boolean {
    return this.loadBlockedFiles.has(name);
  }

  private readJson<T>(name: string, fallback: T): T {
    const file = this.path(name);
    const res = readFileSafe(file);
    if (res.readError) {
      this.loadBlockedFiles.add(name);
      console.error(`[companion-memory] startup read error for ${file}; blocking overwrite to preserve persisted data:`, res.readError instanceof Error ? res.readError.message : String(res.readError));
      return fallback;
    }
    if (!res.exists || res.content === null) return fallback;
    try {
      return JSON.parse(res.content) as T;
    } catch (err) {
      console.warn(`[companion-memory] failed to parse ${file}; using fallback:`, err instanceof Error ? err.message : String(err));
      return fallback;
    }
  }

  private writeGuarded(name: string, content: string): boolean {
    if (this.loadBlockedFiles.has(name)) {
      console.error(`[companion-memory] refused to overwrite ${name} because startup read failed`);
      return false;
    }
    void this.writer.writeAtomic(this.path(name), content);
    return true;
  }

  private loadJournal(): { rows: JournalRow[]; maxSeq: number } {
    const file = this.path('journal.ndjson');
    try {
      const res = readFileSafe(file);
      if (res.readError) {
        this.loadBlockedFiles.add('journal.ndjson');
        console.error('[companion-memory] startup read error for journal.ndjson; blocking compaction overwrite:', res.readError instanceof Error ? res.readError.message : String(res.readError));
        return { rows: [], maxSeq: 0 };
      }
      if (!res.exists || res.content === null) return { rows: [], maxSeq: 0 };
      const lines = res.content.split(/\r?\n/).filter(Boolean);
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
      // Compact oversized on-disk journal asynchronously so startup reads stay bounded
      if (lines.length > MAX_JOURNAL_IN_MEMORY * 2) {
        const compacted = trimmed.map((r) => JSON.stringify(r)).join('\n') + (trimmed.length ? '\n' : '');
        void this.writer.writeAtomic(file, compacted);
      }
      return { rows: trimmed, maxSeq };
    } catch (err) {
      console.warn('[companion-memory] failed to read journal.ndjson:', err instanceof Error ? err.message : String(err));
      return { rows: [], maxSeq: 0 };
    }
  }

  /** Returns the current write watermark for pairing with `flushStrictSince()`. */
  markSeq(): number {
    return this.writer.markSeq();
  }

  /** Awaits all pending asynchronous disk writes in FIFO order (non-throwing, for shutdown). */
  flush(): Promise<void> {
    return this.writer.flush();
  }

  /** Awaits all pending disk writes and rejects if any write failed (for explicit user mutations). */
  flushStrict(): Promise<void> {
    return this.writer.flushStrict();
  }

  /** Awaits all pending disk writes and rejects if any write since `sinceSeq` failed. */
  flushStrictSince(sinceSeq: number): Promise<void> {
    return this.writer.flushStrictSince(sinceSeq);
  }

  getConfig(): MemoryEngineConfig { return { ...this.config }; }
  setConfig(patch: Partial<MemoryEngineConfig>): MemoryEngineConfig {
    this.config = sanitizeMemoryConfig(this.config, patch);
    this.writeGuarded('config.json', `${JSON.stringify(this.config, null, 2)}\n`);
    return this.getConfig();
  }

  getCursors(): MemoryCursors { return { ...this.cursors }; }
  saveCursors(next: MemoryCursors): void {
    const lastExtractedSeq = finiteNonNegInt(next.lastExtractedSeq) ?? this.cursors.lastExtractedSeq;
    const nextJournalSeq = Math.max(1, finiteNonNegInt(next.nextJournalSeq) ?? this.cursors.nextJournalSeq);
    const pendingUserTurns = finiteNonNegInt(next.pendingUserTurns) ?? this.cursors.pendingUserTurns;
    this.cursors = {
      ...next,
      lastExtractedSeq,
      nextJournalSeq,
      pendingUserTurns,
    };
    this.writeGuarded('cursors.json', `${JSON.stringify(this.cursors, null, 2)}\n`);
  }

  /** Appends a journal row, assigning a strictly monotonic `seq` unaffected by in-memory ring-buffer trims. */
  appendJournal(row: Omit<JournalRow, 'seq'> & { seq?: number }): JournalRow {
    const seq = typeof row.seq === 'number' && Number.isFinite(row.seq) && row.seq >= this.cursors.nextJournalSeq
      ? Math.floor(row.seq)
      : this.cursors.nextJournalSeq;
    const full: JournalRow = { ...row, seq };
    this.cursors.nextJournalSeq = seq + 1;
    this.journal.push(full);
    if (!this.loadBlockedFiles.has('journal.ndjson')) {
      void this.writer.append(this.path('journal.ndjson'), `${JSON.stringify(full)}\n`);
    }
    if (this.journal.length > MAX_JOURNAL_IN_MEMORY) {
      const drop = this.journal.length - MAX_JOURNAL_IN_MEMORY;
      this.journal.splice(0, drop);
      if (this.journal.length > 0 && seq % 500 === 0 && !this.loadBlockedFiles.has('journal.ndjson')) {
        const compacted = this.journal.map((r) => JSON.stringify(r)).join('\n') + '\n';
        void this.writer.writeAtomic(this.path('journal.ndjson'), compacted);
      }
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
    try {
      const res = readFileSafe(file);
      if (res.readError) throw res.readError;
      if (!res.exists || res.content === null) return [];
      const lines = res.content.split(/\r?\n/).filter(Boolean);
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
    } catch (err) {
      console.warn('[companion-memory] failed to read outbox.ndjson:', err instanceof Error ? err.message : String(err));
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
    // Compact JSON prevents multi-MB pretty-printed embedding arrays; cap archive to prevent unbounded disk/Git growth
    if (opts?.archiveChanged && this.factsArchive.length > 1500) {
      this.factsArchive.splice(0, this.factsArchive.length - 1500);
    }
    const factsSnapshot = JSON.stringify(this.facts);
    this.writeGuarded('facts.json', factsSnapshot);
    if (opts?.archiveChanged) {
      const archiveSnapshot = JSON.stringify(this.factsArchive);
      this.writeGuarded('facts_archive.json', archiveSnapshot);
    }
    if (commitMsg) this.projectMarkdown(commitMsg);
  }

  savePinned(commitMsg = 'Update pinned memory facts', nowMs = Date.now()): void {
    // Prune expired entries in place so `pinned_facts.json` never grows unbounded and held references remain valid
    const live = this.pinned.filter((p) => {
      const exp = Date.parse(p.expiresAt);
      return Number.isFinite(exp) && exp > nowMs;
    });
    if (live.length !== this.pinned.length) {
      this.pinned.splice(0, this.pinned.length, ...live);
    }
    const snap = `${JSON.stringify(this.pinned, null, 2)}\n`;
    this.writeGuarded('pinned_facts.json', snap);
    this.projectMarkdown(commitMsg);
  }

  saveReflections(commitMsg = 'Update memory reflections', opts?: { project?: boolean }): void {
    // Keep all active reflections + bounded suppressed & historical archived/denied/promoted reflections (trim IN PLACE)
    const active = this.reflections.filter((r) => !r.permanentlySuppressed && (r.status === 'pending' || r.status === 'confirmed'));
    const suppressed = this.reflections.filter((r) => r.permanentlySuppressed);
    const hist = this.reflections.filter((r) => !r.permanentlySuppressed && r.status !== 'pending' && r.status !== 'confirmed');
    if (suppressed.length > 200 || hist.length > 200) {
      this.reflections.splice(0, this.reflections.length, ...active, ...suppressed.slice(-200), ...hist.slice(-200));
    }
    const snap = JSON.stringify(this.reflections);
    this.writeGuarded('reflections.json', snap);
    if (opts?.project !== false) this.projectMarkdown(commitMsg);
  }

  savePersona(commitMsg = 'Update long-term persona memory', opts?: { project?: boolean }): void {
    // Keep all active persona entries + bounded archived/permanentlySuppressed history (trim IN PLACE)
    const active = this.persona.filter((p) => !p.archived && !p.permanentlySuppressed);
    const hist = this.persona.filter((p) => p.archived || p.permanentlySuppressed);
    if (hist.length > 200) {
      this.persona.splice(0, this.persona.length, ...active, ...hist.slice(-200));
    }
    const snap = JSON.stringify(this.persona);
    this.writeGuarded('persona.json', snap);
    if (opts?.project !== false) this.projectMarkdown(commitMsg);
  }

  saveContradictions(commitMsg?: string): void {
    const open = this.contradictions.filter((c) => !c.resolved);
    const resolved = this.contradictions.filter((c) => c.resolved);
    if (resolved.length > 50) {
      this.contradictions.splice(0, this.contradictions.length, ...open, ...resolved.slice(-50));
    }
    const snap = `${JSON.stringify(this.contradictions, null, 2)}\n`;
    this.writeGuarded('contradictions.json', snap);
    if (commitMsg) this.projectMarkdown(commitMsg);
  }

  /** Clears cached embeddings whose dimension mismatches the active embedding model so backfill re-embeds them cleanly. */
  clearEmbeddingsForDimensionMismatch(expectedDim: number): number {
    if (!Number.isInteger(expectedDim) || expectedDim <= 0) return 0;
    let clearedFacts = 0;
    let clearedRefs = 0;
    let clearedPersona = 0;
    for (const f of this.facts) {
      if (f.embedding?.length && f.embedding.length !== expectedDim) {
        delete f.embedding;
        clearedFacts += 1;
      }
    }
    for (const r of this.reflections) {
      if (r.embedding?.length && r.embedding.length !== expectedDim) {
        delete r.embedding;
        clearedRefs += 1;
      }
    }
    for (const p of this.persona) {
      if (p.embedding?.length && p.embedding.length !== expectedDim) {
        delete p.embedding;
        clearedPersona += 1;
      }
    }
    if (clearedFacts > 0) this.saveFacts();
    if (clearedRefs > 0) this.saveReflections(undefined, { project: false });
    if (clearedPersona > 0) this.savePersona(undefined, { project: false });
    return clearedFacts + clearedRefs + clearedPersona;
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

  /** Serializes structured memory layers (compact, without bulky embeddings) into `<workspace>/.companion-state/memory-state.json` for atomic Git snapshots. */
  private renderWorkspaceStateSnapshot(): string {
    const stripVec = <T extends { embedding?: number[] }>(arr: readonly T[]) =>
      arr.map(({ embedding: _v, ...rest }) => rest);
    return `${JSON.stringify({
      version: 1,
      savedAt: new Date().toISOString(),
      pinned: this.pinned,
      facts: stripVec(this.facts),
      factsArchive: stripVec(this.factsArchive.slice(-1500)),
      reflections: stripVec(this.reflections),
      persona: stripVec(this.persona),
      contradictions: this.contradictions,
    })}\n`;
  }

  /**
   * Restores all 4 structured memory layers from `<workspace>/.companion-state/memory-state.json`
   * after a Git workspace rollback (fully async; also resets stale pipeline cursors).
   */
  async restoreFromWorkspaceSnapshot(): Promise<boolean> {
    const ws = this.resolveWorkspaceDir();
    if (!ws) return false;
    const stateFile = join(ws, '.companion-state', 'memory-state.json');
    let nextPinned: PinnedFactRecord[] = [];
    let nextFacts: FactRecord[] = [];
    let nextFactsArchive: FactRecord[] = [];
    let nextReflections: ReflectionRecord[] = [];
    let nextPersona: PersonaEntry[] = [];
    let nextContradictions: ContradictionItem[] = [];
    try {
      const raw = await readFileAsyncWithRetry(stateFile);
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        console.warn('[companion-memory] invalid workspace memory-state.json (expected object)');
        return false;
      }
      const rec = parsed as {
        pinned?: PinnedFactRecord[];
        facts?: FactRecord[];
        factsArchive?: FactRecord[];
        reflections?: ReflectionRecord[];
        persona?: PersonaEntry[];
        contradictions?: ContradictionItem[];
      };
      nextPinned = Array.isArray(rec.pinned) ? rec.pinned : [];
      nextFacts = Array.isArray(rec.facts) ? rec.facts : [];
      nextFactsArchive = Array.isArray(rec.factsArchive) ? rec.factsArchive : [];
      nextReflections = Array.isArray(rec.reflections) ? rec.reflections : [];
      nextPersona = Array.isArray(rec.persona) ? rec.persona : [];
      nextContradictions = Array.isArray(rec.contradictions) ? rec.contradictions : [];
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT') {
        // Non-ENOENT errors (EACCES, EPERM, EBUSY, invalid JSON) must NEVER wipe in-memory or on-disk memory layers
        console.warn('[companion-memory] failed to restore workspace memory-state.json:', err instanceof Error ? err.message : String(err));
        return false;
      }
      // Rolling back to a commit before any memory state snapshot existed restores an empty structured memory state
    }

    const prev = {
      pinned: this.pinned,
      facts: this.facts,
      factsArchive: this.factsArchive,
      reflections: this.reflections,
      persona: this.persona,
      contradictions: this.contradictions,
      cursors: this.cursors,
    };
    const sinceSeq = this.writer.markSeq();
    this.pinned = nextPinned;
    this.facts = nextFacts;
    this.factsArchive = nextFactsArchive;
    this.reflections = nextReflections;
    this.persona = nextPersona;
    this.contradictions = nextContradictions;
    // Reset stale pipeline cursors (`rejectedRefinePairs`, `skippedPromotionIds`, periodic timestamps) after rollback
    this.saveCursors({
      ...this.cursors,
      lastSynthesisAt: null,
      lastIntrospectionAt: null,
      lastRebuttalScanAt: null,
      rejectedRefinePairs: [],
      skippedPromotionIds: [],
    });
    this.writer.writeAtomic(this.path('pinned_facts.json'), `${JSON.stringify(this.pinned, null, 2)}\n`);
    this.writer.writeAtomic(this.path('facts.json'), JSON.stringify(this.facts));
    this.writer.writeAtomic(this.path('facts_archive.json'), JSON.stringify(this.factsArchive));
    this.writer.writeAtomic(this.path('reflections.json'), JSON.stringify(this.reflections));
    this.writer.writeAtomic(this.path('persona.json'), JSON.stringify(this.persona));
    this.writer.writeAtomic(this.path('contradictions.json'), `${JSON.stringify(this.contradictions, null, 2)}\n`);
    try {
      await this.writer.flushStrictSince(sinceSeq);
      for (const f of ['pinned_facts.json', 'facts.json', 'facts_archive.json', 'reflections.json', 'persona.json', 'contradictions.json']) {
        this.loadBlockedFiles.delete(f);
      }
      return true;
    } catch (err) {
      // Restore previous in-memory view on disk write failure to avoid silent split-brain
      this.pinned = prev.pinned;
      this.facts = prev.facts;
      this.factsArchive = prev.factsArchive;
      this.reflections = prev.reflections;
      this.persona = prev.persona;
      this.contradictions = prev.contradictions;
      this.cursors = prev.cursors;
      console.warn('[companion-memory] failed to persist restored memory state to disk:', err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  /** Asynchronously writes `MEMORY_SNAPSHOT.md` + `.companion-state/memory-state.json` into the workspace and triggers optional Git commit hook only after writes succeed. */
  projectMarkdown(commitMessage: string): void {
    const ws = this.resolveWorkspaceDir();
    if (!ws) return;
    for (const f of ['facts.json', 'facts_archive.json', 'pinned_facts.json', 'reflections.json', 'persona.json', 'contradictions.json']) {
      if (this.loadBlockedFiles.has(f)) {
        console.error(`[companion-memory] skipping workspace projection because ${f} failed to load on startup`);
        return;
      }
    }
    const content = this.renderMarkdownSnapshot();
    const stateJson = this.renderWorkspaceStateSnapshot();
    const statePath = join(ws, '.companion-state', 'memory-state.json');
    const mark = this.writer.markSeq();
    void this.writer.writeAtomic(statePath, stateJson);
    void this.writer.writeAtomic(join(ws, MEMORY_SNAPSHOT_FILE), content);
    void this.writer.flushStrictSince(mark).then(() => {
      if (this.onProjectionChanged) {
        void Promise.resolve(this.onProjectionChanged(commitMessage)).catch((err) => {
          console.warn('[companion-memory] workspace projection hook failed:', err instanceof Error ? err.message : String(err));
        });
      }
    }, (err) => {
      console.warn('[companion-memory] failed to project workspace memory files; skipping projection hook:', err instanceof Error ? err.message : String(err));
    });
  }

  getWorkshopSnapshot(nowMs = Date.now()): MemoryWorkshopSnapshot {
    const livePinned = this.getLivePinned(nowMs).map((p) => ({ ...p, history: [...p.history] }));
    const activeFacts = this.facts.filter((f) => !f.archived);
    const nonPromotedReflections = this.reflections
      .filter((r) => !r.permanentlySuppressed && r.status !== 'archived' && r.status !== 'denied' && r.status !== 'promoted');
    const promotedReflections = this.reflections
      .filter((r) => !r.permanentlySuppressed && r.status === 'promoted')
      .slice(-30);
    const visibleReflections = [...nonPromotedReflections, ...promotedReflections]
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
        activeReflections: nonPromotedReflections.length,
        activePersona: activePersona.length,
        openContradictions: openContradictions.length,
        lastSynthesisAt: this.cursors.lastSynthesisAt,
        lastIntrospectionAt: this.cursors.lastIntrospectionAt,
        lastRebuttalScanAt: this.cursors.lastRebuttalScanAt,
      },
      pinned: livePinned,
      persona: activePersona,
      reflections: visibleReflections,
      facts: activeFacts.slice(-100).reverse().map(({ embedding: _vec, ...rest }) => ({ ...rest })),
      contradictions: openContradictions,
    };
  }
}
