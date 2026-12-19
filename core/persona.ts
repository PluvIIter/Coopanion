/**
 * Coo's Persona: Cortico's Cormini with five changes for the desktop pet.
 *
 * - `PARTNER.md` in the workspace goes into the system prefix whole (Cormini's partner segment), after a
 *   standing line asking Coo to keep it short and put details under `partner/`, and cannot be deleted with
 *   `delete_file`, as `CONSTITUTION.md` cannot.
 * - The prefix says how Coo keeps its workspace (`MEMORY_NOTE`, Cormini's memory segment, before the workspace
 *   listing): files named for what they hold, duplicates merged when found, promises and unfinished things in
 *   `todo.md`, dated when tied to a time, older parts moved into `archive/`, which the listing shows as one line.
 * - Every write Coo makes to its workspace is committed to the workspace's Git repository, one commit
 *   per tool call, so the workspace has a history to look back on and go back to. `blobs/` is left out
 *   of the repository. Without Git (`gitInstalled`) the files are written all the same.
 * - Each delivered batch opens with a line counting its events and giving their date and time span, so the date
 *   is in the context after a handoff too.
 * - The lines the Persona itself puts into the context (a session opening, new events, a World
 *   switched, context pressure, the handoff, the round cap, stalls) and its workspace listing are in
 *   English whatever the app language; Coo is told which language to talk in by the desktop-pet World.
 *
 * Cortico is staged at build time and the bots are not part of its module paths, so the base class is
 * passed in: the app loads it from the staged Cortico (`companion.ts`), the tests from vendor/cortico.
 */
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { BlobInput, EventEnvelope, IncompleteTurnContext, SessionOpeningReason, ToolDef, ToolTag, WorldLifecycleEvent } from 'cortico/core/types.ts';
import { readTextFile } from 'cortico/core/util.ts';
import type { Cormini } from '../vendor/cortico/bots/cormini/persona/persona.ts';
import type { CommitInfo, GitAuthor, WorkspaceGit } from '../vendor/cortico/bots/cormini/persona/workspaceGit.ts';

/** Decoupled hook contract fulfilled by `CompanionBrainWorld` via Cortico's native Persona lifecycle. */
export interface CompanionBrainBridge {
  readonly id: string;
  readonly isRunning: boolean;
  /** Called once per delivered event batch inside `Persona.onDelivery`, before the batch enters context. */
  handleDelivery(
    events: readonly EventEnvelope[],
    injectInternal: (text: string, kind?: string, blobs?: BlobInput[]) => void,
  ): Promise<void>;
  /** Called ONLY after `pet_say` / `pet_ask` succeeds without `failed: true`. */
  onAssistantSpeechDelivered(script: string, toolName?: string, opts?: { engaged?: boolean }): void;
  /** Called when a turn or batch ends to schedule due maintenance. */
  onBatchOrTurnEnded(scheduleMaintenance?: boolean): void;
}

/** Decoupled hook contract fulfilled by `ProactiveWorld` (`world:proactive`). */
export interface ProactiveBridge {
  readonly id: string;
  readonly isRunning: boolean;
  handleDelivery(
    events: readonly EventEnvelope[],
    injectInternal: (text: string, kind?: string, blobs?: BlobInput[]) => void,
  ): Promise<void>;
  isPureProactiveBatch(): boolean;
  validateProactiveSpeech(script: string): string | null;
  onAssistantSpeechDelivered(script: string): void;
  onBatchOrTurnEnded(): void;
}

/** The workspace file that goes into the prefix as Coo's notes on the person. */
export const PARTNER_FILE = 'PARTNER.md';
/** The workspace directory for details about the person that PARTNER.md leaves out; Coo reads them when needed. */
export const PARTNER_DIR = 'partner';
/** Heads the partner segment: the segment is the whole file on every request, so its length is paid each time. */
export const PARTNER_NOTE = `${PARTNER_FILE} in your workspace, below, is read in full on every request. Keep it a short, distilled portrait `
  + `of the person: merge or drop what is outdated. Put stories, logs and longer notes in files under ${PARTNER_DIR}/ and read them `
  + 'when needed.';
