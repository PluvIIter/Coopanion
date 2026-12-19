/**
 * Neutral auxiliary model tier configuration & secret store.
 *
 * Tiers:
 * - `memory`: background fact extraction, reflection synthesis, persona merge & weekly introspection.
 *   Defaults to `inherit` (delegates directly to Cortico's active provider — works for ALL 14 providers
 *   including Anthropic Claude, Google Gemini, ChatGPT OAuth, Zhipu GLM Responses, DeepSeek, OpenAI, etc.).
 * - `recognition`: fast lightweight classifier/reranker/directive checks. Defaults to `inherit`.
 * - `embedding`: strictly optional remote OpenAI-compatible `/embeddings` endpoint.
 *   Disabled by default -> pure BM25 keyword recall with zero local embedding model bloat.
 *
 * API keys are stored in `<deployDir>/.env.companion` (mode 0600 on POSIX) and never written
 * into JSON config files.
 */
import { join } from 'node:path';
import { CompanionEnvStore } from './env-store.ts';
import { FileWriteQueue, readFileSafe } from './fs-utils.ts';

export type ChatTierName = 'memory' | 'recognition';
export type TierName = ChatTierName | 'embedding';

export interface ChatTierSettings {
  mode: 'inherit' | 'custom';
  baseUrl: string;
  model: string;
  thinking: boolean;
}

export interface EmbeddingTierSettings {
  enabled: boolean;
  baseUrl: string;
  model: string;
  dimensions: number | null;
}

export interface CompanionTiersSettings {
  memory: ChatTierSettings;
  recognition: ChatTierSettings;
  embedding: EmbeddingTierSettings;
}

export interface ResolvedChatEndpoint {
  source: 'inherit' | 'custom';
  model: string;
  thinking: boolean;
  /** Present for `custom` endpoints (and optional OpenAI-compatible `inherit` fallback in standalone tests). */
  baseUrl?: string;
  apiKey?: string;
  providerKind?: string;
  providerName?: string;
}

export interface ResolvedEmbeddingEndpoint {
  baseUrl: string;
  model: string;
  apiKey: string;
  dimensions: number | null;
}

export interface PrimaryChatProviderSnapshot {
  /** Whether the active primary provider is ready (signed in / has key + model selected). Defaults to true when model is non-empty. */
  available?: boolean;
  model: string;
  providerName?: string;
  kind?: string;
  /** Optional direct OpenAI-compatible baseUrl/apiKey for standalone (non-Cortico) fallback. */
  baseUrl?: string;
  apiKey?: string;
}

export interface ChatTierDraftOverride {
  mode?: 'inherit' | 'custom';
  baseUrl?: string;
  model?: string;
  thinking?: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface EmbeddingTierDraftOverride {
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  dimensions?: number | null;
  apiKey?: string;
  clearApiKey?: boolean;
}

const SECRET_ENV_KEYS: Record<TierName, string> = {
  memory: 'COMPANION_MEMORY_API_KEY',
  recognition: 'COMPANION_RECOGNITION_API_KEY',
  embedding: 'COMPANION_EMBEDDING_API_KEY',
};

export function defaultTierSettings(): CompanionTiersSettings {
  return {
    memory: { mode: 'inherit', baseUrl: '', model: '', thinking: false },
    recognition: { mode: 'inherit', baseUrl: '', model: '', thinking: false },
    embedding: { enabled: false, baseUrl: '', model: '', dimensions: null },
  };
}

function sanitizeBaseUrl(url: unknown): string {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.includes('?') || trimmed.includes('#')) return '';
  try {
    const u = new URL(trimmed);
    const proto = u.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return '';
    if (u.username || u.password) return '';
    if (u.search || u.hash) return '';
    return trimmed;
  } catch {
    return '';
  }
}

function redactUrlForError(raw: string): string {
  const trimmed = raw.trim();
  try {
    const u = new URL(trimmed);
    if (u.username || u.password) {
      u.username = 'REDACTED';
      u.password = '';
    }
    return u.toString();
  } catch {
    return trimmed.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/g, '$1REDACTED@');
  }
}

function sanitizeSecret(raw: string): string {
  const cleaned = raw.trim();
  if (/[\r\n]/.test(cleaned)) {
    throw new Error('API Key 不能包含换行符');
  }
  return cleaned;
}

function sanitizeChatTier(raw: unknown, fallback: ChatTierSettings): ChatTierSettings {
  const rec = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const mode = rec.mode === 'custom' ? 'custom' : rec.mode === 'inherit' ? 'inherit' : fallback.mode;
  return {
    mode,
    baseUrl: rec.baseUrl !== undefined ? sanitizeBaseUrl(rec.baseUrl) : fallback.baseUrl,
    model: typeof rec.model === 'string' ? rec.model.trim() : fallback.model,
    thinking: typeof rec.thinking === 'boolean' ? rec.thinking : fallback.thinking,
  };
}

