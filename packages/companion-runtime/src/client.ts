/**
 * Resilient auxiliary LLM, Embedding & Decisions client backed by `ModelPoolStore`.
 *
 * Architecture:
 * - Resolves endpoints by explicit capability slot (`ChatSlotId`, `EmbeddingSlotId`, `DecisionSlotId`).
 * - Circuit breakers are keyed by `profileId` (so two plugins sharing a profile share health state,
 *   while independent profiles never block each other).
 * - `inherit` chat calls delegate to Cortico's active provider (`primaryInvoker`), supporting all
 *   providers and native thinking controls.
 * - `custom` chat calls use OpenAI-compatible `/chat/completions` (no `temperature`).
 * - `embedding` calls use OpenAI-compatible `/embeddings`.
 * - `decision` calls use Gemini Decisions API (`POST <baseUrl>/decisions`) with zero output tokens.
 * - All high-level calls (`chatJson`, `embed`, `decide`) degrade gracefully to `null` when unbound,
 *   disabled, failing, or circuit-broken.
 */
import { createHash } from 'node:crypto';
import { extractJson, stripThinkingBlocks, truncateToTokens } from './budget.ts';
import { PRIMARY_CHAT_PROFILE_ID } from './model-pool.ts';
import type {
  ChatSlotId,
  DecisionImageResolution,
  DecisionSlotId,
  EmbeddingSlotId,
  ModelCapability,
  ModelPoolStore,
  ModelProfileUpsertInput,
  ModelSlotId,
  ResolvedChatEndpoint,
  ResolvedDecisionEndpoint,
  ResolvedEmbeddingEndpoint,
} from './model-pool.ts';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatCompletionOptions {
  slot: ChatSlotId;
  messages: readonly ChatMessage[];
  /** Hard output token budget (mandatory). */
  maxCompletionTokens: number;
  /** Hard per-request timeout in ms (mandatory). */
  timeoutMs: number;
  /** Optional input token budget applied to each non-system message. */
  maxMessageInputTokens?: number;
  /** Request JSON output when supported (`response_format: { type: 'json_object' }`). */
  jsonMode?: boolean;
  /** Per-call thinking override; defaults to the resolved profile's `thinking` setting. */
  thinking?: boolean;
  signal?: AbortSignal;
}

export interface ChatCompletionResult {
  text: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
}

export interface PrimaryChatRequest {
  slot: ChatSlotId;
  messages: readonly ChatMessage[];
  maxCompletionTokens: number;
  timeoutMs: number;
  thinking: boolean;
  jsonMode?: boolean;
  diagnostic?: boolean;
  signal?: AbortSignal;
}

/** Native multi-provider bridge (backed by Cortico's `ProviderRegistry` in production). */
export type PrimaryLlmInvoker = (req: PrimaryChatRequest) => Promise<ChatCompletionResult>;

export interface EmbeddingOptions {
  slot?: EmbeddingSlotId;
  texts: readonly string[];
  timeoutMs: number;
  maxTextTokens?: number;
  signal?: AbortSignal;
}

export type DecisionInputBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType?: string; dataBase64: string; resolution?: DecisionImageResolution };

export type DecisionQuestionSpec =
  | { type: 'noul'; instructions: string }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: string[] };

export type DecisionAnswer =
  | { type: 'noul'; probability: number; confidence: number }
  | { type: 'choice'; choice: string; probabilities: Record<string, number>; confidence: number }
  | { type: 'score'; score: number; probabilities: Record<string, number>; confidence: number };

export interface DecisionOptions {
  slot: DecisionSlotId;
  input: readonly DecisionInputBlock[];
  questions: Record<string, DecisionQuestionSpec>;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface DecisionResult {
  model: string;
  profileId: string;
  answers: Record<string, DecisionAnswer>;
  inputTokens: number;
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

export interface AuxiliaryUsageEntry {
  slot: ModelSlotId | 'probe';
  profileId: string;
  capability: ModelCapability;
  model: string;
  promptTokens: number;
  completionTokens: number;
  diagnostic?: boolean;
}

export interface AuxiliaryClientDeps {
  store: ModelPoolStore;
  primaryInvoker?: PrimaryLlmInvoker;
  fetchImpl?: typeof fetch;
  now?: () => number;
  failureThreshold?: number;
  cooldownMs?: number;
  onUsage?: (entry: AuxiliaryUsageEntry) => void;
}

export type AuxiliaryModelClientOptions = AuxiliaryClientDeps;

function hashApiKey(apiKey: string | undefined): string {
  if (!apiKey) return '';
  return createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
}

function sanitizeTimeoutMs(timeoutMs: number, fallback = 15_000): number {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : fallback;
}

function resolveDecisionsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  return clean.endsWith('/decisions') ? clean : `${clean}/decisions`;
}

function isOfficialGoogleHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'generativelanguage.googleapis.com';
  } catch {
    return false;
  }
}

