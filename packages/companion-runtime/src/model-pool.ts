/**
 * Unified Decision Model Pool & Slot Binding store (`companion-tiers.json` v3).
 *
 * Manages Gemini Decisions API connection profiles (`capability: 'decision'`) and
 * explicit slot bindings (`MODEL_SLOTS`). Expression analysis always delegates to
 * Cortico's active primary model (controlled by `primaryThinking`).
 *
 * Legacy v1/v2 files migrate cleanly on load: existing `decision` profiles and
 * bindings (including `environment.visualAttach` -> `context-attach.visual`) are
 * preserved while retired `memory.*`, `chat`, and `embedding` entries are dropped.
 * API keys live solely in `.env.companion`.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { CompanionEnvStore } from './env-store.ts';
import { FileWriteQueue, readFileSafe } from './fs-utils.ts';

export type ModelCapability = 'decision';
export type DecisionImageResolution = 'low' | 'medium';

export const PRIMARY_CHAT_PROFILE_ID = 'primary';
export const DEFAULT_DECISION_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_DECISION_MODEL = 'gemini-decision-2';

export type DecisionSlotId =
  | 'proactive.watch'
  | 'proactive.scene'
  | 'context-attach.visual';
export type ModelSlotId = DecisionSlotId;

export interface ModelSlotDecl {
  id: ModelSlotId;
  capability: ModelCapability;
  owner: 'proactive' | 'context-attach';
  defaultProfileId: null;
}

export const MODEL_SLOTS: readonly ModelSlotDecl[] = [
  { id: 'proactive.watch', capability: 'decision', owner: 'proactive', defaultProfileId: null },
  { id: 'proactive.scene', capability: 'decision', owner: 'proactive', defaultProfileId: null },
  { id: 'context-attach.visual', capability: 'decision', owner: 'context-attach', defaultProfileId: null },
];

const SLOT_MAP = new Map<ModelSlotId, ModelSlotDecl>(MODEL_SLOTS.map((s) => [s.id, s]));

export function getModelSlotDecl(slot: ModelSlotId): ModelSlotDecl {
  const decl = SLOT_MAP.get(slot);
  if (!decl) throw new Error(`未知的模型槽位: ${String(slot)}`);
  return decl;
}

export function isModelSlotId(value: unknown): value is ModelSlotId {
  return typeof value === 'string' && SLOT_MAP.has(value as ModelSlotId);
}

export interface ModelProfile {
  id: string;
  name: string;
  capability: 'decision';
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
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  imageResolution?: DecisionImageResolution;
  reusePrimaryGeminiKey?: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface ModelPoolSettings {
  version: 3;
  primaryThinking: boolean;
  profiles: ModelProfile[];
  bindings: Record<ModelSlotId, string | null>;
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
  baseUrl: string;
  model: string;
  apiKey: string;
  imageResolution: DecisionImageResolution;
}

export interface ModelProfilePublicView extends ModelProfile {
  hasApiKey: boolean;
  usedBy: ModelSlotId[];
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
  profiles: ModelProfilePublicView[];
  bindings: Record<ModelSlotId, string | null>;
  slots: readonly ModelSlotDecl[];
}

export interface PluginModelSlotsView {
  primary: ModelPoolPublicView['primary'];
  primaryThinking: boolean;
  bindings: Partial<Record<ModelSlotId, string | null>>;
  profiles: Array<{
    id: string;
    name: string;
    capability: ModelCapability;
    model: string;
    enabled: boolean;
    hasApiKey: boolean;
  }>;
}

export function profileSecretEnvKey(profileId: string): string {
  const token = profileId.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!token) throw new Error('无效的模型档案 ID');
  return `COMPANION_PROFILE_KEY_${token}`;
}

export function defaultBindings(): Record<ModelSlotId, string | null> {
  return {
    'proactive.watch': null,
    'proactive.scene': null,
    'context-attach.visual': null,
  };
}

export function defaultModelPoolSettings(): ModelPoolSettings {
  return {
    version: 3,
    primaryThinking: false,
    profiles: [],
    bindings: defaultBindings(),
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

function sanitizeImageResolution(raw: unknown, fallback: DecisionImageResolution = 'low'): DecisionImageResolution {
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
  const baseUrl = sanitizeBaseUrl(rec.baseUrl) || DEFAULT_DECISION_BASE_URL;
  const model = typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : DEFAULT_DECISION_MODEL;
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : model;
  return {
    id,
    name,
    capability: 'decision',
    enabled: rec.enabled !== false,
    baseUrl,
    model,
    imageResolution: sanitizeImageResolution(rec.imageResolution, 'low'),
    reusePrimaryGeminiKey: Boolean(rec.reusePrimaryGeminiKey),
  };
}

function lookupProfile(profileMap: Map<string, ModelProfile>, rawId: unknown): ModelProfile | undefined {
  if (typeof rawId !== 'string' || !rawId.trim()) return undefined;
  const direct = profileMap.get(rawId);
  if (direct) return direct;
  try {
    return profileMap.get(sanitizeProfileId(rawId));
  } catch {
    return undefined;
  }
}

function sanitizeBindings(
  raw: unknown,
  profiles: readonly ModelProfile[],
): Record<ModelSlotId, string | null> {
  const out = defaultBindings();
  const rec = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const profileMap = new Map(profiles.map((p) => [p.id, p]));
  for (const decl of MODEL_SLOTS) {
    let val = rec[decl.id];
    // Preserve v2 `environment.visualAttach` binding seamlessly under `context-attach.visual`.
    if (val === undefined && decl.id === 'context-attach.visual') {
      val = rec['environment.visualAttach'];
    }
    if (val === undefined || val === null || val === '') continue;
    const p = lookupProfile(profileMap, val);
    if (p && p.enabled) {
      out[decl.id] = p.id;
    }
  }
  return out;
}

/**
 * Manages Gemini Decisions API profiles and slot bindings inside `<deployDir>/companion-tiers.json`.
 */
