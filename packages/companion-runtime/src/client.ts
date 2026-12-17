/**
 * Resilient OpenAI-compatible auxiliary LLM & Embedding client.
 *
 * Hard invariants:
 * 1. Every chat call MUST specify `maxCompletionTokens` and `timeoutMs` (compile-time required).
 * 2. NEVER sends a `temperature` parameter (reasoning models reject it; provider defaults win).
 * 3. Per-tier circuit breaker with half-open single-probe guard protects background loops.
 * 4. `chatJson()` and `embed()` degrade gracefully to `null` when disabled, unconfigured, or failing.
 */
import { extractJson, stripThinkingBlocks, truncateToTokens } from './budget.ts';
import type { ChatTierName, ResolvedChatEndpoint, ResolvedEmbeddingEndpoint, TierName, TierSettingsStore } from './tiers.ts';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatCompletionOptions {
  tier: ChatTierName;
  messages: readonly ChatMessage[];
  /** Hard output token budget (mandatory). */
  maxCompletionTokens: number;
  /** Hard per-request timeout in ms (mandatory). */
  timeoutMs: number;
  /** Optional input token budget applied to each non-system message. */
  maxMessageInputTokens?: number;
  /** Request JSON output when supported (`response_format: { type: 'json_object' }`). */
  jsonMode?: boolean;
  signal?: AbortSignal;
}

export interface ChatCompletionResult {
  text: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
}

export interface EmbeddingOptions {
  texts: readonly string[];
  timeoutMs: number;
  maxTextTokens?: number;
  signal?: AbortSignal;
}

export interface ConnectivityResult {
  ok: boolean;
  latencyMs: number;
  model?: string;
  dimensions?: number;
  dimensionsMismatch?: boolean;
  error?: string;
}

interface BreakerState {
  consecutiveFailures: number;
  openUntil: number;
  probing: boolean;
}

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 10 * 60_000;

/** L2-normalizes a finite vector so cosine similarity is a simple dot product. Throws on NaN/Infinity. */
export function l2Normalize(vec: readonly number[]): Float32Array {
  const out = new Float32Array(vec.length);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    if (!Number.isFinite(v)) throw new Error('Embedding vector contains non-finite value');
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 1e-12) {
    for (let i = 0; i < vec.length; i++) out[i] = vec[i]! / norm;
  }
  return out;
}

/** Cosine similarity of two L2-normalized vectors. Returns 0 on mismatched lengths. */
export function dotProduct(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}

export interface AuxiliaryClientDeps {
  store: TierSettingsStore;
  fetchImpl?: typeof fetch;
  now?: () => number;
  failureThreshold?: number;
  cooldownMs?: number;
}

