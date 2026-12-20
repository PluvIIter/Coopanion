/**
 * Unified Single Decision Model Pool store (`companion-tiers.json` v4).
 *
 * Manages named Gemini Decisions API connection profiles (`capability: 'decision'`) and a
 * single global `activeDecisionProfileId` (zero multi-slot indirection). Expression analysis
 * always delegates to Cortico's active primary model (controlled by `primaryThinking`).
 *
 * Backed by `SerializedJsonStore` for `loadBlocked` protection against corrupted files,
 * serialized FIFO writes, atomic replacement with Windows lock retry, and targeted rollback.
 *
 * One-way disk migration from v1/v2/v3 -> v4 runs only at load time; API keys live solely
 * in `.env.companion`.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { CompanionEnvStore } from './env-store.ts';
import { SerializedJsonStore } from './json-store.ts';

export type ModelCapability = 'decision';
export type DecisionProtocol = 'gemini' | 'perplexity';
export type DecisionImageResolution = 'low' | 'medium';

export const PRIMARY_CHAT_PROFILE_ID = 'primary';
export const DEFAULT_DECISION_PROTOCOL: DecisionProtocol = 'gemini';
export const DEFAULT_DECISION_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_DECISION_MODEL = 'gemini-decision-2';
export const DEFAULT_PERPLEXITY_DECISION_BASE_URL = 'https://api.perplexity.ai/v1';
export const DEFAULT_PERPLEXITY_DECISION_MODEL = 'pplx-decider-v1.3';

function isGoogleGeminiHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'generativelanguage.googleapis.com';
  } catch {
    return false;
  }
}

const HOSTED_PERPLEXITY_HOSTS = new Set([
  'api.perplexity.ai',
  'openrouter.ai',
  'integrate.api.nvidia.com',
]);

function isHostedPerplexityHost(baseUrl: string): boolean {
  try {
    return HOSTED_PERPLEXITY_HOSTS.has(new URL(baseUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function defaultBaseUrlFor(protocol: DecisionProtocol): string {
  return protocol === 'perplexity' ? DEFAULT_PERPLEXITY_DECISION_BASE_URL : DEFAULT_DECISION_BASE_URL;
}

function defaultModelFor(protocol: DecisionProtocol): string {
  return protocol === 'perplexity' ? DEFAULT_PERPLEXITY_DECISION_MODEL : DEFAULT_DECISION_MODEL;
}

function sanitizeProtocol(raw: unknown, fallback: DecisionProtocol = DEFAULT_DECISION_PROTOCOL): DecisionProtocol {
  return raw === 'perplexity' ? 'perplexity' : raw === 'gemini' ? 'gemini' : fallback;
}

export interface ModelProfile {
  id: string;
  name: string;
  capability: 'decision';
  protocol: DecisionProtocol;
  enabled: boolean;
  baseUrl: string;
  model: string;
  imageResolution: DecisionImageResolution;
  reusePrimaryGeminiKey: boolean;
}

export interface ModelProfileUpsertInput {
  id?: string;
  name?: string;
  capability?: ModelCapability;
  protocol?: DecisionProtocol;
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  imageResolution?: DecisionImageResolution;
  reusePrimaryGeminiKey?: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
  /** When true, activates this profile as the single global decision model (requires `enabled: true`). */
  activate?: boolean;
}

export interface ModelPoolSettings {
  version: 4;
  primaryThinking: boolean;
  activeDecisionProfileId: string | null;
  profiles: ModelProfile[];
}

export interface PrimaryChatProviderSnapshot {
  available?: boolean;
  model: string;
  providerName?: string;
  kind?: string;
  baseUrl?: string;
  apiKey?: string;
}

export interface PrimaryGeminiCredsSnapshot {
  baseUrl: string;
  apiKey: string;
}

export interface ResolvedChatEndpoint {
  profileId: string;
  source: 'inherit';
  model: string;
  thinking: boolean;
  baseUrl?: string;
  apiKey?: string;
  providerKind?: string;
  providerName?: string;
}

