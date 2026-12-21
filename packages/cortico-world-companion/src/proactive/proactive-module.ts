/**
 * Proactive Companion Module inside `cortico-world-companion`.
 *
 * Bridges `ProactiveEngine` to `InternalCompanionBus`:
 * - Subscribes to fast-track sensor events (`window_switch`, `media_changed`, `notification_arrived`,
 *   `clipboard_updated`, `burst_pause`, `visual_spike`).
 * - Feeds `readDualScaleFrames`, `readAuthorizedContextSnapshot`, `readRecentDialogue(18, 1800)`,
 *   and `petDirector`.
 * - Delivers `speak` candidates with the exact visual carrier and multi-select `noul` context blocks
 *   chosen by the Decision Model (or rule fallback defaults when in `'rule'` driver mode).
 */
import { join } from 'node:path';
import type { BlobInput, EventEnvelope, RunPhase, ToolDef, World, WorldHost } from 'cortico/core/types.ts';
import { formatRelativeAgeZh } from 'companion-context';
import {
  ProactiveEngine,
  PromiseStore,
  type CompanionPromise,
  type ProactiveCandidate,
  type ProactiveConfig,
  type ProactiveConfigPatch,
  type ProactiveOutcome,
  type ProactiveScenarioKind,
  type SceneAssessment,
} from 'companion-proactive';
import type { CompanionGuardrailsReader } from 'companion-runtime';
import { fileURLToPath } from 'node:url';
import { createInternalCompanionBus, type InternalCompanionBus } from '../internal-bus.ts';
import { readPromptFile } from './prompt-files.ts';

export const PROACTIVE_WORLD_ID = 'proactive';
export const PROACTIVE_EVENT_TYPE = 'proactive.outreach';
const PROACTIVE_TICK_MS = 2_500;

interface ScenarioPromptSpec {
  tag: string;
  filename: string;
  defaultPath: string;
}

export const PROACTIVE_SCENARIO_PROMPTS: Readonly<Record<ProactiveScenarioKind, ScenarioPromptSpec>> = {
  startup_greeting: {
    tag: '启动问候',
    filename: 'startup-greeting.md',
    defaultPath: fileURLToPath(new URL('./prompts/proactive/startup-greeting.md', import.meta.url)),
  },
  break_reminder: {
    tag: '久坐提醒',
    filename: 'break-reminder.md',
    defaultPath: fileURLToPath(new URL('./prompts/proactive/break-reminder.md', import.meta.url)),
  },
  decision_companion: {
    tag: '主动观察',
    filename: 'decision-companion.md',
    defaultPath: fileURLToPath(new URL('./prompts/proactive/decision-companion.md', import.meta.url)),
  },
  gentle_checkin: {
    tag: '日常陪伴',
    filename: 'gentle-checkin.md',
    defaultPath: fileURLToPath(new URL('./prompts/proactive/gentle-checkin.md', import.meta.url)),
  },
  companion_wait: {
    tag: '主动回看',
    filename: 'companion-wait.md',
    defaultPath: fileURLToPath(new URL('./prompts/proactive/companion-wait.md', import.meta.url)),
  },
};

export const COMPANION_PAUSE_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'companion_pause',
  tags: ['write'],
  description: 'Pause all proactive outreach (decision checks, visual spikes, rule check-ins, and scheduled wait rechecks) for a requested number of minutes when the user asks not to be disturbed for a while. Pass minutes: 0 to resume immediately. Direct user messages still receive replies normally.',
  parameters: {
    type: 'object',
    properties: {
      minutes: { type: 'number', minimum: 0, maximum: 1440, description: 'Minutes to pause proactive speaking (1–1440), or 0 to resume right now.' },
      reason: { type: 'string', description: 'Short optional note summarizing the user request.' },
    },
    required: ['minutes'],
  },
};

export const COMPANION_WAIT_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'companion_wait',
  tags: ['write'],
  description: 'Schedule ONE short self-recheck (15–600 seconds later) to glance back directly at the screen without going through the decision model (e.g., check if a match or build finished soon). Automatically cancelled if the user speaks, pauses proactive outreach, or turns on privacy mode. Max 2 chained waits without user interaction.',
  parameters: {
    type: 'object',
    properties: {
      seconds: { type: 'integer', minimum: 15, maximum: 600, description: 'Delay before rechecking (15–600 seconds).' },
      reason: { type: 'string', description: 'What you want to check when waking up.' },
      attachVisual: { type: 'string', enum: ['none', 'screenshot', 'recent_video'], description: 'Visual to attach on wakeup (default: screenshot).' },
    },
    required: ['seconds', 'reason'],
  },
};