function sanitizeEmbeddingTier(raw: unknown, fallback: EmbeddingTierSettings): EmbeddingTierSettings {
  const rec = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  let dim = fallback.dimensions;
  if (rec.dimensions !== undefined) {
    const rawDim = rec.dimensions;
    dim = typeof rawDim === 'number' && Number.isInteger(rawDim) && rawDim > 0 && rawDim <= 16384
      ? rawDim
      : null;
  }
  return {
    enabled: typeof rec.enabled === 'boolean' ? rec.enabled : fallback.enabled,
    baseUrl: rec.baseUrl !== undefined ? sanitizeBaseUrl(rec.baseUrl) : fallback.baseUrl,
    model: typeof rec.model === 'string' ? rec.model.trim() : fallback.model,
    dimensions: dim,
  };
}

export interface TierPublicView {
  primary: {
    available: boolean;
    model: string;
    kind: string;
    providerName: string;
  };
  memory: ChatTierSettings & { hasApiKey: boolean };
  recognition: ChatTierSettings & { hasApiKey: boolean };
  embedding: EmbeddingTierSettings & { hasApiKey: boolean };
}

/**
 * Manages auxiliary tier settings (`companion-tiers.json`) and API keys (`.env.companion`)
 * inside a deployment directory with in-memory secret caching and hot-reload listeners.
 */
export class TierSettingsStore {
  private readonly configFile: string;
  private readonly envStore: CompanionEnvStore;
  private settings: CompanionTiersSettings;
  private readonly writer = new FileWriteQueue();
  private readonly listeners = new Set<(next: CompanionTiersSettings) => void>();

  constructor(
    dir: string,
    private readonly readPrimary?: () => PrimaryChatProviderSnapshot | null,
    envStore?: CompanionEnvStore,
  ) {
    this.configFile = join(dir, 'companion-tiers.json');
    this.envStore = envStore ?? new CompanionEnvStore(dir);
    this.settings = this.load();
  }

  private load(): CompanionTiersSettings {
    const def = defaultTierSettings();
    const res = readFileSafe(this.configFile);
    if (!res.exists) return def;
    if (res.readError || res.content === null) {
      console.warn(`[companion-runtime] failed to read ${this.configFile}:`, res.readError);
      return def;
    }
    try {
      const parsed = JSON.parse(res.content) as Record<string, unknown>;
      return {
        memory: sanitizeChatTier(parsed.memory, def.memory),
        recognition: sanitizeChatTier(parsed.recognition, def.recognition),
        embedding: sanitizeEmbeddingTier(parsed.embedding, def.embedding),
      };
    } catch (err) {
      console.warn(`[companion-runtime] invalid JSON in ${this.configFile}, using defaults:`, err);
      return def;
    }
  }

  /** Reads the saved secret from `.env.companion`, falling back to `process.env` only when unset on disk. */
  getSecret(tier: TierName): string {
    return this.envStore.get(SECRET_ENV_KEYS[tier]);
  }

  setSecret(tier: TierName, apiKey: string): void {
    const envKey = SECRET_ENV_KEYS[tier];
    const cleaned = sanitizeSecret(apiKey);
    this.envStore.set(envKey, cleaned || null);
    this.notifyListeners();
  }

  private notifyListeners(): void {
    const snap = this.getSettings();
    for (const listener of this.listeners) {
      try { listener(snap); } catch { /* isolate listener failure */ }
    }
  }

  /** Awaits all queued asynchronous config/secret writes (non-throwing, for shutdown). */
  async flush(): Promise<void> {
    await Promise.all([this.writer.flush(), this.envStore.flush()]);
  }

  /** Returns write sequence watermarks for pairing with `flushStrictSince()`. */
  markSeq(): { cfg: number; env: number } {
    return { cfg: this.writer.markSeq(), env: this.envStore.markSeq() };
  }

  /** Awaits queued writes enqueued after `marks` and throws if either config or secret persistence failed. */
  async flushStrictSince(marks: { cfg: number; env: number }): Promise<void> {
    await Promise.all([
      this.writer.flushStrictSince(marks.cfg),
      this.envStore.flushStrictSince(marks.env),
    ]);
  }

  /** Awaits all queued writes and throws if either config or secret persistence failed. */
  async flushStrict(): Promise<void> {
    await Promise.all([this.writer.flushStrict(), this.envStore.flushStrict()]);
  }

  getSettings(): CompanionTiersSettings {
    return {
      memory: { ...this.settings.memory },
      recognition: { ...this.settings.recognition },
      embedding: { ...this.settings.embedding },
    };
  }

  getPublicView(): TierPublicView {
    const p = this.readPrimary?.();
    const available = !!p && p.available !== false && Boolean(p.model?.trim());
    return {
      primary: {
        available,
        model: p?.model?.trim() ?? '',
        kind: p?.kind ?? '',
        providerName: p?.providerName ?? '',
      },
      memory: { ...this.settings.memory, hasApiKey: this.getSecret('memory').length > 0 },
      recognition: { ...this.settings.recognition, hasApiKey: this.getSecret('recognition').length > 0 },
      embedding: { ...this.settings.embedding, hasApiKey: this.getSecret('embedding').length > 0 },
    };
  }

