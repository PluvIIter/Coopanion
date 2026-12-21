/**
 * Unified Cortico World Plugin: `cortico-world-companion` (情感陪伴)
 *
 * Consolidates the companion/perception modules into one zero-cross-plugin-dependency World
 * with strict unidirectional internal layering and a 4-panel WebUI:
 *   - `companion` (陪伴方式): Decision-first proactive engine + rule fallback + chat context policy + Normal/Advanced toggle
 *   - `perception` (感知与隐私): Privacy kill switch, sensitive blacklist, screen vision/replay/archive, desktop & OS permissions
 *   - `brain` (决策大脑): Single global Decision Model config
 *   - `debug` (调试): Observability dashboard, live timers, environment snapshot, ledger, manual trigger, and Decision call logs
 *
 * Communicates with unrelated host capabilities solely through `HostGuardrails`,
 * `HostScreenCapture`, and `HostPetDirector`.
 */
import { existsSync } from 'node:fs';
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
  HostPetDirector,
  HostScreenCapture,
  PrimaryChatProviderSnapshot,
  PrimaryGeminiCredsSnapshot,
  PrimaryLlmInvoker,
} from 'companion-runtime';
import type { ProactiveConfigPatch } from 'companion-proactive';
import { ContextRouterWorld, type ContextRouterConfig } from './attach/context-router.ts';
import {
  DESKTOP_GET_TIMELINE_TOOL_DECL,
  DESKTOP_WATCH_ADD_TOOL_DECL,
  DESKTOP_WATCH_CANCEL_TOOL_DECL,
  DESKTOP_WATCH_EVENT_TYPE,
  DESKTOP_WATCH_LIST_TOOL_DECL,
  DesktopContextWorld,
} from './context/desktop-context-module.ts';
import { OS_GET_STATUS_TOOL_DECL, OsSensorsWorld } from './context/os-sensors-module.ts';
import {
  createInternalCompanionBus,
  type InternalAuthorizedContextSnapshot,
  type InternalCompanionBus,
} from './internal-bus.ts';
import { ModelsModule } from './models/models-module.ts';
import {
  COMPANION_PAUSE_TOOL_DECL,
  COMPANION_PROMISE_ADD_TOOL_DECL,
  COMPANION_PROMISE_DONE_TOOL_DECL,
  COMPANION_PROMISE_LIST_TOOL_DECL,
  COMPANION_WAIT_TOOL_DECL,
  PROACTIVE_EVENT_TYPE,
  PROACTIVE_SCENARIO_PROMPTS,
  ProactiveWorld,
} from './proactive/proactive-module.ts';
import { resolvePromptFile } from './proactive/prompt-files.ts';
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
const MAX_DIALOGUE_BUFFER = 24;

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

const PANEL_TITLES: Readonly<Record<'companion' | 'perception' | 'brain' | 'debug', Readonly<Record<Language, string>>>> = {
  companion: {
    zh: '陪伴方式',
    'zh-Hant': '陪伴方式',
    en: 'Companion',
    ja: 'コンパニオン設定',
    ko: '동행 방식',
    fr: 'Accompagnement',
    de: 'Begleitung',
    'es-419': 'Compañía',
    'pt-BR': 'Companhia',
    it: 'Accompagnamento',
    ru: 'Режим общения',
  },
  perception: {
    zh: '感知与隐私',
    'zh-Hant': '感知與隱私',
    en: 'Perception & Privacy',
    ja: '感知とプライバシー',
    ko: '감지 및 개인정보',
    fr: 'Perception et confidentialité',
    de: 'Wahrnehmung & Datenschutz',
    'es-419': 'Percepción y privacidad',
    'pt-BR': 'Percepção e privacidade',
    it: 'Percezione e privacy',
    ru: 'Восприятие и приватность',
  },
  brain: {
    zh: '决策大脑',
    'zh-Hant': '決策大腦',
    en: 'Decision Brain',
    ja: '判断モデル',
    ko: '결정 모델',
    fr: 'Modèle de décision',
    de: 'Entscheidungsmodell',
    'es-419': 'Modelo de decisión',
    'pt-BR': 'Modelo de decisão',
    it: 'Modello decisionale',
    ru: 'Модель решений',
  },
  debug: {
    zh: '调试',
    'zh-Hant': '偵錯',
    en: 'Debug',
    ja: 'デバッグ',
    ko: '디버그',
    fr: 'Débogage',
    de: 'Debug',
    'es-419': 'Depuración',
    'pt-BR': 'Depuração',
    it: 'Debug',
    ru: 'Отладка',
  },
};