export const COMPANION_PROMISE_ADD_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'companion_promise_add',
  tags: ['write'],
  description: 'Record a lightweight natural-condition promise (e.g., "remind me to drink water after I finish this game round"). Not for exact clock times (use alarms) or concrete app open/close events (use desktop_watch_add).',
  parameters: {
    type: 'object',
    properties: {
      condition: { type: 'string', description: 'Natural condition describing when to follow up.' },
      note: { type: 'string', description: 'What to say or remind the user about.' },
      expireHours: { type: 'integer', minimum: 1, maximum: 72, description: 'Hours before this promise expires automatically (default 12).' },
    },
    required: ['condition', 'note'],
  },
};

export const COMPANION_PROMISE_LIST_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'companion_promise_list',
  tags: ['read'],
  description: 'List active natural-condition promises recorded with companion_promise_add.',
  parameters: { type: 'object', properties: {}, required: [] },
};

export const COMPANION_PROMISE_DONE_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'companion_promise_done',
  tags: ['write'],
  description: 'Remove a fulfilled or obsolete natural-condition promise by its id.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Promise id returned by companion_promise_add or companion_promise_list.' },
    },
    required: ['id'],
  },
};

export const MAX_WAIT_CHAIN = 2;

export interface ActiveWaitState {
  active: boolean;
  fireAtMs: number;
  remainingMs: number;
  reason: string | null;
  attachVisual: 'none' | 'screenshot' | 'recent_video';
  chainCount: number;
}

const SCENARIO_PROMPTS = PROACTIVE_SCENARIO_PROMPTS;

const FALLBACK_GUARDRAILS: CompanionGuardrailsReader = {
  isPrivacyMode: () => false,
  isQuietHours: () => false,
  getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
};

export interface ProactiveWorldAssembly {
  deployDir: string;
  bus?: InternalCompanionBus;
  canDeliver?: () => boolean;
  getVideoDurationSec?: () => number;
  getInputIntensityPolicy?: () => { intensityWindowSeconds: number; intenseThresholdPct: number };
  onActiveChange?: (world: ProactiveWorld | null) => void;
}

function ageTag(ageSec: number): string {
  return ageSec >= 60 ? `-${Math.round(ageSec / 60)}m` : `-${Math.max(0, Math.round(ageSec))}s`;
}

export class ProactiveWorld implements World {
  readonly id = PROACTIVE_WORLD_ID;
  readonly engine: ProactiveEngine;
  readonly promises: PromiseStore;
  private readonly bus: InternalCompanionBus;
  private readonly promptDir: string;
  private host: WorldHost | null = null;
  private running = false;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private waitTimer: ReturnType<typeof setTimeout> | null = null;
  private activeWait: { fireAtMs: number; reason: string; attachVisual: 'none' | 'screenshot' | 'recent_video' } | null = null;
  private waitChainCount = 0;
  private unsubs: Array<() => void> = [];
  private userSeq = 0;
  private lastVisualProbeAt = 0;
  private probeInFlight = false;

