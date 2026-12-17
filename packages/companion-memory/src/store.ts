/**
 * Atomic JSON + append-only NDJSON storage and transparent Markdown/Git projection.
 *
 * Bridges N.E.K.O.'s structured 4-layer memory engine with Coopanion's transparent workspace:
 * - Structured machine state lives in `<dataDir>/memory-engine/*.json` & `journal.ndjson`.
 * - Every mutation automatically projects a clean human-readable `<workspaceDir>/MEMORY_SNAPSHOT.md`
 *   and invokes `onProjectionChanged(message)` so Coopanion's Git workspace commits a versioned snapshot.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFile } from 'companion-runtime';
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
    this.cursors = {
      lastExtractedJournalIndex: 0,
      pendingUserTurns: 0,
      lastSynthesisAt: null,
      lastIntrospectionAt: null,
      ...readJson<Partial<MemoryCursors>>(this.path('cursors.json'), {}),
    };
    this.journal = this.loadJournal();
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

  private loadJournal(): JournalRow[] {
    const file = this.path('journal.ndjson');
    if (!existsSync(file)) return [];
    try {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
      const out: JournalRow[] = [];
      for (const line of lines) {
        try { out.push(JSON.parse(line) as JournalRow); } catch { /* skip corrupt tail line */ }
      }
      return out.length > MAX_JOURNAL_IN_MEMORY ? out.slice(-MAX_JOURNAL_IN_MEMORY) : out;
    } catch {
      return [];
    }
  }

  getConfig(): MemoryEngineConfig { return { ...this.config }; }
  setConfig(patch: Partial<MemoryEngineConfig>): MemoryEngineConfig {
    this.config = { ...this.config, ...patch };
    atomicWriteFile(this.path('config.json'), `${JSON.stringify(this.config, null, 2)}\n`);
    return this.getConfig();
  }

  getCursors(): MemoryCursors { return { ...this.cursors }; }
  saveCursors(next: MemoryCursors): void {
    this.cursors = { ...next };
    atomicWriteFile(this.path('cursors.json'), `${JSON.stringify(this.cursors, null, 2)}\n`);
  }

  appendJournal(row: JournalRow): number {
    this.journal.push(row);
    appendFileSync(this.path('journal.ndjson'), `${JSON.stringify(row)}\n`, 'utf8');
    if (this.journal.length > MAX_JOURNAL_IN_MEMORY) {
      const drop = this.journal.length - MAX_JOURNAL_IN_MEMORY;
      this.journal.splice(0, drop);
      this.cursors.lastExtractedJournalIndex = Math.max(0, this.cursors.lastExtractedJournalIndex - drop);
      this.saveCursors(this.cursors);
    }
    return this.journal.length;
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

  saveFacts(commitMsg?: string): void {
    // Compact JSON prevents multi-MB pretty-printed embedding arrays
    atomicWriteFile(this.path('facts.json'), JSON.stringify(this.facts));
    atomicWriteFile(this.path('facts_archive.json'), JSON.stringify(this.factsArchive));
    if (commitMsg) this.projectMarkdown(commitMsg);
  }

  savePinned(commitMsg = 'Update pinned memory facts'): void {
    atomicWriteFile(this.path('pinned_facts.json'), `${JSON.stringify(this.pinned, null, 2)}\n`);
    this.projectMarkdown(commitMsg);
  }

  saveReflections(commitMsg = 'Update memory reflections'): void {
    atomicWriteFile(this.path('reflections.json'), JSON.stringify(this.reflections));
    this.projectMarkdown(commitMsg);
  }

  savePersona(commitMsg = 'Update long-term persona memory'): void {
    atomicWriteFile(this.path('persona.json'), JSON.stringify(this.persona));
    this.projectMarkdown(commitMsg);
  }

  saveContradictions(commitMsg?: string): void {
    atomicWriteFile(this.path('contradictions.json'), `${JSON.stringify(this.contradictions, null, 2)}\n`);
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

  /** Writes `MEMORY_SNAPSHOT.md` into the workspace and triggers optional Git commit hook. */
  projectMarkdown(commitMessage: string): void {
    const ws = this.resolveWorkspaceDir();
    if (!ws) return;
    try {
      const content = this.renderMarkdownSnapshot();
      atomicWriteFile(join(ws, MEMORY_SNAPSHOT_FILE), content);
      void Promise.resolve(this.onProjectionChanged?.(commitMessage)).catch(() => {});
    } catch { /* projection failure must never break structured memory persistence */ }
  }

  getWorkshopSnapshot(nowMs = Date.now()): MemoryWorkshopSnapshot {
    const livePinned = this.getLivePinned(nowMs);
    const activeFacts = this.facts.filter((f) => !f.archived);
    const activeReflections = this.reflections.filter((r) => !r.permanentlySuppressed && r.status !== 'archived' && r.status !== 'denied');
    const activePersona = this.persona.filter((p) => !p.archived && !p.permanentlySuppressed);
    const openContradictions = this.contradictions.filter((c) => !c.resolved);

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
      },
      pinned: livePinned,
      persona: activePersona,
      reflections: activeReflections,
      facts: activeFacts.slice(-100).reverse(),
      contradictions: openContradictions,
    };
  }
}
