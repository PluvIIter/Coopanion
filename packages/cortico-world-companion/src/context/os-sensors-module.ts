/**
 * Standalone Cortico World Plugin: `cortico-world-os-sensors` (系统感知)
 *
 * Exposes read-only Windows OS context blocks on `ContextBlockRegistry`:
 * - `os.media` (SMTC current playing media)
 * - `os.hardware` (Core Audio volume/mute/device + laptop battery)
 * - `os.notifications` (default OFF; read-only `wpndatabase.db` Toast XML)
 * - `os.clipboard` (default OFF; RAM-only sequence-checked CF_UNICODETEXT)
 *
 * Exposes tool `os_get_status`. Zero cross-plugin imports.
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import { formatClockHM, formatRelativeAgeZh } from 'companion-context';
import { SerializedJsonStore } from 'companion-runtime';
import {
  createInternalCompanionBus,
  type InternalCompanionBus,
  type InternalContextBlockItem,
  type InternalOsSensorsReader,
} from '../internal-bus.ts';
import {
  ClipboardWatcher,
  isIgnoredMediaSession,
  readBatteryStatus,
  readRecentNotifications,
  WinOsHelperClient,
  type AudioEndpointSnapshot,
  type BatteryStatusSnapshot,
  type ClipboardSnapshot,
  type MediaPlaybackSnapshot,
  type ToastNotificationItem,
} from '../sensors/win-sensors.ts';

export const OS_SENSORS_WORLD_ID = 'os-sensors';
export const CLIPBOARD_SNAPSHOT_MAX_AGE_MS = 5 * 60_000;

const OS_SENSORS_ENV_PATH = fileURLToPath(new URL('../companion-env.md', import.meta.url));

export interface OsSensorsConfig {
  enabled: boolean;
  mediaEnabled: boolean;
  hardwareEnabled: boolean;
  notificationsEnabled: boolean;
  clipboardEnabled: boolean;
  notificationBlocklist: string[];
}

export function defaultOsSensorsConfig(): OsSensorsConfig {
  return {
    enabled: true,
    mediaEnabled: true,
    hardwareEnabled: true,
    notificationsEnabled: true,
    clipboardEnabled: true,
    notificationBlocklist: [],
  };
}

export function sanitizeOsSensorsConfig(raw: unknown, fallback: OsSensorsConfig): OsSensorsConfig {
  const rec = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const blocklist = Array.isArray(rec.notificationBlocklist)
    ? [...new Set(
        rec.notificationBlocklist
          .filter((x): x is string => typeof x === 'string')
          .map((s) => s.trim().slice(0, 64))
          .filter(Boolean),
      )].slice(0, 50)
    : [...fallback.notificationBlocklist];
  return {
    enabled: typeof rec.enabled === 'boolean' ? rec.enabled : fallback.enabled,
    mediaEnabled: typeof rec.mediaEnabled === 'boolean' ? rec.mediaEnabled : fallback.mediaEnabled,
    hardwareEnabled: typeof rec.hardwareEnabled === 'boolean' ? rec.hardwareEnabled : fallback.hardwareEnabled,
    notificationsEnabled: typeof rec.notificationsEnabled === 'boolean' ? rec.notificationsEnabled : fallback.notificationsEnabled,
    clipboardEnabled: typeof rec.clipboardEnabled === 'boolean' ? rec.clipboardEnabled : fallback.clipboardEnabled,
    notificationBlocklist: blocklist,
  };
}

export interface OsSensorsStatusView {
  worldRunning: boolean;
  platformSupported: boolean;
  privacyMode: boolean;
  helperRunning: boolean;
  helperNeeded: boolean;
  config: OsSensorsConfig;
  media: MediaPlaybackSnapshot | null;
  audio: AudioEndpointSnapshot | null;
  battery: BatteryStatusSnapshot | null;
  clipboardPreview: string | null;
  notificationCount: number;
}

export interface OsSensorsBackends {
  helper?: Pick<WinOsHelperClient, 'sync' | 'stop' | 'resetForStart' | 'getLatest' | 'isRunning' | 'clearCache'>;
  clipboard?: Pick<ClipboardWatcher, 'poll' | 'getLatest' | 'clear'>;
  readBattery?: () => BatteryStatusSnapshot | null;
  readNotifications?: (opts: { blocklist: readonly string[]; limit?: number }) => Promise<ToastNotificationItem[]>;
}

export interface OsSensorsWorldAssembly {
  deployDir: string;
  bus?: InternalCompanionBus;
  backends?: OsSensorsBackends;
  language?: () => Language;
  reloadPrefix?: () => Promise<void>;
  onActiveChange?: (world: OsSensorsWorld | null) => void;
}

export const OS_GET_STATUS_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'os_get_status',
  tags: ['read', 'snapshot'],
  description: 'Read currently enabled OS context: playing media, audio volume/device, laptop battery, recent non-sensitive notifications, and latest sanitized clipboard snippet.',
  parameters: { type: 'object', properties: {}, required: [] },
};

const LABELS: Readonly<Record<Language, string>> = {
  zh: '系统感知',
  'zh-Hant': '系統感知',
  en: 'OS Sensors',
  ja: 'OS Sensors',
  ko: 'OS Sensors',
  fr: 'OS Sensors',
  de: 'OS Sensors',
  'es-419': 'OS Sensors',
  'pt-BR': 'OS Sensors',
  it: 'OS Sensors',
  ru: 'OS Sensors',
};

function formatMediaLine(m: MediaPlaybackSnapshot | null): string | null {
  if (!m || (!m.title && !m.artist)) return null;
  const label = [m.title, m.artist].filter(Boolean).join(' - ');
  const st = m.status === 'Playing' ? '播放中' : m.status === 'Paused' ? '已暂停' : m.status;
  return `[当前媒体] ${label}${st ? `（${st}）` : ''}`;
}

function formatHardwareLine(audio: AudioEndpointSnapshot | null, battery: BatteryStatusSnapshot | null): string | null {
  const parts: string[] = [];
  if (audio) {
    const vol = audio.muted ? '静音' : `音量 ${audio.volumePct}%`;
    parts.push(audio.deviceName ? `${vol} · ${audio.deviceName}` : vol);
  }
  if (battery) {
    const chg = battery.charging ? '充电中' : battery.onAc ? '外接电源' : '电池供电';
    parts.push(`电量 ${battery.percent}%（${chg}）`);
  }
  return parts.length > 0 ? `[系统硬件] ${parts.join(' · ')}` : null;
}

function formatNotificationsBlock(items: readonly ToastNotificationItem[], nowMs = Date.now()): string | null {
  if (items.length === 0) return null;
  const lines = items.map((n) => {
    const age = typeof n.arrivalMs === 'number' && Number.isFinite(n.arrivalMs) && n.arrivalMs > 0
      ? `（${formatRelativeAgeZh(nowMs - n.arrivalMs)}）`
      : '';
    return `- [${n.appId}]${age} ${[n.title, n.body].filter(Boolean).join(': ')}`;
  });
  return `[近期系统通知（当前 ${formatClockHM(nowMs)}）]\n${lines.join('\n')}`;
}

function formatClipboardLine(clip: ClipboardSnapshot | null): string | null {
  if (!clip || !clip.text) return null;
  return `[剪贴板摘录] ${clip.text}`;
}

export class OsSensorsWorld implements World {
  readonly id = OS_SENSORS_WORLD_ID;
  private readonly bus: InternalCompanionBus;
  private readonly store: SerializedJsonStore<OsSensorsConfig>;
  private readonly helper: NonNullable<OsSensorsBackends['helper']>;
  private readonly clipboard: NonNullable<OsSensorsBackends['clipboard']>;
  private readonly readBatteryFn: () => BatteryStatusSnapshot | null;
  private readonly readNotificationsFn: (opts: { blocklist: readonly string[]; limit?: number }) => Promise<ToastNotificationItem[]>;
  private running = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private disposers: Array<() => void> = [];
  private cachedNotifications: ToastNotificationItem[] = [];
  private lastNotifPollMs = 0;
  private notifEpoch = 0;
  private wasPrivacy = false;
  private lastMediaKey = '';
  private mediaInitialized = false;
  private lastMediaChangedAt = 0;
  private seenNotifKeys = new Set<string>();
  private notifInitialized = false;
  private lastNotifChangedAt = 0;
  private lastClipText = '';
  private clipInitialized = false;
  private lastClipChangedAt = 0;
  private osReaderInstance: InternalOsSensorsReader | null = null;

  constructor(private readonly a: OsSensorsWorldAssembly) {
    this.bus = a.bus ?? createInternalCompanionBus();
    this.helper = a.backends?.helper ?? new WinOsHelperClient();
    this.clipboard = a.backends?.clipboard ?? new ClipboardWatcher();
    this.readBatteryFn = a.backends?.readBattery ?? readBatteryStatus;
    this.readNotificationsFn = a.backends?.readNotifications ?? ((opts) => readRecentNotifications({
      blocklist: opts.blocklist,
      limit: opts.limit ?? 5,
    }));
    this.store = new SerializedJsonStore<OsSensorsConfig>({
      file: join(a.deployDir, 'os-sensors', 'config.json'),
      label: 'os-sensors',
      createDefault: defaultOsSensorsConfig,
      parse: (raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return { ok: false, error: 'non-object JSON' };
        }
        return { ok: true, value: sanitizeOsSensorsConfig(raw, defaultOsSensorsConfig()) };
      },
      serialize: (cfg) => `${JSON.stringify(cfg, null, 2)}\n`,
    });
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Returns true when OS media tracking is active and a non-ignored session reports `Playing`. */
  isMediaPlaying(): boolean {
    if (!this.running || this.isPrivacy()) return false;
    const cfg = this.store.get();
    if (!cfg.enabled || !cfg.mediaEnabled) return false;
    const media = this.helper.getLatest().media;
    return Boolean(media && !isIgnoredMediaSession(media) && media.status === 'Playing');
  }

  private isPrivacy(): boolean {
    return Boolean(this.bus.guardrails?.isPrivacyMode());
  }

  getConfig(): OsSensorsConfig {
    const c = this.store.get();
    return { ...c, notificationBlocklist: [...c.notificationBlocklist] };
  }

  async saveConfig(patch: Partial<OsSensorsConfig>): Promise<OsSensorsConfig> {
    const { next, blocklistChanged } = await this.store.transact((cur) => {
      const prev = { ...cur, notificationBlocklist: [...cur.notificationBlocklist] };
      const updated = sanitizeOsSensorsConfig({ ...cur, ...patch }, cur);
      const changed = JSON.stringify(cur.notificationBlocklist) !== JSON.stringify(updated.notificationBlocklist);
      Object.assign(cur, updated);
      return {
        result: { next: updated, blocklistChanged: changed },
        rollback: (live) => { Object.assign(live, prev); },
      };
    });
    if (blocklistChanged) {
      this.notifEpoch += 1;
      this.cachedNotifications = [];
      this.lastNotifPollMs = 0;
    }
    this.syncHelperAndCaches();
    return { ...next, notificationBlocklist: [...next.notificationBlocklist] };
  }

  flush(): Promise<void> {
    return this.store.flush();
  }

  private syncHelperAndCaches(): void {
    const cfg = this.store.get();
    const privacy = this.isPrivacy();
    const active = this.running && cfg.enabled && !privacy;
    this.helper.sync({
      media: active && cfg.mediaEnabled,
      audio: active && cfg.hardwareEnabled,
      privacyMode: !active,
    });
    if (!this.running || !cfg.enabled || !cfg.clipboardEnabled) {
      this.clipboard.clear();
      this.lastClipText = '';
      this.clipInitialized = false;
      this.lastClipChangedAt = 0;
    } else if (privacy || this.wasPrivacy) {
      // Advance lastSequence both during privacy and on the privacy true -> false transition
      // so secrets copied during privacy mode are never read after exiting it.
      this.clipboard.poll({ enabled: true, privacyMode: true, sensitiveForeground: false });
      this.lastClipText = '';
      this.lastClipChangedAt = 0;
    }
    this.wasPrivacy = this.running ? privacy : false;
    if (!active || !cfg.mediaEnabled) {
      this.lastMediaKey = '';
      this.mediaInitialized = false;
      this.lastMediaChangedAt = 0;
    }
    if (!active || !cfg.notificationsEnabled) {
      this.notifEpoch += 1;
      this.cachedNotifications = [];
      this.lastNotifPollMs = 0;
      this.seenNotifKeys.clear();
      this.notifInitialized = false;
      this.lastNotifChangedAt = 0;
    }
  }

  async pollOnce(nowMs = Date.now()): Promise<void> {
    if (!this.running) return;
    const cfg = this.store.get();
    const privacy = this.isPrivacy();
    if (!cfg.enabled || privacy || this.wasPrivacy) {
      this.syncHelperAndCaches();
      return;
    }
    if (cfg.mediaEnabled) {
      const rawMedia = this.helper.getLatest().media;
      if (isIgnoredMediaSession(rawMedia)) {
        if (!this.mediaInitialized) {
          this.mediaInitialized = true;
          this.lastMediaKey = '';
        }
      } else {
        const m = rawMedia;
        const key = m && (m.title || m.artist) ? `${m.title ?? ''}|${m.artist ?? ''}|${m.status ?? ''}` : '';
        if (!this.mediaInitialized) {
          this.mediaInitialized = true;
          this.lastMediaKey = key;
          if (key) this.lastMediaChangedAt = nowMs;
        } else if (key !== this.lastMediaKey) {
          this.lastMediaKey = key;
          this.lastMediaChangedAt = nowMs;
          if (m && m.status === 'Playing' && (m.title || m.artist)) {
            this.bus.emitCompanionEvent({
              kind: 'media_changed',
              at: nowMs,
              summary: [m.title, m.artist].filter(Boolean).join(' - '),
            });
          }
        }
      }
    }
    if (cfg.clipboardEnabled) {
      const sensitive = Boolean(this.bus.desktopContext?.isSensitiveForeground?.());
      const clip = this.clipboard.poll({ enabled: true, privacyMode: privacy, sensitiveForeground: sensitive, nowMs });
      if (!sensitive) {
        if (!this.clipInitialized) {
          this.clipInitialized = true;
          this.lastClipText = clip?.text ?? '';
          if (this.lastClipText) this.lastClipChangedAt = clip?.capturedAtMs || nowMs;
        } else if (!clip?.text) {
          this.lastClipText = '';
          this.lastClipChangedAt = 0;
        } else if (clip.text !== this.lastClipText) {
          this.lastClipText = clip.text;
          this.lastClipChangedAt = clip.capturedAtMs || nowMs;
          this.bus.emitCompanionEvent({
            kind: 'clipboard_updated',
            at: nowMs,
            summary: clip.text.slice(0, 80),
          });
        }
      }
    }
    if (cfg.notificationsEnabled && nowMs - this.lastNotifPollMs >= 10_000) {
      this.lastNotifPollMs = nowMs;
      const epoch = this.notifEpoch;
      const items = await this.readNotificationsFn({ blocklist: cfg.notificationBlocklist, limit: 5 });
      if (epoch === this.notifEpoch && this.running && this.store.get().enabled && this.store.get().notificationsEnabled && !this.isPrivacy()) {
        this.cachedNotifications = items;
        const notifKey = (n: ToastNotificationItem) => (n.id ? `id:${n.id}` : `${n.appId}|${n.arrivalMs}|${n.title}|${n.body}`);
        const curKeys = new Set(items.map(notifKey));
        if (!this.notifInitialized) {
          this.notifInitialized = true;
          this.seenNotifKeys = curKeys;
          if (items.length > 0) this.lastNotifChangedAt = nowMs;
        } else {
          const newlyArrived = items.filter((n) => !this.seenNotifKeys.has(notifKey(n)));
          this.seenNotifKeys = curKeys;
          if (newlyArrived.length > 0) {
            this.lastNotifChangedAt = nowMs;
            const head = newlyArrived[0]!;
            this.bus.emitCompanionEvent({
              kind: 'notification_arrived',
              at: nowMs,
              summary: `[${head.appId}] ${[head.title, head.body].filter(Boolean).join(': ')}`.slice(0, 120),
            });
          }
        }
      }
    }
  }

  async readAuthorizedSnapshot(nowMs = Date.now()): Promise<{
    media: InternalContextBlockItem | null;
    hardware: InternalContextBlockItem | null;
    notifications: InternalContextBlockItem | null;
    clipboard: InternalContextBlockItem | null;
  }> {
    const cfg = this.store.get();
    if (!this.running || !cfg.enabled || this.isPrivacy()) {
      return { media: null, hardware: null, notifications: null, clipboard: null };
    }
    const FRESH_MS = 120_000;
    const mediaText = this.collectMedia();
    const hardwareText = this.collectHardware();
    const notifText = await this.collectNotifications(nowMs);
    if (!this.running || !this.store.get().enabled || this.isPrivacy()) {
      return { media: null, hardware: null, notifications: null, clipboard: null };
    }
    const clip = this.collectClipboardSnapshot(nowMs);
    const clipUpdatedAt = clip ? (clip.capturedAtMs || this.lastClipChangedAt || 0) : 0;
    const clipExpired = clipUpdatedAt > 0 && nowMs - clipUpdatedAt > CLIPBOARD_SNAPSHOT_MAX_AGE_MS;
    const clipText = clip && !clipExpired ? formatClipboardLine(clip) : null;
    return {
      media: mediaText
        ? { text: mediaText, updatedAt: this.lastMediaChangedAt || nowMs, fresh: this.lastMediaChangedAt > 0 && nowMs - this.lastMediaChangedAt <= FRESH_MS }
        : null,
      hardware: hardwareText
        ? { text: hardwareText, updatedAt: nowMs, fresh: false }
        : null,
      notifications: notifText
        ? { text: notifText, updatedAt: this.lastNotifChangedAt || 0, fresh: this.lastNotifChangedAt > 0 && nowMs - this.lastNotifChangedAt <= FRESH_MS }
        : null,
      clipboard: clipText
        ? { text: clipText, updatedAt: clipUpdatedAt, fresh: this.clipInitialized && clipUpdatedAt > 0 && nowMs - clipUpdatedAt <= FRESH_MS }
        : null,
    };
  }

  private readMediaSnapshot(): MediaPlaybackSnapshot | null {
    const m = this.helper.getLatest().media;
    return isIgnoredMediaSession(m) ? null : m;
  }

  private collectMedia(): string | null {
    const cfg = this.store.get();
    if (!this.running || !cfg.enabled || !cfg.mediaEnabled || this.isPrivacy()) return null;
    return formatMediaLine(this.readMediaSnapshot());
  }

  private collectHardware(): string | null {
    const cfg = this.store.get();
    if (!this.running || !cfg.enabled || !cfg.hardwareEnabled || this.isPrivacy()) return null;
    return formatHardwareLine(this.helper.getLatest().audio, this.readBatteryFn());
  }

  private async collectNotifications(nowMs = Date.now()): Promise<string | null> {
    const cfg = this.store.get();
    if (!this.running || !cfg.enabled || !cfg.notificationsEnabled || this.isPrivacy()) return null;
    if (this.cachedNotifications.length === 0 && nowMs - this.lastNotifPollMs >= 10_000) {
      this.lastNotifPollMs = nowMs;
      const epoch = this.notifEpoch;
      const items = await this.readNotificationsFn({ blocklist: cfg.notificationBlocklist, limit: 5 });
      if (epoch !== this.notifEpoch || !this.running || !this.store.get().enabled || !this.store.get().notificationsEnabled || this.isPrivacy()) return null;
      this.cachedNotifications = items;
    }
    return formatNotificationsBlock(this.cachedNotifications, nowMs);
  }

  private collectClipboardSnapshot(nowMs = Date.now()): ClipboardSnapshot | null {
    const cfg = this.store.get();
    if (!this.running || !cfg.enabled || !cfg.clipboardEnabled || this.isPrivacy()) return null;
    if (this.wasPrivacy) {
      this.syncHelperAndCaches();
      return null;
    }
    if (this.bus.desktopContext?.isSensitiveForeground?.()) {
      this.clipboard.poll({ enabled: true, privacyMode: false, sensitiveForeground: true, nowMs });
      return null;
    }
    return this.clipboard.poll({
      enabled: true,
      privacyMode: false,
      sensitiveForeground: false,
      nowMs,
    });
  }

  private collectClipboard(nowMs = Date.now()): string | null {
    return formatClipboardLine(this.collectClipboardSnapshot(nowMs));
  }

  envPromptVars(): Record<string, string> | null {
    const cfg = this.store.get();
    if (!this.running || !cfg.enabled || this.isPrivacy()) return null;
    if (!cfg.mediaEnabled && !cfg.hardwareEnabled && !cfg.notificationsEnabled && !cfg.clipboardEnabled) return null;
    return {
      'os.section': '## OS Sensors\n- Call `os_get_status` to check currently playing media, system volume/audio device, laptop battery, recent non-sensitive notifications, and sanitized clipboard snippet.',
    };
  }

  tools(): ToolDef[] {
    const cfg = this.store.get();
    if (!this.running || !cfg.enabled) return [];
    if (!cfg.mediaEnabled && !cfg.hardwareEnabled && !cfg.notificationsEnabled && !cfg.clipboardEnabled) return [];
    return [{
      ...OS_GET_STATUS_TOOL_DECL,
      handler: async () => {
        if (this.isPrivacy()) return 'Global privacy mode is enabled; OS status is hidden.';
        const parts = [
          this.collectMedia(),
          this.collectHardware(),
          await this.collectNotifications(),
          this.collectClipboard(),
        ].filter((x): x is string => Boolean(x));
        if (!this.running || !this.store.get().enabled || this.isPrivacy()) {
          return 'Global privacy mode is enabled; OS status is hidden.';
        }
        return parts.length > 0 ? parts.join('\n') : 'No active OS sensor data right now.';
      },
    }];
  }

  private getStatus(): OsSensorsStatusView {
    const cfg = this.getConfig();
    const privacy = this.isPrivacy();
    const latest = !this.running || privacy ? { media: null, audio: null } : this.helper.getLatest();
    const clip = !this.running || privacy || !cfg.enabled || !cfg.clipboardEnabled || this.bus.desktopContext?.isSensitiveForeground?.()
      ? null
      : this.clipboard.getLatest();
    const helperNeeded = this.running && cfg.enabled && !privacy && (cfg.mediaEnabled || cfg.hardwareEnabled);
    return {
      worldRunning: this.running,
      platformSupported: process.platform === 'win32',
      privacyMode: privacy,
      helperRunning: this.helper.isRunning(),
      helperNeeded,
      config: cfg,
      media: cfg.enabled && cfg.mediaEnabled && !isIgnoredMediaSession(latest.media) ? latest.media : null,
      audio: cfg.enabled && cfg.hardwareEnabled ? latest.audio : null,
      battery: !this.running || privacy || !cfg.enabled || !cfg.hardwareEnabled ? null : this.readBatteryFn(),
      clipboardPreview: clip?.text ?? null,
      notificationCount: !this.running || privacy || !cfg.enabled || !cfg.notificationsEnabled ? 0 : this.cachedNotifications.length,
    };
  }

  getDebugSnapshot() {
    const st = this.getStatus();
    const recentNotifications = !st.worldRunning || st.privacyMode || !st.config.enabled || !st.config.notificationsEnabled
      ? []
      : this.cachedNotifications.slice(-10).map((n) => ({
        at: n.arrivalMs,
        appId: n.appId,
        title: n.title,
        body: n.body,
      }));
    return {
      ...st,
      recentNotifications,
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const label = LABELS[language] ?? LABELS.en;
    const isZh = language === 'zh' || language === 'zh-Hant';
    return {
      label,
      panels: [{ id: 'os-sensors', title: label, getMethods: ['status'] }],
      promptDocs: [{
        key: 'os.env',
        role: 'envPrompt',
        title: isZh ? '系统感知提示词' : 'OS sensors prompt',
        description: isZh ? '启用系统感知后注入的工具说明。' : 'Injected when OS sensors are enabled.',
        path: OS_SENSORS_ENV_PATH,
        vars: [{ name: 'os.section', description: 'Active OS sensors tool instruction.', multiline: true }],
      }],
      invoke: async (panel, method, args) => {
        if (panel !== 'os-sensors') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.getStatus();
        if (method === 'save') {
          const patch = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Partial<OsSensorsConfig>;
          await this.saveConfig(patch);
          void this.a.reloadPrefix?.().catch(() => {});
          return this.getStatus();
        }
        throw new Error(`no method ${method}`);
      },
    };
  }

  async start(_host: WorldHost): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.helper.resetForStart();
    this.disposers = [
      this.bus.onGuardrailsChange(() => {
        this.syncHelperAndCaches();
        void this.a.reloadPrefix?.().catch(() => {});
      }),
    ];
    this.osReaderInstance = {
      isMediaPlaying: () => this.isMediaPlaying(),
      readAuthorizedSnapshot: (nowMs) => this.readAuthorizedSnapshot(nowMs),
    };
    this.bus.osSensors = this.osReaderInstance;
    this.syncHelperAndCaches();
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      void this.pollOnce().catch((err) => {
        console.warn('[os-sensors] poll failed:', err);
      });
    }, 2_000);
    this.pollTimer.unref?.();
    this.a.onActiveChange?.(this);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    for (const d of this.disposers.splice(0)) d();
    if (this.osReaderInstance && this.bus.osSensors === this.osReaderInstance) {
      this.bus.osSensors = null;
    }
    this.osReaderInstance = null;
    this.helper.stop();
    this.clipboard.clear();
    this.wasPrivacy = false;
    this.notifEpoch += 1;
    this.cachedNotifications = [];
    this.lastNotifPollMs = 0;
    this.a.onActiveChange?.(null);
  }
}
