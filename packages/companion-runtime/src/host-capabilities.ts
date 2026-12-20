/**
 * Generic, plugin-agnostic Host Capability contracts.
 *
 * Hosts (Electron main / Core / CLI harnesses) provide implementations of these interfaces
 * to standalone World plugins without knowing any plugin's internal business logic.
 */
import type { CompanionGuardrailsReader, CompanionGuardrailsSnapshot } from './contracts.ts';

/* -------------------- Global Guardrails & Temporary DND -------------------- */

export interface HostTemporaryDndSnapshot {
  active: boolean;
  ownerId?: string;
  label?: string;
  expiresAtMs?: number;
}

export interface HostTemporaryDndEndedEvent {
  ownerId: string;
  label?: string;
}

export interface HostGuardrails extends CompanionGuardrailsReader {
  setTemporaryDnd(ownerId: string, active: boolean, detail?: { label?: string; expiresAtMs?: number }): void;
  notifyTemporaryDndEnded(ownerId: string, label?: string): void;
  getTemporaryDnd(nowMs?: number): HostTemporaryDndSnapshot;
  onChange(listener: (snap: CompanionGuardrailsSnapshot) => void): () => void;
  onTemporaryDndEnded(listener: (ev: HostTemporaryDndEndedEvent) => void): () => void;
}

/* -------------------- Streaming Audio Player -------------------- */

export interface HostAudioChunk {
  generationId: number;
  /** Sentence sequence index (0, 1, 2, ...). */
  seq: number;
  /** Streaming sub-chunk index within sentence `seq` (0, 1, 2, ...). */
  partSeq?: number;
  /** True when this is the final part of sentence `seq` (defaults to true for whole-sentence chunks). */
  final?: boolean;
  mime: string;
  audioBase64: string;
  volume: number;
  /** Optional PCM sample rate in Hz when `mime === 'audio/pcm'` (default 24000). */
  sampleRate?: number;
  /** Optional PCM channel count when `mime === 'audio/pcm'` (default 1). */
  channels?: number;
}

export interface HostAudioPlayer {
  enqueueChunk(chunk: HostAudioChunk): void;
  stop(generationId: number): void;
  /** Releases the hidden audio renderer process when idle/off while keeping listeners ready for re-enable. */
  release?(): void;
  onPlaybackState?(listener: (playing: boolean, generationId?: number, seq?: number) => void): () => void;
  dispose(): void;
}

/* -------------------- Screen Capture & Rolling Recorder -------------------- */

export interface HostScreenshotResult {
  ok: boolean;
  jpegBase64?: string;
  width?: number;
  height?: number;
  lumaGridBase64?: string;
  error?: string;
}

export interface HostRollingClipResult {
  ok: boolean;
  videoBase64?: string;
  videoMime?: string;
  durationSec?: number;
  clipStartAt?: number;
  clipEndAt?: number;
  historySpanSec?: number;
  frames?: Array<{ jpegBase64: string; offsetSec: number; lumaGridBase64?: string }>;
  error?: string;
}

export interface HostRecorderConfig {
  enabled: boolean;
  durationSec: number;
  retentionSec?: number;
  fps: number;
  maxWidth: number;
  maxHeight: number;
  jpegQuality: number;
  /** When false (image-only model), only captures periodic JPEG keyframes without running dual MediaRecorders. */
  recordVideo?: boolean;
  /** Optional Windows desktop loopback audio track alongside WebM rolling video (default false). */
  captureSystemAudio?: boolean;
}

export interface HostRecorderStateEvent {
  running: boolean;
  error: string | null;
}

export interface HostScreenCapture {
  captureScreenshot(opts: { maxWidth: number; maxHeight: number; quality: number; includeLumaGrid?: boolean }): Promise<HostScreenshotResult>;
  configureRecorder(cfg: HostRecorderConfig): void;
  captureClip(opts: {
    wantVideo: boolean;
    maxFrames: number;
    targetEndAt?: number;
    bookmarkId?: string;
    latestOnly?: boolean;
    omitJpeg?: boolean;
    thumb?: boolean;
  }): Promise<HostRollingClipResult>;
  pinBookmark?(opts: { id: string; anchorAt: number; ttlMs?: number }): void;
  clearBookmark?(id?: string): void;
  onStateChange?(listener: (state: HostRecorderStateEvent) => void): () => void;
  dispose(): void;
}

/* -------------------- Pre-Boot Directory Restore Protocol -------------------- */

export const RESTORE_MARKER_SUFFIX = '.restore-pending.json';

export interface StartupRestoreEnvKeyRule {
  /** POSIX path relative to `homeDir` (e.g. `companion/.env.companion`). */
  file: string;
  key: string;
}

export interface StartupRestoreMarker {
  stagedName: string;
  createdAt?: string;
  /** POSIX paths relative to `homeDir` preserved verbatim across restore (e.g. `models`, plugin config dir). */
  preservePaths?: string[];
  /** Specific env keys kept from the local device when restoring remote archives. */
  preserveEnvKeys?: StartupRestoreEnvKeyRule[];
  included?: Record<string, boolean>;
  metadata?: Record<string, unknown>;
}

export interface HostStartupRestoreBridge {
  requestRestart(): boolean;
  notifyRemoteUpdateFound?(info: unknown): void;
}

/* -------------------- Network Proxy -------------------- */

export interface HostNetworkProxy {
  lookupProxy(origin: string): Promise<string>;
  isSocks5ProxyUrl(url: string): boolean;
  createSocks5NodeAgents(proxyUrl: string): { httpAgent: unknown; httpsAgent: unknown };
}

/* -------------------- Generic Response Post-Processor -------------------- */

export interface HostResponsePostProcessor<TClient = unknown> {
  readonly id: string;
  isActive(): boolean;
  wrap(client: TClient): TClient;
}

/* -------------------- Desktop Pet Director Bridge -------------------- */

export type PetMoveIntent =
  | 'stay'
  | 'jump_active_window'
  | 'jump_down'
  | 'near_cursor'
  | 'step_aside'
  | 'pace_center';

export type PetReactionVibe =
  | 'curious'
  | 'amused'
  | 'shocked'
  | 'cheering'
  | 'sympathy'
  | 'vibe_music'
  | 'chill_sit';

export interface HostPetStateSnapshot {
  connected: boolean;
  onDesktop: boolean;
  quietActive: boolean;
  onWindowSurface?: boolean;
  windowPlay?: boolean;
  roamOff?: boolean;
}

export interface HostPetDirector {
  getState(): HostPetStateSnapshot;
  performReaction(req: { move?: PetMoveIntent; vibe?: PetReactionVibe }): Promise<{ ok: boolean; reason?: string }>;
}
