/**
 * Tiered WebDAV Sync Engine (`world:webdav-sync`):
 * - Tier 1 (state snapshot): packs config, Persona, Memory, workspace, and chat text into a tiny
 *   atomic `coopanion-state-<UTC>-<deviceTag>-<rand>.tar.gz` archive (typically tens of KB to ~2 MB).
 * - Tier 2 (content-addressed assets): uploads custom figure packs (`assets/figures/fig-<hash>.tar.gz`)
 *   and chat media blobs (`assets/media/med-<hash>.bin`) incrementally on demand; unchanged assets are
 *   never re-uploaded and matching local assets are reused on restore with zero network transfer.
 * - Backward compatible with v1 monolithic `coopanion-backup-*.tar.gz` snapshots.
 * - Stages restores into `<parent>/home.pending-restore-<ts>` + `<homeDir>.restore-pending.json` so
 *   `CoreHost` swaps `home/` cleanly while Core is stopped, preventing file locks and memory overwrites.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { atomicWriteFile, CompanionEnvStore, FileWriteQueue, readFileSafe } from 'companion-runtime';
import {
  BACKUP_SUFFIX,
  extractDeviceTagFromFilename,
  isValidAssetRelPath,
  isValidBackupFilename,
  sanitizeRemoteDir,
  STATE_BACKUP_PREFIX,
  validateWebdavUrl,
  WebdavClient,
  type RemoteBackupItem,
  type WebdavTestResult,
} from './webdav-client.ts';
import {
  MAX_ARCHIVE_FILES,
  MAX_ARCHIVE_UNCOMPRESSED_BYTES,
  packTarGz,
  readTarGzEntries,
  sanitizeArchivePath,
  type TarEntryInput,
} from './webdav-tar.ts';

export const WEBDAV_PASSWORD_KEY = 'COMPANION_WEBDAV_PASSWORD';
export const WEBDAV_KEEP_MIN = 1;
export const WEBDAV_KEEP_MAX = 30;
export const WEBDAV_INTERVAL_MIN = 15;
export const WEBDAV_INTERVAL_MAX = 1440;
export const RESTORE_MARKER_SUFFIX = '.restore-pending.json';

export interface WebdavSyncConfig {
  url: string;
  username: string;
  remoteDir: string;
  includeApiKeys: boolean;
  includeChatHistory: boolean;
  includeFigures: boolean;
  includeWorkspaceGit: boolean;
  keepCount: number;
  autoBackupOnShutdown: boolean;
  /** 0 = off, or 15–1440 minutes. */
  autoBackupIntervalMinutes: number;
  /** Debounced backup after a conversation turn completes (15 s). */
  autoBackupAfterTurn: boolean;
  /** Debounced backup after settings/persona files are modified and saved (10 s). */
  autoBackupOnSettingsChange: boolean;
  /** Scheme A (default on): check on startup whether another device uploaded a newer snapshot and prompt. */
  checkRemoteOnStartup: boolean;
  /** Scheme B (default off): automatically import a newer snapshot from another device on startup. */
  autoRestoreOnStartup: boolean;
}

export interface WebdavSyncState {
  deviceId: string;
  lastBackupAt: string | null;
  lastBackupFile: string | null;
  lastBackupBytes: number | null;
  lastRestoreAt: string | null;
  lastRestoreFile: string | null;
  dismissedRemoteFile: string | null;
  lastError: string | null;
}

export interface WebdavSyncStatus {
  config: WebdavSyncConfig;
  hasPassword: boolean;
  worldRunning: boolean;
  busyOp: 'backup' | 'restore' | 'delete' | null;
  state: WebdavSyncState;
  pendingRemoteUpdate: RemoteBackupItem | null;
}

export interface FigureAssetRef {
  /** Single-segment pack directory name under `companion/data/figures/`. */
  name: string;
  /** Remote relative path `assets/figures/fig-<32hex>.tar.gz`. */
  assetFile: string;
  /** Full 64-hex SHA-256 of the deterministic `.tar.gz` bytes. */
  sha256: string;
  bytes: number;
}

export interface MediaAssetRef {
  /** Forward-slash relative path under `companion/data/media/`. */
  relPath: string;
  /** Remote relative path `assets/media/med-<32hex>.bin`. */
  assetFile: string;
  /** Full 64-hex SHA-256 of the raw file bytes. */
  sha256: string;
  bytes: number;
}

export interface BackupManifest {
  formatVersion: 1 | 2;
  deviceId?: string;
  appVersion: string;
  createdAt: string;
  hostname: string;
  fileCount: number;
  included: {
    apiKeys: boolean;
    chatHistory: boolean;
    figures: boolean;
    workspaceGit: boolean;
  };
  assets?: {
    figures: FigureAssetRef[];
    media: MediaAssetRef[];
  };
}

export interface BackupNowResult {
  ok: boolean;
  filename?: string;
  bytes?: number;
  fileCount?: number;
  assetsUploaded?: number;
  pruned?: number;
  error?: string;
}

export interface RestoreBackupResult {
  ok: boolean;
  filename?: string;
  fileCount?: number;
  assetsDownloaded?: number;
  assetsReused?: number;
  restarting?: boolean;
  restartRequired?: boolean;
  error?: string;
}

export interface StartupCheckResult {
  status: 'skipped' | 'up-to-date' | 'update-available' | 'auto-restoring';
  item?: RemoteBackupItem;
  restore?: RestoreBackupResult;
  error?: string;
}

export function defaultWebdavSyncConfig(): WebdavSyncConfig {
  return {
    url: '',
    username: '',
    remoteDir: 'Coopanion',
    includeApiKeys: false,
    includeChatHistory: true,
    includeFigures: true,
    includeWorkspaceGit: false,
    keepCount: 5,
    autoBackupOnShutdown: false,
    autoBackupIntervalMinutes: 0,
    autoBackupAfterTurn: false,
    autoBackupOnSettingsChange: false,
    checkRemoteOnStartup: true,
    autoRestoreOnStartup: false,
  };
}

function parseFiniteNum(val: unknown): number | null {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = parseFiniteNum(val);
  if (n === null) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeInterval(val: unknown, fallback: number): number {
  const n = parseFiniteNum(val);
  if (n === null) return fallback;
  const r = Math.round(n);
  if (r <= 0) return 0;
  return Math.max(WEBDAV_INTERVAL_MIN, Math.min(WEBDAV_INTERVAL_MAX, r));
}

const STAGED_NAME_RE = /^home\.pending-restore-[A-Za-z0-9._-]+$/;
const DEVICE_ID_RE = /^[0-9a-f]{12}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function cmpCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isEnvFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === '.env' || lower.startsWith('.env.');
}

function isModelsRel(relPosix: string): boolean {
  const lower = relPosix.toLowerCase();
  return lower === 'models' || lower.startsWith('models/');
}

function isWebdavSyncRel(relPosix: string): boolean {
  const lower = relPosix.toLowerCase();
  return lower === 'companion/webdav-sync' || lower.startsWith('companion/webdav-sync/');
}

/** Matches config, provider, and persona/prompt files under `homeDir` for settings-change auto-backup. */
export function isSettingsRelPath(relPosix: string): boolean {
  const lower = relPosix.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (!lower || isModelsRel(lower) || isWebdavSyncRel(lower)) return false;
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  if (!base || base === 'instance.lock' || base === '.restart-request' || base.includes('.tmp-') || base.endsWith('.tmp')) {
    return false;
  }
  if (lower.startsWith('companion/data/')) return false;
  if (lower === 'companion/context/snapshots' || lower.startsWith('companion/context/snapshots/')) return false;
  if (lower === 'companion/config.json' || lower === 'companion/tiers.json') return true;
  if (lower === 'companion/.env' || lower === 'companion/.env.companion') return true;
  if (/^providers\/[^/]+\/(?:config\.json|\.env(?:\.[^/]+)?)$/.test(lower)) return true;
  if (/^companion\/[^/]+\/[^/]*config[^/]*\.json$/.test(lower)) return true;
  if (lower === 'companion/workspace/constitution.md' || lower === 'companion/workspace/partner.md') return true;
  if (lower.startsWith('companion/prompts/')) return true;
  return false;
}

function formatUtcStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

function formatStateFilename(d: Date, deviceTag: string): string {
  const rand = randomBytes(2).toString('hex');
  return `${STATE_BACKUP_PREFIX}${formatUtcStamp(d)}-${deviceTag}-${rand}${BACKUP_SUFFIX}`;
}

function formatStagedDirName(d: Date): string {
  const rand = randomBytes(2).toString('hex');
  return `home.pending-restore-${formatUtcStamp(d)}-${rand}`;
}

function stripEnvKey(buf: Buffer, key: string): Buffer {
  const re = new RegExp(`^[ \\t\\uFEFF]*${key}[ \\t]*=`);
  const kept = buf
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => line.length > 0 && !re.test(line));
  return Buffer.from(kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf8');
}

interface LocalFigureDescriptor {
  name: string;
  absDir: string;
  fingerprint: string;
  sha256: string;
  bytes: number;
  assetFile: string;
  assetBasename: string;
  /** Lazily populated when newly packed or needed for upload. */
  packArchive: () => Buffer;
}

interface LocalMediaDescriptor {
  relPath: string;
  absFile: string;
  sha256: string;
  bytes: number;
  assetFile: string;
  assetBasename: string;
}

interface CachedHashEntry {
  fingerprint: string;
  sha256: string;
  bytes: number;
}

export interface WebdavSyncEngineDeps {
  homeDir: string;
  deployDir: string;
  envStore: CompanionEnvStore;
  appVersion: string;
  /** Flushes runtime stores before packing `homeDir`. */
  beforeBackup?: () => Promise<void>;
  /** Requests a clean Core restart after staging a restore; returns true if restart was initiated. */
  requestRestart?: () => boolean;
}

export class WebdavSyncEngine {
  private readonly cfgDir: string;
  private readonly cfgFile: string;
  private readonly stateFile: string;
  private readonly cfgWriter = new FileWriteQueue();
  private readonly stateWriter = new FileWriteQueue();
  private saveChain: Promise<void> = Promise.resolve();
  private config: WebdavSyncConfig;
  private state: WebdavSyncState;
  private busyOp: WebdavSyncStatus['busyOp'] = null;
  private activeBackupPromise: Promise<BackupNowResult> | null = null;
  private worldRunning = false;
  private configEpoch = 0;
  private pendingRemoteUpdate: RemoteBackupItem | null = null;
  private readonly figureHashCache = new Map<string, CachedHashEntry>();
  private readonly mediaHashCache = new Map<string, CachedHashEntry>();

  constructor(private readonly deps: WebdavSyncEngineDeps) {
    this.cfgDir = join(deps.deployDir, 'webdav-sync');
    mkdirSync(this.cfgDir, { recursive: true });
    this.cfgFile = join(this.cfgDir, 'config.json');
    this.stateFile = join(this.cfgDir, 'state.json');
    this.config = this.loadConfig();
    const { state, needsPersist } = this.loadState();
    this.state = state;
    if (needsPersist) this.persistState();
  }

  setWorldRunning(running: boolean): void {
    if (this.worldRunning && !running) {
      this.configEpoch += 1;
    }
    this.worldRunning = running;
  }

  isWorldRunning(): boolean {
    return this.worldRunning;
  }

  isBusy(): boolean {
    return this.busyOp !== null;
  }

  deviceTag(): string {
    return this.state.deviceId.slice(0, 6);
  }

  private loadConfig(): WebdavSyncConfig {
    const def = defaultWebdavSyncConfig();
    const res = readFileSafe(this.cfgFile);
    if (!res.exists || res.readError || res.content === null) return def;
    try {
      const parsed = JSON.parse(res.content) as Partial<WebdavSyncConfig>;
      let url = def.url;
      if (typeof parsed.url === 'string' && parsed.url.trim()) {
        try { url = validateWebdavUrl(parsed.url); } catch { url = parsed.url.trim(); }
      }
      let remoteDir = def.remoteDir;
      if (typeof parsed.remoteDir === 'string') {
        try { remoteDir = sanitizeRemoteDir(parsed.remoteDir); } catch { remoteDir = def.remoteDir; }
      }
      return {
        url,
        username: typeof parsed.username === 'string' ? parsed.username.trim() : def.username,
        remoteDir,
        includeApiKeys: typeof parsed.includeApiKeys === 'boolean' ? parsed.includeApiKeys : def.includeApiKeys,
        includeChatHistory: typeof parsed.includeChatHistory === 'boolean' ? parsed.includeChatHistory : def.includeChatHistory,
        includeFigures: typeof parsed.includeFigures === 'boolean' ? parsed.includeFigures : def.includeFigures,
        includeWorkspaceGit: typeof parsed.includeWorkspaceGit === 'boolean' ? parsed.includeWorkspaceGit : def.includeWorkspaceGit,
        keepCount: clampInt(parsed.keepCount, WEBDAV_KEEP_MIN, WEBDAV_KEEP_MAX, def.keepCount),
        autoBackupOnShutdown: typeof parsed.autoBackupOnShutdown === 'boolean' ? parsed.autoBackupOnShutdown : def.autoBackupOnShutdown,
        autoBackupIntervalMinutes: sanitizeInterval(parsed.autoBackupIntervalMinutes, def.autoBackupIntervalMinutes),
        autoBackupAfterTurn: typeof parsed.autoBackupAfterTurn === 'boolean' ? parsed.autoBackupAfterTurn : def.autoBackupAfterTurn,
        autoBackupOnSettingsChange: typeof parsed.autoBackupOnSettingsChange === 'boolean' ? parsed.autoBackupOnSettingsChange : def.autoBackupOnSettingsChange,
        checkRemoteOnStartup: typeof parsed.checkRemoteOnStartup === 'boolean' ? parsed.checkRemoteOnStartup : def.checkRemoteOnStartup,
        autoRestoreOnStartup: typeof parsed.autoRestoreOnStartup === 'boolean' ? parsed.autoRestoreOnStartup : def.autoRestoreOnStartup,
      };
    } catch {
      return def;
    }
  }

  private loadState(): { state: WebdavSyncState; needsPersist: boolean } {
    const newId = () => randomBytes(6).toString('hex');
    const empty = (): WebdavSyncState => ({
      deviceId: newId(),
      lastBackupAt: null,
      lastBackupFile: null,
      lastBackupBytes: null,
      lastRestoreAt: null,
      lastRestoreFile: null,
      dismissedRemoteFile: null,
      lastError: null,
    });
    const res = readFileSafe(this.stateFile);
    if (!res.exists || res.readError || res.content === null) {
      return { state: empty(), needsPersist: true };
    }
    try {
      const p = JSON.parse(res.content) as Partial<WebdavSyncState>;
      const validId = typeof p.deviceId === 'string' && DEVICE_ID_RE.test(p.deviceId);
      return {
        state: {
          deviceId: validId ? p.deviceId! : newId(),
          lastBackupAt: typeof p.lastBackupAt === 'string' ? p.lastBackupAt : null,
          lastBackupFile: typeof p.lastBackupFile === 'string' ? p.lastBackupFile : null,
          lastBackupBytes: typeof p.lastBackupBytes === 'number' ? p.lastBackupBytes : null,
          lastRestoreAt: typeof p.lastRestoreAt === 'string' ? p.lastRestoreAt : null,
          lastRestoreFile: typeof p.lastRestoreFile === 'string' ? p.lastRestoreFile : null,
          dismissedRemoteFile: typeof p.dismissedRemoteFile === 'string' ? p.dismissedRemoteFile : null,
          lastError: typeof p.lastError === 'string' ? p.lastError : null,
        },
        needsPersist: !validId,
      };
    } catch {
      return { state: empty(), needsPersist: true };
    }
  }

