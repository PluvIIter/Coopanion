/**
 * Unified Cortico World Plugin: `cortico-world-companion` (情感陪伴)
 *
 * Consolidates the 6 tightly-coupled companion/perception modules into one zero-cross-plugin-dependency
 * World with strict unidirectional internal layering:
 *   Layer 0: `sensors/` (desktop koffi + Win OS sensors), `models/` (Decisions model pool)
 *   Layer 1: `context/` (desktop-context + os-sensors)
 *   Layer 2: `vision/` (screen-vision + snapshot archive)
 *   Layer 3: `attach/` (userMessage, petTouch, desktopWatch recipes) + `proactive/` (rhythm + Catch-and-Confirm)
 *
 * Communicates with unrelated host capabilities solely through `HostGuardrails` and `HostScreenCapture`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { BlobInput, EventEnvelope, RunPhase, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import {
  DesktopContextEngine,
  type DesktopContextConfig,
  type DesktopSensorProvider,
  type SceneAppRule,
} from 'companion-context';
import type {
  AuxiliaryUsageEntry,
  CompanionEnvStore,
  HostGuardrails,
  HostScreenCapture,
  PrimaryChatProviderSnapshot,
  PrimaryGeminiCredsSnapshot,
  PrimaryLlmInvoker,
} from 'companion-runtime';
import { ContextAttachWorld } from './attach/context-attach-module.ts';
import {
  DESKTOP_GET_TIMELINE_TOOL_DECL,
  DESKTOP_WATCH_ADD_TOOL_DECL,
  DESKTOP_WATCH_CANCEL_TOOL_DECL,
  DESKTOP_WATCH_EVENT_TYPE,
  DESKTOP_WATCH_LIST_TOOL_DECL,
  DesktopContextWorld,
} from './context/desktop-context-module.ts';
import { OS_GET_STATUS_TOOL_DECL, OsSensorsWorld } from './context/os-sensors-module.ts';
import { createInternalCompanionBus, type InternalCompanionBus } from './internal-bus.ts';
import { ModelsModule } from './models/models-module.ts';
import { PROACTIVE_EVENT_TYPE, ProactiveWorld } from './proactive/proactive-module.ts';
import { createDesktopSensors } from './sensors/desktop-sensors.ts';
import { ScreenSnapshotArchive } from './vision/screen-snapshot-archive.ts';
import { ScreenVisionController } from './vision/screen-vision.ts';
import {
  LOOK_RECENT_VIDEO_TOOL_DECL,
  LOOK_SCREEN_ARCHIVE_TOOL_DECL,
  LOOK_SCREEN_TOOL_DECL,
  ScreenVisionWorld,
} from './vision/screen-vision-module.ts';

export const COMPANION_WORLD_ID = 'companion';

const ENV_PROMPT_PATH = fileURLToPath(new URL('./companion-env.md', import.meta.url));

const LABELS: Readonly<Record<Language, string>> = {
  zh: '情感陪伴',
  'zh-Hant': '情感陪伴',
  en: 'Emotional Companion',
  ja: 'コンパニオン',
  ko: '컴패니언',
  fr: 'Compagnon',
  de: 'Begleiter',
  'es-419': 'Compañía',
  'pt-BR': 'Companhia',
  it: 'Compagno',
  ru: 'Компаньон',
};

export interface CompanionLegacyContextSeed {
  seed?: Partial<DesktopContextConfig> & { sceneRules?: SceneAppRule[] };
  legacyProactiveAttachVisual?: boolean;
}

export interface CompanionWorldAssembly {
  deployDir: string;
  envStore: CompanionEnvStore;
  guardrails?: HostGuardrails | null;
  screenCapture?: HostScreenCapture;
  sensors?: DesktopSensorProvider & { start?: () => void; stop?: () => void };
  readPrimaryProvider: () => PrimaryChatProviderSnapshot | null;
  readGeminiCreds?: () => PrimaryGeminiCredsSnapshot | null;
  primaryInvoker?: PrimaryLlmInvoker;
  onUsage?: (entry: AuxiliaryUsageEntry) => void;
  legacyContext?: CompanionLegacyContextSeed;
  isVoiceActive?: () => boolean;
  canDeliverProactive?: () => boolean;
  canDeliverWatch?: (origin: 'user_requested' | 'self_initiated') => boolean;
  reloadPrefix?: () => Promise<void>;
  language?: () => Language;
  onActiveChange?: (world: CompanionWorld | null) => void;
}

export interface CompanionOverviewStatus {
  worldRunning: boolean;
  guardrails: ReturnType<HostGuardrails['getSnapshot']>;
  temporaryDnd: ReturnType<HostGuardrails['getTemporaryDnd']>;
  modules: {
    desktop: { enabled: boolean; scene: string | null };
    os: { enabled: boolean; helperRunning: boolean };
    vision: { enabled: boolean; screenshotAvailable: boolean; rollingVideo: boolean; snapshotArchive: boolean };
    attach: { enabled: boolean; decisionSlotBound: boolean };
    proactive: { enabled: boolean; nextTickInMs: number | null };
    models: { profileCount: number; boundSlots: number };
  };
}

function readOptionalLegacyAttach(deployDir: string): boolean | undefined {
  const path = join(deployDir, 'context', 'context_config.json');
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { proactiveAttachVisual?: unknown };
    return typeof raw?.proactiveAttachVisual === 'boolean' ? raw.proactiveAttachVisual : undefined;
  } catch {
    return undefined;
  }
}

export class CompanionWorld implements World {
  readonly id = COMPANION_WORLD_ID;
  private readonly bus: InternalCompanionBus;
  private readonly sensors: DesktopSensorProvider & { start?: () => void; stop?: () => void };
  readonly models: ModelsModule;
  readonly desktopEngine: DesktopContextEngine;
  readonly desktop: DesktopContextWorld;
  readonly os: OsSensorsWorld;
  readonly visionController: ScreenVisionController;
  readonly snapshots: ScreenSnapshotArchive;
  readonly vision: ScreenVisionWorld;
  readonly attach: ContextAttachWorld;
  readonly proactive: ProactiveWorld;
  private readonly recentDialogue: Array<{ role: 'user' | 'assistant'; text: string }> = [];
  private readonly unsubs: Array<() => void> = [];
  private host: WorldHost | null = null;
  private running = false;

  constructor(private readonly a: CompanionWorldAssembly) {
    const guardrails = a.guardrails ?? null;
    this.bus = createInternalCompanionBus({ guardrails });
    this.sensors = a.sensors ?? createDesktopSensors();

    // Layer 0: Decisions model pool
    this.models = new ModelsModule({
      deployDir: a.deployDir,
      envStore: a.envStore,
      readPrimaryProvider: a.readPrimaryProvider,
      readGeminiCreds: a.readGeminiCreds,
      primaryInvoker: a.primaryInvoker,
      onUsage: a.onUsage,
    });
    this.bus.modelPool = this.models.modelPool;
    this.bus.auxClient = this.models.auxClient;
    this.bus.isFullscreenActive = () => this.sensors.isFullscreenActive();
    this.bus.getSystemIdleMs = () => this.sensors.getSystemIdleMs();
    this.bus.reloadPrefix = a.reloadPrefix;
    this.bus.isVoiceActive = a.isVoiceActive;
    this.bus.isUserBusy = () => {
      if (a.isVoiceActive?.()) return true;
      const idleMs = this.sensors.getSystemIdleMs();
      return idleMs !== null && idleMs < 5_000;
    };
    this.bus.canDeliverProactive = a.canDeliverProactive;
    this.bus.readRecentDialogue = (limit) => this.readRecentDialogue(limit);

    // Layer 1: Desktop context + OS sensors (no vision dependency)
    const contextDir = join(a.deployDir, 'context');
    const legacySeed = a.legacyContext?.seed;
    this.desktopEngine = new DesktopContextEngine({
      dir: contextDir,
      sensors: this.sensors,
      isPrivacyMode: () => this.isPrivacy(),
      ...(existsSync(join(contextDir, 'context_config.json')) || !legacySeed ? {} : { legacySeed }),
    });
    this.desktop = new DesktopContextWorld({
      engine: this.desktopEngine,
      sensors: this.sensors,
      bus: this.bus,
      canDeliverWatch: a.canDeliverWatch,
      reloadPrefix: a.reloadPrefix,
      language: a.language,
    });
    this.os = new OsSensorsWorld({
      deployDir: a.deployDir,
      bus: this.bus,
      reloadPrefix: a.reloadPrefix,
      language: a.language,
    });

    // Layer 2: Screen vision + archive (one-way read of desktop context)
    const capture = a.screenCapture ?? {
      captureScreenshot: async () => ({ ok: false, error: '当前运行环境不支持截屏' }),
      configureRecorder: () => {},
      captureClip: async () => ({ ok: false, error: '当前运行环境不支持录屏' }),
      dispose: () => {},
    };
    this.visionController = new ScreenVisionController(join(a.deployDir, 'vision'), capture, {
      getSensitivePatterns: () => this.desktopEngine.policy.getConfig().sensitivePatterns,
    });
    this.snapshots = new ScreenSnapshotArchive(join(contextDir, 'snapshots'));
    this.vision = new ScreenVisionWorld({
      vision: this.visionController,
      snapshots: this.snapshots,
      readVisibleWindows: (includeTitle) => this.sensors.readVisibleWindows?.(includeTitle) ?? [],
      readForegroundWindowFresh: (includeTitle) => (
        this.sensors.readForegroundWindowFresh
          ? this.sensors.readForegroundWindowFresh(includeTitle)
          : Promise.resolve(this.sensors.readForegroundWindow(includeTitle))
      ),
      bus: this.bus,
      reloadPrefix: a.reloadPrefix,
      language: a.language,
    });

    // Layer 3: Context attach (userMessage + petTouch + desktopWatch) & Proactive
    this.attach = new ContextAttachWorld({
      deployDir: a.deployDir,
      bus: this.bus,
      reloadPrefix: a.reloadPrefix,
      language: a.language,
    });
    const legacyAttach = a.legacyContext?.legacyProactiveAttachVisual ?? readOptionalLegacyAttach(a.deployDir);
    this.proactive = new ProactiveWorld({
      deployDir: a.deployDir,
      ownerWorldId: COMPANION_WORLD_ID,
      bus: this.bus,
      legacyAttachVisual: legacyAttach,
      language: a.language,
    });
  }

  get isRunning(): boolean {
    return this.running;
  }

  private isPrivacy(): boolean {
    return this.a.guardrails?.isPrivacyMode() === true;
  }

  private pushDialogueLine(role: 'user' | 'assistant', raw: string): void {
    if (this.isPrivacy()) return;
    const clean = raw.replace(/【[^】]*】|<[^>]*>|＜[^＞]*＞/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    this.recentDialogue.push({ role, text: clean.slice(0, 200) });
    if (this.recentDialogue.length > 6) this.recentDialogue.splice(0, this.recentDialogue.length - 6);
  }

  private readRecentDialogue(limit: number): string[] {
    if (this.isPrivacy()) return [];
    return this.recentDialogue
      .slice(-Math.max(1, limit))
      .map((e) => `${e.role === 'user' ? 'User' : 'Bot'}: ${e.text}`);
  }

  /** Called by host when talk-key / speech begins so rolling video can pin a turn anchor. */
  onSpeechStart(): void {
    if (!this.running) return;
    this.vision.onSpeechStart();
  }

  /** Unified lifecycle delivery hook (called in exact internal layer order). */
  async handleDelivery(
    events: readonly EventEnvelope[],
    injectInternal: (text: string, kind?: string, blobs?: BlobInput[]) => void,
  ): Promise<void> {
    if (!this.running || events.length === 0) return;
    for (const ev of events) {
      if (ev.type === 'desktop-pet.message' || ev.type === 'desktop-pet.speech' || (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed !== true)) {
        if (typeof ev.text === 'string') this.pushDialogueLine('user', ev.text);
      }
    }
    this.vision.handleDelivery(events);
    await this.attach.handleDelivery(events, injectInternal);
    await this.proactive.handleDelivery(events, injectInternal);
  }

  validateSpeech(text: string): string | null {
    if (!this.running) return null;
    return this.proactive.validateProactiveSpeech(text) ?? null;
  }

  onAfterSpeak(displayText: string): void {
    if (!this.running || !displayText.trim()) return;
    this.pushDialogueLine('assistant', displayText);
    this.proactive.onAssistantSpeechDelivered(displayText);
  }

  onBatchOrTurnEnded(): void {
    if (!this.running) return;
    this.proactive.onBatchOrTurnEnded();
  }

  onRunPhase(phase: RunPhase): void {
    if (!this.running) return;
    this.desktop.onRunPhase(phase);
    this.vision.onRunPhase(phase);
    this.proactive.onRunPhase(phase);
  }

  async flush(): Promise<void> {
    await Promise.all([
      this.models.flush(),
      this.desktopEngine.flush(),
      this.visionController.flush(),
      this.snapshots.flush(),
      this.attach.flush(),
      this.proactive.proactive.flush(),
      this.os.flush(),
    ]);
  }

  envPromptVars(): Record<string, string> | null {
    if (!this.running || this.isPrivacy()) return null;
    const dc = this.desktop.envPromptVars();
    const vs = this.vision.envPromptVars();
    const os = this.os.envPromptVars();
    const pr = this.proactive.envPromptVars();
    return {
      'desktop.section': dc?.['desktop.section'] ?? '',
      'vision.section': vs?.['vision.section'] ?? '',
      'os.section': os?.['os.section'] ?? '',
      'proactive.section': pr?.['proactive.section'] ?? '',
    };
  }

  tools(): ToolDef[] {
    if (!this.running) return [];
    return [
      ...this.desktop.tools(),
      ...this.os.tools(),
      ...this.vision.tools(),
    ];
  }

  private async buildOverview(): Promise<CompanionOverviewStatus> {
    const lang = this.a.language?.() ?? 'zh';
    const dcStatus = await this.desktop.webUi(lang).invoke?.('desktop-context', 'status', []) as {
      policy?: { enabled?: boolean };
      scene?: string;
    } | undefined;
    const osStatus = await this.os.webUi(lang).invoke?.('os-sensors', 'status', []) as {
      config?: { enabled?: boolean };
      helperRunning?: boolean;
    } | undefined;
    const vsStatus = await this.vision.webUi(lang).invoke?.('screen-vision', 'status', []) as {
      vision?: { config?: { screenVisionEnabled?: boolean; rollingVideoEnabled?: boolean; snapshotArchiveEnabled?: boolean } };
    } | undefined;
    const caStatus = await this.attach.webUi(lang).invoke?.('context-attach', 'status', []) as {
      config?: { enabled?: boolean };
      decisionSlotBound?: boolean;
    } | undefined;
    const prStatus = await this.proactive.webUi(lang).invoke?.('proactive', 'status', []) as {
      config?: { enabled?: boolean };
      nextTickInMs?: number | null;
    } | undefined;
    const poolView = this.models.modelPool.getPublicView();
    const guardSnap = this.a.guardrails?.getSnapshot() ?? { privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 };
    const tempDnd = this.a.guardrails?.getTemporaryDnd() ?? { active: false };
    return {
      worldRunning: this.running,
      guardrails: guardSnap,
      temporaryDnd: tempDnd,
      modules: {
        desktop: { enabled: dcStatus?.policy?.enabled !== false, scene: dcStatus?.scene ?? null },
        os: { enabled: osStatus?.config?.enabled === true, helperRunning: osStatus?.helperRunning === true },
        vision: {
          enabled: Boolean(
            vsStatus?.vision?.config?.screenVisionEnabled
            || vsStatus?.vision?.config?.rollingVideoEnabled
            || vsStatus?.vision?.config?.snapshotArchiveEnabled,
          ),
          screenshotAvailable: this.vision.isScreenshotAvailable(),
          rollingVideo: vsStatus?.vision?.config?.rollingVideoEnabled === true,
          snapshotArchive: vsStatus?.vision?.config?.snapshotArchiveEnabled === true,
        },
        attach: { enabled: caStatus?.config?.enabled === true, decisionSlotBound: caStatus?.decisionSlotBound === true },
        proactive: { enabled: prStatus?.config?.enabled === true, nextTickInMs: prStatus?.nextTickInMs ?? null },
        models: {
          profileCount: poolView.profiles.length,
          boundSlots: Object.values(poolView.bindings).filter(Boolean).length,
        },
      },
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const label = LABELS[language] ?? LABELS.en;
    const isZh = language === 'zh' || language === 'zh-Hant';
    const desktopUi = this.desktop.webUi(language);
    const osUi = this.os.webUi(language);
    const visionUi = this.vision.webUi(language);
    const attachUi = this.attach.webUi(language);
    const proactiveUi = this.proactive.webUi(language);

    return {
      label,
      promptDocs: [
        {
          key: 'companion.envPrompt',
          title: isZh ? '情感陪伴提示词' : 'Companion prompt',
          description: isZh ? '组合桌面感知、屏幕视觉、系统感知与主动陪伴的环境提示词。' : 'Combined companion environment prompt.',
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          vars: [
            { name: 'desktop.section', description: isZh ? '桌面感知工具与轨迹说明。' : 'Desktop context tools guidance.', multiline: true },
            { name: 'vision.section', description: isZh ? '屏幕视觉工具说明。' : 'Screen vision tools guidance.', multiline: true },
            { name: 'os.section', description: isZh ? '系统感知工具说明。' : 'OS sensors tools guidance.', multiline: true },
            { name: 'proactive.section', description: isZh ? '主动陪伴准则。' : 'Proactive companion guidance.', multiline: true },
          ],
        },
        ...this.proactive.promptDocs(language, this.id),
      ],
      panels: [
        {
          id: 'companion',
          title: label,
          getMethods: [
            'overview:status',
            'desktop:status',
            'os:status',
            'vision:status',
            'attach:status',
            'proactive:status',
            'proactive:modelSlots',
            'models:get',
          ],
        },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'companion') throw new Error(`no panel ${panel}`);
        if (method === 'overview:status') return this.buildOverview();
        const colon = method.indexOf(':');
        if (colon <= 0) throw new Error(`no method ${method}`);
        const ns = method.slice(0, colon);
        const sub = method.slice(colon + 1);
        if (ns === 'desktop') return desktopUi.invoke?.('desktop-context', sub, args);
        if (ns === 'os') return osUi.invoke?.('os-sensors', sub, args);
        if (ns === 'vision') return visionUi.invoke?.('screen-vision', sub, args);
        if (ns === 'attach') return attachUi.invoke?.('context-attach', sub, args);
        if (ns === 'proactive') return proactiveUi.invoke?.('proactive', sub, args);
        if (ns === 'models') return this.models.invoke(sub, args);
        throw new Error(`no namespace ${ns}`);
      },
    };
  }

  async start(host: WorldHost): Promise<void> {
    if (this.running) {
      this.host = host;
      return;
    }
    this.host = host;
    this.running = true;
    this.sensors.start?.();
    if (this.a.guardrails) {
      this.unsubs.push(
        this.a.guardrails.onChange(() => {
          if (this.isPrivacy()) this.recentDialogue.length = 0;
          this.bus.emitGuardrailsChanged();
        }),
      );
    }
    this.unsubs.push(
      this.desktopEngine.policy.onChange(() => {
        this.vision.syncRecorder();
      }),
    );
    await this.desktop.start(host);
    await this.os.start(host);
    await this.vision.start(host);
    await this.attach.start(host);
    await this.proactive.start(host);
    this.a.onActiveChange?.(this);
  }

  async stop(): Promise<void> {
    if (!this.running && !this.host) return;
    this.running = false;
    this.a.onActiveChange?.(null);
    for (const u of this.unsubs.splice(0)) u();
    await this.proactive.stop();
    await this.attach.stop();
    await this.vision.stop();
    await this.os.stop();
    await this.desktop.stop();
    this.desktopEngine.stop();
    this.visionController.stop();
    this.sensors.stop?.();
    this.host = null;
    await this.flush();
  }
}