  constructor(private readonly a: ProactiveWorldAssembly) {
    this.bus = a.bus ?? createInternalCompanionBus();
    this.promptDir = join(a.deployDir, 'proactive', 'prompts');
    this.promises = new PromiseStore(join(a.deployDir, 'proactive'));
    const guardrails: CompanionGuardrailsReader = {
      isPrivacyMode: () => this.bus.guardrails?.isPrivacyMode() ?? FALLBACK_GUARDRAILS.isPrivacyMode(),
      isQuietHours: (hour) => this.bus.guardrails?.isQuietHours(hour) ?? FALLBACK_GUARDRAILS.isQuietHours(hour),
      getSnapshot: () => this.bus.guardrails?.getSnapshot() ?? FALLBACK_GUARDRAILS.getSnapshot(),
      ...(this.bus.guardrails?.getTemporaryDnd
        ? { getTemporaryDnd: (ms?: number) => this.bus.guardrails!.getTemporaryDnd!(ms) }
        : {}),
    } as CompanionGuardrailsReader;

    const auxClient = this.bus.auxClient;
    if (!auxClient) {
      throw new Error('ProactiveWorld requires bus.auxClient to be initialized before construction');
    }

    this.engine = new ProactiveEngine({
      dir: join(a.deployDir, 'proactive'),
      client: auxClient,
      guardrails,
      petDirector: () => this.bus.petDirector ?? null,
      readAuthorizedContext: (nowMs) => (
        this.bus.readAuthorizedContextSnapshot
          ? this.bus.readAuthorizedContextSnapshot(nowMs)
          : Promise.resolve({
            foreground: this.bus.desktopContext?.readSanitizedActivitySummary() ?? null,
            timeline: null,
            media: null,
            hardware: null,
            notifications: null,
            clipboard: null,
          })
      ),
      readRecentDialogue: (limit, maxChars) => this.bus.readRecentDialogue?.(limit, maxChars) ?? [],
      readActivePromises: (nowMs) => this.formatPromiseLines(nowMs),
      readDualScaleFrames: async (opts) => {
        if (!this.bus.visualPulse) return null;
        const res = await this.bus.visualPulse.readDualScaleFrames(opts);
        if (res && !opts.dryRun) {
          this.lastVisualProbeAt = Math.max(this.lastVisualProbeAt, Date.now());
        }
        return res;
      },
      isScreenshotAvailable: () => this.bus.visualPulse?.isScreenshotAvailable() === true,
      isRollingVideoEnabled: () => this.bus.visualPulse?.isRollingVideoEnabled() === true,
      getVideoDurationSec: () => this.a.getVideoDurationSec?.() ?? 15,
      getInputIntensityPolicy: () => this.a.getInputIntensityPolicy?.() ?? { intensityWindowSeconds: 15, intenseThresholdPct: 75 },
      mainModelAcceptsImage: () => this.host?.modelFacts?.accepts?.('image/jpeg') !== false,
      mainModelAcceptsVideo: () => this.host?.modelFacts?.accepts?.('video/webm') === true,
      isFullscreenActive: () => this.bus.desktopContext?.isFullscreenActive() ?? this.bus.isFullscreenActive?.() ?? false,
      getSystemIdleMs: () => this.bus.desktopContext?.getSystemIdleMs() ?? this.bus.getSystemIdleMs?.() ?? null,
      readForegroundWindow: () => this.bus.desktopContext?.readSanitizedForegroundWindow(true) ?? {
        title: null,
        processName: null,
        processPath: null,
        fullscreen: false,
        fullscreenKind: 'none',
      },
      readInputActivity: (windowSec, intenseThresholdPct) => this.bus.desktopContext?.readInputActivity(windowSec, intenseThresholdPct) ?? {
        idleMs: this.bus.getSystemIdleMs?.() ?? null,
        keyboardMouseIdleMs: this.bus.getSystemIdleMs?.() ?? null,
        gamepadIdleMs: null,
        gamepadActive: false,
        intensity: 'low',
        activeTicksInWindow: 0,
        windowSec,
      },
      getAfkPolicy: () => this.bus.desktopContext?.getAfkPolicy() ?? { afkDeferEnabled: true, afkMinutes: 10 },
      isUserAway: () => (this.bus.desktopContext?.isUserAway ? this.bus.desktopContext.isUserAway() : undefined),
      readVideoActivity: () => {
        const sensitive = this.bus.desktopContext?.isSensitiveForeground?.() === true;
        return {
          displayKeepAwake: sensitive ? false : this.bus.desktopContext?.isDisplayKeepAwakeActive?.() === true,
          mediaPlaying: sensitive ? false : this.bus.osSensors?.isMediaPlaying?.() === true,
          sessionLocked: this.bus.desktopContext?.isSessionLocked?.() === true,
        };
      },
      getSceneRules: () => this.bus.desktopContext?.getSceneRules() ?? [],
      isVoiceActive: () => this.bus.isVoiceActive?.() === true,
      isUserBusy: () => this.bus.isUserBusy?.() === true,
      canDeliver: () => this.running && (this.a.canDeliver ? this.a.canDeliver() : (this.bus.canDeliverProactive?.() ?? true)),
      deliverCandidate: (cand, scene, expectedSeq) => this.deliverCandidate(cand, scene, expectedSeq),
    });
    this.engine.setOnPauseCallback(() => {
      this.cancelWait(true);
    });
  }

  private isPrivacy(): boolean {
    return this.bus.guardrails?.isPrivacyMode() === true;
  }

  private formatPromiseLines(nowMs = Date.now()): string[] {
    if (this.isPrivacy()) return [];
    return this.promises.listActive(nowMs).map((p) => (
      `- [${p.id}]（${formatRelativeAgeZh(nowMs - p.createdAt)}）当「${p.condition}」→ ${p.note}`
    ));
  }

  listPromises(nowMs = Date.now()): CompanionPromise[] {
    if (this.isPrivacy()) return [];
    return this.promises.listActive(nowMs);
  }

  removePromise(id: string): Promise<boolean> {
    return this.promises.remove(id);
  }

  getWaitState(nowMs = Date.now()): ActiveWaitState {
    if (!this.activeWait) {
      return {
        active: false,
        fireAtMs: 0,
        remainingMs: 0,
        reason: null,
        attachVisual: 'screenshot',
        chainCount: this.waitChainCount,
      };
    }
    return {
      active: true,
      fireAtMs: this.activeWait.fireAtMs,
      remainingMs: Math.max(0, this.activeWait.fireAtMs - nowMs),
      reason: this.isPrivacy() ? null : this.activeWait.reason,
      attachVisual: this.activeWait.attachVisual,
      chainCount: this.waitChainCount,
    };
  }