  update(patch: {
    memory?: ChatTierDraftOverride;
    recognition?: ChatTierDraftOverride;
    embedding?: EmbeddingTierDraftOverride;
  }): TierPublicView {
    for (const key of ['memory', 'recognition', 'embedding'] as const) {
      const p = patch[key];
      if (p && typeof p.baseUrl === 'string' && p.baseUrl.trim() && !sanitizeBaseUrl(p.baseUrl)) {
        throw new Error(`无效的接口地址：${redactUrlForError(p.baseUrl)}`);
      }
      if (p && typeof p.apiKey === 'string') sanitizeSecret(p.apiKey);
    }

    const next: CompanionTiersSettings = {
      memory: patch.memory ? sanitizeChatTier({ ...this.settings.memory, ...patch.memory }, this.settings.memory) : { ...this.settings.memory },
      recognition: patch.recognition ? sanitizeChatTier({ ...this.settings.recognition, ...patch.recognition }, this.settings.recognition) : { ...this.settings.recognition },
      embedding: patch.embedding ? sanitizeEmbeddingTier({ ...this.settings.embedding, ...patch.embedding }, this.settings.embedding) : { ...this.settings.embedding },
    };

    // Batch secret updates FIRST through the shared single-owner `.env.companion` store
    // so a synchronous secret read/validation failure never leaves `companion-tiers.json` partially committed
    const secretPatch: Record<string, string | null> = {};
    for (const tier of ['memory', 'recognition', 'embedding'] as const) {
      const p = patch[tier];
      if (!p) continue;
      const envKey = SECRET_ENV_KEYS[tier];
      if (p.clearApiKey) {
        secretPatch[envKey] = null;
      } else if (typeof p.apiKey === 'string' && p.apiKey.trim()) {
        secretPatch[envKey] = sanitizeSecret(p.apiKey);
      }
    }
    if (Object.keys(secretPatch).length > 0) {
      this.envStore.setMany(secretPatch);
    }

    this.settings = next;
    void this.writer.writeAtomic(this.configFile, `${JSON.stringify(next, null, 2)}\n`);

    this.notifyListeners();
    return this.getPublicView();
  }

  onChange(listener: (next: CompanionTiersSettings) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Resolves an auxiliary chat tier to a runnable endpoint (supports optional unsaved draft for connectivity probes). */
  resolveChat(tier: ChatTierName, draft?: ChatTierDraftOverride): ResolvedChatEndpoint | null {
    const baseCfg = this.settings[tier];
    const cfg = draft ? sanitizeChatTier({ ...baseCfg, ...draft }, baseCfg) : baseCfg;
    if (cfg.mode === 'custom') {
      if (draft?.baseUrl && draft.baseUrl.trim() && !sanitizeBaseUrl(draft.baseUrl)) {
        return null;
      }
      if (!cfg.baseUrl || !cfg.model) return null;
      const apiKey = draft?.clearApiKey
        ? ''
        : (typeof draft?.apiKey === 'string' && draft.apiKey.trim() ? sanitizeSecret(draft.apiKey) : this.getSecret(tier));
      return {
        source: 'custom',
        baseUrl: cfg.baseUrl,
        model: cfg.model,
        apiKey,
        thinking: cfg.thinking,
      };
    }
    const primary = this.readPrimary?.();
    if (!primary || primary.available === false || !primary.model?.trim()) return null;
    const cleanUrl = primary.baseUrl ? sanitizeBaseUrl(primary.baseUrl) : undefined;
    return {
      source: 'inherit',
      model: primary.model.trim(),
      thinking: cfg.thinking,
      ...(cleanUrl ? { baseUrl: cleanUrl } : {}),
      ...(primary.apiKey !== undefined ? { apiKey: primary.apiKey } : {}),
      ...(primary.kind ? { providerKind: primary.kind } : {}),
      ...(primary.providerName ? { providerName: primary.providerName } : {}),
    };
  }

  /** Resolves the optional remote embedding endpoint (supports optional unsaved draft for connectivity probes). */
  resolveEmbedding(draft?: EmbeddingTierDraftOverride): ResolvedEmbeddingEndpoint | null {
    const baseCfg = this.settings.embedding;
    if (draft?.baseUrl && draft.baseUrl.trim() && !sanitizeBaseUrl(draft.baseUrl)) {
      return null;
    }
    const cfg = draft ? sanitizeEmbeddingTier({ ...baseCfg, ...draft }, baseCfg) : baseCfg;
    if (!cfg.enabled || !cfg.baseUrl || !cfg.model) return null;
    const apiKey = draft?.clearApiKey
      ? ''
      : (typeof draft?.apiKey === 'string' && draft.apiKey.trim() ? sanitizeSecret(draft.apiKey) : this.getSecret('embedding'));
    return {
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      apiKey,
      dimensions: cfg.dimensions,
    };
  }
}
