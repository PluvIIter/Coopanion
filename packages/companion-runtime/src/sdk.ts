/**
 * Composable Plugin SDK (`ContextBlockRegistry`, `TriggerRecipe`, `CompanionServiceBus`).
 *
 * Allows standalone `cortico-world-*` plugins (information providers and trigger plugins)
 * to discover each other at runtime without direct cross-plugin imports.
 * Every service getter returns `null` when the owning plugin is absent or disabled.
 */
import type { CompanionGuardrailsReader } from './contracts.ts';
import type { AuxiliaryModelClient } from './client.ts';
import type { ModelPoolStore } from './model-pool.ts';

export type ContextBlockKind = 'text' | 'visual';

export interface ContextBlockBlob {
  bytes: Uint8Array;
  mime: string;
  name: string;
  fallbackText: string;
}

export interface ContextBlockCollectRequest {
  triggerId: string;
  nowMs: number;
  anchorAt?: number;
  bookmarkId?: string;
  acceptsImage: boolean;
  acceptsVideo: boolean;
  userText?: string;
  confirmDelayMs?: number;
  skipConfirmDelay?: boolean;
  signal?: AbortSignal;
}

export interface ContextBlockPayload {
  text?: string;
  blobs?: ContextBlockBlob[];
}

export interface ContextBlockDescriptor {
  id: string;
  label: string;
  description?: string;
  kind: ContextBlockKind;
  pluginId: string;
  available: boolean;
}

export interface ContextBlockProvider {
  id: string;
  label: string;
  description?: string;
  kind: ContextBlockKind;
  pluginId: string;
  isAvailable(): boolean;
  collect(req: ContextBlockCollectRequest): Promise<ContextBlockPayload | null> | ContextBlockPayload | null;
}

export interface CollectedContextBlocks {
  text: string;
  blobs: ContextBlockBlob[];
  includedIds: string[];
}

/** Registry of composable context blocks provided by active sensor/vision plugins. */
export class ContextBlockRegistry {
  private readonly providers = new Map<string, ContextBlockProvider>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly getGuardrails?: () => CompanionGuardrailsReader | null) {}

  private notify(): void {
    for (const fn of this.listeners) {
      try { fn(); } catch { /* isolate listener failure */ }
    }
  }

  /** Registers a context block provider and returns an idempotent disposer. */
  register(provider: ContextBlockProvider): () => void {
    this.providers.set(provider.id, provider);
    this.notify();
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.providers.get(provider.id) === provider) {
        this.providers.delete(provider.id);
        this.notify();
      }
    };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  list(kind?: ContextBlockKind): ContextBlockDescriptor[] {
    const out: ContextBlockDescriptor[] = [];
    for (const p of this.providers.values()) {
      if (kind && p.kind !== kind) continue;
      let available = false;
      try { available = p.isAvailable(); } catch { available = false; }
      out.push({
        id: p.id,
        label: p.label,
        ...(p.description ? { description: p.description } : {}),
        kind: p.kind,
        pluginId: p.pluginId,
        available,
      });
    }
    return out;
  }

  listAvailable(kind?: ContextBlockKind): ContextBlockDescriptor[] {
    return this.list(kind).filter((d) => d.available);
  }

  get(id: string): ContextBlockProvider | null {
    return this.providers.get(id) ?? null;
  }

  /** Collects a single block if registered, available, and not blocked by global privacy mode. */
  async collectOne(id: string, req: ContextBlockCollectRequest): Promise<ContextBlockPayload | null> {
    if (this.getGuardrails?.()?.isPrivacyMode()) return null;
    const provider = this.providers.get(id);
    if (!provider) return null;
    try {
      if (!provider.isAvailable()) return null;
      return await provider.collect(req);
    } catch {
      return null;
    }
  }

  /** Collects multiple blocks in caller order, skipping absent, unavailable, or failing providers. */
  async collectBlocks(ids: readonly string[], req: ContextBlockCollectRequest): Promise<CollectedContextBlocks> {
    const texts: string[] = [];
    const blobs: ContextBlockBlob[] = [];
    const includedIds: string[] = [];
    if (this.getGuardrails?.()?.isPrivacyMode()) {
      return { text: '', blobs, includedIds };
    }
    const seen = new Set<string>();
    for (const rawId of ids) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const res = await this.collectOne(id, req);
      if (!res) continue;
      let used = false;
      if (res.text && res.text.trim()) {
        texts.push(res.text.trim());
        used = true;
      }
      if (res.blobs && res.blobs.length > 0) {
        blobs.push(...res.blobs);
        used = true;
      }
      if (used) includedIds.push(id);
    }
    return { text: texts.join('\n'), blobs, includedIds };
  }
}