  cancelWait(resetChain = false): boolean {
    const had = Boolean(this.waitTimer || this.activeWait);
    if (this.waitTimer) {
      clearTimeout(this.waitTimer);
      this.waitTimer = null;
    }
    this.activeWait = null;
    if (resetChain) this.waitChainCount = 0;
    return had;
  }

  private scheduleWait(opts: {
    seconds: number;
    reason: string;
    attachVisual: 'none' | 'screenshot' | 'recent_video';
  }): { ok: true; fireAtMs: number; seconds: number; chainCount: number } | { ok: false; error: string } {
    if (this.isPrivacy()) return { ok: false, error: 'Global privacy mode is active; companion_wait cannot be scheduled.' };
    if (this.engine.isPausedByUser()) return { ok: false, error: 'Proactive outreach is currently paused by user request.' };
    if (this.waitChainCount >= MAX_WAIT_CHAIN) {
      return { ok: false, error: `Already waited ${MAX_WAIT_CHAIN} times in a row without user interaction; stop polling and wait for the user.` };
    }
    if (!Number.isFinite(opts.seconds) || opts.seconds < 15 || opts.seconds > 600) {
      return { ok: false, error: 'seconds must be a finite number between 15 and 600.' };
    }
    const sec = Math.max(15, Math.min(600, Math.round(opts.seconds)));
    const cleanReason = opts.reason.replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!cleanReason) return { ok: false, error: 'reason is required.' };
    this.cancelWait(false);
    this.waitChainCount += 1;
    const fireAtMs = Date.now() + sec * 1000;
    this.activeWait = { fireAtMs, reason: cleanReason, attachVisual: opts.attachVisual };
    const expectedSeq = this.engine.getEngagementSeq();
    const expectedUserSeq = this.userSeq;
    this.waitTimer = setTimeout(() => {
      this.waitTimer = null;
      const spec = this.activeWait;
      this.activeWait = null;
      if (!spec) return;
      void this.fireWait(spec, expectedSeq, expectedUserSeq);
    }, sec * 1000);
    this.waitTimer.unref?.();
    return { ok: true, fireAtMs, seconds: sec, chainCount: this.waitChainCount };
  }

  private async fireWait(
    spec: { fireAtMs: number; reason: string; attachVisual: 'none' | 'screenshot' | 'recent_video' },
    expectedSeq: number,
    expectedUserSeq: number,
  ): Promise<void> {
    if (!this.running || !this.host) return;
    const nowMs = Date.now();
    if (
      this.userSeq !== expectedUserSeq
      || this.engine.getEngagementSeq() !== expectedSeq
      || this.isPrivacy()
      || this.engine.isPausedByUser(nowMs)
      || this.engine.isTurnActive()
      || this.bus.guardrails?.isQuietHours(new Date(nowMs).getHours())
      || this.bus.guardrails?.getTemporaryDnd?.(nowMs)?.active
      || this.bus.isVoiceActive?.()
      || this.bus.isUserBusy?.()
    ) return;
    if (this.a.canDeliver ? !this.a.canDeliver() : (this.bus.canDeliverProactive?.() === false)) return;

    const visual = this.bus.visualPulse;
    const acceptsImage = this.host.modelFacts?.accepts?.('image/jpeg') !== false;
    const acceptsVideo = this.host.modelFacts?.accepts?.('video/webm') === true;
    let visualText = '';
    let visualBlobs: BlobInput[] = [];
    if (spec.attachVisual === 'recent_video' && visual?.isRollingVideoEnabled() && (acceptsVideo || acceptsImage)) {
      const clip = await visual.captureRecentReplay('[近期屏幕回放] 随本次主动回看附带', {
        maxFrames: 4,
        acceptsVideo,
        acceptsImage,
      });
      if (clip) {
        visualText = clip.text;
        visualBlobs = clip.blobs;
      }
    }
    if (visualBlobs.length === 0 && spec.attachVisual !== 'none' && visual?.isScreenshotAvailable() && acceptsImage) {
      const shot = await visual.captureScreenshot('[当前屏幕画面] 随本次主动回看附带');
      if (shot) {
        visualText = shot.text;
        visualBlobs = shot.blobs;
      }
    }
    const postNow = Date.now();
    if (
      !this.running
      || this.userSeq !== expectedUserSeq
      || this.engine.getEngagementSeq() !== expectedSeq
      || this.isPrivacy()
      || this.engine.isPausedByUser(postNow)
      || this.engine.isTurnActive()
      || this.bus.guardrails?.isQuietHours(new Date(postNow).getHours())
      || this.bus.guardrails?.getTemporaryDnd?.(postNow)?.active
    ) return;

    const fg = this.bus.desktopContext?.readSanitizedActivitySummary() ?? null;
    const promiseLines = this.formatPromiseLines(postNow);
    const promptBody = readPromptFile(
      this.a.deployDir,
      'companion',
      SCENARIO_PROMPTS.companion_wait.filename,
      SCENARIO_PROMPTS.companion_wait.defaultPath,
    ).trim();
    const parts = [
      `[${SCENARIO_PROMPTS.companion_wait.tag}] ${spec.reason}`,
      ...(fg ? [fg] : []),
      ...(promiseLines.length > 0 ? [`[当前约定]\n${promiseLines.join('\n')}`] : []),
      visualText,
      promptBody,
    ].filter(Boolean);
    const text = parts.join('\n');
    const candidate: ProactiveCandidate = {
      kind: 'companion_wait',
      topicKey: `wait:${postNow}`,
      topicCooldownMs: 0,
      contextHint: spec.reason,
      visualChoice: spec.attachVisual,
    };
    this.host.pushDeferred({
      type: PROACTIVE_EVENT_TYPE,
      origin: 'internal',
      meta: { kind: 'companion_wait', topicKey: candidate.topicKey, expectedSeq },
      render: () => {
        const rn = Date.now();
        if (
          !this.running
          || this.isPrivacy()
          || this.engine.isPausedByUser(rn)
          || this.engine.isTurnActive()
          || this.bus.guardrails?.isQuietHours(new Date(rn).getHours())
          || this.bus.guardrails?.getTemporaryDnd?.(rn)?.active
          || this.userSeq !== expectedUserSeq
          || this.engine.getEngagementSeq() !== expectedSeq
        ) {
          return null;
        }
        this.engine.registerDirectProactiveTurn(candidate, rn);
        return visualBlobs.length > 0 ? { text, blobs: visualBlobs } : text;
      },
    }, { trigger: 'flush' });
  }

  get isRunning(): boolean {
    return this.running;
  }

  getConfig(): ProactiveConfig {
    return this.engine.getConfig();
  }

  saveConfig(patch: ProactiveConfigPatch): Promise<ProactiveConfig> {
    return this.engine.saveConfig(patch);
  }

  getStatus() {
    return this.engine.getStatus();
  }

  getDebugSnapshot(nowMs = Date.now()) {
    return this.engine.getDebugSnapshot(nowMs);
  }

  previewDecisionNow(signal?: AbortSignal) {
    return this.engine.previewDecisionNow(signal);
  }

  triggerDecisionNow(signal?: AbortSignal) {
    return this.engine.triggerDecisionNow(signal);
  }

  onUserDismissed(at = Date.now()): void {
    this.userSeq += 1;
    this.engine.notifyUserDismissed(at);
  }

  readRecentOutreachSummary(limit = 6): string[] {
    return this.engine.readRecentOutreachSummary(limit);
  }

  onAssistantSpeechDelivered(text: string): void {
    this.engine.commitProactiveSpeech(text);
  }

  onBatchOrTurnEnded(): void {
    this.engine.clearPendingProactive();
  }

  onUserActivity(at = Date.now(), isRealChat = true): void {
    this.userSeq += 1;
    if (isRealChat) this.cancelWait(true);
    this.engine.notifyUserActivity(at, isRealChat);
  }

  onSpeechStart(at = Date.now()): void {
    this.userSeq += 1;
    this.cancelWait(true);
    this.engine.notifySpeechStart(at);
  }

  onRunPhase(_phase: RunPhase): void {
    // Phase tracked cleanly via host & isUserBusy; nothing extra needed.
  }

  flush(): Promise<void> {
    return Promise.all([this.engine.flush(), this.promises.flush()]).then(() => undefined);
  }

  envPromptVars(): Record<string, string> | null {
    if (!this.running || this.isPrivacy()) return null;
    return {
      'proactive.section': [
        '## Proactive Companion Tools',
        '- Exact clock time reminders -> use `alarms`.',
        '- Concrete app/window open, close, focus, dwell, or idle events -> use `desktop_watch_add`.',
        '- Fuzzy natural-condition promises (e.g., "when I finish this match") -> use `companion_promise_add` / `companion_promise_list` / `companion_promise_done`.',
        '- Short follow-up recheck (15–600s, bypasses Decision model, max 2 chained) -> use `companion_wait`.',
        '- When the user asks not to be disturbed for a period -> call `companion_pause` (`minutes: 0` resumes early).',
      ].join('\n'),
    };
  }

  tools(): ToolDef[] {
    if (!this.running) return [];
    return [
      {
        ...COMPANION_PAUSE_TOOL_DECL,
        handler: async (args) => {
          const minutes = typeof args.minutes === 'number' && Number.isFinite(args.minutes) ? args.minutes : Number.NaN;
          if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) {
            return { text: 'minutes must be a number between 0 and 1440.', failed: true };
          }
          const st = this.engine.pauseProactive(minutes, typeof args.reason === 'string' ? args.reason : undefined);
          if (!st.active) return 'Proactive outreach resumed.';
          return `Proactive outreach paused for ${Math.round(st.remainingMs / 60_000)} minute(s). Direct replies still work normally.`;
        },
      },
      {
        ...COMPANION_WAIT_TOOL_DECL,
        handler: async (args) => {
          const seconds = typeof args.seconds === 'number' && Number.isFinite(args.seconds) ? args.seconds : Number.NaN;
          const reason = typeof args.reason === 'string' ? args.reason : '';
          const attachVisual = args.attachVisual === 'none' || args.attachVisual === 'recent_video' ? args.attachVisual : 'screenshot';
          const res = this.scheduleWait({ seconds, reason, attachVisual });
          if (!res.ok) return { text: res.error, failed: true };
          return `Scheduled follow-up check-in in ${res.seconds}s (chain ${res.chainCount}/${MAX_WAIT_CHAIN}).`;
        },
      },
      {
        ...COMPANION_PROMISE_ADD_TOOL_DECL,
        handler: async (args) => {
          if (this.isPrivacy()) return { text: 'Global privacy mode is active; promises are disabled.', failed: true };
          const res = await this.promises.add({
            condition: typeof args.condition === 'string' ? args.condition : '',
            note: typeof args.note === 'string' ? args.note : '',
            expireHours: typeof args.expireHours === 'number' ? args.expireHours : undefined,
          });
          if ('error' in res) return { text: res.error, failed: true };
          return `Saved promise [${res.id}]: when "${res.condition}" -> ${res.note}`;
        },
      },
      {
        ...COMPANION_PROMISE_LIST_TOOL_DECL,
        handler: async () => {
          if (this.isPrivacy()) return 'Global privacy mode is active; promises are hidden.';
          const lines = this.formatPromiseLines();
          return lines.length > 0 ? lines.join('\n') : 'No active promises.';
        },
      },
      {
        ...COMPANION_PROMISE_DONE_TOOL_DECL,
        handler: async (args) => {
          if (this.isPrivacy()) return { text: 'Global privacy mode is active; promises are disabled.', failed: true };
          const id = typeof args.id === 'string' ? args.id : '';
          const removed = await this.promises.remove(id);
          return removed ? `Removed promise [${id}].` : `Promise [${id}] not found.`;
        },
      },
    ];
  }

  async handleDelivery(
    events: readonly EventEnvelope[],
    _injectInternal: (text: string, kind?: string, blobs?: BlobInput[]) => void,
  ): Promise<void> {
    let sawChat = false;
    let sawTouch = false;
    let sawDismiss = false;
    for (const ev of events) {
      if (
        ev.type === 'desktop-pet.message'
        || ev.type === 'desktop-pet.speech'
        || (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed !== true)
      ) {
        sawChat = true;
        break;
      }
      if (ev.type === 'desktop-pet.touch') {
        sawTouch = true;
      } else if (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed === true) {
        sawDismiss = true;
      }
    }
    if (sawChat) this.onUserActivity(Date.now(), true);
    else if (sawTouch) this.onUserActivity(Date.now(), false);
    else if (sawDismiss) this.onUserDismissed(Date.now());
  }

  private async deliverCandidate(
    candidate: ProactiveCandidate,
    scene: SceneAssessment,
    expectedSeq: number,
  ): Promise<ProactiveOutcome> {
    if (!this.running || !this.host) {
      return { ok: false, reasonCode: 'delivery_failed', scene: scene.scene };
    }
    if (this.bus.guardrails?.isPrivacyMode()) {
      return { ok: false, reasonCode: 'disabled', scene: scene.scene };
    }
    const startUserSeq = this.userSeq;
    const visual = this.bus.visualPulse;
    const acceptsImage = this.host.modelFacts?.accepts?.('image/jpeg') !== false;
    const acceptsVideo = this.host.modelFacts?.accepts?.('video/webm') === true;

    let visualText = '';
    let visualBlobs: BlobInput[] = [];
    const choice = candidate.visualChoice ?? 'none';

    if (choice === 'timeline_and_burst' && candidate.dualScaleFrames && acceptsImage) {
      const longBlobs: BlobInput[] = candidate.dualScaleFrames.longFrames.map((f, i) => ({
        bytes: Buffer.from(f.jpegBase64, 'base64'),
        mime: 'image/jpeg',
        name: `long_${i + 1}.jpg`,
        fallbackText: `长时监控帧 ${ageTag(f.ageSec)}`,
      }));
      const shortBlobs: BlobInput[] = candidate.dualScaleFrames.shortFrames.map((f, i) => ({
        bytes: Buffer.from(f.jpegBase64, 'base64'),
        mime: 'image/jpeg',
        name: `short_${i + 1}.jpg`,
        fallbackText: `短时帧 ${ageTag(f.ageSec)}`,
      }));
      visualBlobs = [...longBlobs, ...shortBlobs];
      if (visualBlobs.length > 0) {
        visualText = `[双尺度画面] 附带 ${longBlobs.length} 张长时监控帧 + ${shortBlobs.length} 张短时连续帧。`;
      }
    } else if (choice === 'short_burst' && candidate.dualScaleFrames && acceptsImage) {
      visualBlobs = candidate.dualScaleFrames.shortFrames.map((f, i) => ({
        bytes: Buffer.from(f.jpegBase64, 'base64'),
        mime: 'image/jpeg',
        name: `burst_${i + 1}.jpg`,
        fallbackText: `短时帧 ${ageTag(f.ageSec)}`,
      }));
      if (visualBlobs.length > 0) {
        visualText = `[短时画面] 附带刚才连续 ${visualBlobs.length} 帧低清画面。`;
      }
    } else if (choice === 'recent_video') {
      if (visual?.isRollingVideoEnabled() && (acceptsVideo || acceptsImage)) {
        const clip = await visual.captureRecentReplay('[近期屏幕回放] 随本次主动观察附带', {
          maxFrames: 4,
          acceptsVideo,
          acceptsImage,
        });
        if (clip) {
          visualText = clip.text;
          visualBlobs = clip.blobs;
        }
      }
      if (visualBlobs.length === 0 && visual?.isScreenshotAvailable() && acceptsImage) {
        const shot = await visual.captureScreenshot('[当前屏幕画面] 随本次主动观察附带');
        if (shot) {
          visualText = shot.text;
          visualBlobs = shot.blobs;
        }
      }
    } else if (choice === 'screenshot' && visual?.isScreenshotAvailable() && acceptsImage) {
      const shot = await visual.captureScreenshot('[当前屏幕画面] 随本次主动观察附带');
      if (shot) {
        visualText = shot.text;
        visualBlobs = shot.blobs;
      }
    }

    if (!this.running || this.userSeq !== startUserSeq || this.engine.getEngagementSeq() !== expectedSeq || this.bus.guardrails?.isPrivacyMode()) {
      return { ok: false, reasonCode: 'preempted_by_user', scene: scene.scene };
    }

    // Reuse the snapshot already read during decision evaluation (avoid double-polling OS sensors).
    const ctxLines: string[] = [];
    const snap = candidate.authorizedContext
      ?? (this.bus.readAuthorizedContextSnapshot ? await this.bus.readAuthorizedContextSnapshot(Date.now()) : null);
    if (snap) {
      if (snap.foreground) ctxLines.push(snap.foreground);
      if (snap.media) ctxLines.push(snap.media.text);
      const selected = new Set(candidate.selectedBlocks ?? []);
      if (selected.has('desktop.timeline') && snap.timeline) ctxLines.push(snap.timeline.text);
      if (selected.has('os.notifications') && snap.notifications) ctxLines.push(snap.notifications.text);
      if (selected.has('os.clipboard') && snap.clipboard) ctxLines.push(snap.clipboard.text);
      if (selected.has('os.hardware') && snap.hardware) ctxLines.push(snap.hardware.text);
    }

    if (!this.running || this.userSeq !== startUserSeq || this.engine.getEngagementSeq() !== expectedSeq || this.bus.guardrails?.isPrivacyMode()) {
      return { ok: false, reasonCode: 'preempted_by_user', scene: scene.scene };
    }

    const promiseLines = this.formatPromiseLines(Date.now());
    const spec = SCENARIO_PROMPTS[candidate.kind];
    const promptBody = readPromptFile(this.a.deployDir, 'companion', spec.filename, spec.defaultPath).trim();
    const parts = [
      `[${spec.tag}] ${candidate.contextHint}`,
      ...ctxLines,
      ...(promiseLines.length > 0 ? [`[当前约定]\n${promiseLines.join('\n')}`] : []),
      visualText,
      promptBody,
    ].filter(Boolean);

    const text = parts.join('\n');
    try {
      this.host.pushDeferred({
        type: PROACTIVE_EVENT_TYPE,
        origin: 'internal',
        meta: {
          kind: candidate.kind,
          topicKey: candidate.topicKey,
          expectedSeq,
          scene: scene.scene,
        },
        render: () => {
          if (
            !this.running
            || this.bus.guardrails?.isPrivacyMode()
            || this.engine.isPausedByUser()
            || this.bus.guardrails?.isQuietHours()
            || this.bus.guardrails?.getTemporaryDnd?.()?.active
          ) {
            this.engine.abortDeferredProactive(candidate.logId, 'blocked_before_render');
            return null;
          }
          if (this.userSeq !== startUserSeq || this.engine.getEngagementSeq() !== expectedSeq) {
            this.engine.abortDeferredProactive(candidate.logId, 'preempted_before_render');
            return null;
          }
          this.engine.commitDeferredProactive(candidate, Date.now());
          return visualBlobs.length > 0 ? { text, blobs: visualBlobs } : text;
        },
      }, { trigger: 'flush' });
      return { ok: true, reasonCode: 'queued', topicKey: candidate.topicKey, scene: scene.scene };
    } catch {
      return { ok: false, reasonCode: 'delivery_failed', scene: scene.scene };
    }
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.running = true;
    this.unsubs = [
      this.bus.onCompanionEvent((ev) => {
        if (!this.running) return;
        this.engine.notifyFastEvent(ev.kind, ev.summary, ev.at);
      }),
      this.bus.onGuardrailsChange(() => {
        if (this.isPrivacy()) this.cancelWait(true);
        this.engine.resetTransientOnGuardrails();
      }),
    ];
    if (this.bus.desktopContext) {
      this.unsubs.push(this.bus.desktopContext.onTransition((tr) => {
        if (!this.running) return;
        this.engine.notifyTransition(tr);
      }));
    }
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = setInterval(() => {
      void this.engine.tick().catch((err) => {
        console.warn('[companion-proactive] tick failed:', err instanceof Error ? err.message : String(err));
      });
      void this.maybeProbeVisualSpike();
    }, PROACTIVE_TICK_MS);
    this.tickTimer.unref?.();
    this.a.onActiveChange?.(this);
  }

  private async maybeProbeVisualSpike(): Promise<void> {
    if (this.probeInFlight || !this.running) return;
    const nowMs = Date.now();
    if (nowMs - this.lastVisualProbeAt < 12_000) return;
    const cfg = this.engine.getConfig();
    if (!cfg.enabled || this.engine.getActiveDriver() !== 'decision') return;
    if (
      this.bus.guardrails?.isPrivacyMode()
      || this.engine.isPausedByUser(nowMs)
      || this.engine.isTurnActive()
      || this.bus.guardrails?.isQuietHours(new Date(nowMs).getHours())
      || this.bus.guardrails?.getTemporaryDnd?.(nowMs)?.active
    ) return;
    if (this.bus.isVoiceActive?.() || this.bus.isUserBusy?.()) return;
    if (this.a.canDeliver ? !this.a.canDeliver() : (this.bus.canDeliverProactive?.() === false)) return;
    const dc = this.bus.desktopContext;
    const isAway = dc?.isUserAway
      ? dc.isUserAway()
      : (() => {
        const afk = dc?.getAfkPolicy();
        const idleMs = dc?.getSystemIdleMs() ?? this.bus.getSystemIdleMs?.() ?? null;
        return Boolean(afk?.afkDeferEnabled && idleMs !== null && idleMs >= afk.afkMinutes * 60_000);
      })();
    if (isAway) return;
    const visual = this.bus.visualPulse;
    if (!visual?.isAnyVisualAvailable()) return;

    this.probeInFlight = true;
    this.lastVisualProbeAt = nowMs;
    try {
      const sampled = await visual.sampleVisualPulse(nowMs);
      if (
        !sampled
        || !this.running
        || this.lastVisualProbeAt !== nowMs
        || this.engine.isTurnActive()
        || this.bus.guardrails?.isPrivacyMode()
        || this.engine.isPausedByUser(Date.now())
        || this.bus.guardrails?.isQuietHours(new Date().getHours())
        || this.bus.guardrails?.getTemporaryDnd?.(Date.now())?.active
      ) return;
      if (sampled.hasBaseline !== false && sampled.visualDelta >= cfg.decision.visualDeltaThreshold) {
        this.bus.emitCompanionEvent({
          kind: 'visual_spike',
          at: nowMs,
          summary: `Screen visual change (delta=${sampled.visualDelta.toFixed(2)})`,
        });
      }
    } catch (err) {
      console.warn('[companion-proactive] visual spike probe failed:', err instanceof Error ? err.message : String(err));
    } finally {
      this.probeInFlight = false;
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.cancelWait(true);
    if (this.tickTimer) { clearInterval(this.tickTimer); this.tickTimer = null; }
    for (const u of this.unsubs.splice(0)) u();
    this.host = null;
    this.a.onActiveChange?.(null);
  }
}