export class ModelPoolStore {
  private readonly configFile: string;
  private readonly envStore: CompanionEnvStore;
  private readonly writer = new FileWriteQueue();
  private readonly listeners = new Set<(next: ModelPoolSettings) => void>();
  private settings: ModelPoolSettings;
  private readPrimary?: () => PrimaryChatProviderSnapshot | null;
  private readPrimaryGeminiCreds?: () => PrimaryGeminiCredsSnapshot | null;

  constructor(
    dir: string,
    readPrimary?: () => PrimaryChatProviderSnapshot | null,
    envStore?: CompanionEnvStore,
    readPrimaryGeminiCreds?: () => PrimaryGeminiCredsSnapshot | null,
  ) {
    this.configFile = join(dir, 'companion-tiers.json');
    this.readPrimary = readPrimary;
    this.readPrimaryGeminiCreds = readPrimaryGeminiCreds;
    this.envStore = envStore ?? new CompanionEnvStore(dir);
    this.settings = this.load();
  }

  private load(): ModelPoolSettings {
    const def = defaultModelPoolSettings();
    const res = readFileSafe(this.configFile);
    if (!res.exists) return def;
    if (res.readError || res.content === null) {
      console.warn(`[companion-runtime] failed to read ${this.configFile}:`, res.readError);
      return def;
    }
    try {
      const parsed = JSON.parse(res.content) as Record<string, unknown>;
      if (parsed.version === 3 || parsed.version === 2) {
        const seen = new Set<string>();
        const profiles: ModelProfile[] = [];
        if (Array.isArray(parsed.profiles)) {
          for (const raw of parsed.profiles) {
            const p = sanitizeProfile(raw);
            if (!p || seen.has(p.id)) continue;
            seen.add(p.id);
            profiles.push(p);
          }
        }
        const loaded: ModelPoolSettings = {
          version: 3,
          primaryThinking: Boolean(parsed.primaryThinking),
          profiles,
          bindings: sanitizeBindings(parsed.bindings, profiles),
        };
        if (parsed.version === 2) {
          void this.writer.writeAtomic(this.configFile, `${JSON.stringify(loaded, null, 2)}\n`);
        }
        return loaded;
      }
      // v1 had no decision profiles; keep primaryThinking if set.
      const mem = parsed.memory && typeof parsed.memory === 'object' ? parsed.memory as Record<string, unknown> : {};
      const migrated: ModelPoolSettings = {
        version: 3,
        primaryThinking: Boolean(mem.thinking),
        profiles: [],
        bindings: defaultBindings(),
      };
      void this.writer.writeAtomic(this.configFile, `${JSON.stringify(migrated, null, 2)}\n`);
      return migrated;
    } catch (err) {
      console.warn(`[companion-runtime] invalid JSON in ${this.configFile}, using defaults:`, err);
      return def;
    }
  }

  private notifyListeners(): void {
    const snap = this.getSettings();
    for (const listener of this.listeners) {
      try { listener(snap); } catch { /* isolate listener failure */ }
    }
  }

