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
import type { BlobInput, EventEnvelope, RunPhase, World, WorldHost } from 'cortico/core/types.ts';
import {
  ProactiveEngine,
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
};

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
  private readonly bus: InternalCompanionBus;
  private readonly promptDir: string;
  private host: WorldHost | null = null;
  private running = false;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private unsubs: Array<() => void> = [];
  private userSeq = 0;
  private lastVisualProbeAt = 0;
  private probeInFlight = false;

  constructor(private readonly a: ProactiveWorldAssembly) {
    this.bus = a.bus ?? createInternalCompanionBus();
    this.promptDir = join(a.deployDir, 'proactive', 'prompts');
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
      readDualScaleFrames: (opts) => (
        this.bus.visualPulse
          ? this.bus.visualPulse.readDualScaleFrames(opts)
          : Promise.resolve(null)
      ),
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
      getSceneRules: () => this.bus.desktopContext?.getSceneRules() ?? [],
      isVoiceActive: () => this.bus.isVoiceActive?.() === true,
      isUserBusy: () => this.bus.isUserBusy?.() === true,
      canDeliver: () => this.running && (this.a.canDeliver ? this.a.canDeliver() : (this.bus.canDeliverProactive?.() ?? true)),
      deliverCandidate: (cand, scene, expectedSeq) => this.deliverCandidate(cand, scene, expectedSeq),
    });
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
    this.engine.notifyUserActivity(at, isRealChat);
  }

  onSpeechStart(at = Date.now()): void {
    this.userSeq += 1;
    this.engine.notifySpeechStart(at);
  }

  onRunPhase(_phase: RunPhase): void {
    // Phase tracked cleanly via host & isUserBusy; nothing extra needed.
  }

  flush(): Promise<void> {
    return this.engine.flush();
  }

  envPromptVars(): null {
    return null;
  }

  tools() {
    return [];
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

    const spec = SCENARIO_PROMPTS[candidate.kind];
    const promptBody = readPromptFile(this.a.deployDir, 'companion', spec.filename, spec.defaultPath).trim();
    const parts = [
      `[${spec.tag}] ${candidate.contextHint}`,
      ...ctxLines,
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
      || this.bus.guardrails?.isQuietHours(new Date(nowMs).getHours())
      || this.bus.guardrails?.getTemporaryDnd?.(nowMs)?.active
    ) return;
    if (this.bus.isVoiceActive?.() || this.bus.isUserBusy?.()) return;
    if (this.a.canDeliver ? !this.a.canDeliver() : (this.bus.canDeliverProactive?.() === false)) return;
    const afk = this.bus.desktopContext?.getAfkPolicy();
    const idleMs = this.bus.desktopContext?.getSystemIdleMs() ?? this.bus.getSystemIdleMs?.() ?? null;
    if (afk?.afkDeferEnabled && idleMs !== null && idleMs >= afk.afkMinutes * 60_000) return;
    const visual = this.bus.visualPulse;
    if (!visual?.isAnyVisualAvailable()) return;

    this.probeInFlight = true;
    this.lastVisualProbeAt = nowMs;
    try {
      const sampled = await visual.sampleVisualPulse(nowMs);
      if (
        !sampled
        || !this.running
        || this.bus.guardrails?.isPrivacyMode()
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
    if (this.tickTimer) { clearInterval(this.tickTimer); this.tickTimer = null; }
    for (const u of this.unsubs.splice(0)) u();
    this.host = null;
    this.a.onActiveChange?.(null);
  }
}