  private persistState(): void {
    void this.stateWriter.writeAtomic(this.stateFile, `${JSON.stringify(this.state, null, 2)}\n`).catch(() => {});
  }

  private getPassword(): string {
    return this.deps.envStore.get(WEBDAV_PASSWORD_KEY);
  }

  getConfig(): WebdavSyncConfig {
    return { ...this.config };
  }

  getStatus(): WebdavSyncStatus {
    return {
      config: this.getConfig(),
      hasPassword: this.getPassword().length > 0,
      worldRunning: this.worldRunning,
      busyOp: this.busyOp,
      state: { ...this.state },
      pendingRemoteUpdate: this.pendingRemoteUpdate ? { ...this.pendingRemoteUpdate } : null,
    };
  }

  isConfigured(): boolean {
    return this.config.url.trim().length > 0;
  }

  saveConfig(
    patch: Partial<WebdavSyncConfig> & { password?: string; clearPassword?: boolean },
  ): Promise<WebdavSyncStatus> {
    const run = this.saveChain.then(async (): Promise<WebdavSyncStatus> => {
      if (patch.url !== undefined && typeof patch.url !== 'string') {
        throw new Error('WebDAV URL must be a string');
      }
      if (patch.remoteDir !== undefined && typeof patch.remoteDir !== 'string') {
        throw new Error('WebDAV remote directory must be a string');
      }
      if (patch.username !== undefined && typeof patch.username !== 'string') {
        throw new Error('WebDAV username must be a string');
      }
      if (patch.password !== undefined && typeof patch.password !== 'string') {
        throw new Error('WebDAV password must be a string');
      }
      const nextUrl = patch.url !== undefined
        ? (patch.url.trim() === '' ? '' : validateWebdavUrl(patch.url))
        : this.config.url;
      const nextRemoteDir = patch.remoteDir !== undefined
        ? sanitizeRemoteDir(patch.remoteDir)
        : this.config.remoteDir;

      const next: WebdavSyncConfig = {
        url: nextUrl,
        username: patch.username !== undefined ? patch.username.trim() : this.config.username,
        remoteDir: nextRemoteDir,
        includeApiKeys: typeof patch.includeApiKeys === 'boolean' ? patch.includeApiKeys : this.config.includeApiKeys,
        includeChatHistory: typeof patch.includeChatHistory === 'boolean' ? patch.includeChatHistory : this.config.includeChatHistory,
        includeFigures: typeof patch.includeFigures === 'boolean' ? patch.includeFigures : this.config.includeFigures,
        includeWorkspaceGit: typeof patch.includeWorkspaceGit === 'boolean' ? patch.includeWorkspaceGit : this.config.includeWorkspaceGit,
        keepCount: patch.keepCount !== undefined ? clampInt(patch.keepCount, WEBDAV_KEEP_MIN, WEBDAV_KEEP_MAX, this.config.keepCount) : this.config.keepCount,
        autoBackupOnShutdown: typeof patch.autoBackupOnShutdown === 'boolean' ? patch.autoBackupOnShutdown : this.config.autoBackupOnShutdown,
        autoBackupIntervalMinutes: patch.autoBackupIntervalMinutes !== undefined
          ? sanitizeInterval(patch.autoBackupIntervalMinutes, this.config.autoBackupIntervalMinutes)
          : this.config.autoBackupIntervalMinutes,
        autoBackupAfterTurn: typeof patch.autoBackupAfterTurn === 'boolean' ? patch.autoBackupAfterTurn : this.config.autoBackupAfterTurn,
        autoBackupOnSettingsChange: typeof patch.autoBackupOnSettingsChange === 'boolean' ? patch.autoBackupOnSettingsChange : this.config.autoBackupOnSettingsChange,
        checkRemoteOnStartup: typeof patch.checkRemoteOnStartup === 'boolean' ? patch.checkRemoteOnStartup : this.config.checkRemoteOnStartup,
        autoRestoreOnStartup: typeof patch.autoRestoreOnStartup === 'boolean' ? patch.autoRestoreOnStartup : this.config.autoRestoreOnStartup,
      };

      let nextPassword: string | null | undefined;
      if (patch.clearPassword === true) {
        nextPassword = null;
      } else if (typeof patch.password === 'string' && patch.password.length > 0) {
        const trimmedPw = patch.password.trim();
        if (trimmedPw.length === 0) {
          throw new Error('WebDAV password cannot be blank whitespace');
        }
        nextPassword = trimmedPw;
      }

      const prevConfig = structuredClone(this.config);
      const prevStoredPw = this.deps.envStore.getStored(WEBDAV_PASSWORD_KEY);
      const touchedSecret = nextPassword !== undefined;
      if (touchedSecret) {
        this.deps.envStore.set(WEBDAV_PASSWORD_KEY, nextPassword);
      }

      this.config = next;
      const cfgMark = this.cfgWriter.markSeq();
      const envMark = this.deps.envStore.markSeq();
      void this.cfgWriter.writeAtomic(this.cfgFile, `${JSON.stringify(next, null, 2)}\n`).catch(() => {});
      const [cfgRes, envRes] = await Promise.allSettled([
        this.cfgWriter.flushStrictSince(cfgMark),
        touchedSecret ? this.deps.envStore.flushStrictSince(envMark) : Promise.resolve(),
      ]);

      if (cfgRes.status !== 'fulfilled' || envRes.status !== 'fulfilled') {
        const err = cfgRes.status === 'rejected'
          ? cfgRes.reason
          : (envRes as PromiseRejectedResult).reason;
        this.config = prevConfig;
        if (cfgRes.status === 'fulfilled') {
          const rbCfgMark = this.cfgWriter.markSeq();
          void this.cfgWriter.writeAtomic(this.cfgFile, `${JSON.stringify(prevConfig, null, 2)}\n`).catch(() => {});
          await this.cfgWriter.flushStrictSince(rbCfgMark).catch(() => {});
        }
        if (touchedSecret) {
          if (envRes.status === 'fulfilled') {
            const rbEnvMark = this.deps.envStore.markSeq();
            this.deps.envStore.set(WEBDAV_PASSWORD_KEY, prevStoredPw || null);
            await this.deps.envStore.flushStrictSince(rbEnvMark).catch(() => {});
          } else {
            this.deps.envStore.restoreMemory(WEBDAV_PASSWORD_KEY, prevStoredPw || null);
          }
        }
        throw err;
      }

      const connChanged = next.url !== prevConfig.url
        || next.username !== prevConfig.username
        || next.remoteDir !== prevConfig.remoteDir
        || touchedSecret;
      this.configEpoch += 1;
      if (connChanged) {
        this.pendingRemoteUpdate = null;
      }
      if ((next.url === '' || connChanged) && this.state.lastError !== null) {
        this.state = { ...this.state, lastError: null };
        this.persistState();
      }
      return this.getStatus();
    });
    this.saveChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private makeClient(draft?: Partial<WebdavSyncConfig> & { password?: string; clearPassword?: boolean }): WebdavClient {
    if (draft?.url !== undefined && typeof draft.url !== 'string') {
      throw new Error('WebDAV URL must be a string');
    }
    if (draft?.remoteDir !== undefined && typeof draft.remoteDir !== 'string') {
      throw new Error('WebDAV remote directory must be a string');
    }
    if (draft?.username !== undefined && typeof draft.username !== 'string') {
      throw new Error('WebDAV username must be a string');
    }
    if (draft?.password !== undefined && typeof draft.password !== 'string') {
      throw new Error('WebDAV password must be a string');
    }
    const url = draft?.url !== undefined ? draft.url : this.config.url;
    const username = draft?.username !== undefined ? draft.username.trim() : this.config.username;
    const remoteDir = draft?.remoteDir !== undefined ? draft.remoteDir : this.config.remoteDir;
    let password: string;
    if (draft?.clearPassword === true) {
      password = '';
    } else if (typeof draft?.password === 'string' && draft.password.length > 0) {
      const trimmedPw = draft.password.trim();
      if (trimmedPw.length === 0) throw new Error('WebDAV password cannot be blank whitespace');
      password = trimmedPw;
    } else {
      password = this.getPassword();
    }
    return new WebdavClient({ url, username, password, remoteDir });
  }

  async testConnection(
    draft?: Partial<WebdavSyncConfig> & { password?: string; clearPassword?: boolean },
  ): Promise<WebdavTestResult> {
    try {
      const client = this.makeClient(draft);
      return await client.testConnection();
    } catch (err) {
      return { ok: false, elapsedMs: 0, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async listBackups(): Promise<RemoteBackupItem[]> {
    const client = this.makeClient();
    return client.listBackups();
  }

  async deleteRemoteBackup(filename: string): Promise<void> {
    if (!isValidBackupFilename(filename)) throw new Error(`Invalid backup filename: ${filename}`);
    if (this.busyOp) throw new Error(`Sync operation in progress (${this.busyOp})`);
    this.busyOp = 'delete';
    try {
      const client = this.makeClient();
      await client.deleteFile(filename);
      this.configEpoch += 1;
      if (this.pendingRemoteUpdate?.filename === filename) {
        this.pendingRemoteUpdate = null;
      }
    } finally {
      this.busyOp = null;
    }
  }

  private isFromOtherDeviceAndUnseen(item: RemoteBackupItem): boolean {
    if (item.filename === this.state.lastBackupFile) return false;
    if (item.filename === this.state.lastRestoreFile) return false;
    if (item.filename === this.state.dismissedRemoteFile) return false;
    const tag = extractDeviceTagFromFilename(item.filename);
    if (tag && tag === this.deviceTag()) return false;
    return true;
  }

  /**
   * Startup sync check (Scheme A default prompt, Scheme B optional auto-import).
   * Uses a short timeout so offline or unreachable WebDAV never stalls app boot.
   */
  async checkStartupRemoteUpdate(timeoutMs = 8_000): Promise<StartupCheckResult> {
    if (!this.isConfigured() || this.busyOp) return { status: 'skipped' };
    if (!this.config.checkRemoteOnStartup && !this.config.autoRestoreOnStartup) {
      return { status: 'skipped' };
    }
    const epoch = this.configEpoch;
    const wasRunning = this.worldRunning;
    try {
      const client = this.makeClient();
      const items = await client.listBackups(timeoutMs);
      if (
        epoch !== this.configEpoch
        || (wasRunning && !this.worldRunning)
        || this.busyOp !== null
        || !this.isConfigured()
        || (!this.config.checkRemoteOnStartup && !this.config.autoRestoreOnStartup)
      ) {
        return { status: 'skipped' };
      }
      const latest = items[0];
      if (!latest || !this.isFromOtherDeviceAndUnseen(latest)) {
        this.pendingRemoteUpdate = null;
        return { status: 'up-to-date' };
      }
      if (this.config.autoRestoreOnStartup === true) {
        const res = await this.restoreBackup(latest.filename, 30_000);
        if (res.ok) {
          return { status: 'auto-restoring', item: latest, restore: res };
        }
        if (
          epoch !== this.configEpoch
          || (wasRunning && !this.worldRunning)
          || !this.isConfigured()
        ) {
          return { status: 'skipped' };
        }
        this.pendingRemoteUpdate = latest;
        return { status: 'update-available', item: latest, error: res.error };
      }
      this.pendingRemoteUpdate = latest;
      return { status: 'update-available', item: latest };
    } catch (err) {
      return { status: 'skipped', error: err instanceof Error ? err.message : String(err) };
    }
  }

  dismissRemoteUpdate(filename?: string): WebdavSyncStatus {
    if (filename !== undefined && typeof filename !== 'string') {
      throw new Error('Dismissed filename must be a string');
    }
    const target = typeof filename === 'string' && filename.trim()
      ? filename.trim()
      : (this.pendingRemoteUpdate?.filename ?? null);
    if (target && !isValidBackupFilename(target)) {
      throw new Error(`Invalid backup filename: ${target}`);
    }
    this.configEpoch += 1;
    if (target) {
      this.state = { ...this.state, dismissedRemoteFile: target };
      this.persistState();
    }
    if (!target || this.pendingRemoteUpdate?.filename === target) {
      this.pendingRemoteUpdate = null;
    }
    return this.getStatus();
  }

  /** Collects a deterministic `.tar.gz` archive of one figure pack directory (`mtimeMs: 0`). */
  private packFigureDirectory(
    absDir: string,
    budget?: { files: number; bytes: number },
  ): { archive: Buffer; entries: TarEntryInput[]; fileCount: number; rawBytes: number } {
    const entries: TarEntryInput[] = [];
    let rawBytes = 0;
    const walk = (dir: string, relPrefix: string): void => {
      let dirents;
      try { dirents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      dirents.sort((a, b) => cmpCodeUnit(a.name, b.name));
      for (const d of dirents) {
        if (d.isSymbolicLink()) continue;
        const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
        const absChild = join(dir, d.name);
        if (d.isDirectory()) {
          walk(absChild, rel);
        } else if (d.isFile()) {
          const lower = d.name.toLowerCase();
          if (lower.includes('.tmp-') || lower.endsWith('.tmp') || isEnvFileName(d.name)) continue;
          try {
            const bytes = readFileSync(absChild);
            const nextFiles = (budget ? budget.files : entries.length) + 1;
            if (nextFiles > MAX_ARCHIVE_FILES) {
              throw new Error(`Backup exceeds maximum file limit (${MAX_ARCHIVE_FILES})`);
            }
            const nextTotalBytes = (budget ? budget.bytes : rawBytes) + bytes.byteLength;
            if (nextTotalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
              throw new Error(`Backup exceeds maximum uncompressed size (${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes)`);
            }
            if (budget) {
              budget.files = nextFiles;
              budget.bytes = nextTotalBytes;
            }
            rawBytes += bytes.byteLength;
            entries.push({ relPath: rel, bytes, mtimeMs: 0 });
          } catch (err) {
            if (err instanceof Error && err.message.startsWith('Backup exceeds maximum')) throw err;
          }
        }
      }
    };
    walk(absDir, '');
    entries.sort((a, b) => cmpCodeUnit(a.relPath, b.relPath));
    return { archive: packTarGz(entries), entries, fileCount: entries.length, rawBytes };
  }

  /** Targeted local reuse lookup for one figure pack during restore; never throws on broken/oversized local data. */
  private tryReadLocalFigureEntries(
    homeAbs: string,
    cleanName: string,
    expectedSha: string,
  ): { entries: TarEntryInput[]; rawBytes: number } | null {
    const localDir = join(homeAbs, 'companion', 'data', 'figures', cleanName);
    if (!existsSync(localDir)) return null;
    try {
      const packed = this.packFigureDirectory(localDir);
      if (packed.fileCount === 0) return null;
      if (sha256Hex(packed.archive) !== expectedSha) return null;
      return { entries: packed.entries, rawBytes: packed.rawBytes };
    } catch {
      return null;
    }
  }

  /** Targeted local reuse lookup for one media file during restore; verifies exact SHA-256 and never throws. */
  private tryReadLocalMediaBytes(homeAbs: string, cleanRel: string, expectedSha: string): Buffer | null {
    const localFile = join(homeAbs, 'companion', 'data', 'media', ...cleanRel.split('/'));
    if (!existsSync(localFile)) return null;
    try {
      const st = statSync(localFile);
      if (!st.isFile() || st.size > MAX_ARCHIVE_UNCOMPRESSED_BYTES) return null;
      const raw = readFileSync(localFile);
      if (sha256Hex(raw) !== expectedSha) return null;
      return raw;
    } catch {
      return null;
    }
  }

  private fingerprintDirectory(absDir: string): { fingerprint: string; fileCount: number } {
    const parts: string[] = [];
    const walk = (dir: string, relPrefix: string): void => {
      let dirents;
      try { dirents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      dirents.sort((a, b) => cmpCodeUnit(a.name, b.name));
      for (const d of dirents) {
        if (d.isSymbolicLink()) continue;
        const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
        const absChild = join(dir, d.name);
        if (d.isDirectory()) {
          walk(absChild, rel);
        } else if (d.isFile()) {
          const lower = d.name.toLowerCase();
          if (lower.includes('.tmp-') || lower.endsWith('.tmp') || isEnvFileName(d.name)) continue;
          try {
            const st = statSync(absChild);
            parts.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
          } catch { /* skip transient */ }
        }
      }
    };
    walk(absDir, '');
    parts.sort();
    return { fingerprint: parts.join('\n'), fileCount: parts.length };
  }

  private scanLocalFigures(budget?: { files: number; bytes: number }): LocalFigureDescriptor[] {
    const figuresDir = join(resolve(this.deps.homeDir), 'companion', 'data', 'figures');
    if (!existsSync(figuresDir)) return [];
    let dirents;
    try { dirents = readdirSync(figuresDir, { withFileTypes: true }); } catch { return []; }
    dirents.sort((a, b) => cmpCodeUnit(a.name, b.name));
    const out: LocalFigureDescriptor[] = [];
    const seenNames = new Set<string>();
    for (const d of dirents) {
      if (d.isSymbolicLink() || !d.isDirectory()) continue;
      const absDir = join(figuresDir, d.name);
      const { fingerprint, fileCount } = this.fingerprintDirectory(absDir);
      if (fileCount === 0) continue;
      const cached = this.figureHashCache.get(d.name);
      let sha256: string;
      let bytes: number;
      let builtArchive: Buffer | null = null;
      if (cached && cached.fingerprint === fingerprint && !budget) {
        sha256 = cached.sha256;
        bytes = cached.bytes;
      } else {
        const packed = this.packFigureDirectory(absDir, budget);
        if (packed.fileCount === 0) {
          this.figureHashCache.delete(d.name);
          continue;
        }
        builtArchive = packed.archive;
        sha256 = sha256Hex(packed.archive);
        bytes = packed.archive.byteLength;
        this.figureHashCache.set(d.name, { fingerprint, sha256, bytes });
      }
      seenNames.add(d.name);
      const assetBasename = `fig-${sha256.slice(0, 32)}.tar.gz`;
      out.push({
        name: d.name,
        absDir,
        fingerprint,
        sha256,
        bytes,
        assetBasename,
        assetFile: `assets/figures/${assetBasename}`,
        packArchive: () => builtArchive ?? this.packFigureDirectory(absDir).archive,
      });
    }
    for (const k of this.figureHashCache.keys()) {
      if (!seenNames.has(k)) this.figureHashCache.delete(k);
    }
    return out;
  }

  private scanLocalMedia(budget?: { files: number; bytes: number }): LocalMediaDescriptor[] {
    const mediaDir = join(resolve(this.deps.homeDir), 'companion', 'data', 'media');
    if (!existsSync(mediaDir)) return [];
    const out: LocalMediaDescriptor[] = [];
    const seenMedia = new Set<string>();
    let totalBytes = 0;
    const walk = (dir: string, relPrefix: string): void => {
      let dirents;
      try { dirents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      dirents.sort((a, b) => cmpCodeUnit(a.name, b.name));
      for (const d of dirents) {
        if (d.isSymbolicLink()) continue;
        const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
        const absChild = join(dir, d.name);
        if (d.isDirectory()) {
          walk(absChild, rel);
        } else if (d.isFile()) {
          const lower = d.name.toLowerCase();
          if (lower.includes('.tmp-') || lower.endsWith('.tmp') || isEnvFileName(d.name)) continue;
          try {
            const st = statSync(absChild);
            const nextFiles = (budget ? budget.files : out.length) + 1;
            if (nextFiles > MAX_ARCHIVE_FILES) {
              throw new Error(`Backup exceeds maximum file limit (${MAX_ARCHIVE_FILES})`);
            }
            const nextTotalBytes = (budget ? budget.bytes : totalBytes) + st.size;
            if (nextTotalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
              throw new Error(`Backup exceeds maximum uncompressed size (${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes)`);
            }
            if (budget) {
              budget.files = nextFiles;
              budget.bytes = nextTotalBytes;
            }
            totalBytes += st.size;
            const fp = `${st.size}:${Math.trunc(st.mtimeMs)}`;
            const cached = this.mediaHashCache.get(rel);
            let sha256: string;
            let bytes: number;
            if (cached && cached.fingerprint === fp) {
              sha256 = cached.sha256;
              bytes = cached.bytes;
            } else {
              const raw = readFileSync(absChild);
              sha256 = sha256Hex(raw);
              bytes = raw.byteLength;
              this.mediaHashCache.set(rel, { fingerprint: fp, sha256, bytes });
            }
            const assetBasename = `med-${sha256.slice(0, 32)}.bin`;
            seenMedia.add(rel);
            out.push({
              relPath: rel,
              absFile: absChild,
              sha256,
              bytes,
              assetBasename,
              assetFile: `assets/media/${assetBasename}`,
            });
          } catch (err) {
            if (err instanceof Error && err.message.startsWith('Backup exceeds maximum')) throw err;
          }
        }
      }
    };
    walk(mediaDir, '');
    for (const k of this.mediaHashCache.keys()) {
      if (!seenMedia.has(k)) this.mediaHashCache.delete(k);
    }
    return out;
  }

  /** Collects lightweight Tier-1 state files under `homeDir` plus Tier-2 figure/media asset descriptors. */
  collectHomeEntries(): {
    entries: TarEntryInput[];
    manifest: BackupManifest;
    figures: LocalFigureDescriptor[];
    media: LocalMediaDescriptor[];
  } {
    const homeAbs = resolve(this.deps.homeDir);
    const cfg = this.config;
    const entries: TarEntryInput[] = [];
    let totalBytes = 0;

    const shouldSkipDir = (relPosix: string): boolean => {
      const lower = relPosix.toLowerCase();
      if (isModelsRel(relPosix)) return true;
      if (isWebdavSyncRel(relPosix)) return true;
      if (!cfg.includeWorkspaceGit && (lower === 'companion/workspace/.git' || lower.startsWith('companion/workspace/.git/'))) return true;
      if (!cfg.includeChatHistory && (lower === 'companion/data/runs' || lower.startsWith('companion/data/runs/'))) return true;
      // Tier-2 assets are stored incrementally under remote `assets/` rather than re-packed into every state tar
      if (lower === 'companion/data/media' || lower.startsWith('companion/data/media/')) return true;
      if (lower === 'companion/context/snapshots' || lower.startsWith('companion/context/snapshots/')) return true;
      if (lower.startsWith('companion/data/figures/')) return true;
      return false;
    };

    const shouldSkipFile = (relPosix: string, baseName: string): boolean => {
      const lowerRel = relPosix.toLowerCase();
      const lowerBase = baseName.toLowerCase();
      if (lowerBase === 'instance.lock' || lowerBase === '.restart-request') return true;
      if (lowerBase.includes('.tmp-') || lowerBase.endsWith('.tmp')) return true;
      if (isWebdavSyncRel(relPosix)) return true;
      if (!cfg.includeApiKeys && isEnvFileName(baseName)) return true;
      if (!cfg.includeFigures && lowerRel.startsWith('companion/data/figures/')) return true;
      if (!cfg.includeChatHistory && (
        lowerRel === 'companion/data/session-main.jsonl'
        || lowerRel === 'companion/data/usage.jsonl'
      )) return true;
      return false;
    };

    const walk = (absDir: string, relPrefix: string): void => {
      let dirents;
      try { dirents = readdirSync(absDir, { withFileTypes: true }); } catch { return; }
      for (const d of dirents) {
        if (d.isSymbolicLink()) continue;
        const relPosix = relPrefix ? `${relPrefix}/${d.name}` : d.name;
        const absChild = join(absDir, d.name);
        if (d.isDirectory()) {
          if (shouldSkipDir(relPosix)) continue;
          walk(absChild, relPosix);
        } else if (d.isFile()) {
          if (shouldSkipFile(relPosix, d.name)) continue;
          try {
            const st = statSync(absChild);
            let bytes: Buffer = readFileSync(absChild);
            if (relPosix.toLowerCase() === 'companion/.env.companion') {
              bytes = stripEnvKey(bytes, WEBDAV_PASSWORD_KEY);
              if (bytes.byteLength === 0) continue;
            }
            if (entries.length + 1 >= MAX_ARCHIVE_FILES) {
              throw new Error(`Backup exceeds maximum file limit (${MAX_ARCHIVE_FILES})`);
            }
            totalBytes += bytes.byteLength;
            if (totalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
              throw new Error(`Backup exceeds maximum uncompressed size (${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes)`);
            }
            entries.push({ relPath: `home/${relPosix}`, bytes, mtimeMs: st.mtimeMs });
          } catch (err) {
            if (err instanceof Error && err.message.startsWith('Backup exceeds maximum')) throw err;
          }
        }
      }
    };

    if (existsSync(homeAbs)) walk(homeAbs, '');

    const sharedBudget = { files: entries.length + 1, bytes: totalBytes };
    const figures = cfg.includeFigures ? this.scanLocalFigures(sharedBudget) : [];
    const media = cfg.includeChatHistory ? this.scanLocalMedia(sharedBudget) : [];

    const manifest: BackupManifest = {
      formatVersion: 2,
      deviceId: this.state.deviceId,
      appVersion: this.deps.appVersion,
      createdAt: new Date().toISOString(),
      hostname: hostname(),
      fileCount: entries.length + figures.length + media.length,
      included: {
        apiKeys: cfg.includeApiKeys,
        chatHistory: cfg.includeChatHistory,
        figures: cfg.includeFigures,
        workspaceGit: cfg.includeWorkspaceGit,
      },
      assets: {
        figures: figures.map(({ name, assetFile, sha256, bytes }) => ({ name, assetFile, sha256, bytes })),
        media: media.map(({ relPath, assetFile, sha256, bytes }) => ({ relPath, assetFile, sha256, bytes })),
      },
    };
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    if (totalBytes + manifestBytes.byteLength > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error(`Backup exceeds maximum uncompressed size (${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes)`);
    }
    const manifestEntry: TarEntryInput = {
      relPath: 'webdav-manifest.json',
      bytes: manifestBytes,
    };
    return { entries: [manifestEntry, ...entries], manifest, figures, media };
  }

  /** Awaits an in-flight backup if one is running, otherwise runs a bounded shutdown backup. */
  async waitForOrRunShutdownBackup(timeoutMs = 12_000): Promise<BackupNowResult> {
    if (this.activeBackupPromise) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeoutResult = new Promise<BackupNowResult>((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, error: `In-flight backup did not finish within ${timeoutMs} ms` }),
          timeoutMs,
        );
      });
      try {
        return await Promise.race([this.activeBackupPromise, timeoutResult]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return this.backupNow(timeoutMs);
  }

  /** Uploads missing Tier-2 assets first, then atomically uploads Tier-1 state snapshot and prunes old snapshots. */
  async backupNow(timeoutMs = 120_000): Promise<BackupNowResult> {
    if (this.busyOp) {
      return { ok: false, error: `Sync operation in progress (${this.busyOp})` };
    }
    if (!this.isConfigured()) {
      return { ok: false, error: 'WebDAV URL is not configured' };
    }
    this.busyOp = 'backup';
    const run = this.runBackup(timeoutMs);
    this.activeBackupPromise = run;
    try {
      return await run;
    } finally {
      if (this.activeBackupPromise === run) this.activeBackupPromise = null;
      this.busyOp = null;
    }
  }

  private async runBackup(timeoutMs: number): Promise<BackupNowResult> {
    const deadlineAt = Date.now() + timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`WebDAV backup timed out (${timeoutMs} ms)`)),
      timeoutMs,
    );
    const remainingMs = (): number => {
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        throw reason instanceof Error ? reason : new Error(`WebDAV backup timed out (${timeoutMs} ms)`);
      }
      const left = deadlineAt - Date.now();
      if (left <= 0) {
        const err = new Error(`WebDAV backup timed out (${timeoutMs} ms)`);
        controller.abort(err);
        throw err;
      }
      return left;
    };

    try {
      await this.deps.beforeBackup?.();
      remainingMs();
      const { entries, manifest, figures, media } = this.collectHomeEntries();
      const client = this.makeClient();
      await client.ensureDirectory(Math.min(remainingMs(), 20_000), controller.signal);

      let assetsUploaded = 0;

      // Upload only missing Tier-2 figure packs before publishing the new state snapshot
      if (figures.length > 0) {
        await client.ensureDirectory(Math.min(remainingMs(), 20_000), controller.signal, 'assets/figures');
        const remoteFigs = await client.listAssetFilenames('assets/figures', Math.min(remainingMs(), 20_000), controller.signal);
        for (const fig of figures) {
          if (remoteFigs.has(fig.assetBasename)) continue;
          const packBytes = fig.packArchive();
          if (packBytes.byteLength > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
            throw new Error(`Figure asset "${fig.name}" exceeds maximum allowed size`);
          }
          if (sha256Hex(packBytes) !== fig.sha256) {
            this.figureHashCache.delete(fig.name);
            throw new Error(`Figure asset "${fig.name}" changed during backup; retry`);
          }
          await client.uploadAsset(fig.assetFile, packBytes, remainingMs(), controller.signal);
          remoteFigs.add(fig.assetBasename);
          assetsUploaded += 1;
        }
      }

      // Upload only missing Tier-2 media blobs before publishing the new state snapshot
      if (media.length > 0) {
        await client.ensureDirectory(Math.min(remainingMs(), 20_000), controller.signal, 'assets/media');
        const remoteMedia = await client.listAssetFilenames('assets/media', Math.min(remainingMs(), 20_000), controller.signal);
        for (const item of media) {
          if (remoteMedia.has(item.assetBasename)) continue;
          const raw = readFileSync(item.absFile);
          if (sha256Hex(raw) !== item.sha256) {
            this.mediaHashCache.delete(item.relPath);
            throw new Error(`Media asset "${item.relPath}" changed during backup; retry`);
          }
          await client.uploadAsset(item.assetFile, raw, remainingMs(), controller.signal);
          remoteMedia.add(item.assetBasename);
          assetsUploaded += 1;
        }
      }

      const archive = packTarGz(entries);
      if (archive.byteLength > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
        throw new Error(`Compressed backup exceeds maximum allowed size (${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes)`);
      }
      const filename = formatStateFilename(new Date(), this.deviceTag());
      await client.uploadFile(filename, archive, remainingMs(), controller.signal);

      let pruned = 0;
      if (!controller.signal.aborted && deadlineAt - Date.now() > 500) {
        try {
          const list = await client.listBackups(Math.min(remainingMs(), 20_000), controller.signal);
          if (list.length > this.config.keepCount) {
            const toDrop = list.slice(this.config.keepCount);
            for (const item of toDrop) {
              if (item.filename === filename) continue;
              if (controller.signal.aborted || deadlineAt - Date.now() <= 200) break;
              try {
                await client.deleteFile(item.filename, Math.min(remainingMs(), 15_000), controller.signal);
                pruned += 1;
              } catch {
                // Non-fatal: only count confirmed deletions
              }
            }
          }
        } catch {
          // Upload already succeeded; pruning failure is non-fatal
        }
      }

      this.configEpoch += 1;
      this.pendingRemoteUpdate = null;
      this.state = {
        ...this.state,
        lastBackupAt: manifest.createdAt,
        lastBackupFile: filename,
        lastBackupBytes: archive.byteLength,
        lastError: null,
      };
      this.persistState();
      await this.stateWriter.flush();
      return {
        ok: true,
        filename,
        bytes: archive.byteLength,
        fileCount: manifest.fileCount,
        assetsUploaded,
        pruned,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state = { ...this.state, lastError: msg };
      this.persistState();
      return { ok: false, error: msg };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Downloads, verifies, and stages a v1 or v2 remote snapshot (reusing matching local assets), then requests restart. */
  async restoreBackup(filename: string, timeoutMs = 120_000): Promise<RestoreBackupResult> {
    if (!isValidBackupFilename(filename)) {
      return { ok: false, error: `Invalid backup filename: ${filename}` };
    }
    if (this.busyOp) {
      return { ok: false, error: `Sync operation in progress (${this.busyOp})` };
    }
    if (!this.isConfigured()) {
      return { ok: false, error: 'WebDAV URL is not configured' };
    }
    this.busyOp = 'restore';
    const deadlineAt = Date.now() + timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`WebDAV restore timed out (${timeoutMs} ms)`)),
      timeoutMs,
    );
    const remainingMs = (): number => {
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        throw reason instanceof Error ? reason : new Error(`WebDAV restore timed out (${timeoutMs} ms)`);
      }
      const left = deadlineAt - Date.now();
      if (left <= 0) {
        const err = new Error(`WebDAV restore timed out (${timeoutMs} ms)`);
        controller.abort(err);
        throw err;
      }
      return left;
    };

    let stagedDir: string | null = null;
    try {
      const client = this.makeClient();
      const archive = await client.downloadFile(filename, remainingMs(), controller.signal);
      const entries = readTarGzEntries(archive);

      const manifestEntry = entries.find((e) => e.relPath === 'webdav-manifest.json');
      if (!manifestEntry) {
        throw new Error('Archive is missing webdav-manifest.json');
      }
      const manifest = JSON.parse(manifestEntry.bytes.toString('utf8')) as Partial<BackupManifest>;
      if (manifest.formatVersion !== 1 && manifest.formatVersion !== 2) {
        throw new Error(`Unsupported backup formatVersion: ${String(manifest.formatVersion)}`);
      }
      const homeEntries = entries.filter((e) => e.relPath.startsWith('home/'));
      if (homeEntries.length === 0) {
        throw new Error('Backup archive contains no home/ files');
      }

      const homeAbs = resolve(this.deps.homeDir);
      const parentAbs = dirname(homeAbs);
      const stagedName = formatStagedDirName(new Date());
      stagedDir = join(parentAbs, stagedName);
      rmSync(stagedDir, { recursive: true, force: true });
      mkdirSync(stagedDir, { recursive: true });

      const stagedRoot = resolve(stagedDir);
      const allowApiKeys = manifest.included?.apiKeys === true;
      const includeFigures = manifest.included?.figures !== false;
      const includeChatHistory = manifest.included?.chatHistory !== false;
      let stagedFileCount = 0;
      let stagedTotalBytes = 0;

      for (const entry of homeEntries) {
        const innerRel = entry.relPath.slice('home/'.length);
        const lowerRel = innerRel.toLowerCase();
        if (!innerRel || isModelsRel(innerRel) || isWebdavSyncRel(innerRel)) continue;
        if (!includeFigures && (lowerRel === 'companion/data/figures' || lowerRel.startsWith('companion/data/figures/'))) continue;
        if (!includeChatHistory && (
          lowerRel === 'companion/data/session-main.jsonl'
          || lowerRel === 'companion/data/usage.jsonl'
          || lowerRel === 'companion/data/runs'
          || lowerRel.startsWith('companion/data/runs/')
          || lowerRel === 'companion/data/media'
          || lowerRel.startsWith('companion/data/media/')
        )) continue;
        const isSecret = isEnvFileName(basename(innerRel));
        if (isSecret && !allowApiKeys) continue;
        let bytes = entry.bytes;
        if (innerRel.toLowerCase() === 'companion/.env.companion') {
          bytes = stripEnvKey(bytes, WEBDAV_PASSWORD_KEY);
          if (bytes.byteLength === 0) continue;
        }
        const dest = resolve(stagedRoot, innerRel);
        if (dest !== stagedRoot && !dest.startsWith(`${stagedRoot}${sep}`)) {
          throw new Error(`Unsafe restore entry path: ${entry.relPath}`);
        }
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, bytes, isSecret ? { mode: 0o600 } : undefined);
        if (isSecret) {
          try { chmodSync(dest, 0o600); } catch { /* ignore on non-POSIX */ }
        }
        stagedFileCount += 1;
        stagedTotalBytes += bytes.byteLength;
      }

      let assetsDownloaded = 0;
      let assetsReused = 0;

      // Tier-2 asset restoration for v2 snapshots (fail-fast manifest validation, then targeted local reuse + SHA-256 verified downloads)
      if (manifest.formatVersion === 2 && manifest.assets && typeof manifest.assets === 'object') {
        const figRefs = includeFigures && Array.isArray(manifest.assets.figures) ? manifest.assets.figures : [];
        const mediaRefs = includeChatHistory && Array.isArray(manifest.assets.media) ? manifest.assets.media : [];
        if (figRefs.length + mediaRefs.length > MAX_ARCHIVE_FILES) {
          throw new Error(`Backup manifest exceeds maximum asset limit (${MAX_ARCHIVE_FILES})`);
        }

        const validatedFigs: Array<{ cleanName: string; assetFile: string; expectedSha: string }> = [];
        const seenPacks = new Set<string>();
        for (const ref of figRefs) {
          if (!ref || typeof ref.name !== 'string' || typeof ref.assetFile !== 'string' || typeof ref.sha256 !== 'string') {
            throw new Error('Malformed figure asset reference in backup manifest');
          }
          const cleanName = sanitizeArchivePath(ref.name);
          if (cleanName.includes('/')) {
            throw new Error(`Unsafe figure pack name: ${ref.name}`);
          }
          const keyLower = cleanName.toLowerCase();
          if (seenPacks.has(keyLower)) {
            throw new Error(`Duplicate figure pack in manifest: ${cleanName}`);
          }
          seenPacks.add(keyLower);
          if (!SHA256_HEX_RE.test(ref.sha256)) {
            throw new Error(`Invalid figure asset hash: ${ref.assetFile}`);
          }
          const expectedSha = ref.sha256.toLowerCase();
          const expectedAssetFile = `assets/figures/fig-${expectedSha.slice(0, 32)}.tar.gz`;
          if (!isValidAssetRelPath(ref.assetFile) || ref.assetFile !== expectedAssetFile) {
            throw new Error(`Invalid figure asset reference: ${ref.assetFile}`);
          }
          validatedFigs.push({ cleanName, assetFile: ref.assetFile, expectedSha });
        }

        const validatedMedia: Array<{ cleanRel: string; assetFile: string; expectedSha: string }> = [];
        const seenMedia = new Set<string>();
        for (const ref of mediaRefs) {
          if (!ref || typeof ref.relPath !== 'string' || typeof ref.assetFile !== 'string' || typeof ref.sha256 !== 'string') {
            throw new Error('Malformed media asset reference in backup manifest');
          }
          const cleanRel = sanitizeArchivePath(ref.relPath);
          if (isEnvFileName(basename(cleanRel))) {
            throw new Error(`Unsafe media asset filename: ${ref.relPath}`);
          }
          const keyLower = cleanRel.toLowerCase();
          if (seenMedia.has(keyLower)) {
            throw new Error(`Duplicate media asset in manifest: ${cleanRel}`);
          }
          seenMedia.add(keyLower);
          if (!SHA256_HEX_RE.test(ref.sha256)) {
            throw new Error(`Invalid media asset hash: ${ref.assetFile}`);
          }
          const expectedSha = ref.sha256.toLowerCase();
          const expectedAssetFile = `assets/media/med-${expectedSha.slice(0, 32)}.bin`;
          if (!isValidAssetRelPath(ref.assetFile) || ref.assetFile !== expectedAssetFile) {
            throw new Error(`Invalid media asset reference: ${ref.assetFile}`);
          }
          validatedMedia.push({ cleanRel, assetFile: ref.assetFile, expectedSha });
        }

        if (validatedFigs.length > 0) {
          const stagedFiguresRoot = resolve(stagedRoot, 'companion', 'data', 'figures');
          mkdirSync(stagedFiguresRoot, { recursive: true });
          for (const { cleanName, assetFile, expectedSha } of validatedFigs) {
            if (stagedFileCount >= MAX_ARCHIVE_FILES) {
              throw new Error(`Restore exceeds maximum file limit (${MAX_ARCHIVE_FILES})`);
            }
            if (stagedTotalBytes >= MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
              throw new Error(`Restore exceeds maximum size (${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes)`);
            }
            const packDestRoot = resolve(stagedFiguresRoot, cleanName);
            if (!packDestRoot.startsWith(`${stagedFiguresRoot}${sep}`)) {
              throw new Error(`Unsafe figure destination path: ${cleanName}`);
            }

            const localPack = this.tryReadLocalFigureEntries(homeAbs, cleanName, expectedSha);
            let packEntries: Array<{ relPath: string; bytes: Buffer }>;
            if (localPack) {
              if (stagedFileCount + localPack.entries.length > MAX_ARCHIVE_FILES) {
                throw new Error(`Restore exceeds maximum file limit (${MAX_ARCHIVE_FILES})`);
              }
              if (stagedTotalBytes + localPack.rawBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
                throw new Error(`Restore exceeds maximum size (${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes)`);
              }
              packEntries = localPack.entries;
              assetsReused += 1;
            } else {
              const assetBuf = await client.downloadAsset(assetFile, remainingMs(), controller.signal);
              if (sha256Hex(assetBuf) !== expectedSha) {
                throw new Error(`Integrity mismatch for figure asset "${cleanName}"`);
              }
              packEntries = readTarGzEntries(assetBuf, {
                maxFiles: MAX_ARCHIVE_FILES - stagedFileCount,
                maxTotalBytes: MAX_ARCHIVE_UNCOMPRESSED_BYTES - stagedTotalBytes,
              });
              if (packEntries.length === 0) {
                throw new Error(`Figure asset "${cleanName}" is empty`);
              }
              assetsDownloaded += 1;
            }

            mkdirSync(packDestRoot, { recursive: true });
            for (const fe of packEntries) {
              if (isEnvFileName(basename(fe.relPath))) {
                throw new Error(`Unsafe secret file inside figure asset "${cleanName}": ${fe.relPath}`);
              }
              const dest = resolve(packDestRoot, fe.relPath);
              if (dest !== packDestRoot && !dest.startsWith(`${packDestRoot}${sep}`)) {
                throw new Error(`Unsafe figure asset entry path: ${fe.relPath}`);
              }
              mkdirSync(dirname(dest), { recursive: true });
              writeFileSync(dest, fe.bytes);
              stagedFileCount += 1;
              stagedTotalBytes += fe.bytes.byteLength;
            }
          }
        }

        if (validatedMedia.length > 0) {
          const stagedMediaRoot = resolve(stagedRoot, 'companion', 'data', 'media');
          mkdirSync(stagedMediaRoot, { recursive: true });
          for (const { cleanRel, assetFile, expectedSha } of validatedMedia) {
            const dest = resolve(stagedMediaRoot, cleanRel);
            if (!dest.startsWith(`${stagedMediaRoot}${sep}`)) {
              throw new Error(`Unsafe media destination path: ${cleanRel}`);
            }
            if (stagedFileCount >= MAX_ARCHIVE_FILES) {
              throw new Error(`Restore exceeds maximum file limit (${MAX_ARCHIVE_FILES})`);
            }
            const localBytes = this.tryReadLocalMediaBytes(homeAbs, cleanRel, expectedSha);
            let rawBuf: Buffer;
            if (localBytes) {
              rawBuf = localBytes;
              assetsReused += 1;
            } else {
              rawBuf = await client.downloadAsset(assetFile, remainingMs(), controller.signal);
              if (sha256Hex(rawBuf) !== expectedSha) {
                throw new Error(`Integrity mismatch for media asset "${cleanRel}"`);
              }
              assetsDownloaded += 1;
            }
            stagedTotalBytes += rawBuf.byteLength;
            if (stagedTotalBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
              throw new Error(`Restore exceeds maximum size (${MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes)`);
            }
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, rawBuf);
            stagedFileCount += 1;
          }
        }
      }

      if (stagedFileCount === 0) {
        throw new Error('Backup archive contains no restorable home/ files');
      }

      const markerFile = `${homeAbs}${RESTORE_MARKER_SUFFIX}`;
      let prevStagedName: string | null = null;
      if (existsSync(markerFile)) {
        try {
          const prev = JSON.parse(readFileSync(markerFile, 'utf8')) as { stagedName?: unknown };
          if (typeof prev.stagedName === 'string') {
            const cleaned = basename(prev.stagedName);
            if (STAGED_NAME_RE.test(cleaned) && cleaned !== stagedName) prevStagedName = cleaned;
          }
        } catch { /* ignore unreadable prior marker */ }
      }

      const markerPayload = {
        stagedName,
        filename,
        stagedAt: new Date().toISOString(),
        preservePaths: ['models', 'companion/webdav-sync'],
        preserveEnvKeys: [{ file: 'companion/.env.companion', key: WEBDAV_PASSWORD_KEY }],
        included: {
          apiKeys: allowApiKeys,
          chatHistory: includeChatHistory,
          figures: includeFigures,
          workspaceGit: manifest.included?.workspaceGit === true,
        },
      };
      atomicWriteFile(markerFile, `${JSON.stringify(markerPayload, null, 2)}\n`);
      stagedDir = null; // handed off to CoreHost; never delete after marker commit

      if (prevStagedName) {
        try { rmSync(join(parentAbs, prevStagedName), { recursive: true, force: true }); } catch { /* ignore */ }
      }

      this.configEpoch += 1;
      this.pendingRemoteUpdate = null;
      this.state = {
        ...this.state,
        lastRestoreAt: markerPayload.stagedAt,
        lastRestoreFile: filename,
        lastError: null,
      };
      this.persistState();
      await this.stateWriter.flush();

      let restarting = false;
      if (this.deps.requestRestart) {
        try { restarting = this.deps.requestRestart(); } catch { restarting = false; }
      }
      return {
        ok: true,
        filename,
        fileCount: stagedFileCount,
        assetsDownloaded,
        assetsReused,
        restarting,
        restartRequired: !restarting,
      };
    } catch (err) {
      if (stagedDir) {
        try { rmSync(stagedDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.state = { ...this.state, lastError: msg };
      this.persistState();
      return { ok: false, error: msg };
    } finally {
      clearTimeout(timer);
      this.busyOp = null;
    }
  }

  async flush(): Promise<void> {
    await Promise.all([this.cfgWriter.flush(), this.stateWriter.flush()]);
  }
}