  private persistSettings(next: ModelPoolSettings): void {
    this.settings = next;
    void this.writer.writeAtomic(this.configFile, `${JSON.stringify(next, null, 2)}\n`);
    this.notifyListeners();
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
    await Promise.all([this.writer.flush(), this.envStore.flush()]);
  }

  markSeq(): { cfg: number; env: number } {
    return { cfg: this.writer.markSeq(), env: this.envStore.markSeq() };
  }

  async flushStrictSince(marks: { cfg: number; env: number }): Promise<void> {
    await Promise.all([
      this.writer.flushStrictSince(marks.cfg),
      this.envStore.flushStrictSince(marks.env),
    ]);
  }

  async flushStrict(): Promise<void> {
    await Promise.all([this.writer.flushStrict(), this.envStore.flushStrict()]);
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
    return {
      version: 3,
      primaryThinking: this.settings.primaryThinking,
      profiles: this.settings.profiles.map((p) => ({ ...p })),
      bindings: { ...this.settings.bindings },
    };
  }

  getPrimaryThinking(): boolean {
    return this.settings.primaryThinking;
  }

  getProfile(id: string): ModelProfile | null {
    const p = this.settings.profiles.find((item) => item.id === id);
    return p ? { ...p } : null;
  }

  getBoundProfileId(slot: ModelSlotId): string | null {
    return this.settings.bindings[slot] ?? null;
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
    const usedMap = new Map<string, ModelSlotId[]>();
    for (const decl of MODEL_SLOTS) {
      const pid = this.settings.bindings[decl.id];
      if (!pid) continue;
      const list = usedMap.get(pid) ?? [];
      list.push(decl.id);
      usedMap.set(pid, list);
    }
    return {
      primary: this.buildPrimaryPublic(),
      primaryThinking: this.settings.primaryThinking,
      profiles: this.settings.profiles.map((p) => ({
        ...p,
        hasApiKey: this.hasProfileSecret(p),
        usedBy: usedMap.get(p.id) ?? [],
      })),
      bindings: { ...this.settings.bindings },
      slots: MODEL_SLOTS,
    };
  }

  getSlotsView(slotIds: readonly ModelSlotId[]): PluginModelSlotsView {
    const bindings: Partial<Record<ModelSlotId, string | null>> = {};
    for (const id of slotIds) bindings[id] = this.settings.bindings[id] ?? null;
    return {
      primary: this.buildPrimaryPublic(),
      primaryThinking: this.settings.primaryThinking,
      bindings,
      profiles: this.settings.profiles.map((p) => ({
        id: p.id,
        name: p.name,
        capability: p.capability,
        model: p.model,
        enabled: p.enabled,
        hasApiKey: this.hasProfileSecret(p),
      })),
    };
  }

  setPrimaryThinking(thinking: boolean): ModelPoolPublicView {
    this.persistSettings({
      ...this.settings,
      primaryThinking: Boolean(thinking),
    });
    return this.getPublicView();
  }

  upsertProfile(input: ModelProfileUpsertInput): { view: ModelPoolPublicView; profile: ModelProfilePublicView } {
    if (input.capability !== undefined && input.capability !== 'decision') {
      throw new Error('模型档案池仅支持 decision 能力类型');
    }
    const id = sanitizeProfileId(input.id);
    const existing = this.settings.profiles.find((p) => p.id === id) ?? null;

    const rawUrl = input.baseUrl !== undefined
      ? input.baseUrl
      : (existing?.baseUrl ?? DEFAULT_DECISION_BASE_URL);
    if (typeof rawUrl === 'string' && rawUrl.trim() && !sanitizeBaseUrl(rawUrl)) {
      throw new Error(`无效的接口地址：${redactUrlForError(rawUrl)}`);
    }
    const baseUrl = sanitizeBaseUrl(rawUrl);
    const model = input.model !== undefined
      ? input.model.trim()
      : (existing?.model ?? DEFAULT_DECISION_MODEL);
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
      enabled,
      baseUrl,
      model,
      imageResolution: sanitizeImageResolution(input.imageResolution, existing?.imageResolution ?? 'low'),
      reusePrimaryGeminiKey: typeof input.reusePrimaryGeminiKey === 'boolean'
        ? input.reusePrimaryGeminiKey
        : Boolean(existing?.reusePrimaryGeminiKey),
    };

    if (input.clearApiKey === true) {
      this.envStore.set(profileSecretEnvKey(id), null);
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      this.envStore.set(profileSecretEnvKey(id), sanitizeSecret(input.apiKey));
    }