export type VisualAttachMode = 'off' | 'screenshot' | 'recent_video' | 'decision_auto' | 'pulse_frames';

export const VISUAL_ATTACH_MODES: readonly VisualAttachMode[] = [
  'off',
  'screenshot',
  'recent_video',
  'decision_auto',
  'pulse_frames',
];

export interface TriggerRecipe {
  enabled: boolean;
  /** Ordered list of context block IDs attached when this trigger fires. */
  contextBlocks: string[];
  /** Visual attachment strategy for this trigger. */
  visualMode: VisualAttachMode;
  /** Optional prompt document key for scenarios with customizable guidance. */
  promptKey?: string;
}

export function isVisualAttachMode(value: unknown): value is VisualAttachMode {
  return typeof value === 'string' && (VISUAL_ATTACH_MODES as readonly string[]).includes(value);
}

/** Validates and normalizes an untrusted trigger recipe against a default recipe. */
export function sanitizeTriggerRecipe(
  raw: unknown,
  fallback: TriggerRecipe,
  allowedVisualModes: readonly VisualAttachMode[] = VISUAL_ATTACH_MODES,
): TriggerRecipe {
  const rec = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : fallback.enabled;
  const contextBlocks = Array.isArray(rec.contextBlocks)
    ? [...new Set(rec.contextBlocks.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((s) => s.trim()))]
    : [...fallback.contextBlocks];
  const candidateMode = isVisualAttachMode(rec.visualMode) ? rec.visualMode : fallback.visualMode;
  const visualMode = allowedVisualModes.includes(candidateMode) ? candidateMode : fallback.visualMode;
  const promptKey = typeof rec.promptKey === 'string' && rec.promptKey.trim()
    ? rec.promptKey.trim()
    : fallback.promptKey;
  return {
    enabled,
    contextBlocks,
    visualMode,
    ...(promptKey ? { promptKey } : {}),
  };
}

/** Pure shape of sanitized foreground window info shared across plugins on the service bus. */
export interface SharedForegroundWindowInfo {
  title: string | null;
  processName: string | null;
  processPath: string | null;
  fullscreen: boolean;
  fullscreenKind: 'd3d_game' | 'presentation' | 'borderless' | 'none';
}

export interface SharedInputActivitySnapshot {
  idleMs: number | null;
  keyboardMouseIdleMs: number | null;
  gamepadIdleMs: number | null;
  gamepadActive: boolean;
  intensity: 'idle' | 'low' | 'medium' | 'intense';
  activeTicksInWindow: number;
  windowSec: number;
}

export interface SharedVisualPulseFrame {
  at: number;
  jpegBase64: string;
  width: number;
  height: number;
}

export interface SharedTurnAnchor {
  anchorAt: number;
  bookmarkId: string;
}

export interface SharedSceneAppRule {
  id: string;
  pattern: string;
  mode: 'entertainment_game' | 'deep_work' | 'casual' | 'ignore';
  note?: string;
}

export interface SharedDesktopTransitionEvent {
  kind: 'long_focus_ended' | 'game_session_ended' | 'returned_from_away' | 'late_night_active';
  at: number;
  summary: string;
  durationMinutes: number;
  fromScene: 'entertainment_game' | 'deep_work' | 'casual' | 'away';
  toScene: 'entertainment_game' | 'deep_work' | 'casual' | 'away';
  processName: string | null;
  title: string | null;
}

/** Read-only facade registered by `cortico-world-desktop-context` on `CompanionServiceBus`. */
export interface SharedDesktopContextService {
  isAvailable(): boolean;
  getAfkPolicy(): { afkDeferEnabled: boolean; afkMinutes: number };
  getSceneRules(): SharedSceneAppRule[];
  getSensitivePatterns?(): readonly string[];
  readSanitizedForegroundWindow(includeTitle: boolean): SharedForegroundWindowInfo;
  readSanitizedActivitySummary(): string | null;
  readSanitizedTimelineSummary(maxEntries?: number): string | null;
  readInputActivity(windowSec: number, intenseThresholdPct?: number): SharedInputActivitySnapshot;
  isFullscreenActive(): boolean;
  getSystemIdleMs(): number | null;
  isSensitiveForeground(): boolean;
  isTrackWindowsEnabled(): boolean;
  isTrackBrowserTitlesEnabled?(): boolean;
  getCurrentScene?(): 'deep_work' | 'entertainment_game' | 'casual' | 'away';
  isGamepadActive(): boolean;
  onTransition(listener: (ev: SharedDesktopTransitionEvent) => void): () => void;
}

