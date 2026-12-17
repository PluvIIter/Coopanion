/**
 * Neutral auxiliary model tier configuration & secret store.
 *
 * Tiers:
 * - `memory`: background fact extraction, reflection synthesis, persona merge & weekly introspection.
 *   Defaults to `inherit` (reuses the active chat endpoint) so zero extra setup is needed.
 * - `recognition`: fast lightweight classifier/reranker/directive checks. Defaults to `inherit`.
 * - `embedding`: strictly optional remote OpenAI-compatible `/embeddings` endpoint.
 *   Disabled by default -> pure BM25 keyword recall with zero local embedding model bloat.
 *
 * API keys are stored in `<deployDir>/.env.companion` (mode 0600 on POSIX) and never written
 * into JSON config files.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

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
  baseUrl: string;
  model: string;
  apiKey: string;
  thinking: boolean;
  source: 'inherit' | 'custom';
}

export interface ResolvedEmbeddingEndpoint {
  baseUrl: string;
  model: string;
  apiKey: string;
  dimensions: number | null;
}

export interface PrimaryChatProviderSnapshot {
  baseUrl: string;
  model: string;
  apiKey: string;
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

function atomicWrite(file: string, content: string, secret = false): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, content, secret ? { encoding: 'utf8', mode: 0o600 } : 'utf8');
  renameSync(tmp, file);
}

function parseDotEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function serializeDotEnv(map: Record<string, string>): string {
  return Object.entries(map)
    .filter(([, v]) => v.length > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n') + '\n';
}

function sanitizeBaseUrl(url: unknown): string {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    const proto = u.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return '';
    if (u.username || u.password) return '';
    return trimmed;
  } catch {
    return '';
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
  const mode = rec.mode === 'custom' ? 'custom' : 'inherit';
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
  private readonly secretFile: string;
  private settings: CompanionTiersSettings;
  private secretCache: Record<string, string> | null = null;
  private readonly listeners = new Set<(next: CompanionTiersSettings) => void>();

  constructor(
    dir: string,
    private readonly readPrimary?: () => PrimaryChatProviderSnapshot | null,
  ) {
    this.configFile = join(dir, 'companion-tiers.json');
    this.secretFile = join(dir, '.env.companion');
    this.settings = this.load();
  }

  private load(): CompanionTiersSettings {
    const def = defaultTierSettings();
    if (!existsSync(this.configFile)) return def;
    try {
      const parsed = JSON.parse(readFileSync(this.configFile, 'utf8')) as Record<string, unknown>;
      return {
        memory: sanitizeChatTier(parsed.memory, def.memory),
        recognition: sanitizeChatTier(parsed.recognition, def.recognition),
        embedding: sanitizeEmbeddingTier(parsed.embedding, def.embedding),
      };
    } catch {
      return def;
    }
  }

  private readSecrets(): Record<string, string> {
    if (this.secretCache) return this.secretCache;
    if (!existsSync(this.secretFile)) {
      this.secretCache = {};
      return this.secretCache;
    }
    try {
      this.secretCache = parseDotEnv(readFileSync(this.secretFile, 'utf8'));
    } catch {
      this.secretCache = {};
    }
    return this.secretCache;
  }

  /** Reads the saved secret from `.env.companion`, falling back to `process.env` only when unset on disk. */
  getSecret(tier: TierName): string {
    const envKey = SECRET_ENV_KEYS[tier];
    const fileVal = this.readSecrets()[envKey];
    if (fileVal) return fileVal;
    const fromEnv = process.env[envKey];
    return fromEnv ? fromEnv.trim() : '';
  }

  setSecret(tier: TierName, apiKey: string): void {
    const envKey = SECRET_ENV_KEYS[tier];
    const cleaned = sanitizeSecret(apiKey);
    const nextSecrets = { ...this.readSecrets() };
    if (cleaned) nextSecrets[envKey] = cleaned;
    else delete nextSecrets[envKey];
    atomicWrite(this.secretFile, serializeDotEnv(nextSecrets), true);
    this.secretCache = nextSecrets;
  }

  getSettings(): CompanionTiersSettings {
    return {
      memory: { ...this.settings.memory },
      recognition: { ...this.settings.recognition },
      embedding: { ...this.settings.embedding },
    };
  }

  getPublicView(): TierPublicView {
    return {
      memory: { ...this.settings.memory, hasApiKey: this.getSecret('memory').length > 0 },
      recognition: { ...this.settings.recognition, hasApiKey: this.getSecret('recognition').length > 0 },
      embedding: { ...this.settings.embedding, hasApiKey: this.getSecret('embedding').length > 0 },
    };
  }

  update(patch: {
    memory?: Partial<ChatTierSettings> & { apiKey?: string; clearApiKey?: boolean };
    recognition?: Partial<ChatTierSettings> & { apiKey?: string; clearApiKey?: boolean };
    embedding?: Partial<EmbeddingTierSettings> & { apiKey?: string; clearApiKey?: boolean };
  }): TierPublicView {
    // Validate any provided non-empty baseUrl explicitly so user gets clear feedback instead of silent wipe
    for (const key of ['memory', 'recognition', 'embedding'] as const) {
      const p = patch[key];
      if (p && typeof p.baseUrl === 'string' && p.baseUrl.trim() && !sanitizeBaseUrl(p.baseUrl)) {
        throw new Error(`无效的接口地址：${p.baseUrl.trim()}`);
      }
      if (p && typeof p.apiKey === 'string') sanitizeSecret(p.apiKey);
    }

    const next: CompanionTiersSettings = {
      memory: patch.memory ? sanitizeChatTier({ ...this.settings.memory, ...patch.memory }, this.settings.memory) : { ...this.settings.memory },
      recognition: patch.recognition ? sanitizeChatTier({ ...this.settings.recognition, ...patch.recognition }, this.settings.recognition) : { ...this.settings.recognition },
      embedding: patch.embedding ? sanitizeEmbeddingTier({ ...this.settings.embedding, ...patch.embedding }, this.settings.embedding) : { ...this.settings.embedding },
    };

    // Persist before mutating in-memory state so disk & memory never diverge on write failure
    atomicWrite(this.configFile, `${JSON.stringify(next, null, 2)}\n`, false);
    this.settings = next;

    for (const tier of ['memory', 'recognition', 'embedding'] as const) {
      const p = patch[tier];
      if (!p) continue;
      if (p.clearApiKey) this.setSecret(tier, '');
      else if (typeof p.apiKey === 'string' && p.apiKey.trim()) this.setSecret(tier, p.apiKey);
    }

    const snap = this.getSettings();
    for (const listener of this.listeners) {
      try { listener(snap); } catch { /* isolate listener failure */ }
    }
    return this.getPublicView();
  }

  onChange(listener: (next: CompanionTiersSettings) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Resolves an auxiliary chat tier to a runnable endpoint, or `null` if unconfigured. */
  resolveChat(tier: ChatTierName): ResolvedChatEndpoint | null {
    const cfg = this.settings[tier];
    if (cfg.mode === 'custom') {
      if (!cfg.baseUrl || !cfg.model) return null;
      return {
        baseUrl: cfg.baseUrl,
        model: cfg.model,
        apiKey: this.getSecret(tier),
        thinking: cfg.thinking,
        source: 'custom',
      };
    }
    const primary = this.readPrimary?.();
    if (!primary || !primary.baseUrl || !primary.model) return null;
    const clean = sanitizeBaseUrl(primary.baseUrl);
    if (!clean) return null;
    return {
      baseUrl: clean,
      model: primary.model,
      apiKey: primary.apiKey,
      thinking: cfg.thinking,
      source: 'inherit',
    };
  }

  /** Resolves the optional remote embedding endpoint, or `null` when disabled/incomplete. */
  resolveEmbedding(): ResolvedEmbeddingEndpoint | null {
    const cfg = this.settings.embedding;
    if (!cfg.enabled || !cfg.baseUrl || !cfg.model) return null;
    return {
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      apiKey: this.getSecret('embedding'),
      dimensions: cfg.dimensions,
    };
  }
}
