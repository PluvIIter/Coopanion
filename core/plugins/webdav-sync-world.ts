/**
 * Independent Pluggable World Plugin: `world:webdav-sync` (WebDAV 同步)
 *
 * - Tiered sync: lightweight atomic `.tar.gz` state snapshots + incremental content-addressed
 *   assets (`figures/`, `media/`) for OpenList / Nextcloud / standard WebDAV.
 * - Zero LLM tools and zero system-prefix overhead.
 * - Supports manual backup/restore, startup update check (Scheme A prompt + Scheme B optional
 *   auto-import), and 4 independent auto-backup triggers (periodic, shutdown, after-turn, on-settings).
 */
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Language } from 'cortico/core/language.ts';
import type { RunPhase, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { WorldDefinition, WorldDescribe, WorldSection } from 'cortico/world.ts';
import type { RemoteBackupItem } from '../webdav-client.ts';
import { isSettingsRelPath, type WebdavSyncConfig, type WebdavSyncEngine } from '../webdav-sync.ts';

export const WEBDAV_SYNC_WORLD_ID = 'webdav-sync';
const TURN_DEBOUNCE_MS = 15_000;
const SETTINGS_DEBOUNCE_MS = 10_000;
const DEBOUNCE_MAX_WAIT_MS = 60_000;
const BUSY_RETRY_MS = 10_000;
const MAX_BUSY_RETRIES = 3;
const STARTUP_CHECK_DELAY_MS = 1_500;

export interface WebdavSyncWorldAssembly {
  engine: WebdavSyncEngine;
  homeDir: string;
  language?: () => Language;
  onCreate?: (world: WebdavSyncWorld) => void;
  /** Called on startup (Scheme A) when another device uploaded a newer unseen snapshot. */
  onRemoteUpdateFound?: (item: RemoteBackupItem) => void;
}

export class WebdavSyncWorld implements World {
  readonly id = WEBDAV_SYNC_WORLD_ID;
  private running = false;
  private restoreInitiated = false;
  private startupChecked = false;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private debounceSince: number | null = null;
  private busyRetryCount = 0;
  private watchers: FSWatcher[] = [];
  private hadActiveTurn = false;
  private turnHasSessionMessage = false;

  constructor(private readonly a: WebdavSyncWorldAssembly) {}

  envPromptVars(): null { return null; }
  tools(): ToolDef[] { return []; }

  /** Notifies the World that a user or assistant conversation message was appended to the session. */
  notifySessionMessage(): void {
    if (!this.running) return;
    this.turnHasSessionMessage = true;
  }

  onRunPhase(phase: RunPhase): void {
    if (!this.running || this.restoreInitiated) return;
    if (phase.state !== 'idle') {
      this.hadActiveTurn = true;
      return;
    }
    if (!this.hadActiveTurn) return;
    this.hadActiveTurn = false;
    const hadMessage = this.turnHasSessionMessage;
    this.turnHasSessionMessage = false;
    if (hadMessage && this.a.engine.getConfig().autoBackupAfterTurn) {
      this.scheduleDebouncedBackup(TURN_DEBOUNCE_MS);
    }
  }

  private clearDebounce(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.debounceSince = null;
    this.busyRetryCount = 0;
  }

  private closeWatchers(): void {
    for (const w of this.watchers.splice(0)) {
      try { w.close(); } catch { /* ignore */ }
    }
  }

  private syncAutoMechanisms(): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    this.closeWatchers();

    if (!this.running || this.restoreInitiated) {
      this.clearDebounce();
      return;
    }

    const cfg = this.a.engine.getConfig();
    if (!this.a.engine.isConfigured()) {
      this.clearDebounce();
      return;
    }

    if (!cfg.autoBackupAfterTurn && !cfg.autoBackupOnSettingsChange) {
      this.clearDebounce();
    }

    if (cfg.autoBackupIntervalMinutes > 0) {
      const intervalMs = cfg.autoBackupIntervalMinutes * 60_000;
      this.intervalTimer = setInterval(() => {
        if (!this.running || this.restoreInitiated) return;
        void this.a.engine.backupNow().catch((err) => {
          console.warn('[webdav-sync] scheduled backup failed:', err instanceof Error ? err.message : String(err));
        });
      }, intervalMs);
      this.intervalTimer.unref?.();
    }

    if (cfg.autoBackupOnSettingsChange) {
      this.attachSettingsWatchers();
    }
  }

  private attachSettingsWatchers(): void {
    const homeAbs = resolve(this.a.homeDir);
    if (!existsSync(homeAbs)) return;
    const onWatchEvent = (prefix: string, filename: string | Buffer | null) => {
      if (!this.running || this.restoreInitiated) return;
      if (!filename) return;
      const relRaw = String(filename).replace(/\\/g, '/').replace(/^\/+/, '');
      const relPosix = prefix ? `${prefix}/${relRaw}` : relRaw;
      if (isSettingsRelPath(relPosix)) {
        this.scheduleDebouncedBackup(SETTINGS_DEBOUNCE_MS);
      }
    };

    try {
      const w = watch(homeAbs, { recursive: true }, (_evt, filename) => onWatchEvent('', filename));
      w.on('error', () => { /* ignore transient fs watcher errors */ });
      this.watchers.push(w);
      return;
    } catch {
      // Fallback for platforms where recursive watch is unavailable
    }

    const fallbackDirs: Array<{ dir: string; prefix: string }> = [
      { dir: join(homeAbs, 'companion'), prefix: 'companion' },
      { dir: join(homeAbs, 'companion', 'workspace'), prefix: 'companion/workspace' },
      { dir: join(homeAbs, 'providers'), prefix: 'providers' },
    ];
    for (const { dir, prefix } of fallbackDirs) {
      if (!existsSync(dir)) continue;
      try {
        const w = watch(dir, (_evt, filename) => onWatchEvent(prefix, filename));
        w.on('error', () => { /* ignore */ });
        this.watchers.push(w);
      } catch { /* ignore */ }
    }
  }

  private scheduleDebouncedBackup(delayMs: number): void {
    if (!this.running || this.restoreInitiated || !this.a.engine.isConfigured()) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const now = Date.now();
    if (this.debounceSince === null) this.debounceSince = now;
    const remainingMaxWait = Math.max(0, DEBOUNCE_MAX_WAIT_MS - (now - this.debounceSince));
    const waitMs = Math.min(delayMs, remainingMaxWait);
    this.debounceTimer = setTimeout(() => {
      void this.fireDebouncedBackup();
    }, waitMs);
    this.debounceTimer.unref?.();
  }

  private async fireDebouncedBackup(): Promise<void> {
    this.debounceTimer = null;
    if (!this.running || this.restoreInitiated || !this.a.engine.isConfigured()) {
      this.clearDebounce();
      return;
    }
    if (this.a.engine.isBusy()) {
      if (this.busyRetryCount < MAX_BUSY_RETRIES) {
        this.busyRetryCount += 1;
        this.debounceTimer = setTimeout(() => {
          void this.fireDebouncedBackup();
        }, BUSY_RETRY_MS);
        this.debounceTimer.unref?.();
      } else {
        this.clearDebounce();
      }
      return;
    }
    this.debounceSince = null;
    this.busyRetryCount = 0;
    const res = await this.a.engine.backupNow();
    if (!res.ok) {
      console.warn('[webdav-sync] auto backup failed:', res.error ?? 'unknown error');
    }
  }

  private scheduleStartupCheck(): void {
    if (this.startupChecked || this.startupTimer) return;
    const cfg = this.a.engine.getConfig();
    if (!this.a.engine.isConfigured() || (!cfg.checkRemoteOnStartup && !cfg.autoRestoreOnStartup)) return;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (!this.running || this.restoreInitiated) return;
      this.startupChecked = true;
      void this.a.engine.checkStartupRemoteUpdate(8_000).then((res) => {
        if (!this.running) return;
        if (res.status === 'auto-restoring' && res.restore?.restarting) {
          this.restoreInitiated = true;
          this.clearDebounce();
        } else if (res.status === 'update-available' && res.item) {
          this.a.onRemoteUpdateFound?.(res.item);
        }
      }).catch((err) => {
        console.warn('[webdav-sync] startup check failed:', err instanceof Error ? err.message : String(err));
      });
    }, STARTUP_CHECK_DELAY_MS);
    this.startupTimer.unref?.();
  }

  /** Runs a bounded backup during normal app shutdown when opted in and configured. */
  async backupIfAutoOnShutdown(timeoutMs = 12_000): Promise<void> {
    if (!this.running || this.restoreInitiated) return;
    const cfg = this.a.engine.getConfig();
    if (!cfg.autoBackupOnShutdown || !this.a.engine.isConfigured()) return;
    const res = await this.a.engine.waitForOrRunShutdownBackup(timeoutMs);
    if (!res.ok) {
      console.warn('[webdav-sync] shutdown backup failed:', res.error ?? 'unknown error');
    }
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const ui = WEBDAV_UI_TEXT[language] ?? WEBDAV_UI_TEXT.en;
    return {
      label: ui.label,
      panels: [
        { id: 'sync', title: ui.title, getMethods: ['status', 'list'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'sync') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.a.engine.getStatus();
        if (method === 'save') {
          const patch = args[0] && typeof args[0] === 'object'
            ? (args[0] as Partial<WebdavSyncConfig> & { password?: string; clearPassword?: boolean })
            : {};
          const st = await this.a.engine.saveConfig(patch);
          this.syncAutoMechanisms();
          return st;
        }
        if (method === 'test') {
          if (!this.running) throw new Error('WebDAV sync extension is disabled');
          const draft = args[0] && typeof args[0] === 'object'
            ? (args[0] as Partial<WebdavSyncConfig> & { password?: string; clearPassword?: boolean })
            : undefined;
          return this.a.engine.testConnection(draft);
        }
        if (method === 'list') {
          if (!this.running) throw new Error('WebDAV sync extension is disabled');
          const items = await this.a.engine.listBackups();
          return { items };
        }
        if (method === 'backupNow') {
          if (!this.running) throw new Error('WebDAV sync extension is disabled');
          return this.a.engine.backupNow();
        }
        if (method === 'restore') {
          if (!this.running) throw new Error('WebDAV sync extension is disabled');
          const filename = typeof args[0] === 'string' ? args[0] : '';
          const res = await this.a.engine.restoreBackup(filename);
          if (res.ok && res.restarting) {
            this.restoreInitiated = true;
            this.clearDebounce();
          }
          return res;
        }
        if (method === 'deleteRemote') {
          if (!this.running) throw new Error('WebDAV sync extension is disabled');
          const filename = typeof args[0] === 'string' ? args[0] : '';
          await this.a.engine.deleteRemoteBackup(filename);
          return { ok: true };
        }
        if (method === 'dismissRemoteUpdate') {
          if (!this.running) throw new Error('WebDAV sync extension is disabled');
          const filename = typeof args[0] === 'string' ? args[0] : undefined;
          return this.a.engine.dismissRemoteUpdate(filename);
        }
        throw new Error(`no method ${method}`);
      },
    };
  }

  async start(_host: WorldHost): Promise<void> {
    this.running = true;
    this.restoreInitiated = false;
    this.hadActiveTurn = false;
    this.turnHasSessionMessage = false;
    this.a.engine.setWorldRunning(true);
    this.syncAutoMechanisms();
    this.scheduleStartupCheck();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.hadActiveTurn = false;
    this.turnHasSessionMessage = false;
    this.a.engine.setWorldRunning(false);
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    this.clearDebounce();
    this.closeWatchers();
    await this.a.engine.flush();
  }
}