function decisionHeaders(baseUrl: string, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers['x-goog-api-key'] = apiKey;
    if (!isOfficialGoogleHost(baseUrl)) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
  }
  return headers;
}

function finiteNumber(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function parseProbMap(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = finiteNumber(v);
    if (n !== null) out[k] = Math.max(0, Math.min(1, n));
  }
  return out;
}

function parseDecisionAnswers(
  rawAnswers: unknown,
  specs: Record<string, DecisionQuestionSpec>,
): Record<string, DecisionAnswer> {
  const out: Record<string, DecisionAnswer> = {};
  if (!rawAnswers || typeof rawAnswers !== 'object') return out;
  const rec = rawAnswers as Record<string, Record<string, unknown>>;
  for (const [key, spec] of Object.entries(specs)) {
    const ans = rec[key];
    if (!ans || typeof ans !== 'object') continue;
    const confidence = Math.max(0, Math.min(1, finiteNumber(ans.confidence) ?? 0));
    if (spec.type === 'noul') {
      const prob = finiteNumber(ans.noul) ?? finiteNumber(ans.noid) ?? finiteNumber(ans.probability) ?? finiteNumber(ans.value);
      if (prob === null) continue;
      out[key] = { type: 'noul', probability: Math.max(0, Math.min(1, prob)), confidence };
    } else if (spec.type === 'choice') {
      const choice = typeof ans.choice === 'string'
        ? ans.choice
        : typeof ans.value === 'string'
          ? ans.value
          : '';
      if (!choice) continue;
      out[key] = {
        type: 'choice',
        choice,
        probabilities: parseProbMap(ans.probabilities),
        confidence,
      };
    } else {
      const score = finiteNumber(ans.score) ?? finiteNumber(ans.value);
      if (score === null) continue;
      const maxScore = Math.max(1, spec.criteria.length);
      out[key] = {
        type: 'score',
        score: Math.max(1, Math.min(maxScore, score)),
        probabilities: parseProbMap(ans.probabilities),
        confidence,
      };
    }
  }
  return out;
}