export class AuxiliaryModelClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly breakers = new Map<TierName, BreakerState>();
  private readonly lastEndpointKey = new Map<TierName, string>();

  constructor(private readonly deps: AuxiliaryClientDeps) {
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    this.now = deps.now ?? Date.now;
    this.failureThreshold = deps.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    deps.store.onChange(() => this.breakers.clear());
  }

  /** Returns true when a tier's circuit breaker is currently tripped open (or a half-open probe is in flight). */
  isCircuitOpen(tier: TierName): boolean {
    const b = this.breakers.get(tier);
    if (!b) return false;
    if (b.openUntil > this.now()) return true;
    return b.probing;
  }

  /** Resets a tier's circuit breaker manually. */
  resetBreaker(tier?: TierName): void {
    if (tier) this.breakers.delete(tier);
    else this.breakers.clear();
  }

  /** Automatically resets breaker when an inherited primary provider changes endpoint/model. */
  private syncEndpointKey(tier: TierName, key: string): void {
    const prev = this.lastEndpointKey.get(tier);
    if (prev !== undefined && prev !== key) this.breakers.delete(tier);
    this.lastEndpointKey.set(tier, key);
  }

  private tryAcquire(tier: TierName): boolean {
    const b = this.breakers.get(tier);
    if (!b) return true;
    if (b.openUntil > this.now()) return false;
    if (b.probing) return false;
    if (b.consecutiveFailures >= this.failureThreshold) b.probing = true;
    return true;
  }

  private recordSuccess(tier: TierName): void {
    this.breakers.delete(tier);
  }

  private recordFailure(tier: TierName): void {
    const cur = this.breakers.get(tier) ?? { consecutiveFailures: 0, openUntil: 0, probing: false };
    cur.probing = false;
    cur.consecutiveFailures += 1;
    if (cur.consecutiveFailures >= this.failureThreshold) {
      const exponent = Math.min(4, cur.consecutiveFailures - this.failureThreshold);
      const wait = Math.min(MAX_COOLDOWN_MS, this.cooldownMs * (2 ** exponent));
      cur.openUntil = this.now() + wait;
    }
    this.breakers.set(tier, cur);
  }

  private releaseProbeOnAbort(tier: TierName): void {
    const b = this.breakers.get(tier);
    if (b) b.probing = false;
  }

  private combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(Math.max(500, timeoutMs));
    return external ? AbortSignal.any([timeout, external]) : timeout;
  }

  private headersFor(apiKey: string): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    return headers;
  }

  /** Executes a budgeted, timeout-bounded OpenAI-compatible chat completion. Returns `null` if unconfigured or breaker open. */
  async chat(opts: ChatCompletionOptions): Promise<ChatCompletionResult | null> {
    const ep = this.deps.store.resolveChat(opts.tier);
    if (!ep) return null;
    this.syncEndpointKey(opts.tier, `${ep.baseUrl}|${ep.model}|${ep.apiKey.length}`);
    if (!this.tryAcquire(opts.tier)) return null;
    return this.chatWithEndpoint(opts.tier, ep, opts);
  }

  /** Executes a chat completion and parses a JSON payload (`null` on failure, breaker open, or parse error). */
  async chatJson<T = Record<string, unknown>>(opts: ChatCompletionOptions): Promise<T | null> {
    try {
      const res = await this.chat({ ...opts, jsonMode: opts.jsonMode ?? true });
      if (!res) return null;
      return extractJson<T>(res.text);
    } catch {
      return null;
    }
  }

  private async chatWithEndpoint(
    tier: ChatTierName,
    ep: ResolvedChatEndpoint,
    opts: ChatCompletionOptions,
  ): Promise<ChatCompletionResult | null> {
    const maxMsgTokens = opts.maxMessageInputTokens ?? 4000;
    const messages = opts.messages.map((m) => ({
      role: m.role,
      content: m.role === 'system' ? m.content : truncateToTokens(m.content, maxMsgTokens),
    }));

    const buildBody = (useLegacyMaxTokens: boolean): Record<string, unknown> => {
      const body: Record<string, unknown> = {
        model: ep.model,
        messages,
        stream: false,
      };
      if (useLegacyMaxTokens) body.max_tokens = Math.max(16, opts.maxCompletionTokens);
      else body.max_completion_tokens = Math.max(16, opts.maxCompletionTokens);
      if (opts.jsonMode) body.response_format = { type: 'json_object' };
      return body;
    };

    const startedAt = this.now();
    const url = `${ep.baseUrl}/chat/completions`;
    const run = async (useLegacyMaxTokens: boolean) => {
      const remaining = Math.max(500, opts.timeoutMs - (this.now() - startedAt));
      return this.fetchImpl(url, {
        method: 'POST',
        headers: this.headersFor(ep.apiKey),
        body: JSON.stringify(buildBody(useLegacyMaxTokens)),
        signal: this.combineSignals(remaining, opts.signal),
      });
    };

    try {
      let res = await run(false);
      // Only retry with legacy `max_tokens` when upstream specifically rejects `max_completion_tokens`
      if (res.status === 400) {
        const errText = await res.text().catch(() => '');
        if (/max_completion_tokens/i.test(errText)) {
          res = await run(true);
        } else {
          throw new Error(`HTTP 400: ${errText.slice(0, 200)}`);
        }
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
      const data = await res.json() as {
        model?: string;
        choices?: Array<{ message?: { content?: string | null } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const rawText = data.choices?.[0]?.message?.content ?? '';
      this.recordSuccess(tier);
      return {
        text: stripThinkingBlocks(rawText),
        model: data.model ?? ep.model,
        promptTokens: data.usage?.prompt_tokens ?? 0,
        completionTokens: data.usage?.completion_tokens ?? 0,
      };
    } catch (err) {
      if (opts.signal?.aborted) {
        this.releaseProbeOnAbort(tier);
        return null;
      }
      this.recordFailure(tier);
      throw err;
    }
  }

  /** Returns true when a remote embedding endpoint is enabled, configured, and healthy. */
  hasEmbedding(): boolean {
    return !this.isCircuitOpen('embedding') && this.deps.store.resolveEmbedding() !== null;
  }

  /**
   * Computes L2-normalized embeddings via the configured remote OpenAI-compatible `/embeddings` API.
   * Gracefully returns `null` when disabled, unconfigured, failing, or circuit-broken (callers degrade to BM25).
   */
  async embed(opts: EmbeddingOptions): Promise<Float32Array[] | null> {
    if (opts.texts.length === 0) return [];
    const ep = this.deps.store.resolveEmbedding();
    if (!ep) return null;
    this.syncEndpointKey('embedding', `${ep.baseUrl}|${ep.model}|${ep.dimensions ?? ''}`);
    if (!this.tryAcquire('embedding')) return null;
    try {
      return await this.embedWithEndpoint(ep, opts);
    } catch {
      return null;
    }
  }

  private async embedWithEndpoint(
    ep: ResolvedEmbeddingEndpoint,
    opts: EmbeddingOptions,
  ): Promise<Float32Array[] | null> {
    const maxTokens = opts.maxTextTokens ?? 1024;
    const input = opts.texts.map((t) => truncateToTokens(t, maxTokens) || ' ');
    const body: Record<string, unknown> = { model: ep.model, input };
    if (ep.dimensions) body.dimensions = ep.dimensions;

    try {
      const res = await this.fetchImpl(`${ep.baseUrl}/embeddings`, {
        method: 'POST',
        headers: this.headersFor(ep.apiKey),
        body: JSON.stringify(body),
        signal: this.combineSignals(opts.timeoutMs, opts.signal),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Embedding HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      const data = await res.json() as { data?: Array<{ index?: number; embedding?: number[] }> };
      const rows = [...(data.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      if (rows.length !== input.length) {
        throw new Error(`Embedding count mismatch: expected ${input.length}, got ${rows.length}`);
      }
      const vectors = rows.map((r) => {
        if (!Array.isArray(r.embedding) || r.embedding.length === 0) {
          throw new Error('Empty embedding vector in upstream response');
        }
        return l2Normalize(r.embedding);
      });
      this.recordSuccess('embedding');
      return vectors;
    } catch (err) {
      if (opts.signal?.aborted) {
        this.releaseProbeOnAbort('embedding');
        return null;
      }
      this.recordFailure('embedding');
      throw err;
    }
  }

  /** Tests connectivity for any tier (chat or embedding), returning latency & dimension diagnostics. */
  async testConnectivity(tier: TierName, timeoutMs = 15_000): Promise<ConnectivityResult> {
    const t0 = this.now();
    this.resetBreaker(tier);
    try {
      if (tier === 'embedding') {
        const ep = this.deps.store.resolveEmbedding();
        if (!ep) return { ok: false, latencyMs: 0, error: '向量模型未启用或未填写地址与模型名' };
        const vecs = await this.embedWithEndpoint(ep, { texts: ['ping'], timeoutMs });
        const dims = vecs?.[0]?.length ?? 0;
        const mismatch = ep.dimensions !== null && dims > 0 && dims !== ep.dimensions;
        return { ok: dims > 0, latencyMs: this.now() - t0, model: ep.model, dimensions: dims, dimensionsMismatch: mismatch };
      }
      const ep = this.deps.store.resolveChat(tier);
      if (!ep) return { ok: false, latencyMs: 0, error: '未配置可用的对话模型端点' };
      const res = await this.chatWithEndpoint(tier, ep, {
        tier,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        maxCompletionTokens: 64,
        timeoutMs,
      });
      return { ok: !!res, latencyMs: this.now() - t0, model: res?.model ?? ep.model };
    } catch (err) {
      return { ok: false, latencyMs: this.now() - t0, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