const DESCRIBE: WorldDescribe = {
  tools: describeTools(
    [
      DESKTOP_GET_TIMELINE_TOOL_DECL,
      DESKTOP_WATCH_ADD_TOOL_DECL,
      DESKTOP_WATCH_LIST_TOOL_DECL,
      DESKTOP_WATCH_CANCEL_TOOL_DECL,
      OS_GET_STATUS_TOOL_DECL,
      LOOK_SCREEN_TOOL_DECL,
      LOOK_RECENT_VIDEO_TOOL_DECL,
      LOOK_SCREEN_ARCHIVE_TOOL_DECL,
    ],
    {
      desktop_get_timeline: { zh: '读取前台窗口与桌面轨迹', en: 'Read foreground window and timeline' },
      desktop_watch_add: { zh: '订阅桌面事件', en: 'Subscribe to a desktop event' },
      desktop_watch_list: { zh: '列出活跃事件订阅', en: 'List active desktop watches' },
      desktop_watch_cancel: { zh: '取消事件订阅', en: 'Cancel desktop watch' },
      os_get_status: { zh: '读取系统媒体、音量电量、通知与剪贴板摘录', en: 'Read OS media, audio/battery, notifications, and clipboard snippet' },
      look_screen: { zh: '按需截取当前屏幕画面', en: 'Capture current screen on demand' },
      look_recent_video: { zh: '查看近期屏幕回放片段', en: 'Inspect recent screen replay clip' },
      look_screen_archive: { zh: '查询已归档的历史屏幕快照', en: 'Query archived screen snapshots' },
    },
  ),
  events: [
    {
      type: DESKTOP_WATCH_EVENT_TYPE,
      description: { zh: '命中本地桌面事件订阅规则时投递的提醒。', en: 'Desktop event watch trigger.' },
      trigger: 'flush',
    },
    {
      type: PROACTIVE_EVENT_TYPE,
      description: { zh: '主动陪伴引擎通过防打扰门控后投递的一次主动搭话提示。', en: 'Approved proactive companion prompt.' },
      trigger: 'flush',
    },
  ],
};

export function companionWorldDefinition(assembly: CompanionWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: COMPANION_WORLD_ID,
    get label() {
      const lang = assembly.language?.() ?? 'zh';
      return LABELS[lang] ?? LABELS.en;
    },
    defaults: () => ({ enabled: true }),
    create: () => {
      assembly.onActiveChange?.(null);
      return new CompanionWorld(assembly);
    },
    describe: DESCRIBE,
  };
}
