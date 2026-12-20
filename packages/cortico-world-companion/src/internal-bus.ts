/**
 * Private internal service bus strictly scoped to `cortico-world-companion`.
 * Never exported from `companion-runtime` and never shared with unrelated World plugins.
 */
import {
  ContextBlockRegistry,
  type AuxiliaryModelClient,
  type CompanionGuardrailsReader,
  type ContextBlockBlob,
  type DecisionLogStore,
  type HostGuardrails,
  type HostPetDirector,
  type ModelPoolStore,
} from 'companion-runtime';

export type InternalGuardrailsReader = CompanionGuardrailsReader & Partial<Pick<HostGuardrails, 'getTemporaryDnd' | 'onChange' | 'onTemporaryDndEnded'>>;

export interface InternalForegroundWindowInfo {
  title: string | null;
  processName: string | null;
  processPath: string | null;
  fullscreen: boolean;
  fullscreenKind: 'd3d_game' | 'presentation' | 'borderless' | 'none';
}

export interface InternalInputActivitySnapshot {
  idleMs: number | null;
  keyboardMouseIdleMs: number | null;
  gamepadIdleMs: number | null;
  gamepadActive: boolean;
  intensity: 'idle' | 'low' | 'medium' | 'intense';
  activeTicksInWindow: number;
  windowSec: number;
}

export interface InternalVisualPulseFrame {
  at: number;
  jpegBase64: string;
  width: number;
  height: number;
}

export interface InternalTimedFrame {
  at: number;
  ageSec: number;
  jpegBase64: string;
  width?: number;
  height?: number;
}

export interface InternalDualScaleFramesResult {
  longFrames: InternalTimedFrame[];
  shortFrames: InternalTimedFrame[];
  visualDelta: number;
  sources: {
    long: 'archive' | 'memory' | 'none';
    short: 'rolling_video' | 'pulse' | 'none';
  };
}

export interface InternalTurnAnchor {
  anchorAt: number;
  bookmarkId: string;
}

export interface InternalSceneAppRule {
  id: string;
  pattern: string;
  mode: 'entertainment_game' | 'deep_work' | 'casual' | 'ignore';
  note?: string;
}

export interface InternalDesktopTransitionEvent {
  kind: 'long_focus_ended' | 'game_session_ended' | 'returned_from_away' | 'late_night_active';
  at: number;
  summary: string;
  durationMinutes: number;
  fromScene: 'entertainment_game' | 'deep_work' | 'casual' | 'away';
  toScene: 'entertainment_game' | 'deep_work' | 'casual' | 'away';
  processName: string | null;
  title: string | null;
}

export type InternalCompanionEventKind =
  | 'window_switch'
  | 'media_changed'
  | 'notification_arrived'
  | 'clipboard_updated'
  | 'burst_pause'
  | 'visual_spike';

export interface InternalCompanionEvent {
  kind: InternalCompanionEventKind;
  at: number;
  summary: string;
}

export interface InternalContextBlockItem {
  text: string;
  updatedAt: number;
  fresh: boolean;
}

export interface InternalAuthorizedContextSnapshot {
  foreground: string | null;
  timeline: InternalContextBlockItem | null;
  media: InternalContextBlockItem | null;
  hardware: InternalContextBlockItem | null;
  notifications: InternalContextBlockItem | null;
  clipboard: InternalContextBlockItem | null;
}

export interface InternalDesktopContextService {
  isAvailable(): boolean;
  getAfkPolicy(): { afkDeferEnabled: boolean; afkMinutes: number };
  getSceneRules(): InternalSceneAppRule[];
  getSensitivePatterns?(): readonly string[];
  readSanitizedForegroundWindow(includeTitle: boolean): InternalForegroundWindowInfo;
  readSanitizedActivitySummary(): string | null;
  readSanitizedTimelineSummary(maxEntries?: number): string | null;
  readInputActivity(windowSec: number, intenseThresholdPct?: number): InternalInputActivitySnapshot;
  isFullscreenActive(): boolean;
  getSystemIdleMs(): number | null;
  isSensitiveForeground(): boolean;
  isTrackWindowsEnabled(): boolean;
  isTrackBrowserTitlesEnabled?(): boolean;
  getCurrentScene?(): 'deep_work' | 'entertainment_game' | 'casual' | 'away';
  isGamepadActive(): boolean;
  onTransition(listener: (ev: InternalDesktopTransitionEvent) => void): () => void;
}

