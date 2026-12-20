/**
 * Composable context block & trigger recipe primitives (`ContextBlockRegistry`, `TriggerRecipe`).
 *
 * Strictly generic building blocks with zero cross-plugin global service bus singleton.
 */
import type { CompanionGuardrailsReader } from './contracts.ts';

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

/** Registry of composable context blocks provided by active sensor/vision modules. */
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
