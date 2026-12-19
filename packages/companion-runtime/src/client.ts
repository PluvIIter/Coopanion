/**
 * Resilient Decisions & Primary-Delegated Chat client backed by `ModelPoolStore`.
 *
 * - `chat()` / `chatJson()` delegate directly to Cortico's active primary provider
 *   (`primaryInvoker`), honoring `primaryThinking`.
 * - `decide()` calls Gemini Decisions API (`POST <baseUrl>/decisions`) with zero output tokens.
 * - Circuit breakers are keyed per `profileId` (and per `primary` for primary chat calls).
 * - High-level calls degrade gracefully to `null` when unbound, disabled, failing, or open.
 */
import { createHash } from 'node:crypto';
import { extractJson, stripThinkingBlocks, truncateToTokens } from './budget.ts';
import {
  PRIMARY_CHAT_PROFILE_ID,
  type DecisionImageResolution,
  type DecisionSlotId,
  type ModelPoolStore,
  type ModelProfileUpsertInput,
  type ModelSlotId,
  type ResolvedChatEndpoint,
  type ResolvedDecisionEndpoint,
} from './model-pool.ts';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatCompletionOptions {
  /** Logical caller label for usage accounting (e.g. `'expression.analysis'`). */
  slot?: string;
  messages: readonly ChatMessage[];
  /** Hard output token budget (mandatory). */
  maxCompletionTokens: number;
  /** Hard per-request timeout in ms (mandatory). */
  timeoutMs: number;
  /** Optional input token budget applied to each non-system message. */
  maxMessageInputTokens?: number;
  /** Request JSON output when supported. */
  jsonMode?: boolean;
  /** Per-call thinking override; defaults to `store.getPrimaryThinking()`. */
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
  slot: string;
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

export interface AuxiliaryUsageEntry {
  slot: ModelSlotId | 'probe' | string;
  profileId: string;
  capability: 'primary' | 'decision';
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
  const clean = baseUrl.replace(/\/+$/, '');
  return clean.endsWith('/decisions') ? clean : `${clean}/decisions`;
}

function isGoogleGeminiHost(baseUrl: string): boolean {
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
    if (!isGoogleGeminiHost(baseUrl)) {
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
        const key = resolved.capability === 'primary'
          ? `chat|${resolved.endpoint.source}|${resolved.endpoint.providerName ?? ''}|${resolved.endpoint.baseUrl ?? ''}|${resolved.endpoint.model}|${hashApiKey(resolved.endpoint.apiKey)}`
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

  /** Returns true when a Decision slot resolves to an enabled, configured, non-circuit-broken profile. */
  hasSlot(slot: DecisionSlotId): boolean {
    const ep = this.deps.store.resolveDecision(slot);
    if (!ep) return false;
    this.syncEndpointKey(ep.profileId, `decision|${ep.baseUrl}|${ep.model}|${ep.imageResolution}|${hashApiKey(ep.apiKey)}`);
    return !this.isCircuitOpen(ep.profileId);
  }

  /** Delegates a lightweight chat completion directly to Cortico's active primary model. */
  async chat(opts: ChatCompletionOptions): Promise<ChatCompletionResult | null> {
    const ep = this.deps.store.resolvePrimaryChat();
    if (!ep || !this.deps.primaryInvoker) return null;
    this.syncEndpointKey(
      ep.profileId,
      `chat|${ep.source}|${ep.providerName ?? ''}|${ep.baseUrl ?? ''}|${ep.model}|${hashApiKey(ep.apiKey)}`,
    );
    if (!this.tryAcquire(ep.profileId)) return null;
    return this.chatPrimaryWithEndpoint(ep, opts);
  }

  /** Delegates a chat completion to the primary model and parses a JSON payload (`null` on error). */
  async chatJson<T = Record<string, unknown>>(opts: ChatCompletionOptions): Promise<T | null> {
    try {
      const res = await this.chat({ ...opts, jsonMode: opts.jsonMode ?? true });
      if (!res) return null;
      return extractJson<T>(res.text);
    } catch {
      return null;
    }
  }

  private async chatPrimaryWithEndpoint(
    ep: ResolvedChatEndpoint,
    opts: ChatCompletionOptions,
    controls: { updateBreaker?: boolean; diagnostic?: boolean } = {},
  ): Promise<ChatCompletionResult | null> {
    if (!this.deps.primaryInvoker) return null;
    const updateBreaker = controls.updateBreaker !== false;
    const epoch = this.currentEpoch(ep.profileId);
    const safeTimeoutMs = sanitizeTimeoutMs(opts.timeoutMs);
    const maxMsgTokens = opts.maxMessageInputTokens ?? 4000;
    const messages: ChatMessage[] = opts.messages.map((m) => ({
      role: m.role,
      content: m.role === 'system' ? m.content : truncateToTokens(m.content, maxMsgTokens),
    }));
    const useThinking = opts.thinking ?? ep.thinking;
    const signal = this.combineSignals(safeTimeoutMs, opts.signal);
    try {
      const res = await this.deps.primaryInvoker({
        slot: opts.slot ?? 'primary',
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
        const errBody = await res.text().catch(() => '');
        throw new Error(`Decisions HTTP ${res.status}: ${errBody.slice(0, 200)}`);
      }
      const data = await res.json() as {
        model?: string;
        answers?: unknown;
        usage?: { input_tokens?: number; inputTokens?: number; prompt_tokens?: number };
        error?: { message?: string } | string;
      };
      if (data.error && !data.answers) {
        const msg = typeof data.error === 'string' ? data.error : data.error.message ?? JSON.stringify(data.error);
        throw new Error(`Decisions error: ${msg.slice(0, 200)}`);
      }
      const answers = parseDecisionAnswers(data.answers, opts.questions);
      if (Object.keys(answers).length === 0) {
        throw new Error('Decisions API returned empty answers');
      }
      if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.recordSuccess(ep.profileId);
      const inputTokens = finiteNumber(data.usage?.input_tokens)
        ?? finiteNumber(data.usage?.inputTokens)
        ?? finiteNumber(data.usage?.prompt_tokens)
        ?? 0;
      const model = data.model ?? ep.model;
      this.emitUsage({
        slot: controls.slotLabel ?? opts.slot,
        profileId: ep.profileId,
        capability: 'decision',
        model,
        promptTokens: inputTokens,
        completionTokens: 0,
        ...(controls.diagnostic ? { diagnostic: true } : {}),
      });
      return {
        model,
        profileId: ep.profileId,
        answers,
        inputTokens,
      };
    } catch (err) {
      if (opts.signal?.aborted) {
        if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) this.releaseProbeOnAbort(ep.profileId);
      } else if (updateBreaker && this.currentEpoch(ep.profileId) === epoch) {
        this.recordFailure(ep.profileId);
      }
      throw err;
    }
  }

  /** Probes connectivity for `'primary'`, a saved Decision profile ID, or an unsaved draft without touching live breakers. */
  async testProfile(target: string | ModelProfileUpsertInput): Promise<ConnectivityResult> {
    const t0 = this.now();
    const resolved = this.deps.store.resolveProfileForTest(target);
    if ('error' in resolved) {
      return { ok: false, latencyMs: 0, error: resolved.error };
    }
    try {
      if (resolved.capability === 'primary') {
        const res = await this.chatPrimaryWithEndpoint(
          resolved.endpoint,
          {
            slot: 'probe',
            messages: [{ role: 'user', content: 'Reply with OK' }],
            maxCompletionTokens: 16,
            timeoutMs: 12_000,
          },
          { updateBreaker: false, diagnostic: true },
        );
        const latencyMs = Math.max(0, this.now() - t0);
        return res
          ? { ok: true, latencyMs, model: res.model }
          : { ok: false, latencyMs, error: '未收到有效响应（主模型未就绪）' };
      }

      const res = await this.decideWithEndpoint(
        resolved.endpoint,
        {
          slot: 'proactive.watch',
          input: [{ type: 'text', text: 'Ping test. The user is sitting calmly at an empty desktop.' }],
          questions: {
            ping: {
              type: 'noul',
              instructions: 'Is this a connectivity ping test?',
            },
          },
          timeoutMs: 12_000,
        },
        { updateBreaker: false, diagnostic: true, slotLabel: 'probe' },
      );
      return {
        ok: true,
        latencyMs: Math.max(0, this.now() - t0),
        model: res.model,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.max(0, this.now() - t0),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