interface WebdavUiLabels {
  label: string;
  title: string;
}

const WEBDAV_UI_TEXT: Readonly<Record<Language, WebdavUiLabels>> = {
  zh: { label: 'WebDAV 同步', title: 'WebDAV 同步' },
  'zh-Hant': { label: 'WebDAV 同步', title: 'WebDAV 同步' },
  en: { label: 'WebDAV Sync', title: 'WebDAV Sync' },
  ja: { label: 'WebDAV 同期', title: 'WebDAV 同期' },
  ko: { label: 'WebDAV 동기화', title: 'WebDAV 동기화' },
  fr: { label: 'Sync WebDAV', title: 'Synchronisation WebDAV' },
  de: { label: 'WebDAV-Sync', title: 'WebDAV-Synchronisierung' },
  'es-419': { label: 'Sinc. WebDAV', title: 'Sincronización WebDAV' },
  'pt-BR': { label: 'Sinc. WebDAV', title: 'Sincronização WebDAV' },
  it: { label: 'Sinc. WebDAV', title: 'Sincronizzazione WebDAV' },
  ru: { label: 'WebDAV', title: 'Синхронизация WebDAV' },
};

const DESCRIBE: WorldDescribe = {
  tools: [],
  events: [],
};

export function webdavSyncWorldDefinition(assembly: WebdavSyncWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: WEBDAV_SYNC_WORLD_ID,
    get label() {
      const lang = assembly.language?.() ?? 'zh';
      return (WEBDAV_UI_TEXT[lang] ?? WEBDAV_UI_TEXT.en).label;
    },
    defaults: () => ({ enabled: false }),
    create: () => {
      assembly.engine.setWorldRunning(false);
      const world = new WebdavSyncWorld(assembly);
      assembly.onCreate?.(world);
      return world;
    },
    describe: DESCRIBE,
  };
}