export interface ResolvedDecisionEndpoint {
  profileId: string;
  name: string;
  protocol: DecisionProtocol;
  baseUrl: string;
  model: string;
  apiKey: string;
  imageResolution: DecisionImageResolution;
}

export interface ModelProfilePublicView extends ModelProfile {
  hasApiKey: boolean;
  active: boolean;
}

export interface ModelPoolPublicView {
  primary: {
    available: boolean;
    model: string;
    kind: string;
    providerName: string;
    hasGeminiKey: boolean;
  };
  primaryThinking: boolean;
  activeDecisionProfileId: string | null;
  activeDecisionReady: boolean;
  profiles: ModelProfilePublicView[];
  loadBlocked: boolean;
}

export function profileSecretEnvKey(profileId: string): string {
  const token = profileId.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!token) throw new Error('无效的模型档案 ID');
  return `COMPANION_PROFILE_KEY_${token}`;
}

export function defaultModelPoolSettings(): ModelPoolSettings {
  return {
    version: 4,
    primaryThinking: false,
    activeDecisionProfileId: null,
    profiles: [],
  };
}

export function sanitizeBaseUrl(url: unknown): string {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.includes('?') || trimmed.includes('#')) return '';
  try {
    const u = new URL(trimmed);
    const proto = u.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return '';
    if (u.username || u.password) return '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function redactUrlForError(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '(empty)';
  try {
    const u = new URL(s);
    if (u.username || u.password) {
      u.username = '***';
      u.password = '***';
    }
    return u.toString();
  } catch {
    return s.replace(/\/\/[^/@\s]+@/, '//***@').slice(0, 120);
  }
}

function sanitizeSecret(raw: string): string {
  const s = raw.trim();
  if (/[\r\n]/.test(s)) throw new Error('密钥不能包含换行符');
  return s;
}

function sanitizeProfileId(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!s) return `p-${randomUUID().slice(0, 8)}`;
  const cleaned = s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned === PRIMARY_CHAT_PROFILE_ID) {
    throw new Error('无效或保留的模型档案 ID');
  }
  return cleaned;
}

function sanitizeImageResolution(raw: unknown, fallback: DecisionImageResolution = 'medium'): DecisionImageResolution {
  return raw === 'medium' ? 'medium' : raw === 'low' ? 'low' : fallback;
}

function sanitizeProfile(raw: unknown): ModelProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (rec.capability !== 'decision') return null;
  let id: string;
  try {
    id = sanitizeProfileId(rec.id);
  } catch {
    return null;
  }
  const protocol = sanitizeProtocol(rec.protocol);
  const baseUrl = sanitizeBaseUrl(rec.baseUrl) || defaultBaseUrlFor(protocol);
  const model = typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : defaultModelFor(protocol);
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : model;
  return {
    id,
    name,
    capability: 'decision',
    protocol,
    enabled: rec.enabled !== false,
    baseUrl,
    model,
    imageResolution: sanitizeImageResolution(rec.imageResolution, 'medium'),
    reusePrimaryGeminiKey: protocol === 'gemini' ? Boolean(rec.reusePrimaryGeminiKey) : false,
  };
}

function lookupEnabledProfile(profiles: readonly ModelProfile[], rawId: unknown): ModelProfile | null {
  if (typeof rawId !== 'string' || !rawId.trim()) return null;
  const direct = profiles.find((p) => p.id === rawId && p.enabled);
  if (direct) return direct;
  try {
    const clean = sanitizeProfileId(rawId);
    return profiles.find((p) => p.id === clean && p.enabled) ?? null;
  } catch {
    return null;
  }
}

function pickMigratedActiveId(rawBindings: unknown, profiles: readonly ModelProfile[]): string | null {
  if (!rawBindings || typeof rawBindings !== 'object') return null;
  const rec = rawBindings as Record<string, unknown>;
  const priority = ['proactive.watch', 'context-attach.visual', 'environment.visualAttach', 'proactive.scene'];
  for (const key of priority) {
    const found = lookupEnabledProfile(profiles, rec[key]);
    if (found) return found.id;
  }
  return null;
}