/** Facade registered by `cortico-world-screen-vision` on `CompanionServiceBus`. */
export interface SharedVisualPulseService {
  isScreenshotAvailable(): boolean;
  isAnyVisualAvailable(): boolean;
  isRollingVideoEnabled(): boolean;
  sampleVisualPulse(nowMs: number, opts?: { dryRun?: boolean }): Promise<{ frames: SharedVisualPulseFrame[]; visualDelta: number } | null>;
  clearVisualPulse(): void;
  captureScreenshot(captionPrefix?: string, opts?: { anchorAt?: number; bookmarkId?: string }): Promise<{ text: string; blobs: ContextBlockBlob[] } | null>;
  captureRecentReplay(captionPrefix?: string, opts?: { anchorAt?: number; bookmarkId?: string; maxFrames?: number; acceptsVideo?: boolean; acceptsImage?: boolean }): Promise<{ text: string; blobs: ContextBlockBlob[] } | null>;
  captureDirectProactiveVisual(opts?: { acceptsVideo?: boolean; acceptsImage?: boolean }): Promise<{ text: string; blobs: ContextBlockBlob[] } | null>;
  getTurnAnchor(): SharedTurnAnchor | null;
  recordUserTurnAnchor(anchorAt: number): SharedTurnAnchor | null;
}

export interface SharedFocusLockSnapshot {
  locked: boolean;
  source?: string;
  label?: string;
  endsAtMs?: number;
}

/** Lightweight focus signal bus interface (matches `FocusSignalBus` in `companion-proactive`). */
export interface SharedFocusSignalBus {
  getActiveLock(nowMs?: number): SharedFocusLockSnapshot | null;
  onChange?(listener: () => void): () => void;
}

/**
 * Process-scoped service bus connecting standalone `cortico-world-*` plugins
 * without compile-time cross-World imports.
 */
export interface CompanionServiceBus {
  readonly blocks: ContextBlockRegistry;
  guardrails: CompanionGuardrailsReader | null;
  modelPool: ModelPoolStore | null;
  auxClient: AuxiliaryModelClient | null;
  desktopContext: SharedDesktopContextService | null;
  visualPulse: SharedVisualPulseService | null;
  focusBus: SharedFocusSignalBus | null;
  readRecentDialogue: ((limit: number) => string[]) | null;
  isVoiceActive: (() => boolean) | null;
  isUserBusy: (() => boolean) | null;
  canDeliverProactive: (() => boolean) | null;
  isFullscreenActive: (() => boolean) | null;
  getSystemIdleMs: (() => number | null) | null;
  reloadPrefix: (() => Promise<void>) | null;
  onGuardrailsChange(listener: () => void): () => void;
  emitGuardrailsChanged(): void;
  onServiceChange(listener: () => void): () => void;
  notifyServicesChanged(): void;
}

export function createCompanionServiceBus(opts: { guardrails?: CompanionGuardrailsReader | null } = {}): CompanionServiceBus {
  const guardrailListeners = new Set<() => void>();
  const serviceListeners = new Set<() => void>();
  const bus: CompanionServiceBus = {
    blocks: new ContextBlockRegistry(() => bus.guardrails),
    guardrails: opts.guardrails ?? null,
    modelPool: null,
    auxClient: null,
    desktopContext: null,
    visualPulse: null,
    focusBus: null,
    readRecentDialogue: null,
    isVoiceActive: null,
    isUserBusy: null,
    canDeliverProactive: null,
    isFullscreenActive: null,
    getSystemIdleMs: null,
    reloadPrefix: null,
    onGuardrailsChange(listener) {
      guardrailListeners.add(listener);
      return () => { guardrailListeners.delete(listener); };
    },
    emitGuardrailsChanged() {
      for (const fn of guardrailListeners) {
        try { fn(); } catch { /* isolate listener failure */ }
      }
    },
    onServiceChange(listener) {
      serviceListeners.add(listener);
      return () => { serviceListeners.delete(listener); };
    },
    notifyServicesChanged() {
      for (const fn of serviceListeners) {
        try { fn(); } catch { /* isolate listener failure */ }
      }
    },
  };
  return bus;
}

const SHARED_BUS_SYMBOL = Symbol.for('coopanion.companion.serviceBus');

/** Returns the shared process-scoped `CompanionServiceBus` singleton used by bundled Worlds. */
export function getSharedCompanionServiceBus(): CompanionServiceBus {
  const g = globalThis as Record<symbol, CompanionServiceBus | undefined>;
  if (!g[SHARED_BUS_SYMBOL]) {
    g[SHARED_BUS_SYMBOL] = createCompanionServiceBus();
  }
  return g[SHARED_BUS_SYMBOL]!;
}