export interface InternalVisualPulseService {
  isScreenshotAvailable(): boolean;
  isAnyVisualAvailable(): boolean;
  isRollingVideoEnabled(): boolean;
  isSnapshotArchiveEnabled(): boolean;
  sampleVisualPulse(nowMs: number, opts?: { dryRun?: boolean }): Promise<{ frames: InternalVisualPulseFrame[]; visualDelta: number } | null>;
  readDualScaleFrames(opts: {
    nowMs: number;
    longCount: number;
    shortCount: number;
    longSpanMinutes: number;
    dryRun?: boolean;
  }): Promise<InternalDualScaleFramesResult | null>;
  clearVisualPulse(): void;
  captureScreenshot(captionPrefix?: string, opts?: { anchorAt?: number; bookmarkId?: string }): Promise<{ text: string; blobs: ContextBlockBlob[] } | null>;
  captureRecentReplay(captionPrefix?: string, opts?: { anchorAt?: number; bookmarkId?: string; maxFrames?: number; acceptsVideo?: boolean; acceptsImage?: boolean }): Promise<{ text: string; blobs: ContextBlockBlob[] } | null>;
  getTurnAnchor(): InternalTurnAnchor | null;
  recordUserTurnAnchor(anchorAt: number): InternalTurnAnchor | null;
}

export interface InternalOsSensorsReader {
  readAuthorizedSnapshot(nowMs: number): Promise<{
    media: InternalContextBlockItem | null;
    hardware: InternalContextBlockItem | null;
    notifications: InternalContextBlockItem | null;
    clipboard: InternalContextBlockItem | null;
  }>;
}

export interface InternalCompanionBus {
  readonly blocks: ContextBlockRegistry;
  guardrails: InternalGuardrailsReader | null;
  modelPool: ModelPoolStore | null;
  decisionLog: DecisionLogStore | null;
  auxClient: AuxiliaryModelClient | null;
  petDirector: HostPetDirector | null;
  desktopContext: InternalDesktopContextService | null;
  osSensors: InternalOsSensorsReader | null;
  visualPulse: InternalVisualPulseService | null;
  readAuthorizedContextSnapshot?: (nowMs?: number) => Promise<InternalAuthorizedContextSnapshot>;
  readRecentDialogue?: (limit: number, maxChars?: number) => string[];
  readRecentOutreachSummary?: (limit: number) => string[];
  isVoiceActive?: () => boolean;
  isUserBusy?: () => boolean;
  canDeliverProactive?: () => boolean;
  isFullscreenActive?: () => boolean;
  getSystemIdleMs?: () => number | null;
  reloadPrefix?: () => Promise<void>;
  onGuardrailsChange(listener: () => void): () => void;
  emitGuardrailsChanged(): void;
  onServiceChange(listener: () => void): () => void;
  notifyServicesChanged(): void;
  onCompanionEvent(listener: (ev: InternalCompanionEvent) => void): () => void;
  emitCompanionEvent(ev: InternalCompanionEvent): void;
}

export function createInternalCompanionBus(init: { guardrails?: InternalGuardrailsReader | null } = {}): InternalCompanionBus {
  const guardrailListeners = new Set<() => void>();
  const serviceListeners = new Set<() => void>();
  const companionEventListeners = new Set<(ev: InternalCompanionEvent) => void>();
  const bus: InternalCompanionBus = {
    blocks: new ContextBlockRegistry(() => bus.guardrails),
    guardrails: init.guardrails ?? null,
    modelPool: null,
    decisionLog: null,
    auxClient: null,
    petDirector: null,
    desktopContext: null,
    osSensors: null,
    visualPulse: null,
    onGuardrailsChange(listener) {
      guardrailListeners.add(listener);
      return () => { guardrailListeners.delete(listener); };
    },
    emitGuardrailsChanged() {
      for (const fn of guardrailListeners) {
        try { fn(); } catch (err) {
          console.warn('[companion-bus] guardrails listener failed:', err instanceof Error ? err.message : String(err));
        }
      }
    },
    onServiceChange(listener) {
      serviceListeners.add(listener);
      return () => { serviceListeners.delete(listener); };
    },
    notifyServicesChanged() {
      for (const fn of serviceListeners) {
        try { fn(); } catch (err) {
          console.warn('[companion-bus] service listener failed:', err instanceof Error ? err.message : String(err));
        }
      }
    },
    onCompanionEvent(listener) {
      companionEventListeners.add(listener);
      return () => { companionEventListeners.delete(listener); };
    },
    emitCompanionEvent(ev) {
      for (const fn of companionEventListeners) {
        try { fn(ev); } catch (err) {
          console.warn('[companion-bus] companion event listener failed:', err instanceof Error ? err.message : String(err));
        }
      }
    },
  };
  return bus;
}