/** The workspace file for what Coo promised and what it left unfinished. */
export const TODO_FILE = 'todo.md';
/** The workspace directory for what Coo has set aside; the prefix listing shows it as one line. */
export const ARCHIVE_DIR = 'archive';
/** Goes into the prefix right before the workspace listing, where the file names are all Coo sees of its files. */
export const MEMORY_NOTE = [
  'How you keep your workspace:',
  '- One subject per file, named for what it holds, specific enough that the name alone tells you whether to open it '
    + '(partner/food-likes-and-dislikes.md, not partner/notes2.md).',
  '- Before starting a file, look for one on the same subject with glob_files or grep_files and change that one. '
    + 'When a fact changes, rewrite it where it stands; delete what is no longer true.',
  '- When two files turn out to hold the same thing, merge them into one there and then and delete the other.',
  `- What you promised the person and what you left unfinished go in ${TODO_FILE}, each with the date it came up; `
    + 'for one due at a set time, also set an alarm. Take an entry out once it is done.',
  '- Anything tied to a time has its date in the name: a running log one file per month (log/2026-10.md), one day\'s events by the day. '
    + 'Inside files, write dates as dates (2026-11-09), not "today" or "tomorrow": you will read them on another day. '
    + 'Each batch of new events comes with its date.',
  `- When a file grows long, move its older lines into ${ARCHIVE_DIR}/ with move_file (offset and limit); move finished files `
    + `and folders there whole. ${ARCHIVE_DIR}/ shows below as one line, and grep_files still searches it.`,
].join('\n');
/** Commits of Coo's own writes. */
export const AUTHOR_COO: GitAuthor = { name: 'coo', email: 'coo@persona.local' };
/** Commits the app makes on its own: the snapshot at start. */
export const AUTHOR_APP: GitAuthor = { name: 'coopanion', email: 'app@persona.local' };
/** What the workspace's `.gitignore` holds besides Cormini's own line: the binaries Coo saves stay out of the history. */
const IGNORED = 'blobs/';
/** Tags made by `snapshot`: the workspace as each version of the app first found it. */
export const SNAPSHOT_TAG = (version: string) => `start-${version}`;

/** Write tools and the receipt each starts with when it succeeded (Cormini's workspaceTools.ts and blobs.ts). */
const WRITES: Record<string, { ok: string; verb: string }> = {
  write_file: { ok: '[written] ', verb: 'wrote' },
  edit_file: { ok: '[edited] ', verb: 'edited' },
  append_file: { ok: '[appended] ', verb: 'appended to' },
  delete_file: { ok: '[deleted] ', verb: 'deleted' },
  move_file: { ok: '[moved] ', verb: 'moved' },
  save_blob: { ok: '[saved] ', verb: 'saved' },
};

/**
 * Takes `path` out of the repository at `dir` and leaves the files: a workspace may have committed `blobs/`
 * before it was ignored. Git variables that would point the call at another repository are dropped, as
 * WorkspaceGit drops them.
 */