function parseSettings(raw: unknown): { settings: ModelPoolSettings; migrated: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Top-level model pool config must be an object');
  }
  const parsed = raw as Record<string, unknown>;
  if (parsed.version === 4) {
    if (parsed.profiles !== undefined && !Array.isArray(parsed.profiles)) {
      throw new Error('companion-tiers.json v4 profiles must be an array');
    }
    const seen = new Set<string>();
    const profiles: ModelProfile[] = [];
    if (Array.isArray(parsed.profiles)) {
      for (const item of parsed.profiles) {
        const p = sanitizeProfile(item);
        if (!p || seen.has(p.id)) continue;
        seen.add(p.id);
        profiles.push(p);
      }
    }
    const active = lookupEnabledProfile(profiles, parsed.activeDecisionProfileId)?.id ?? null;
    return {
      settings: {
        version: 4,
        primaryThinking: Boolean(parsed.primaryThinking),
        activeDecisionProfileId: active,
        profiles,
      },
      migrated: false,
    };
  }
  if (parsed.version === 3 || parsed.version === 2) {
    const seen = new Set<string>();
    const profiles: ModelProfile[] = [];
    if (Array.isArray(parsed.profiles)) {
      for (const item of parsed.profiles) {
        const p = sanitizeProfile(item);
        if (!p || seen.has(p.id)) continue;
        seen.add(p.id);
        profiles.push(p);
      }
    }
    return {
      settings: {
        version: 4,
        primaryThinking: Boolean(parsed.primaryThinking),
        activeDecisionProfileId: pickMigratedActiveId(parsed.bindings, profiles),
        profiles,
      },
      migrated: true,
    };
  }
  if (parsed.version === 1 || (parsed.version === undefined && 'memory' in parsed)) {
    // v1 had no decision profiles; preserve primaryThinking if present.
    const mem = parsed.memory && typeof parsed.memory === 'object' ? parsed.memory as Record<string, unknown> : {};
    return {
      settings: {
        version: 4,
        primaryThinking: Boolean(mem.thinking),
        activeDecisionProfileId: null,
        profiles: [],
      },
      migrated: true,
    };
  }
  throw new Error(`Unsupported or corrupted companion-tiers.json shape (version=${String(parsed.version)})`);
}

/**
 * Manages Gemini Decisions API profiles and the single global active decision model
 * inside `<deployDir>/companion-tiers.json` (v4).
 */
export class ModelPoolStore {
  private readonly store: SerializedJsonStore<ModelPoolSettings>;
  private readonly envStore: CompanionEnvStore;
  private readonly listeners = new Set<(next: ModelPoolSettings) => void>();
  private readPrimary?: () => PrimaryChatProviderSnapshot | null;
  private readPrimaryGeminiCreds?: () => PrimaryGeminiCredsSnapshot | null;