export interface CompanionLegacyContextSeed {
  seed?: Partial<DesktopContextConfig> & { sceneRules?: SceneAppRule[] };
}

export interface CompanionWorldAssembly {
  deployDir: string;
  envStore: CompanionEnvStore;
  guardrails?: HostGuardrails | null;
  petDirector?: HostPetDirector | null;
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

interface DialogueEntry {
  role: 'user' | 'assistant';
  text: string;
  at: number;
}

function formatRelAge(ageSec: number): string {
  if (ageSec >= 3600) return `${Math.round(ageSec / 3600)}h ago`;
  if (ageSec >= 60) return `${Math.round(ageSec / 60)}m ago`;
  return `${Math.max(0, Math.round(ageSec))}s ago`;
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
  readonly router: ContextRouterWorld;
  readonly proactive: ProactiveWorld;
  private readonly recentDialogue: DialogueEntry[] = [];
  private readonly unsubs: Array<() => void> = [];
  private lastSensitiveKey = '';
  private host: WorldHost | null = null;
  private running = false;
  private mainLoopBusy = false;

  constructor(private readonly a: CompanionWorldAssembly) {
    const guardrails = a.guardrails ?? null;
    this.bus = createInternalCompanionBus({ guardrails });
    this.sensors = a.sensors ?? createDesktopSensors();

    // Layer 0: Single Decision Model Pool & White-Box Log Store
    this.models = new ModelsModule({
      deployDir: a.deployDir,
      envStore: a.envStore,
      readPrimaryProvider: a.readPrimaryProvider,
      readGeminiCreds: a.readGeminiCreds,
      primaryInvoker: a.primaryInvoker,
      onUsage: a.onUsage,
    });
    this.bus.modelPool = this.models.modelPool;
    this.bus.decisionLog = this.models.decisionLog;
    this.bus.auxClient = this.models.auxClient;
    this.bus.petDirector = a.petDirector ?? null;
    this.bus.isFullscreenActive = () => this.sensors.isFullscreenActive();
    this.bus.getSystemIdleMs = () => this.sensors.getSystemIdleMs();
    this.bus.reloadPrefix = a.reloadPrefix;
    this.bus.isVoiceActive = a.isVoiceActive;
    this.bus.isUserBusy = () => a.isVoiceActive?.() === true || this.mainLoopBusy;
    this.bus.canDeliverProactive = a.canDeliverProactive;
    this.bus.readRecentDialogue = (limit = 18, maxChars = 1800) => this.readRecentDialogue(limit, maxChars);
    this.bus.readRecentOutreachSummary = (limit = 6) => this.proactive.readRecentOutreachSummary(limit);
    this.bus.readAuthorizedContextSnapshot = (nowMs = Date.now()) => this.readAuthorizedContextSnapshot(nowMs);

    // Layer 1: Desktop context + OS sensors
    const contextDir = join(a.deployDir, 'context');
    const legacySeed = a.legacyContext?.seed;
    this.desktopEngine = new DesktopContextEngine({
      dir: contextDir,
      sensors: this.sensors,
      isPrivacyMode: () => this.isPrivacy(),
      readMediaPlaying: () => this.os?.isMediaPlaying() === true,
      ...(a.guardrails?.getTemporaryDnd
        ? { getTemporaryDnd: (ms?: number) => a.guardrails!.getTemporaryDnd!(ms) }
        : {}),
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

    // Layer 2: Screen vision + archive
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
      readForegroundWindowSync: (includeTitle) => this.sensors.readForegroundWindow(includeTitle),
      readForegroundWindowFresh: (includeTitle) => (
        this.sensors.readForegroundWindowFresh
          ? this.sensors.readForegroundWindowFresh(includeTitle)
          : Promise.resolve(this.sensors.readForegroundWindow(includeTitle))
      ),
      bus: this.bus,
      reloadPrefix: a.reloadPrefix,
      language: a.language,
    });

    // Layer 3: Decision-first Context Router & Proactive Companion Engine
    this.router = new ContextRouterWorld({
      deployDir: a.deployDir,
      bus: this.bus,
    });
    this.proactive = new ProactiveWorld({
      deployDir: a.deployDir,
      bus: this.bus,
      canDeliver: a.canDeliverProactive,
      getVideoDurationSec: () => this.visionController.getConfig().videoDurationSec,
      getInputIntensityPolicy: () => {
        const c = this.desktopEngine.policy.getConfig();
        return { intensityWindowSeconds: c.intensityWindowSeconds, intenseThresholdPct: c.intenseThresholdPct };
      },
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
    this.recentDialogue.push({ role, text: clean.slice(0, 260), at: Date.now() });
    if (this.recentDialogue.length > MAX_DIALOGUE_BUFFER) {
      this.recentDialogue.splice(0, this.recentDialogue.length - MAX_DIALOGUE_BUFFER);
    }
  }

  readRecentDialogue(limit = 18, maxChars = 1800): string[] {
    if (this.isPrivacy()) return [];
    const nowMs = Date.now();
    const slice = this.recentDialogue.slice(-Math.max(1, Math.min(MAX_DIALOGUE_BUFFER, limit)));
    const lines: string[] = [];
    let usedChars = 0;
    for (let i = slice.length - 1; i >= 0; i -= 1) {
      const e = slice[i]!;
      const line = `[${formatRelAge((nowMs - e.at) / 1000)}] ${e.role === 'user' ? 'User' : 'Coo'}: ${e.text}`;
      if (usedChars + line.length > maxChars && lines.length > 0) break;
      lines.push(line);
      usedChars += line.length;
    }
    return lines.reverse();
  }

  private async readAuthorizedContextSnapshot(nowMs = Date.now()): Promise<InternalAuthorizedContextSnapshot> {
    if (this.isPrivacy() || !this.running) {
      return { foreground: null, timeline: null, media: null, hardware: null, notifications: null, clipboard: null };
    }
    const foreground = this.desktop.formatForegroundBlock();
    const timelineText = this.desktop.formatTimelineBlock(this.desktopEngine.policy.getConfig().maxTimelineEntries);
    const osSnap = this.bus.osSensors
      ? await this.bus.osSensors.readAuthorizedSnapshot(nowMs)
      : { media: null, hardware: null, notifications: null, clipboard: null };
    if (this.isPrivacy() || !this.running) {
      return { foreground: null, timeline: null, media: null, hardware: null, notifications: null, clipboard: null };
    }
    return {
      foreground,
      timeline: timelineText ? { text: timelineText, updatedAt: nowMs, fresh: true } : null,
      media: osSnap.media,
      hardware: osSnap.hardware,
      notifications: osSnap.notifications,
      clipboard: osSnap.clipboard,
    };
  }

  onSpeechStart(): void {
    if (!this.running) return;
    this.vision.onSpeechStart();
    this.proactive.onSpeechStart();
  }

  onBubbleSkipped(): void {
    if (!this.running) return;
    this.proactive.onUserDismissed();
  }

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
    await this.router.handleDelivery(events, injectInternal);
    await this.proactive.handleDelivery(events, injectInternal);
  }

  onAfterSpeak(displayText: string, isUserTurn = false): void {
    if (!this.running || !displayText.trim()) return;
    this.pushDialogueLine('assistant', displayText);
    if (!isUserTurn) {
      this.proactive.onAssistantSpeechDelivered(displayText);
    }
  }

  onBatchOrTurnEnded(): void {
    if (!this.running) return;
    this.proactive.onBatchOrTurnEnded();
  }

  onRunPhase(phase: RunPhase): void {
    if (!this.running) return;
    this.mainLoopBusy = phase.state !== 'idle';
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
      this.router.flush(),
      this.proactive.flush(),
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
      ...this.proactive.tools(),
    ];
  }

  private buildCompanionStatus() {
    const nowMs = Date.now();
    const guardrails = this.a.guardrails?.getSnapshot() ?? {
      privacyMode: false,
      quietHoursEnabled: false,
      quietStartHour: 0,
      quietEndHour: 0,
    };
    const quietHoursActive = this.a.guardrails?.isQuietHours(new Date(nowMs).getHours()) === true;
    const temporaryDnd = this.a.guardrails?.getTemporaryDnd(nowMs) ?? { active: false };
    const proactive = this.proactive.getStatus();
    const routerConfig = this.router.getConfig();
    const pool = this.models.modelPool.getPublicView();
    const breaker = this.models.auxClient.getDecisionBreakerStatus();
    const desktopPolicy = this.desktopEngine.policy.getConfig();
    return {
      worldRunning: this.running,
      guardrails,
      quietHoursActive,
      temporaryDnd,
      decisionModelReady: this.models.auxClient.isDecisionConfigured(),
      decisionCircuitOpen: breaker.open,
      decisionBreakerRemainingMs: breaker.remainingMs,
      activeDecisionProfileName: pool.profiles.find((p) => p.active)?.name ?? null,
      visionAvailable: this.vision.isAnyVisualAvailable(),
      screenshotAvailable: this.vision.isScreenshotAvailable(),
      rollingVideoEnabled: this.vision.isRollingVideoEnabled(),
      proactive,
      routerConfig,
      sceneRules: desktopPolicy.sceneRules,
    };
  }

  private buildDebugSnapshot() {
    const nowMs = Date.now();
    const guardrails = this.a.guardrails?.getSnapshot() ?? {
      privacyMode: false,
      quietHoursEnabled: false,
      quietStartHour: 0,
      quietEndHour: 0,
    };
    const quietHoursActive = this.a.guardrails?.isQuietHours(new Date(nowMs).getHours()) === true;
    const temporaryDnd = this.a.guardrails?.getTemporaryDnd(nowMs) ?? { active: false };
    const pool = this.models.modelPool.getPublicView();
    const activeProfile = pool.profiles.find((p) => p.active) ?? null;
    const breaker = this.models.auxClient.getDecisionBreakerStatus();
    const petState = this.a.petDirector?.getState() ?? null;
    return {
      nowMs,
      worldRunning: this.running,
      mainLoopBusy: this.mainLoopBusy,
      voiceActive: this.a.isVoiceActive?.() === true,
      canDeliverProactive: this.a.canDeliverProactive ? this.a.canDeliverProactive() : true,
      guardrails,
      quietHoursActive,
      temporaryDnd,
      petState,
      decisionModel: {
        ready: this.models.auxClient.isDecisionConfigured(),
        activeProfileName: activeProfile?.name ?? null,
        activeProfileId: activeProfile?.id ?? null,
        breaker,
      },
      proactive: this.proactive.getDebugSnapshot(nowMs),
      wait: this.proactive.getWaitState(nowMs),
      promises: this.proactive.listPromises(nowMs),
      desktop: this.desktop.getDebugSnapshot(nowMs),
      vision: this.vision.getDebugSnapshot(),
      os: this.os.getDebugSnapshot(),
      routerConfig: this.router.getConfig(),
      recentDialogue: guardrails.privacyMode ? [] : this.recentDialogue.map((e) => ({ ...e })),
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const label = LABELS[language] ?? LABELS.en;
    const isZh = language === 'zh' || language === 'zh-Hant';
    const desktopUi = this.desktop.webUi(language);
    const osUi = this.os.webUi(language);
    const visionUi = this.vision.webUi(language);

    return {
      label,
      promptDocs: [
        {
          key: 'companion.envPrompt',
          title: isZh ? '情感陪伴提示词' : 'Companion prompt',
          description: isZh ? '组合桌面感知、屏幕视觉与系统感知的环境提示词。' : 'Combined companion environment prompt.',
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          vars: [
            { name: 'desktop.section', description: isZh ? '桌面感知工具说明。' : 'Desktop context tools guidance.', multiline: true },
            { name: 'vision.section', description: isZh ? '屏幕视觉工具说明。' : 'Screen vision tools guidance.', multiline: true },
            { name: 'os.section', description: isZh ? '系统感知工具说明。' : 'OS sensors tools guidance.', multiline: true },
            { name: 'proactive.section', description: isZh ? '主动陪伴工具说明。' : 'Proactive companion tools guidance.', multiline: true },
          ],
        },
        ...(Object.entries(PROACTIVE_SCENARIO_PROMPTS) as Array<[keyof typeof PROACTIVE_SCENARIO_PROMPTS, typeof PROACTIVE_SCENARIO_PROMPTS['decision_companion']]>).map(([kind, spec]) => {
          const resolved = resolvePromptFile(this.a.deployDir, 'companion', spec.filename, spec.defaultPath);
          const titles: Record<keyof typeof PROACTIVE_SCENARIO_PROMPTS, { zh: string; en: string; descZh: string; descEn: string }> = {
            decision_companion: {
              zh: '主动陪伴：决策观察提示词',
              en: 'Proactive: Decision observation prompt',
              descZh: '决策模型判定开口时，附在主动观察事件末尾的表达指引。',
              descEn: 'Guidance appended when the Decision Model triggers an unprompted remark.',
            },
            gentle_checkin: {
              zh: '主动陪伴：日常陪伴提示词',
              en: 'Proactive: Gentle check-in prompt',
              descZh: '规则模式下日常主动搭话使用的表达指引。',
              descEn: 'Guidance used for rule-mode gentle check-ins.',
            },
            startup_greeting: {
              zh: '主动陪伴：启动问候提示词',
              en: 'Proactive: Startup greeting prompt',
              descZh: '应用启动后首次问候使用的表达指引。',
              descEn: 'Guidance used for the initial startup greeting.',
            },
            break_reminder: {
              zh: '主动陪伴：久坐提醒提示词',
              en: 'Proactive: Break reminder prompt',
              descZh: '连续使用电脑达到设定时长后触发休息提醒的表达指引。',
              descEn: 'Guidance used when continuous-activity break reminder fires.',
            },
            companion_wait: {
              zh: '主动陪伴：短时回看提示词',
              en: 'Proactive: Short follow-up check-in prompt',
              descZh: '模型调用 companion_wait 到点回看时附带的表达指引。',
              descEn: 'Guidance used when a companion_wait follow-up fires.',
            },
          };
          const meta = titles[kind];
          return {
            key: `companion.proactive.${kind}`,
            title: isZh ? meta.zh : meta.en,
            description: isZh ? meta.descZh : meta.descEn,
            path: resolved.path,
            ...(resolved.deploymentPath ? { deploymentPath: resolved.deploymentPath } : {}),
            vars: [],
          };
        }),
      ],
      panels: [
        {
          id: 'companion',
          title: PANEL_TITLES.companion[language] ?? PANEL_TITLES.companion.en,
          getMethods: ['status'],
        },
        {
          id: 'perception',
          title: PANEL_TITLES.perception[language] ?? PANEL_TITLES.perception.en,
          getMethods: ['desktop:status', 'os:status', 'vision:status'],
        },
        {
          id: 'brain',
          title: PANEL_TITLES.brain[language] ?? PANEL_TITLES.brain.en,
          getMethods: ['get'],
        },
        {
          id: 'debug',
          title: PANEL_TITLES.debug[language] ?? PANEL_TITLES.debug.en,
          getMethods: ['snapshot', 'getDecisionLogs'],
        },
      ],
      invoke: async (panel, method, args) => {
        if (panel === 'companion') {
          if (method === 'status') return this.buildCompanionStatus();
          if (method === 'saveProactive') {
            const patch = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as ProactiveConfigPatch;
            await this.proactive.saveConfig(patch);
            return this.buildCompanionStatus();
          }
          if (method === 'applyPreset') {
            const preset = args[0];
            if (preset !== 'quiet' && preset !== 'balanced' && preset !== 'lively') {
              throw new Error('无效的活跃度档位');
            }
            await this.proactive.engine.applyPreset(preset);
            return this.buildCompanionStatus();
          }
          if (method === 'saveRouter') {
            const patch = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Partial<ContextRouterConfig>;
            await this.router.saveConfig(patch);
            return this.buildCompanionStatus();
          }
          if (method === 'saveContextBlockThreshold') {
            const val = Number(args[0]);
            if (!Number.isFinite(val)) throw new Error('无效的多选阈值');
            const clamped = Math.max(0.2, Math.min(0.95, val));
            const prevPro = this.proactive.getConfig().decision.contextBlockThreshold;
            await this.proactive.saveConfig({ decision: { contextBlockThreshold: clamped } });
            try {
              await this.router.saveConfig({ contextBlockThreshold: clamped });
            } catch (err) {
              await this.proactive.saveConfig({ decision: { contextBlockThreshold: prevPro } }).catch(() => {});
              throw err;
            }
            return this.buildCompanionStatus();
          }
          if (method === 'saveSceneRules') {
            const rules = Array.isArray(args[0]) ? args[0] as SceneAppRule[] : [];
            await desktopUi.invoke?.('desktop-context', 'save', [{ sceneRules: rules }]);
            return this.buildCompanionStatus();
          }
          throw new Error(`no method ${method}`);
        }
        if (panel === 'perception') {
          const colon = method.indexOf(':');
          if (colon <= 0) throw new Error(`no method ${method}`);
          const ns = method.slice(0, colon);
          const sub = method.slice(colon + 1);
          if (ns === 'desktop') return desktopUi.invoke?.('desktop-context', sub, args);
          if (ns === 'os') return osUi.invoke?.('os-sensors', sub, args);
          if (ns === 'vision') return visionUi.invoke?.('screen-vision', sub, args);
          throw new Error(`no namespace ${ns}`);
        }
        if (panel === 'brain') {
          if (method === 'getDecisionLogs' || method === 'clearDecisionLogs') {
            throw new Error(`no method ${method}`);
          }
          return this.models.invoke(method, args);
        }
        if (panel === 'debug') {
          if (method === 'snapshot') return this.buildDebugSnapshot();
          if (method === 'previewDecision') return this.proactive.previewDecisionNow();
          if (method === 'triggerDecision') return this.proactive.triggerDecisionNow();
          if (method === 'getDecisionLogs') return this.isPrivacy() ? [] : this.models.invoke('getDecisionLogs', args);
          if (method === 'clearDecisionLogs') return this.models.invoke('clearDecisionLogs', args);
          if (method === 'resetBreaker') {
            await this.models.invoke('resetBreaker', args);
            return this.buildDebugSnapshot();
          }
          if (method === 'cancelWatch') {
            await desktopUi.invoke?.('desktop-context', 'cancelWatch', args);
            return this.buildDebugSnapshot();
          }
          if (method === 'cancelPause') {
            this.proactive.engine.pauseProactive(0);
            return this.buildDebugSnapshot();
          }
          if (method === 'cancelWait') {
            this.proactive.cancelWait(true);
            return this.buildDebugSnapshot();
          }
          if (method === 'removePromise') {
            const id = typeof args[0] === 'string' ? args[0] : '';
            await this.proactive.removePromise(id);
            return this.buildDebugSnapshot();
          }
          throw new Error(`no method ${method}`);
        }
        throw new Error(`no panel ${panel}`);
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
    this.mainLoopBusy = false;
    this.sensors.start?.();
    if (this.a.guardrails) {
      this.unsubs.push(
        this.a.guardrails.onChange(() => {
          if (this.isPrivacy()) this.recentDialogue.length = 0;
          this.bus.emitGuardrailsChanged();
        }),
      );
    }
    this.lastSensitiveKey = JSON.stringify(this.desktopEngine.policy.getConfig().sensitivePatterns);
    this.unsubs.push(
      this.desktopEngine.policy.onChange(() => {
        const cur = this.desktopEngine.policy.getConfig();
        const nextKey = JSON.stringify(cur.sensitivePatterns);
        if (!cur.enabled || nextKey !== this.lastSensitiveKey) {
          this.lastSensitiveKey = nextKey;
          this.visionController.clearVisualPulse();
        }
        this.vision.syncRecorder();
      }),
    );
    await this.desktop.start(host);
    await this.os.start(host);
    await this.vision.start(host);
    await this.router.start(host);
    await this.proactive.start(host);
    this.a.onActiveChange?.(this);
  }

  async stop(): Promise<void> {
    if (!this.running && !this.host) return;
    this.running = false;
    this.mainLoopBusy = false;
    this.a.onActiveChange?.(null);
    for (const u of this.unsubs.splice(0)) u();
    await this.proactive.stop();
    await this.router.stop();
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
      COMPANION_PAUSE_TOOL_DECL,
      COMPANION_WAIT_TOOL_DECL,
      COMPANION_PROMISE_ADD_TOOL_DECL,
      COMPANION_PROMISE_LIST_TOOL_DECL,
      COMPANION_PROMISE_DONE_TOOL_DECL,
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
      companion_pause: { zh: '按要求暂停主动发言', en: 'Pause proactive outreach temporarily' },
      companion_wait: { zh: '预约短时回看屏幕', en: 'Schedule short follow-up screen check-in' },
      companion_promise_add: { zh: '记录自然条件约定', en: 'Add a natural-condition promise' },
      companion_promise_list: { zh: '列出活跃约定', en: 'List active promises' },
      companion_promise_done: { zh: '移除已完成约定', en: 'Remove a completed promise' },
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
      description: { zh: '主动陪伴引擎通过防打扰门控后投递的一次主动观察或提醒。', en: 'Approved proactive companion event.' },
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