function untrack(dir: string, path: string): void {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX)$/i.test(k)));
  execFileSync('git', ['-C', dir, '-c', 'safe.directory=*', 'rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '--', path], { cwd: dir, env, stdio: 'ignore' });
}

/**
 * Puts the partner notes where this Persona reads them. Top-level entries whose names differ from `PARTNER.md` or
 * `partner/` only in letter case (possible on a case-sensitive file system) are merged in: such a file is renamed to
 * PARTNER.md, or appended to it under a line naming it when PARTNER.md exists; such a directory's entries move into
 * partner/. A file named `partner` moves into the directory as `partner/partner`. partner/ exists afterwards.
 * Returns whether anything moved.
 */
export function arrangePartner(dir: string): boolean {
  let moved = false;
  const names = () => readdirSync(dir);
  for (const name of names()) {
    if (name === PARTNER_FILE || name.toLowerCase() !== PARTNER_FILE.toLowerCase() || !statSync(join(dir, name)).isFile()) continue;
    if (names().includes(PARTNER_FILE)) {
      appendFileSync(join(dir, PARTNER_FILE), `

--- merged from ${name} ---
${readTextFile(join(dir, name))}`, 'utf8');
      unlinkSync(join(dir, name));
    } else {
      renameSync(join(dir, name), join(dir, PARTNER_FILE));
    }
    moved = true;
  }
  const target = join(dir, PARTNER_DIR);
  if (names().includes(PARTNER_DIR) && statSync(target).isFile()) {
    const held = join(dir, `${PARTNER_DIR}.moving`);
    renameSync(target, held);
    mkdirSync(target);
    renameSync(held, join(target, PARTNER_DIR));
    moved = true;
  }
  for (const name of names()) {
    if (name === PARTNER_DIR || name.toLowerCase() !== PARTNER_DIR || !statSync(join(dir, name)).isDirectory()) continue;
    if (!names().includes(PARTNER_DIR)) {
      renameSync(join(dir, name), target);
    } else {
      for (const entry of readdirSync(join(dir, name))) {
        const free = existsSync(join(target, entry)) ? `${name}-${entry}` : entry;
        renameSync(join(dir, name, entry), join(target, free));
      }
      rmdirSync(join(dir, name));
    }
    moved = true;
  }
  mkdirSync(target, { recursive: true });
  return moved;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** `YYYY-MM-DD Ddd` and `HH:MM` of an event's `ts`, in the offset it carries: the deployment's local time. */
function wallClock(ts: string): { day: string; time: string } {
  const day = ts.slice(0, 10);
  const [y, m, d] = day.split('-').map(Number);
  return { day: `${day} ${WEEKDAYS[new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay()]}`, time: ts.slice(11, 16) };
}

/**
 * The line that opens a delivered batch: how many external events it holds and when they happened, from the
 * earliest to the latest `ts` (delivery order is not time order), with the date on every batch.
 */
export function deliveryLine(events: readonly EventEnvelope[]): string {
  const times = events.map((e) => e.ts).sort((a, b) => Date.parse(a) - Date.parse(b));
  const first = wallClock(times[0]!);
  const last = wallClock(times[times.length - 1]!);
  const when = first.day !== last.day ? `${first.day} ${first.time} – ${last.day} ${last.time}`
    : first.time === last.time ? `${first.day} ${first.time}` : `${first.day} ${first.time}–${last.time}`;
  return `[system] ${events.length} new event${events.length === 1 ? '' : 's'}, ${when}.`;
}

/** Coo's Persona class on `Base`, Cormini as the staged Cortico has it. */
export function coopanionPersona(Base: typeof Cormini) {
  return class CoopanionPersona extends Base {
    /** Commits wait for the one before: Git's index takes one writer, and a turn often writes several files. */
    private commits: Promise<unknown> = Promise.resolve();
    private brainProvider: (() => CompanionBrainBridge | null) | null = null;
    private brainVisibleCheck: (() => boolean) | null = null;
    private proactiveProvider: (() => ProactiveBridge | null) | null = null;
    private proactiveVisibleCheck: (() => boolean) | null = null;
    private speechHooks: {
      beginSay?: () => unknown;
      onSpoken?: (script: string, meta?: { tool: string; sayToken?: unknown }) => void;
      onSayUnspoken?: (sayToken?: unknown) => void;
      onUserInteracted?: () => void;
      crossLanguageSpeech?: () => { language: string; languageName: string; style: string } | null;
    } | null = null;
    private visionDeliveryHook: ((
      events: readonly EventEnvelope[],
      injectInternal: (text: string, kind?: string, blobs?: BlobInput[]) => void,
    ) => Promise<void>) | null = null;

    /** Attaches the companion brain bridge cleanly using native Persona hooks (zero Core monkey-patching). */
    setBrainBridge(provider: () => CompanionBrainBridge | null, isVisible?: () => boolean): void {
      this.brainProvider = provider;
      this.brainVisibleCheck = isVisible ?? null;
    }

    /** Attaches the independent `world:proactive` bridge cleanly. */
    setProactiveBridge(provider: () => ProactiveBridge | null, isVisible?: () => boolean): void {
      this.proactiveProvider = provider;
      this.proactiveVisibleCheck = isVisible ?? null;
    }

    /** Attaches independent TTS speech/interruption hooks so `world:tts` works even if `world:companion-brain` is disabled. */
    setSpeechHooks(hooks: {
      beginSay?: () => unknown;
      onSpoken?: (script: string, meta?: { tool: string; sayToken?: unknown }) => void;
      onSayUnspoken?: (sayToken?: unknown) => void;
      onUserInteracted?: () => void;
      crossLanguageSpeech?: () => { language: string; languageName: string; style: string } | null;
    }): void {
      this.speechHooks = hooks;
    }

    /** Attaches independent Screen Vision delivery hook so `world:screen-vision` works even if `world:companion-brain` is disabled. */
    setVisionDeliveryHook(
      hook: ((events: readonly EventEnvelope[], injectInternal: (text: string, kind?: string, blobs?: BlobInput[]) => void) => Promise<void>) | null,
    ): void {
      this.visionDeliveryHook = hook;
    }

    private activeBrain(): CompanionBrainBridge | null {
      const b = this.brainProvider?.() ?? null;
      if (!b || !b.isRunning) return null;
      if (this.brainVisibleCheck && !this.brainVisibleCheck()) return null;
      return b;
    }

    private activeProactive(): ProactiveBridge | null {
      const p = this.proactiveProvider?.() ?? null;
      if (!p || !p.isRunning) return null;
      if (this.proactiveVisibleCheck && !this.proactiveVisibleCheck()) return null;
      return p;
    }

    private get git(): WorkspaceGit {
      return this.memory.git;
    }

    /** Whether Git runs here, so the workspace has a history. */
    gitAvailable(): boolean {
      return this.git.available();
    }

    private runGitAsync(args: string[], timeoutMs = 10_000): Promise<string> {
      return new Promise((resolve, reject) => {
        const env = Object.fromEntries(Object.entries(process.env)
          .filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX)$/i.test(k)));
        execFile(
          'git',
          ['-C', this.memoryDir, '-c', 'safe.directory=*', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args],
          {
            cwd: this.memoryDir,
            env,
            encoding: 'utf8',
            timeout: timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
          },
          (err, stdout) => {
            if (err) reject(err);
            else resolve(stdout);
          },
        );
      });
    }

    /** Awaits any in-flight Git commits (bounded) so graceful shutdown never orphans `.git/index.lock`. */
    async flushCommits(timeoutMs = 5_000): Promise<void> {
      await Promise.race([
        this.commits.then(() => undefined, () => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, timeoutMs);
          t.unref();
        }),
      ]);
    }

    /** Serializes a Git commit for external memory projections (e.g. MEMORY_SNAPSHOT.md + `.companion-state/`). */
    commitProjection(message: string): Promise<void> {
      if (!this.git.available()) return Promise.resolve();
      const run = async () => {
        if (!existsSync(join(this.memoryDir, '.git'))) this.git.ensureRepo();
        await this.git.commitAllAsync(message, AUTHOR_APP);
      };
      this.commits = this.commits.then(run, run);
      return this.commits.then(() => undefined, () => undefined);
    }

    /** Lists recent Git commits/snapshots asynchronously without blocking the Core event loop. */
    async listGitSnapshots(limit = 30): Promise<{ available: boolean; commits: CommitInfo[]; tags: Array<{ name: string; hash: string; date: string; message: string }> }> {
      if (!this.git.available() || !existsSync(join(this.memoryDir, '.git'))) {
        return { available: false, commits: [], tags: [] };
      }
      try {
        const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
        const [logRaw, tagRaw] = await Promise.all([
          this.runGitAsync(['log', `-n${safeLimit}`, '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e'], 5_000).catch(() => ''),
          this.runGitAsync(
            ['for-each-ref', '--sort=-creatordate', '--format=%(refname:short)%x1f%(if)%(*objectname:short)%(then)%(*objectname:short)%(else)%(objectname:short)%(end)%x1f%(creatordate:iso-strict)%x1f%(contents:subject)%x1e', 'refs/tags'],
            5_000,
          ).catch(() => ''),
        ]);
        const commits: CommitInfo[] = logRaw
          .split('\x1e')
          .map((rec) => rec.trim())
          .filter(Boolean)
          .map((rec) => {
            const [fullHash = '', hash = '', author = '', email = '', date = '', message = ''] = rec.split('\x1f');
            return { hash, fullHash, author, email, date, message };
          })
          .filter((c) => Boolean(c.hash));
        const tags = tagRaw
          .split('\x1e')
          .map((rec) => rec.trim())
          .filter(Boolean)
          .map((rec) => {
            const [name = '', hash = '', date = '', message = ''] = rec.split('\x1f');
            return { name, hash, date, message };
          })
          .filter((t) => Boolean(t.name));
        return { available: true, commits, tags };
      } catch {
        return { available: false, commits: [], tags: [] };
      }
    }

    /** Rolls the workspace back to any Git commit or tag safely (async, exact tree restore, verified commit). */
    async rollbackGitSnapshot(rev: string): Promise<{ ok: boolean; hash?: string; error?: string }> {
      if (!this.git.available() || !existsSync(join(this.memoryDir, '.git'))) {
        return { ok: false, error: '当前环境未启用 Git 版本快照' };
      }
      const cleanRev = rev.trim();
      if (!cleanRev || cleanRev.startsWith('-') || !/^[\w./\-~^{}@\u4e00-\u9fff]+$/.test(cleanRev)) {
        return { ok: false, error: `无效的版本标识：${rev}` };
      }

      let out: { ok: boolean; hash?: string; error?: string } = { ok: false, error: '回滚未执行' };
      const run = async () => {
        try {
          const targetCommit = (await this.runGitAsync(['rev-parse', '--verify', `${cleanRev}^{commit}`], 10_000)).trim();
          // Snapshot any uncommitted edits before restoring so nothing is silently lost
          await this.git.commitAllAsync('Pre-rollback automatic safety snapshot', AUTHOR_APP);
          // Exact tree restore (also removes tracked files added after `targetCommit`) while preserving linear history
          await this.runGitAsync(['read-tree', '--reset', '-u', targetCommit], 10_000);
          const dirty = (await this.runGitAsync(['status', '--porcelain'], 5_000)).trim();
          if (dirty) {
            const committed = await this.git.commitAllAsync(`Rollback workspace to ${cleanRev}`, AUTHOR_APP);
            if (!committed) {
              const stillDirty = (await this.runGitAsync(['status', '--porcelain'], 5_000)).trim();
              if (stillDirty) {
                out = { ok: false, error: '工作区已还原但提交回滚记录失败（可能存在 .git/index.lock 或权限冲突）' };
                return;
              }
            }
          }
          const head = (await this.runGitAsync(['rev-parse', '--short', 'HEAD'], 5_000)).trim() || targetCommit.slice(0, 8);
          out = { ok: true, hash: head };
        } catch (err) {
          out = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      };
      this.commits = this.commits.then(run, run);
      await this.commits;
      return out;
    }

    protected override partnerDocFile(): string {
      return join(this.memoryDir, PARTNER_FILE);
    }

    protected override partnerDoc(): string {
      return `${PARTNER_NOTE}

${super.partnerDoc() || `(${PARTNER_FILE} is empty.)`}`;
    }

    protected override memoryNote(): string {
      return MEMORY_NOTE;
    }

    /**
     * Brings the repository in line with this Persona: `blobs/` ignored and untracked, then whatever is
     * not committed yet committed and tagged `start-<version>` the first time `version` runs; then the partner
     * notes are arranged (`arrangePartner`) and that is committed on its own, so the tag holds the workspace as it
     * was. Run once at start, before Coo writes anything; without Git only the arranging runs. A failure is logged
     * and the app starts without that step.
     */
    snapshot(version: string): void {
      const git = this.git;
      git.ensureRepo();
      const repo = git.status().repo;
      if (repo) this.tagStart(version);
      try {
        if (arrangePartner(this.memoryDir) && repo) git.commitAll('Move partner notes into PARTNER.md and partner/', AUTHOR_APP);
      } catch (err) {
        console.warn('[persona] arranging the partner notes failed', err);
      }
    }

    /** `blobs/` ignored and untracked, then the start commit or tag; a Git failure is logged. */
    private tagStart(version: string): void {
      const git = this.git;
      try {
        const ignore = join(this.memoryDir, '.gitignore');
        const lines = existsSync(ignore) ? readTextFile(ignore).split(/\r?\n/) : [];
        if (!lines.includes(IGNORED)) appendFileSync(ignore, `${lines.length && lines.at(-1) !== '' ? '\n' : ''}${IGNORED}\n`, 'utf8');
        untrack(this.memoryDir, IGNORED);
        const tag = SNAPSHOT_TAG(version);
        if (git.listTags().some((t) => t.name === tag)) git.commitAll('Changes from before this start', AUTHOR_APP);
        else git.tag(tag, `The workspace as version ${version} found it`, AUTHOR_APP);
      } catch (err) {
        // runs at build time, before the Core exists; Cormini's Git warnings fall back to the console the same way
        console.warn('[workspaceGit] snapshot failed', err);
      }
    }

    protected override tools(): ToolDef[] {
      return super.tools().map((t) => (WRITES[t.name] ? this.committed(t, WRITES[t.name]!) : t));
    }

    /**
     * Native Cortico tool hook: wraps BOTH spoken bubble tools (`pet_say` and `pet_ask`)
     * to enforce proactive anti-bypass checks BEFORE display and to record assistant speech /
     * confirm proactive delivery ONLY on success.
     */
    protected override ioTools(tag?: ToolTag): ToolDef[] {
      const cross = this.speechHooks?.crossLanguageSpeech?.() ?? null;
      return super.ioTools(tag).map((t) => {
        if (t.name !== 'pet_say' && t.name !== 'pet_ask') return t;
        const orig = t.handler;
        const field = t.name === 'pet_say' ? 'script' : 'question';
        const baseParams = t.parameters && typeof t.parameters === 'object' ? t.parameters : { type: 'object', properties: {} };
        const baseProps = baseParams.properties && typeof baseParams.properties === 'object'
          ? (baseParams.properties as Record<string, unknown>)
          : {};
        const parameters = cross
          ? {
            ...baseParams,
            properties: {
              ...baseProps,
              speech: {
                type: 'string',
                description: `Spoken TTS line in ${cross.languageName} matching your persona and tone (no markdown or emoji). The bubble displays \`${field}\` in the display language while TTS speaks \`speech\`.${cross.style ? ` Style: ${cross.style}` : ''}`,
              },
            },
          }
          : t.parameters;
        return {
          ...t,
          parameters,
          handler: async (args, ctx) => {
            const brain = this.activeBrain();
            const proactive = this.activeProactive();
            const validateSpeech = (text: string): string | null =>
              proactive?.validateProactiveSpeech(text) ?? null;
            const spoken = typeof args[field] === 'string' ? args[field] : '';
            const rawSpeechArg = typeof args.speech === 'string' ? args.speech.trim() : '';
            const liveCross = this.speechHooks?.crossLanguageSpeech?.() ?? null;
            const optionText = t.name === 'pet_ask' && Array.isArray(args.options)
              ? args.options.filter((o): o is string => typeof o === 'string').join(' ')
              : '';
            const toValidate = [spoken, optionText].filter(Boolean).join(' ').trim();
            if (toValidate) {
              const blockedReason = validateSpeech(toValidate);
              if (blockedReason) {
                return { text: blockedReason, failed: true as const };
              }
            }
            if (liveCross && rawSpeechArg) {
              const blockedSpeech = validateSpeech(rawSpeechArg);
              if (blockedSpeech) {
                return { text: blockedSpeech, failed: true as const };
              }
            }
            const forwardArgs = 'speech' in args ? (({ speech: _omit, ...rest }) => rest)(args) : args;
            const sayToken = t.name === 'pet_say' ? this.speechHooks?.beginSay?.() : undefined;
            let dispatchedSpoken = false;
            try {
              const out = await orig(forwardArgs, ctx);
              const failed = typeof out === 'object' && out !== null && out.failed === true;
              // Match desktop-pet `parseScript` (`INLINE_TAG_MAX = 32`, no newline) so spoken text detection stays SSOT
              const hasDisplayText = spoken.replace(/【[^】]*】|<[^>\n]{0,32}>|＜[^＞\n]{0,32}＞/g, '').trim().length > 0;
              if (!failed && spoken.trim()) {
                const isPureProactive = proactive?.isPureProactiveBatch() === true;
                proactive?.onAssistantSpeechDelivered(spoken);
                brain?.onAssistantSpeechDelivered(spoken, t.name, { engaged: !isPureProactive });
              }
              if (!failed && hasDisplayText) {
                const ttsText = liveCross && rawSpeechArg ? rawSpeechArg : spoken;
                if (ttsText.trim()) {
                  dispatchedSpoken = true;
                  this.speechHooks?.onSpoken?.(ttsText, { tool: t.name, sayToken });
                }
              }
              return out;
            } finally {
              if (t.name === 'pet_say' && !dispatchedSpoken) {
                this.speechHooks?.onSayUnspoken?.(sayToken);
              }
            }
          },
        };
      });
    }

    override async onDelivery(ctx: { events: EventEnvelope[] }): Promise<void> {
      super.onDelivery(ctx);
      if (this.speechHooks?.onUserInteracted) {
        const interacted = ctx.events.some((ev) =>
          ev.type === 'desktop-pet.touch'
          || ev.type === 'desktop-pet.message'
          || ev.type === 'desktop-pet.speech'
          || (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed !== true),
        );
        if (interacted) this.speechHooks.onUserInteracted();
      }
      const core = this.core;
      const inject = core
        ? (text: string, kind?: string, blobs?: BlobInput[]) => core.injectInternal(text, kind, blobs)
        : null;
      if (this.visionDeliveryHook && inject) {
        await this.visionDeliveryHook(ctx.events, inject);
      }
      const proactive = this.activeProactive();
      if (proactive && inject) {
        await proactive.handleDelivery(ctx.events, inject);
      }
      const brain = this.activeBrain();
      if (brain && inject) {
        await brain.handleDelivery(ctx.events, inject);
      }
    }

    override onBatchEnd(): void {
      super.onBatchEnd();
      this.proactiveProvider?.()?.onBatchOrTurnEnded();
      this.activeBrain()?.onBatchOrTurnEnded(true);
    }

    onTurnEnded(_context?: IncompleteTurnContext): void {
      this.proactiveProvider?.()?.onBatchOrTurnEnded();
      this.activeBrain()?.onBatchOrTurnEnded(false);
    }

    /** The tool, committing the workspace after each call that succeeded. */
    private committed(base: ToolDef, { ok, verb }: { ok: string; verb: string }): ToolDef {
      return {
        ...base,
        handler: async (args, ctx) => {
          // the repository exists before the first write, so its first commit (checkpoint0) holds the workspace as it was
          this.git.ensureRepo();
          const out = await base.handler(args, ctx);
          if (typeof out === 'string' && out.startsWith(ok)) {
            const message = `Coo ${verb} ${String(args.path ?? args.from ?? '')}`.trim();
            const run = () => this.git.commitAllAsync(message, AUTHOR_COO);
            this.commits = this.commits.then(run, run);
            await this.commits;
          }
          return out;
        },
      };
    }

    protected override openingNotice(reason: SessionOpeningReason): string {
      return reason === 'restarted' ? '[system] The app restarted; the session carries on.' : '[system] The session has started.';
    }

    protected override worldLifecycleNotice(event: WorldLifecycleEvent): string {
      if (event.kind === 'start-failed') return `[system] The World "${event.label}" failed to start and is not running this time: ${event.reason}`;
      if (event.kind === 'failed') return `[system] The World "${event.label}" hit an error while running and was turned off; it is not running this time: ${event.reason}`;
      const what = event.kind === 'visibility'
        ? (event.visible ? 'is visible to you again' : 'is hidden from you; its events no longer reach you')
        : event.kind === 'mounted' ? 'is on' : event.kind === 'unmounted' ? 'is off' : 'restarted';
      return `[system] The World "${event.label}" ${what}.`;
    }

    protected override deliveryNotice(externals: EventEnvelope[]): string {
      return deliveryLine(externals);
    }

    protected override pressureNote(): string {
      return '[system] A handoff is coming. It clears everything above; the latest stretch is written into a handoff note for the new session. '
        + 'Whatever from long before you are still following or still mean to do, write it into a file now; soon the context will be gone.';
    }

    override onStallsRecovered({ count, quietMs }: { count: number; quietMs: number }): string | null {
      if (count < 2) return null;
      const span = quietMs >= 60_000 ? `about ${Math.round(quietMs / 60_000)} min` : `about ${Math.round(quietMs / 1000)} s`;
      return `[system] You got stuck ${count} times and could not speak for ${span}; it was not your choice. You can speak again now.`;
    }

    protected override handoffNoteLines(): string[] {
      return [
        '[system] The handoff is done. The context before it is cleared; the files in your workspace are all still there. ',
        `The stretch before the clear is written up as a handoff note, delivered with this batch and saved in ${this.lastHandoffFile ?? 'handoffs/'}: `,
        'it comes in parts by time, only parts with content are sent; "the latest stretch" leads into now, "the earlier stretch" is only for reference. ',
        'Only the latest stretch keeps what your speaking tools were called with and their receipts. ',
        'What a call was given is what you meant to say; whether the person saw it is in the receipt and the events after it. ',
        'Carry on with the current topic or action naturally, with no need to remark on the pause, the clear or the handoff. Old lines and folded fragments are not models for wording or length. ',
        'Never call a speaking tool with empty content; nothing would show. ',
        'To say something, put it straight into the call. If you have nothing to say this turn, call end_turn.',
      ];
    }

    protected override softCapHint(): string | null {
      return '[system] You have taken many steps in a row this turn. Finish what is in hand, then call end_turn.';
    }

    protected override prefixFolds(): Array<{ prefix: string; line: (n: number) => string }> {
      return [
        { prefix: 'handoffs/', line: (n) => `handoffs/ (${n} handoff notes; list_files with dir handoffs lists them all)` },
        { prefix: 'blobs/', line: (n) => `blobs/ (${n} binary files; list_files with dir blobs lists them all, read_file shows an image)` },
        { prefix: `${ARCHIVE_DIR}/`, line: (n) => `${ARCHIVE_DIR}/ (${n} archived files; list_files with dir ${ARCHIVE_DIR} lists them all)` },
      ];
    }
  };
}

export type CoopanionPersona = InstanceType<ReturnType<typeof coopanionPersona>>;