  constructor(
    dir: string,
    readPrimary?: () => PrimaryChatProviderSnapshot | null,
    envStore?: CompanionEnvStore,
    readPrimaryGeminiCreds?: () => PrimaryGeminiCredsSnapshot | null,
  ) {
    this.readPrimary = readPrimary;
    this.readPrimaryGeminiCreds = readPrimaryGeminiCreds;
    this.envStore = envStore ?? new CompanionEnvStore(dir);
    let migratedOnLoad = false;
    this.store = new SerializedJsonStore<ModelPoolSettings>({
      file: join(dir, 'companion-tiers.json'),
      label: 'companion-models',
      createDefault: () => defaultModelPoolSettings(),
      parse: (raw) => {
        try {
          const parsed = parseSettings(raw);
          migratedOnLoad = parsed.migrated;
          return { ok: true, value: parsed.settings };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      serialize: (s) => `${JSON.stringify(s, null, 2)}\n`,
    });
    if (migratedOnLoad && !this.store.isLoadBlocked()) {
      void this.store.enqueueSave();
    }
  }

  private notifyListeners(): void {
    const snap = this.getSettings();
    for (const listener of this.listeners) {
      try { listener(snap); } catch { /* isolate listener failure */ }
    }
  }

  private cloneSettings(s: ModelPoolSettings): ModelPoolSettings {
    return {
      version: 4,
      primaryThinking: s.primaryThinking,
      activeDecisionProfileId: s.activeDecisionProfileId,
      profiles: s.profiles.map((p) => ({ ...p })),
    };
  }

  private assertWritable(): void {
    if (!this.store.isLoadBlocked()) return;
    const err = this.store.getLoadError();
    const detail = err instanceof Error ? err.message : String(err ?? 'unknown error');
    throw new Error(`[companion-models] 无法写入 ${this.store.file}：启动读取失败（${detail}），请先修复或移除损坏文件`);
  }

  isLoadBlocked(): boolean {
    return this.store.isLoadBlocked();
  }

  getProfileSecret(profileId: string): string {
    return this.envStore.get(profileSecretEnvKey(profileId));
  }

  hasProfileSecret(profile: ModelProfile): boolean {
    if (profile.reusePrimaryGeminiKey) {
      return Boolean(this.readPrimaryGeminiCreds?.()?.apiKey);
    }
    return this.getProfileSecret(profile.id).length > 0;
  }

  async flush(): Promise<void> {
    await Promise.all([this.store.flush(), this.envStore.flush()]);
  }

  async flushStrict(): Promise<void> {
    await Promise.all([this.store.flushStrict(), this.envStore.flushStrict()]);
  }

  setPrimaryReader(fn: () => PrimaryChatProviderSnapshot | null): void {
    this.readPrimary = fn;
  }

  setPrimaryGeminiCredsReader(fn: () => PrimaryGeminiCredsSnapshot | null): void {
    this.readPrimaryGeminiCreds = fn;
  }

  onChange(listener: (next: ModelPoolSettings) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  getSettings(): ModelPoolSettings {
    return this.cloneSettings(this.store.get());
  }

  getPrimaryThinking(): boolean {
    return this.store.get().primaryThinking;
  }

  getActiveDecisionProfileId(): string | null {
    return this.store.get().activeDecisionProfileId;
  }

  getProfile(id: string): ModelProfile | null {
    const p = this.store.get().profiles.find((item) => item.id === id);
    return p ? { ...p } : null;
  }

  private buildPrimaryPublic(): ModelPoolPublicView['primary'] {
    const primary = this.readPrimary?.();
    const gemini = this.readPrimaryGeminiCreds?.();
    return {
      available: Boolean(primary && primary.available !== false && primary.model?.trim()),
      model: primary?.model?.trim() ?? '',
      kind: primary?.kind ?? '',
      providerName: primary?.providerName ?? '',
      hasGeminiKey: Boolean(gemini?.apiKey),
    };
  }

  getPublicView(): ModelPoolPublicView {
    const s = this.store.get();
    const activeId = s.activeDecisionProfileId;
    return {
      primary: this.buildPrimaryPublic(),
      primaryThinking: s.primaryThinking,
      activeDecisionProfileId: activeId,
      activeDecisionReady: this.resolveActiveDecision() !== null,
      profiles: s.profiles.map((p) => ({
        ...p,
        hasApiKey: this.hasProfileSecret(p),
        active: activeId === p.id && p.enabled,
      })),
      loadBlocked: this.store.isLoadBlocked(),
    };
  }

  async setPrimaryThinking(thinking: boolean): Promise<ModelPoolPublicView> {
    const nextThinking = Boolean(thinking);
    await this.store.transact((cur) => {
      const prev = cur.primaryThinking;
      cur.primaryThinking = nextThinking;
      return {
        result: undefined,
        rollback: (live) => { live.primaryThinking = prev; },
      };
    });
    this.notifyListeners();
    return this.getPublicView();
  }

  async upsertProfile(input: ModelProfileUpsertInput): Promise<{ view: ModelPoolPublicView; profile: ModelProfilePublicView }> {
    this.assertWritable();
    if (input.capability !== undefined && input.capability !== 'decision') {
      throw new Error('模型档案池仅支持 decision 能力类型');
    }
    const id = sanitizeProfileId(input.id);
    const existing = this.store.get().profiles.find((p) => p.id === id) ?? null;

    const protocol = input.protocol !== undefined
      ? sanitizeProtocol(input.protocol)
      : (existing?.protocol ?? DEFAULT_DECISION_PROTOCOL);
    const rawUrl = input.baseUrl !== undefined
      ? input.baseUrl
      : (existing?.baseUrl ?? defaultBaseUrlFor(protocol));
    if (typeof rawUrl === 'string' && rawUrl.trim() && !sanitizeBaseUrl(rawUrl)) {
      throw new Error(`无效的接口地址：${redactUrlForError(rawUrl)}`);
    }
    const baseUrl = sanitizeBaseUrl(rawUrl);
    const model = input.model !== undefined
      ? input.model.trim()
      : (existing?.model ?? defaultModelFor(protocol));
    if (!baseUrl) throw new Error('请填写接口地址');
    if (!model) throw new Error('请填写模型名称');
    const name = input.name !== undefined && input.name.trim()
      ? input.name.trim()
      : (existing?.name || model);
    const enabled = typeof input.enabled === 'boolean' ? input.enabled : (existing?.enabled ?? true);

    const nextProfile: ModelProfile = {
      id,
      name,
      capability: 'decision',
      protocol,
      enabled,
      baseUrl,
      model,
      imageResolution: sanitizeImageResolution(input.imageResolution, existing?.imageResolution ?? 'medium'),
      reusePrimaryGeminiKey: protocol === 'gemini'
        ? (typeof input.reusePrimaryGeminiKey === 'boolean'
          ? input.reusePrimaryGeminiKey
          : Boolean(existing?.reusePrimaryGeminiKey))
        : false,
    };

    const envKey = profileSecretEnvKey(id);
    let prevSecret: string | null = null;
    let touchedSecret = false;
    if (input.clearApiKey === true) {
      prevSecret = this.envStore.getStored(envKey) || null;
      touchedSecret = true;
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      sanitizeSecret(input.apiKey);
      prevSecret = this.envStore.getStored(envKey) || null;
      touchedSecret = true;
    }

    const wantActivate = input.activate === true;
    if (wantActivate && !enabled) {
      throw new Error('停用的模型档案不能设为当前决策模型');
    }

    if (touchedSecret) {
      const envMarks = this.envStore.markSeq();
      if (input.clearApiKey === true) {
        this.envStore.set(envKey, null);
      } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
        this.envStore.set(envKey, sanitizeSecret(input.apiKey));
      }
      try {
        await this.envStore.flushStrictSince(envMarks);
      } catch (err) {
        this.envStore.set(envKey, prevSecret);
        throw err;
      }
    }

    try {
      await this.store.transact((cur) => {
        const hadIdx = cur.profiles.findIndex((p) => p.id === id);
        const prevProfile = hadIdx >= 0 ? { ...cur.profiles[hadIdx]! } : null;
        const prevActive = cur.activeDecisionProfileId;
        if (hadIdx >= 0) {
          cur.profiles[hadIdx] = nextProfile;
        } else {
          cur.profiles.push(nextProfile);
        }
        if (!enabled && cur.activeDecisionProfileId === id) {
          cur.activeDecisionProfileId = null;
        } else if (wantActivate) {
          cur.activeDecisionProfileId = id;
        }
        return {
          result: undefined,
          rollback: (live) => {
            if (prevProfile) {
              const idx = live.profiles.findIndex((p) => p.id === id);
              if (idx >= 0) live.profiles[idx] = prevProfile;
              else live.profiles.push(prevProfile);
            } else {
              live.profiles = live.profiles.filter((p) => p.id !== id);
            }
            live.activeDecisionProfileId = prevActive;
          },
        };
      });
    } catch (err) {
      if (touchedSecret) {
        this.envStore.set(envKey, prevSecret);
        await this.envStore.flush();
      }
      throw err;
    }

    this.notifyListeners();
    const view = this.getPublicView();
    const pub = view.profiles.find((p) => p.id === id)!;
    return { view, profile: pub };
  }

  async deleteProfile(id: string): Promise<ModelPoolPublicView> {
    this.assertWritable();
    const cleanId = id.trim();
    const exists = this.store.get().profiles.some((p) => p.id === cleanId);
    if (!exists) return this.getPublicView();

    const envKey = profileSecretEnvKey(cleanId);
    const prevSecret = this.envStore.getStored(envKey) || null;
    await this.store.transact((cur) => {
      const prevIdx = cur.profiles.findIndex((p) => p.id === cleanId);
      const prevProfile = prevIdx >= 0 ? { ...cur.profiles[prevIdx]! } : null;
      const prevActive = cur.activeDecisionProfileId;
      cur.profiles = cur.profiles.filter((p) => p.id !== cleanId);
      if (cur.activeDecisionProfileId === cleanId) {
        cur.activeDecisionProfileId = null;
      }
      return {
        result: undefined,
        rollback: (live) => {
          if (prevProfile && !live.profiles.some((p) => p.id === cleanId)) {
            live.profiles.splice(Math.min(prevIdx, live.profiles.length), 0, prevProfile);
          }
          live.activeDecisionProfileId = prevActive;
        },
      };
    });

    if (prevSecret !== null) {
      this.envStore.set(envKey, null);
      await this.envStore.flush();
    }
    this.notifyListeners();
    return this.getPublicView();
  }

  async setActiveDecisionProfile(profileId: string | null): Promise<ModelPoolPublicView> {
    this.assertWritable();
    let nextActive: string | null = null;
    if (profileId !== null && profileId !== '') {
      const clean = profileId.trim();
      const target = this.store.get().profiles.find((p) => p.id === clean);
      if (!target) throw new Error(`模型档案不存在: ${clean}`);
      if (!target.enabled) throw new Error(`模型档案已停用: ${target.name}`);
      nextActive = target.id;
    }
    await this.store.transact((cur) => {
      const prev = cur.activeDecisionProfileId;
      cur.activeDecisionProfileId = nextActive;
      return {
        result: undefined,
        rollback: (live) => { live.activeDecisionProfileId = prev; },
      };
    });
    this.notifyListeners();
    return this.getPublicView();
  }

  private resolveSecretForProfile(profile: ModelProfile, draft?: ModelProfileUpsertInput): string {
    if (profile.reusePrimaryGeminiKey) {
      return this.readPrimaryGeminiCreds?.()?.apiKey ?? '';
    }
    if (draft) {
      if (draft.clearApiKey === true) return '';
      if (typeof draft.apiKey === 'string' && draft.apiKey.trim()) return sanitizeSecret(draft.apiKey);
    }
    if (profile.id && this.store.get().profiles.some((p) => p.id === profile.id)) {
      return this.getProfileSecret(profile.id);
    }
    return '';
  }

  /** Always resolves to Cortico's active primary model (used by `world:expression`). */
  resolvePrimaryChat(): ResolvedChatEndpoint | null {
    const primary = this.readPrimary?.();
    if (!primary || primary.available === false || !primary.model?.trim()) return null;
    const cleanUrl = primary.baseUrl ? sanitizeBaseUrl(primary.baseUrl) : undefined;
    return {
      profileId: PRIMARY_CHAT_PROFILE_ID,
      source: 'inherit',
      model: primary.model.trim(),
      thinking: this.store.get().primaryThinking,
      ...(cleanUrl ? { baseUrl: cleanUrl } : {}),
      ...(primary.apiKey !== undefined ? { apiKey: primary.apiKey } : {}),
      ...(primary.kind ? { providerKind: primary.kind } : {}),
      ...(primary.providerName ? { providerName: primary.providerName } : {}),
    };
  }

  /** Resolves the single active global decision model endpoint, or `null` if unset/disabled/missing required key. */
  resolveActiveDecision(): ResolvedDecisionEndpoint | null {
    const s = this.store.get();
    const activeId = s.activeDecisionProfileId;
    if (!activeId) return null;
    const p = s.profiles.find((item) => item.id === activeId);
    if (!p || !p.enabled || !p.baseUrl || !p.model) return null;
    const apiKey = this.resolveSecretForProfile(p);
    if (!apiKey && (
      p.reusePrimaryGeminiKey
      || (p.protocol === 'gemini' && isGoogleGeminiHost(p.baseUrl))
      || (p.protocol === 'perplexity' && isHostedPerplexityHost(p.baseUrl))
    )) return null;
    return {
      profileId: p.id,
      name: p.name,
      protocol: p.protocol,
      baseUrl: p.baseUrl,
      model: p.model,
      apiKey,
      imageResolution: p.imageResolution,
    };
  }

  /** Resolves a saved profile or unsaved draft for isolated connectivity probing. */
  resolveProfileForTest(
    target: string | ModelProfileUpsertInput,
  ):
    | { capability: 'primary'; endpoint: ResolvedChatEndpoint }
    | { capability: 'decision'; endpoint: ResolvedDecisionEndpoint }
    | { error: string } {
    if (target === PRIMARY_CHAT_PROFILE_ID) {
      const ep = this.resolvePrimaryChat();
      if (!ep) return { error: '主模型未就绪，请先在首页配置主模型与密钥' };
      return { capability: 'primary', endpoint: ep };
    }

    let profile: ModelProfile | null = null;
    let draft: ModelProfileUpsertInput | undefined;
    if (typeof target === 'string') {
      profile = this.getProfile(target);
      if (!profile) return { error: '模型档案不存在' };
    } else {
      draft = target;
      if (target.capability !== undefined && target.capability !== 'decision') {
        return { error: '模型档案池仅支持 decision 能力类型' };
      }
      let existingRaw: ModelProfile | null = null;
      if (target.id) {
        try {
          existingRaw = this.getProfile(sanitizeProfileId(target.id));
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      }
      const protocol = target.protocol !== undefined
        ? sanitizeProtocol(target.protocol)
        : (existingRaw?.protocol ?? DEFAULT_DECISION_PROTOCOL);
      const rawUrl = target.baseUrl !== undefined
        ? target.baseUrl
        : (existingRaw?.baseUrl ?? defaultBaseUrlFor(protocol));
      if (typeof rawUrl === 'string' && rawUrl.trim() && !sanitizeBaseUrl(rawUrl)) {
        return { error: `无效的接口地址：${redactUrlForError(rawUrl)}` };
      }
      const baseUrl = sanitizeBaseUrl(rawUrl);
      const model = target.model !== undefined
        ? target.model.trim()
        : (existingRaw?.model ?? defaultModelFor(protocol));
      if (!baseUrl || !model) return { error: '接口地址或模型名称未填写完整' };
      if (typeof target.apiKey === 'string') {
        try {
          sanitizeSecret(target.apiKey);
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      }
      profile = {
        id: existingRaw?.id ?? '__draft__',
        name: target.name?.trim() || existingRaw?.name || model,
        capability: 'decision',
        protocol,
        enabled: true,
        baseUrl,
        model,
        imageResolution: sanitizeImageResolution(target.imageResolution, existingRaw?.imageResolution ?? 'medium'),
        reusePrimaryGeminiKey: protocol === 'gemini'
          ? (typeof target.reusePrimaryGeminiKey === 'boolean'
            ? target.reusePrimaryGeminiKey
            : Boolean(existingRaw?.reusePrimaryGeminiKey))
          : false,
      };
    }

    if (!profile.baseUrl || !profile.model) {
      return { error: '接口地址或模型名称未填写完整' };
    }
    const apiKey = this.resolveSecretForProfile(profile, draft);
    if (!apiKey && profile.reusePrimaryGeminiKey) {
      return { error: '当前主模型未配置可用的 Gemini 密钥，请取消复用或填入独立密钥' };
    }
    if (!apiKey && profile.protocol === 'gemini' && isGoogleGeminiHost(profile.baseUrl)) {
      return { error: 'Google Gemini Decisions 接口需要填写 API 密钥或复用主模型 Gemini 密钥' };
    }
    if (!apiKey && profile.protocol === 'perplexity' && isHostedPerplexityHost(profile.baseUrl)) {
      return { error: '托管 Perplexity Decisions 接口需要填写 API 密钥' };
    }
    return {
      capability: 'decision',
      endpoint: {
        profileId: profile.id,
        name: profile.name,
        protocol: profile.protocol,
        baseUrl: profile.baseUrl,
        model: profile.model,
        apiKey,
        imageResolution: profile.imageResolution,
      },
    };
  }
}