export class AuxiliaryModelClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly breakers = new Map<string, BreakerState>();
  private readonly lastEndpointKey = new Map<string, string>();
  private breakerEpoch = 0;
  private readonly profileEpoch = new Map<string, number>();

  constructor(private readonly deps: AuxiliaryClientDeps) {
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    this.now = deps.now ?? Date.now;
    this.failureThreshold = deps.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    deps.store.onChange((next) => {
      const byId = new Map(next.profiles.map((p) => [p.id, p]));
      const tracked = new Set([...this.breakers.keys(), ...this.lastEndpointKey.keys()]);
      for (const id of tracked) {
        if (id !== PRIMARY_CHAT_PROFILE_ID) {
          const profile = byId.get(id);
          if (!profile || !profile.enabled) {
            this.breakers.delete(id);
            this.lastEndpointKey.delete(id);
            this.profileEpoch.set(id, (this.profileEpoch.get(id) ?? 0) + 1);
            continue;
          }
        }
        const resolved = this.deps.store.resolveProfileForTest(id);
        if ('error' in resolved) {
          this.breakers.delete(id);
          this.lastEndpointKey.delete(id);
          this.profileEpoch.set(id, (this.profileEpoch.get(id) ?? 0) + 1);
          continue;
        }
        const key = resolved.capability === 'chat'
          ? `chat|${resolved.endpoint.source}|${resolved.endpoint.providerName ?? ''}|${resolved.endpoint.baseUrl ?? ''}|${resolved.endpoint.model}|${hashApiKey(resolved.endpoint.apiKey)}`
          : resolved.capability === 'embedding'
            ? `embed|${resolved.endpoint.baseUrl}|${resolved.endpoint.model}|${resolved.endpoint.dimensions ?? ''}|${hashApiKey(resolved.endpoint.apiKey)}`
            : `decision|${resolved.endpoint.baseUrl}|${resolved.endpoint.model}|${resolved.endpoint.imageResolution}|${hashApiKey(resolved.endpoint.apiKey)}`;
        this.syncEndpointKey(id, key);
      }
    });
  }

  private currentEpoch(profileId: string): number {
    return this.breakerEpoch + (this.profileEpoch.get(profileId) ?? 0);
  }

  private emitUsage(entry: AuxiliaryUsageEntry): void {
    if (!this.deps.onUsage) return;
    try { this.deps.onUsage(entry); } catch { /* isolate usage hook failure */ }
  }

  /** Returns true when a profile's circuit breaker is tripped open or probing. */
  isCircuitOpen(profileId: string): boolean {
    const b = this.breakers.get(profileId);
    if (!b) return false;
    if (b.openUntil > this.now()) return true;
    return b.probing;
  }

  /** Resets circuit breaker state for a single profile or all profiles. */
  resetBreaker(profileId?: string): void {
    if (profileId) {
      this.breakers.delete(profileId);
      this.profileEpoch.set(profileId, (this.profileEpoch.get(profileId) ?? 0) + 1);
    } else {
      this.breakers.clear();
      this.breakerEpoch += 1;
    }
  }

  private syncEndpointKey(profileId: string, key: string): void {
    const prev = this.lastEndpointKey.get(profileId);
    if (prev !== undefined && prev !== key) {
      this.breakers.delete(profileId);
      this.profileEpoch.set(profileId, (this.profileEpoch.get(profileId) ?? 0) + 1);
    }
    this.lastEndpointKey.set(profileId, key);
  }

  private tryAcquire(profileId: string): boolean {
    const b = this.breakers.get(profileId);
    if (!b) return true;
    if (b.openUntil > this.now()) return false;
    if (b.probing) return false;
    if (b.consecutiveFailures >= this.failureThreshold) b.probing = true;
    return true;
  }

  private recordSuccess(profileId: string): void {
    this.breakers.delete(profileId);
  }

  private recordFailure(profileId: string): void {
    const cur = this.breakers.get(profileId) ?? { consecutiveFailures: 0, openUntil: 0, probing: false };
    cur.probing = false;
    cur.consecutiveFailures += 1;
    if (cur.consecutiveFailures >= this.failureThreshold) {
      const exponent = Math.min(4, cur.consecutiveFailures - this.failureThreshold);
      const wait = Math.min(MAX_COOLDOWN_MS, this.cooldownMs * (2 ** exponent));
      cur.openUntil = this.now() + wait;
    }
    this.breakers.set(profileId, cur);
  }

  private releaseProbeOnAbort(profileId: string): void {
    const b = this.breakers.get(profileId);
    if (b) b.probing = false;
  }

  private combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
    const safeMs = sanitizeTimeoutMs(timeoutMs);
    const timeout = AbortSignal.timeout(Math.max(50, safeMs));
    return external ? AbortSignal.any([timeout, external]) : timeout;
  }

  private headersFor(apiKey: string): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    return headers;
  }

  /** Returns true when a slot resolves to an enabled, configured, non-circuit-broken endpoint. */
  hasSlot(slot: ModelSlotId): boolean {
    if (slot === 'memory.embedding') {
      const ep = this.deps.store.resolveEmbedding(slot);
      if (!ep) return false;
      this.syncEndpointKey(ep.profileId, `embed|${ep.baseUrl}|${ep.model}|${ep.dimensions ?? ''}|${hashApiKey(ep.apiKey)}`);
      return !this.isCircuitOpen(ep.profileId);
    }
    if (slot === 'proactive.watch' || slot === 'environment.visualAttach') {
      const ep = this.deps.store.resolveDecision(slot);
      if (!ep) return false;
      this.syncEndpointKey(ep.profileId, `decision|${ep.baseUrl}|${ep.model}|${ep.imageResolution}|${hashApiKey(ep.apiKey)}`);
      return !this.isCircuitOpen(ep.profileId);
    }
    const ep = this.deps.store.resolveChat(slot);
    if (!ep) return false;
    this.syncEndpointKey(
      ep.profileId,
      `chat|${ep.source}|${ep.providerName ?? ''}|${ep.baseUrl ?? ''}|${ep.model}|${hashApiKey(ep.apiKey)}`,
    );
    return !this.isCircuitOpen(ep.profileId);
  }

  /** Executes a budgeted, timeout-bounded chat completion for `slot`. Returns `null` if unavailable or breaker open. */
  async chat(opts: ChatCompletionOptions): Promise<ChatCompletionResult | null> {
    const ep = this.deps.store.resolveChat(opts.slot);
    if (!ep) return null;
    this.syncEndpointKey(
      ep.profileId,
      `chat|${ep.source}|${ep.providerName ?? ''}|${ep.baseUrl ?? ''}|${ep.model}|${hashApiKey(ep.apiKey)}`,
    );
    if (!this.tryAcquire(ep.profileId)) return null;
    return this.chatWithEndpoint(ep, opts);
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
    ep: ResolvedChatEndpoint,
    opts: ChatCompletionOptions,
    controls: { updateBreaker?: boolean; diagnostic?: boolean; slotLabel?: ModelSlotId | 'probe' } = {},
  ): Promise<ChatCompletionResult | null> {
    const updateBreaker = controls.updateBreaker !== false;
    const epoch = this.currentEpoch(ep.profileId);
    const safeTimeoutMs = sanitizeTimeoutMs(opts.timeoutMs);
    const maxMsgTokens = opts.maxMessageInputTokens ?? 4000;
    const messages: ChatMessage[] = opts.messages.map((m) => ({
      role: m.role,
      content: m.role === 'system' ? m.content : truncateToTokens(m.content, maxMsgTokens),
    }));
    const useThinking = opts.thinking ?? ep.thinking;

    if (ep.source === 'inherit' && this.deps.primaryInvoker) {
      const signal = this.combineSignals(safeTimeoutMs, opts.signal);
      try {
        const res = await this.deps.primaryInvoker({
          slot: opts.slot,
          messages,
          maxCompletionTokens: Math.max(16, opts.maxCompletionTokens),
          timeoutMs: safeTimeoutMs,
          thinking: useThinking,
          jsonMode: opts.jsonMode,
          diagnostic: controls.diagnostic,
          signal,
        });
        if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.recordSuccess(ep.profileId);
        return {
          ...res,
          text: stripThinkingBlocks(res.text),
        };
      } catch (err) {
        if (opts.signal?.aborted) {
          if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.releaseProbeOnAbort(ep.profileId);
          return null;
        }
        if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.recordFailure(ep.profileId);
        throw err;
      }
    }

    if (!ep.baseUrl) {
      if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.releaseProbeOnAbort(ep.profileId);
      return null;
    }

    const body: Record<string, unknown> = {
      model: ep.model,
      messages,
      stream: false,
      max_completion_tokens: Math.max(16, opts.maxCompletionTokens),
    };
    if (opts.jsonMode) body.response_format = { type: 'json_object' };
    if (useThinking) body.reasoning_effort = 'medium';

    try {
      const res = await this.fetchImpl(`${ep.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.headersFor(ep.apiKey ?? ''),
        body: JSON.stringify(body),
        signal: this.combineSignals(safeTimeoutMs, opts.signal),
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 200)}`);
      }
      const data = await res.json() as {
        model?: string;
        error?: { message?: string } | string;
        choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> | null } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      if (data.error && (!Array.isArray(data.choices) || data.choices.length === 0)) {
        const msg = typeof data.error === 'string' ? data.error : data.error.message ?? JSON.stringify(data.error);
        throw new Error(`Provider error: ${msg.slice(0, 200)}`);
      }
      const contentRaw = data.choices?.[0]?.message?.content;
      const rawText = typeof contentRaw === 'string'
        ? contentRaw
        : Array.isArray(contentRaw)
          ? contentRaw.map((p) => (p && typeof p === 'object' && typeof p.text === 'string' ? p.text : '')).join('')
          : '';
      if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.recordSuccess(ep.profileId);
      const resolvedModel = data.model ?? ep.model;
      const promptTokens = data.usage?.prompt_tokens ?? 0;
      const completionTokens = data.usage?.completion_tokens ?? 0;
      this.emitUsage({
        slot: controls.slotLabel ?? opts.slot,
        profileId: ep.profileId,
        capability: 'chat',
        model: resolvedModel,
        promptTokens,
        completionTokens,
        ...(controls.diagnostic ? { diagnostic: true } : {}),
      });
      return {
        text: stripThinkingBlocks(rawText),
        model: resolvedModel,
        promptTokens,
        completionTokens,
      };
    } catch (err) {
      if (opts.signal?.aborted) {
        if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.releaseProbeOnAbort(ep.profileId);
        return null;
      }
      if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.recordFailure(ep.profileId);
      throw err;
    }
  }

  /** Computes L2-normalized embeddings for `slot` (defaults to `memory.embedding`). */
  async embed(opts: EmbeddingOptions): Promise<Float32Array[] | null> {
    if (opts.texts.length === 0) return [];
    const slot: EmbeddingSlotId = opts.slot ?? 'memory.embedding';
    const ep = this.deps.store.resolveEmbedding(slot);
    if (!ep) return null;
    this.syncEndpointKey(ep.profileId, `embed|${ep.baseUrl}|${ep.model}|${ep.dimensions ?? ''}|${hashApiKey(ep.apiKey)}`);
    if (!this.tryAcquire(ep.profileId)) return null;
    try {
      return await this.embedWithEndpoint(ep, opts, { slotLabel: slot });
    } catch {
      return null;
    }
  }

  private async embedWithEndpoint(
    ep: ResolvedEmbeddingEndpoint,
    opts: EmbeddingOptions,
    controls: { updateBreaker?: boolean; diagnostic?: boolean; slotLabel?: ModelSlotId | 'probe' } = {},
  ): Promise<Float32Array[] | null> {
    const updateBreaker = controls.updateBreaker !== false;
    const epoch = this.currentEpoch(ep.profileId);
    const safeTimeoutMs = sanitizeTimeoutMs(opts.timeoutMs);
    const maxTokens = opts.maxTextTokens ?? 1024;
    const input = opts.texts.map((t) => truncateToTokens(t, maxTokens) || ' ');
    const body: Record<string, unknown> = { model: ep.model, input };
    if (ep.dimensions) body.dimensions = ep.dimensions;

    try {
      const res = await this.fetchImpl(`${ep.baseUrl}/embeddings`, {
        method: 'POST',
        headers: this.headersFor(ep.apiKey),
        body: JSON.stringify(body),
        signal: this.combineSignals(safeTimeoutMs, opts.signal),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Embedding HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      const data = await res.json() as {
        data?: Array<{ index?: number; embedding?: number[] }>;
        usage?: { prompt_tokens?: number; total_tokens?: number };
      };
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
      if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.recordSuccess(ep.profileId);
      const promptTokens = data.usage?.prompt_tokens ?? data.usage?.total_tokens ?? 0;
      this.emitUsage({
        slot: controls.slotLabel ?? 'memory.embedding',
        profileId: ep.profileId,
        capability: 'embedding',
        model: ep.model,
        promptTokens,
        completionTokens: 0,
        ...(controls.diagnostic ? { diagnostic: true } : {}),
      });
      return vectors;
    } catch (err) {
      if (opts.signal?.aborted) {
        if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.releaseProbeOnAbort(ep.profileId);
        return null;
      }
      if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.recordFailure(ep.profileId);
      throw err;
    }
  }

  /** Evaluates closed-set multimodal questions via Gemini Decisions API (zero output tokens). */
  async decide(opts: DecisionOptions): Promise<DecisionResult | null> {
    if (opts.input.length === 0 || Object.keys(opts.questions).length === 0) return null;
    const ep = this.deps.store.resolveDecision(opts.slot);
    if (!ep) return null;
    this.syncEndpointKey(ep.profileId, `decision|${ep.baseUrl}|${ep.model}|${ep.imageResolution}|${hashApiKey(ep.apiKey)}`);
    if (!this.tryAcquire(ep.profileId)) return null;
    try {
      return await this.decideWithEndpoint(ep, opts, { slotLabel: opts.slot });
    } catch {
      return null;
    }
  }

  private async decideWithEndpoint(
    ep: ResolvedDecisionEndpoint,
    opts: DecisionOptions,
    controls: { updateBreaker?: boolean; diagnostic?: boolean; slotLabel?: ModelSlotId | 'probe' } = {},
  ): Promise<DecisionResult> {
    const updateBreaker = controls.updateBreaker !== false;
    const epoch = this.currentEpoch(ep.profileId);
    const safeTimeoutMs = sanitizeTimeoutMs(opts.timeoutMs, 8_000);
    const input = opts.input.map((blk) => (
      blk.type === 'text'
        ? { type: 'text', text: blk.text }
        : {
          type: 'image',
          mime_type: blk.mimeType || 'image/jpeg',
          data: blk.dataBase64.replace(/^data:[^;]+;base64,/, ''),
          resolution: blk.resolution ?? ep.imageResolution,
        }
    ));
    const url = resolveDecisionsUrl(ep.baseUrl);
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: decisionHeaders(ep.baseUrl, ep.apiKey),
        body: JSON.stringify({
          model: ep.model,
          input,
          questions: opts.questions,
        }),
        signal: this.combineSignals(safeTimeoutMs, opts.signal),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Decisions HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      const data = await res.json() as {
        answers?: unknown;
        usage?: { inputTokens?: number; input_tokens?: number; prompt_tokens?: number };
        error?: { message?: string } | string;
      };
      if (data.error && !data.answers) {
        const msg = typeof data.error === 'string' ? data.error : data.error.message ?? JSON.stringify(data.error);
        throw new Error(`Decisions error: ${msg.slice(0, 200)}`);
      }
      const answers = parseDecisionAnswers(data.answers, opts.questions);
      if (Object.keys(answers).length === 0) {
        throw new Error('Decisions API returned no valid answers');
      }
      if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.recordSuccess(ep.profileId);
      const inputTokens = finiteNumber(data.usage?.inputTokens)
        ?? finiteNumber(data.usage?.input_tokens)
        ?? finiteNumber(data.usage?.prompt_tokens)
        ?? 0;
      this.emitUsage({
        slot: controls.slotLabel ?? opts.slot,
        profileId: ep.profileId,
        capability: 'decision',
        model: ep.model,
        promptTokens: inputTokens,
        completionTokens: 0,
        ...(controls.diagnostic ? { diagnostic: true } : {}),
      });
      return {
        model: ep.model,
        profileId: ep.profileId,
        answers,
        inputTokens,
      };
    } catch (err) {
      if (opts.signal?.aborted) {
        if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.releaseProbeOnAbort(ep.profileId);
        throw err;
      }
      if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.recordFailure(ep.profileId);
      throw err;
    }
  }

  /** Tests connectivity for `'primary'`, a saved profile ID, or an unsaved draft profile. */
  async testProfile(
    target: string | ModelProfileUpsertInput,
    timeoutMs = 15_000,
  ): Promise<ConnectivityResult> {
    const safeTimeoutMs = sanitizeTimeoutMs(timeoutMs);
    const isDraftProbe = typeof target !== 'string';
    const t0 = this.now();
    const resolved = this.deps.store.resolveProfileForTest(target);
    if ('error' in resolved) {
      return { ok: false, latencyMs: 0, error: resolved.error };
    }
    if (!isDraftProbe) this.resetBreaker(resolved.endpoint.profileId);
    try {
      if (resolved.capability === 'embedding') {
        const vecs = await this.embedWithEndpoint(
          resolved.endpoint,
          { texts: ['ping'], timeoutMs: safeTimeoutMs },
          { updateBreaker: !isDraftProbe, diagnostic: true, slotLabel: 'probe' },
        );
        const dims = vecs?.[0]?.length ?? 0;
        const mismatch = resolved.endpoint.dimensions !== null && dims > 0 && dims !== resolved.endpoint.dimensions;
        return {
          ok: dims > 0,
          latencyMs: this.now() - t0,
          model: resolved.endpoint.model,
          dimensions: dims,
          dimensionsMismatch: mismatch,
          ...(dims === 0 ? { error: '向量接口未返回有效向量数据' } : {}),
        };
      }
      if (resolved.capability === 'decision') {
        const res = await this.decideWithEndpoint(
          resolved.endpoint,
          {
            slot: 'proactive.watch',
            input: [{ type: 'text', text: 'System connectivity ping. Reply with probability.' }],
            questions: {
              ping: { type: 'noul', instructions: 'Is this text a connectivity ping?' },
            },
            timeoutMs: safeTimeoutMs,
          },
          { updateBreaker: !isDraftProbe, diagnostic: true, slotLabel: 'probe' },
        );
        const ok = !!res.answers.ping;
        return {
          ok,
          latencyMs: this.now() - t0,
          model: res.model,
          ...(!ok ? { error: '决策接口未返回有效答案' } : {}),
        };
      }
      const res = await this.chatWithEndpoint(
        resolved.endpoint,
        {
          slot: 'memory.synthesis',
          messages: [{ role: 'user', content: 'Reply with OK.' }],
          maxCompletionTokens: 512,
          thinking: resolved.endpoint.thinking,
          timeoutMs: safeTimeoutMs,
        },
        { updateBreaker: !isDraftProbe, diagnostic: true, slotLabel: 'probe' },
      );
      const ok = !!res && res.text.trim().length > 0;
      return {
        ok,
        latencyMs: this.now() - t0,
        model: res?.model ?? resolved.endpoint.model,
        ...(!ok ? { error: '模型返回内容为空，请检查模型名称与接口兼容性' } : {}),
      };
    } catch (err) {
      return { ok: false, latencyMs: this.now() - t0, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