    const nextProfiles = existing
      ? this.settings.profiles.map((p) => (p.id === id ? nextProfile : p))
      : [...this.settings.profiles, nextProfile];
    const nextBindings = { ...this.settings.bindings };
    if (!enabled) {
      for (const decl of MODEL_SLOTS) {
        if (nextBindings[decl.id] === id) nextBindings[decl.id] = null;
      }
    }

    this.persistSettings({
      ...this.settings,
      profiles: nextProfiles,
      bindings: nextBindings,
    });
    const view = this.getPublicView();
    const pub = view.profiles.find((p) => p.id === id)!;
    return { view, profile: pub };
  }

  deleteProfile(id: string): ModelPoolPublicView {
    const cleanId = id.trim();
    const exists = this.settings.profiles.some((p) => p.id === cleanId);
    if (!exists) return this.getPublicView();
    this.envStore.set(profileSecretEnvKey(cleanId), null);
    const nextProfiles = this.settings.profiles.filter((p) => p.id !== cleanId);
    const nextBindings = { ...this.settings.bindings };
    for (const decl of MODEL_SLOTS) {
      if (nextBindings[decl.id] === cleanId) nextBindings[decl.id] = null;
    }
    this.persistSettings({
      ...this.settings,
      profiles: nextProfiles,
      bindings: nextBindings,
    });
    return this.getPublicView();
  }

  bindSlot(slot: ModelSlotId, profileId: string | null): ModelPoolPublicView {
    getModelSlotDecl(slot);
    let nextBound: string | null = null;
    if (profileId !== null && profileId !== '') {
      const target = this.settings.profiles.find((p) => p.id === profileId);
      if (!target) throw new Error(`模型档案不存在: ${profileId}`);
      if (!target.enabled) throw new Error(`模型档案已停用: ${target.name}`);
      nextBound = target.id;
    }
    this.persistSettings({
      ...this.settings,
      bindings: {
        ...this.settings.bindings,
        [slot]: nextBound,
      },
    });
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
    if (profile.id && this.settings.profiles.some((p) => p.id === profile.id)) {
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
      thinking: this.settings.primaryThinking,
      ...(cleanUrl ? { baseUrl: cleanUrl } : {}),
      ...(primary.apiKey !== undefined ? { apiKey: primary.apiKey } : {}),
      ...(primary.kind ? { providerKind: primary.kind } : {}),
      ...(primary.providerName ? { providerName: primary.providerName } : {}),
    };
  }

  resolveDecision(slot: DecisionSlotId): ResolvedDecisionEndpoint | null {
    const bound = this.getBoundProfileId(slot);
    if (!bound) return null;
    const p = this.settings.profiles.find((item) => item.id === bound);
    if (!p || !p.enabled || !p.baseUrl || !p.model) return null;
    const apiKey = this.resolveSecretForProfile(p);
    if (!apiKey && p.reusePrimaryGeminiKey) return null;
    return {
      profileId: p.id,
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
      const rawUrl = target.baseUrl !== undefined
        ? target.baseUrl
        : (existingRaw?.baseUrl ?? DEFAULT_DECISION_BASE_URL);
      if (typeof rawUrl === 'string' && rawUrl.trim() && !sanitizeBaseUrl(rawUrl)) {
        return { error: `无效的接口地址：${redactUrlForError(rawUrl)}` };
      }
      const baseUrl = sanitizeBaseUrl(rawUrl);
      const model = target.model !== undefined
        ? target.model.trim()
        : (existingRaw?.model ?? DEFAULT_DECISION_MODEL);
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
        enabled: true,
        baseUrl,
        model,
        imageResolution: sanitizeImageResolution(target.imageResolution, existingRaw?.imageResolution ?? 'low'),
        reusePrimaryGeminiKey: typeof target.reusePrimaryGeminiKey === 'boolean'
          ? target.reusePrimaryGeminiKey
          : Boolean(existingRaw?.reusePrimaryGeminiKey),
      };
    }

    if (!profile.baseUrl || !profile.model) {
      return { error: '接口地址或模型名称未填写完整' };
    }
    const apiKey = this.resolveSecretForProfile(profile, draft);
    if (!apiKey && profile.reusePrimaryGeminiKey) {
      return { error: '当前主模型未配置可用的 Gemini 密钥，请取消复用或填入独立密钥' };
    }
    return {
      capability: 'decision',
      endpoint: {
        profileId: profile.id,
        baseUrl: profile.baseUrl,
        model: profile.model,
        apiKey,
        imageResolution: profile.imageResolution,
      },
    };
  }
}
