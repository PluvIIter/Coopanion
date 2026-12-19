/**
 * Unified Model Pool & Capability Slot Binding store (`companion-tiers.json` v2).
 *
 * Separates model connection profiles (`chat` | `embedding` | `decision`) from
 * per-plugin capability slots (`MODEL_SLOTS`), while keeping a single source of
 * truth for both the Auxiliary Models page and in-place plugin selectors.
 *
 * Legacy v1 `{ memory, recognition, embedding }` files migrate once automatically
 * on load without data loss. API keys live solely in `.env.companion`.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { CompanionEnvStore } from './env-store.ts';
import { FileWriteQueue, readFileSafe } from './fs-utils.ts';

export type ModelCapability = 'chat' | 'embedding' | 'decision';
export type DecisionImageResolution = 'low' | 'medium';

export const PRIMARY_CHAT_PROFILE_ID = 'primary';
export const DEFAULT_DECISION_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_DECISION_MODEL = 'gemini-decision-2';

export type ChatSlotId =
  | 'memory.synthesis'
  | 'memory.check'
  | 'expression.analysis'
  | 'proactive.scene';
export type EmbeddingSlotId = 'memory.embedding';
export type DecisionSlotId = 'proactive.watch' | 'environment.visualAttach';
export type ModelSlotId = ChatSlotId | EmbeddingSlotId | DecisionSlotId;

export interface ModelSlotDecl {
  id: ModelSlotId;
  capability: ModelCapability;
  owner: 'memory' | 'expression' | 'proactive' | 'environment';
  defaultProfileId: string | null;
}

export const MODEL_SLOTS: readonly ModelSlotDecl[] = [
  { id: 'memory.synthesis', capability: 'chat', owner: 'memory', defaultProfileId: PRIMARY_CHAT_PROFILE_ID },
  { id: 'memory.check', capability: 'chat', owner: 'memory', defaultProfileId: PRIMARY_CHAT_PROFILE_ID },
  { id: 'memory.embedding', capability: 'embedding', owner: 'memory', defaultProfileId: null },
  { id: 'expression.analysis', capability: 'chat', owner: 'expression', defaultProfileId: PRIMARY_CHAT_PROFILE_ID },
  { id: 'proactive.scene', capability: 'chat', owner: 'proactive', defaultProfileId: PRIMARY_CHAT_PROFILE_ID },
  { id: 'proactive.watch', capability: 'decision', owner: 'proactive', defaultProfileId: null },
  { id: 'environment.visualAttach', capability: 'decision', owner: 'environment', defaultProfileId: null },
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
  capability: ModelCapability;
  enabled: boolean;
  baseUrl: string;
  model: string;
  thinking?: boolean;
  dimensions?: number | null;
  imageResolution?: DecisionImageResolution;
  reusePrimaryGeminiKey?: boolean;
}

export interface ModelProfileUpsertInput {
  id?: string;
  name?: string;
  capability: ModelCapability;
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  thinking?: boolean;
  dimensions?: number | null;
  imageResolution?: DecisionImageResolution;
  reusePrimaryGeminiKey?: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface ModelPoolSettings {
  version: 2;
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
  source: 'inherit' | 'custom';
  model: string;
  thinking: boolean;
  baseUrl?: string;
  apiKey?: string;
  providerKind?: string;
  providerName?: string;
}

export interface ResolvedEmbeddingEndpoint {
  profileId: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  dimensions: number | null;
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

const LEGACY_SECRET_KEYS = {
  memory: 'COMPANION_MEMORY_API_KEY',
  recognition: 'COMPANION_RECOGNITION_API_KEY',
  embedding: 'COMPANION_EMBEDDING_API_KEY',
} as const;

export function profileSecretEnvKey(profileId: string): string {
  const token = profileId.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!token) throw new Error('无效的模型档案 ID');
  return `COMPANION_PROFILE_KEY_${token}`;
}

export function defaultBindings(): Record<ModelSlotId, string | null> {
  return {
    'memory.synthesis': PRIMARY_CHAT_PROFILE_ID,
    'memory.check': PRIMARY_CHAT_PROFILE_ID,
    'memory.embedding': null,
    'expression.analysis': PRIMARY_CHAT_PROFILE_ID,
    'proactive.scene': PRIMARY_CHAT_PROFILE_ID,
    'proactive.watch': null,
    'environment.visualAttach': null,
  };
}

export function defaultModelPoolSettings(): ModelPoolSettings {
  return {
    version: 2,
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

function sanitizeProfileId(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!s) return `p-${randomUUID().slice(0, 8)}`;
  const cleaned = s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned === PRIMARY_CHAT_PROFILE_ID) {
    throw new Error('无效或保留的模型档案 ID');
  }
  return cleaned;
}

function sanitizeCapability(raw: unknown): ModelCapability | null {
  if (raw === 'chat' || raw === 'embedding' || raw === 'decision') return raw;
  return null;
}

function sanitizeDimensions(raw: unknown, fallback: number | null = null): number | null {
  if (raw === undefined) return fallback;
  if (raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 16384 ? n : null;
}

function sanitizeImageResolution(raw: unknown, fallback: DecisionImageResolution = 'low'): DecisionImageResolution {
  return raw === 'medium' ? 'medium' : raw === 'low' ? 'low' : fallback;
}

function sanitizeProfile(raw: unknown): ModelProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const cap = sanitizeCapability(rec.capability);
  if (!cap) return null;
  let id: string;
  try {
    id = sanitizeProfileId(rec.id);
  } catch {
    return null;
  }
  const model = typeof rec.model === 'string' ? rec.model.trim() : '';
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim().slice(0, 64) : (model || id);
  const baseUrl = rec.baseUrl !== undefined
    ? sanitizeBaseUrl(rec.baseUrl)
    : (cap === 'decision' ? DEFAULT_DECISION_BASE_URL : '');
  const base: ModelProfile = {
    id,
    name,
    capability: cap,
    enabled: typeof rec.enabled === 'boolean' ? rec.enabled : true,
    baseUrl,
    model,
  };
  if (cap === 'chat') {
    base.thinking = Boolean(rec.thinking);
  } else if (cap === 'embedding') {
    base.dimensions = sanitizeDimensions(rec.dimensions, null);
  } else {
    base.imageResolution = sanitizeImageResolution(rec.imageResolution, 'low');
    base.reusePrimaryGeminiKey = Boolean(rec.reusePrimaryGeminiKey);
  }
  return base;
}

function sanitizeBindings(
  raw: unknown,
  profiles: readonly ModelProfile[],
): Record<ModelSlotId, string | null> {
  const out = defaultBindings();
  const rec = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const profileMap = new Map(profiles.map((p) => [p.id, p]));
  for (const decl of MODEL_SLOTS) {
    const val = rec[decl.id];
    if (val === undefined) continue;
    if (val === null || val === '') {
      out[decl.id] = decl.capability === 'chat' ? decl.defaultProfileId : null;
      continue;
    }
    if (val === PRIMARY_CHAT_PROFILE_ID) {
      out[decl.id] = decl.capability === 'chat' ? PRIMARY_CHAT_PROFILE_ID : decl.defaultProfileId;
      continue;
    }
    if (typeof val === 'string') {
      let p = profileMap.get(val);
      if (!p) {
        try {
          p = profileMap.get(sanitizeProfileId(val));
        } catch {
          p = undefined;
        }
      }
      if (p && p.enabled && p.capability === decl.capability) {
        out[decl.id] = p.id;
      } else {
        out[decl.id] = decl.defaultProfileId;
      }
    }
  }
  return out;
}

/**
 * Manages named auxiliary model profiles (`chat` | `embedding` | `decision`) and
 * per-plugin capability slot bindings inside `<deployDir>/companion-tiers.json`.
 */
export class ModelPoolStore {
  private readonly configFile: string;
  private readonly envStore: CompanionEnvStore;
  private settings: ModelPoolSettings;
  private readonly writer = new FileWriteQueue();
  private readonly listeners = new Set<(next: ModelPoolSettings) => void>();

  constructor(
    dir: string,
    private readonly readPrimary?: () => PrimaryChatProviderSnapshot | null,
    envStore?: CompanionEnvStore,
    private readonly readPrimaryGeminiCreds?: () => PrimaryGeminiCredsSnapshot | null,
  ) {
    this.configFile = join(dir, 'companion-tiers.json');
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
      if (parsed.version === 2) {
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
        return {
          version: 2,
          primaryThinking: Boolean(parsed.primaryThinking),
          profiles,
          bindings: sanitizeBindings(parsed.bindings, profiles),
        };
      }
      return this.migrateV1(parsed);
    } catch (err) {
      console.warn(`[companion-runtime] invalid JSON in ${this.configFile}, using defaults:`, err);
      return def;
    }
  }

  private migrateV1(raw: Record<string, unknown>): ModelPoolSettings {
    const profiles: ModelProfile[] = [];
    const bindings = defaultBindings();
    const secretPatch: Record<string, string | null> = {};

    const mem = raw.memory && typeof raw.memory === 'object' ? raw.memory as Record<string, unknown> : {};
    const rec = raw.recognition && typeof raw.recognition === 'object' ? raw.recognition as Record<string, unknown> : {};
    const emb = raw.embedding && typeof raw.embedding === 'object' ? raw.embedding as Record<string, unknown> : {};

    const primaryThinking = Boolean(mem.thinking);

    const memUrl = sanitizeBaseUrl(mem.baseUrl);
    const memModel = typeof mem.model === 'string' ? mem.model.trim() : '';
    const memKey = this.envStore.get(LEGACY_SECRET_KEYS.memory);
    let memProfileId: string | null = null;
    if (mem.mode === 'custom' && memUrl && memModel) {
      memProfileId = 'legacy-memory';
      profiles.push({
        id: memProfileId,
        name: memModel,
        capability: 'chat',
        enabled: true,
        baseUrl: memUrl,
        model: memModel,
        thinking: Boolean(mem.thinking),
      });
      if (memKey) secretPatch[profileSecretEnvKey(memProfileId)] = memKey;
      bindings['memory.synthesis'] = memProfileId;
      bindings['expression.analysis'] = memProfileId;
    }

    const recUrl = sanitizeBaseUrl(rec.baseUrl);
    const recModel = typeof rec.model === 'string' ? rec.model.trim() : '';
    const recKey = this.envStore.get(LEGACY_SECRET_KEYS.recognition);
    if (rec.mode === 'custom' && recUrl && recModel) {
      const sameAsMem = memProfileId !== null
        && recUrl === memUrl
        && recModel === memModel
        && recKey === memKey
        && Boolean(rec.thinking) === Boolean(mem.thinking);
      const recProfileId = sameAsMem ? memProfileId! : 'legacy-recognition';
      if (!sameAsMem) {
        profiles.push({
          id: recProfileId,
          name: recModel,
          capability: 'chat',
          enabled: true,
          baseUrl: recUrl,
          model: recModel,
          thinking: Boolean(rec.thinking),
        });
        if (recKey) secretPatch[profileSecretEnvKey(recProfileId)] = recKey;
      }
      bindings['memory.check'] = recProfileId;
      bindings['proactive.scene'] = recProfileId;
    }

    const embUrl = sanitizeBaseUrl(emb.baseUrl);
    const embModel = typeof emb.model === 'string' ? emb.model.trim() : '';
    const embKey = this.envStore.get(LEGACY_SECRET_KEYS.embedding);
    if (emb.enabled === true && embUrl && embModel) {
      const embId = 'legacy-embedding';
      profiles.push({
        id: embId,
        name: embModel,
        capability: 'embedding',
        enabled: true,
        baseUrl: embUrl,
        model: embModel,
        dimensions: sanitizeDimensions(emb.dimensions, null),
      });
      if (embKey) secretPatch[profileSecretEnvKey(embId)] = embKey;
      bindings['memory.embedding'] = embId;
    }

    const migrated: ModelPoolSettings = {
      version: 2,
      primaryThinking,
      profiles,
      bindings,
    };
    let secretsOk = true;
    if (Object.keys(secretPatch).length > 0) {
      try {
        this.envStore.setMany(secretPatch);
      } catch (err) {
        secretsOk = false;
        console.warn('[companion-runtime] failed to migrate legacy secrets to .env.companion; keeping v1 file for retry:', err);
      }
    }
    if (secretsOk) {
      void this.writer.writeAtomic(this.configFile, `${JSON.stringify(migrated, null, 2)}\n`);
    }
    return migrated;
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
    if (profile.capability === 'decision' && profile.reusePrimaryGeminiKey) {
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

  getSettings(): ModelPoolSettings {
    return {
      version: 2,
      primaryThinking: this.settings.primaryThinking,
      profiles: this.settings.profiles.map((p) => ({ ...p })),
      bindings: { ...this.settings.bindings },
    };
  }

  getProfile(profileId: string): ModelProfile | null {
    const p = this.settings.profiles.find((item) => item.id === profileId);
    return p ? { ...p } : null;
  }

  getBoundProfileId(slot: ModelSlotId): string | null {
    return this.settings.bindings[slot] ?? getModelSlotDecl(slot).defaultProfileId;
  }

  getPublicView(): ModelPoolPublicView {
    const p = this.readPrimary?.();
    const available = !!p && p.available !== false && Boolean(p.model?.trim());
    const hasGeminiKey = Boolean(this.readPrimaryGeminiCreds?.()?.apiKey);
    const usedByMap = new Map<string, ModelSlotId[]>();
    for (const decl of MODEL_SLOTS) {
      const bound = this.settings.bindings[decl.id];
      if (!bound || bound === PRIMARY_CHAT_PROFILE_ID) continue;
      const list = usedByMap.get(bound) ?? [];
      list.push(decl.id);
      usedByMap.set(bound, list);
    }
    return {
      primary: {
        available,
        model: p?.model?.trim() ?? '',
        kind: p?.kind ?? '',
        providerName: p?.providerName ?? '',
        hasGeminiKey,
      },
      primaryThinking: this.settings.primaryThinking,
      profiles: this.settings.profiles.map((item) => ({
        ...item,
        hasApiKey: this.hasProfileSecret(item),
        usedBy: usedByMap.get(item.id) ?? [],
      })),
      bindings: { ...this.settings.bindings },
      slots: MODEL_SLOTS,
    };
  }

  getSlotsView(slotIds: readonly ModelSlotId[]): PluginModelSlotsView {
    const pub = this.getPublicView();
    const wantedCaps = new Set<ModelCapability>();
    const bindings: Partial<Record<ModelSlotId, string | null>> = {};
    for (const id of slotIds) {
      const decl = getModelSlotDecl(id);
      wantedCaps.add(decl.capability);
      bindings[id] = pub.bindings[id];
    }
    return {
      primary: pub.primary,
      primaryThinking: pub.primaryThinking,
      bindings,
      profiles: pub.profiles
        .filter((p) => p.enabled && wantedCaps.has(p.capability))
        .map((p) => ({
          id: p.id,
          name: p.name,
          capability: p.capability,
          model: p.model,
          enabled: p.enabled,
          hasApiKey: p.hasApiKey,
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

  upsertProfile(input: ModelProfileUpsertInput): { view: ModelPoolPublicView; profile: ModelProfile } {
    const cap = sanitizeCapability(input.capability);
    if (!cap) throw new Error('无效的模型能力类型');
    const id = input.id ? sanitizeProfileId(input.id) : sanitizeProfileId(undefined);
    const existingIdx = this.settings.profiles.findIndex((p) => p.id === id);
    const existing = existingIdx >= 0 ? this.settings.profiles[existingIdx]! : null;

    if (existing && existing.capability !== cap) {
      throw new Error('不支持修改已有模型档案的能力类型，请删除后新建');
    }

    const rawUrl = input.baseUrl !== undefined
      ? input.baseUrl
      : (existing?.baseUrl ?? (cap === 'decision' ? DEFAULT_DECISION_BASE_URL : ''));
    if (typeof rawUrl === 'string' && rawUrl.trim() && !sanitizeBaseUrl(rawUrl)) {
      throw new Error(`无效的接口地址：${redactUrlForError(rawUrl)}`);
    }
    const baseUrl = sanitizeBaseUrl(rawUrl);
    const model = input.model !== undefined
      ? input.model.trim()
      : (existing?.model ?? (cap === 'decision' ? DEFAULT_DECISION_MODEL : ''));
    if (!baseUrl) throw new Error('请填写接口地址');
    if (!model) throw new Error('请填写模型名称');

    const name = input.name !== undefined && input.name.trim()
      ? input.name.trim().slice(0, 64)
      : (existing?.name || model);
    const enabled = typeof input.enabled === 'boolean' ? input.enabled : (existing?.enabled ?? true);

    if (typeof input.apiKey === 'string') sanitizeSecret(input.apiKey);

    const profile: ModelProfile = {
      id,
      name,
      capability: cap,
      enabled,
      baseUrl,
      model,
    };
    if (cap === 'chat') {
      profile.thinking = typeof input.thinking === 'boolean' ? input.thinking : Boolean(existing?.thinking);
    } else if (cap === 'embedding') {
      profile.dimensions = sanitizeDimensions(input.dimensions, existing?.dimensions ?? null);
    } else {
      profile.imageResolution = sanitizeImageResolution(input.imageResolution, existing?.imageResolution ?? 'low');
      profile.reusePrimaryGeminiKey = typeof input.reusePrimaryGeminiKey === 'boolean'
        ? input.reusePrimaryGeminiKey
        : Boolean(existing?.reusePrimaryGeminiKey);
    }

    // Persist secret first so a validation failure never leaves config partially committed.
    const envKey = profileSecretEnvKey(id);
    if (input.clearApiKey) {
      this.envStore.set(envKey, null);
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      this.envStore.set(envKey, sanitizeSecret(input.apiKey));
    }

    const nextProfiles = [...this.settings.profiles];
    if (existingIdx >= 0) nextProfiles[existingIdx] = profile;
    else nextProfiles.push(profile);

    const nextBindings = { ...this.settings.bindings };
    if (!enabled) {
      for (const decl of MODEL_SLOTS) {
        if (nextBindings[decl.id] === id) nextBindings[decl.id] = decl.defaultProfileId;
      }
    }

    this.persistSettings({
      ...this.settings,
      profiles: nextProfiles,
      bindings: nextBindings,
    });
    return { view: this.getPublicView(), profile };
  }

  deleteProfile(idRaw: string): ModelPoolPublicView {
    const id = idRaw.trim();
    const exists = this.settings.profiles.some((p) => p.id === id);
    if (!exists) return this.getPublicView();
    const nextProfiles = this.settings.profiles.filter((p) => p.id !== id);
    const nextBindings = { ...this.settings.bindings };
    for (const decl of MODEL_SLOTS) {
      if (nextBindings[decl.id] === id) nextBindings[decl.id] = decl.defaultProfileId;
    }
    this.envStore.set(profileSecretEnvKey(id), null);
    this.persistSettings({
      ...this.settings,
      profiles: nextProfiles,
      bindings: nextBindings,
    });
    return this.getPublicView();
  }

  bindSlot(slot: ModelSlotId, profileIdRaw: string | null): ModelPoolPublicView {
    const decl = getModelSlotDecl(slot);
    const profileId = typeof profileIdRaw === 'string' && profileIdRaw.trim() ? profileIdRaw.trim() : null;
    if (profileId === null) {
      if (decl.capability === 'chat') {
        throw new Error('对话槽位不能清空，请至少选择跟随主模型');
      }
    } else if (profileId === PRIMARY_CHAT_PROFILE_ID) {
      if (decl.capability !== 'chat') {
        throw new Error('仅对话槽位可跟随主模型');
      }
    } else {
      const target = this.settings.profiles.find((p) => p.id === profileId);
      if (!target) throw new Error('目标模型档案不存在');
      if (!target.enabled) throw new Error('目标模型档案已停用');
      if (target.capability !== decl.capability) {
        throw new Error(`模型能力不匹配：该槽位需要 ${decl.capability}，所选档案为 ${target.capability}`);
      }
    }
    const nextBindings = { ...this.settings.bindings, [slot]: profileId };
    this.persistSettings({
      ...this.settings,
      bindings: nextBindings,
    });
    return this.getPublicView();
  }

  onChange(listener: (next: ModelPoolSettings) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private resolveSecretForProfile(profile: ModelProfile, draft?: ModelProfileUpsertInput): string {
    if (draft?.clearApiKey) return '';
    if (typeof draft?.apiKey === 'string' && draft.apiKey.trim()) {
      return sanitizeSecret(draft.apiKey);
    }
    if (profile.capability === 'decision' && (draft?.reusePrimaryGeminiKey ?? profile.reusePrimaryGeminiKey)) {
      return this.readPrimaryGeminiCreds?.()?.apiKey ?? '';
    }
    if (this.settings.profiles.some((p) => p.id === profile.id)) {
      return this.getProfileSecret(profile.id);
    }
    return '';
  }

  resolveChat(slot: ChatSlotId): ResolvedChatEndpoint | null {
    const bound = this.getBoundProfileId(slot);
    if (bound && bound !== PRIMARY_CHAT_PROFILE_ID) {
      const p = this.settings.profiles.find((item) => item.id === bound);
      if (p && p.enabled && p.capability === 'chat' && p.baseUrl && p.model) {
        return {
          profileId: p.id,
          source: 'custom',
          baseUrl: p.baseUrl,
          model: p.model,
          apiKey: this.resolveSecretForProfile(p),
          thinking: Boolean(p.thinking),
        };
      }
    }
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

  resolveEmbedding(slot: EmbeddingSlotId = 'memory.embedding'): ResolvedEmbeddingEndpoint | null {
    const bound = this.getBoundProfileId(slot);
    if (!bound) return null;
    const p = this.settings.profiles.find((item) => item.id === bound);
    if (!p || !p.enabled || p.capability !== 'embedding' || !p.baseUrl || !p.model) return null;
    return {
      profileId: p.id,
      baseUrl: p.baseUrl,
      model: p.model,
      apiKey: this.resolveSecretForProfile(p),
      dimensions: p.dimensions ?? null,
    };
  }

  resolveDecision(slot: DecisionSlotId): ResolvedDecisionEndpoint | null {
    const bound = this.getBoundProfileId(slot);
    if (!bound) return null;
    const p = this.settings.profiles.find((item) => item.id === bound);
    if (!p || !p.enabled || p.capability !== 'decision' || !p.baseUrl || !p.model) return null;
    const apiKey = this.resolveSecretForProfile(p);
    if (!apiKey && p.reusePrimaryGeminiKey) return null;
    return {
      profileId: p.id,
      baseUrl: p.baseUrl,
      model: p.model,
      apiKey,
      imageResolution: p.imageResolution ?? 'low',
    };
  }

  /** Resolves a saved profile or unsaved draft for isolated connectivity probing. */
  resolveProfileForTest(
    target: string | ModelProfileUpsertInput,
  ):
    | { capability: 'chat'; endpoint: ResolvedChatEndpoint }
    | { capability: 'embedding'; endpoint: ResolvedEmbeddingEndpoint }
    | { capability: 'decision'; endpoint: ResolvedDecisionEndpoint }
    | { error: string } {
    if (target === PRIMARY_CHAT_PROFILE_ID) {
      const primary = this.readPrimary?.();
      if (!primary || primary.available === false || !primary.model?.trim()) {
        return { error: '主模型未就绪，请先在首页配置主模型与密钥' };
      }
      const cleanUrl = primary.baseUrl ? sanitizeBaseUrl(primary.baseUrl) : undefined;
      return {
        capability: 'chat',
        endpoint: {
          profileId: PRIMARY_CHAT_PROFILE_ID,
          source: 'inherit',
          model: primary.model.trim(),
          thinking: this.settings.primaryThinking,
          ...(cleanUrl ? { baseUrl: cleanUrl } : {}),
          ...(primary.apiKey !== undefined ? { apiKey: primary.apiKey } : {}),
          ...(primary.kind ? { providerKind: primary.kind } : {}),
          ...(primary.providerName ? { providerName: primary.providerName } : {}),
        },
      };
    }

    let profile: ModelProfile | null = null;
    let draft: ModelProfileUpsertInput | undefined;
    if (typeof target === 'string') {
      profile = this.getProfile(target);
      if (!profile) return { error: '模型档案不存在' };
    } else {
      draft = target;
      const cap = sanitizeCapability(target.capability);
      if (!cap) return { error: '无效的模型能力类型' };
      let existingRaw: ModelProfile | null = null;
      if (target.id) {
        try {
          existingRaw = this.getProfile(sanitizeProfileId(target.id));
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      }
      if (existingRaw && existingRaw.capability !== cap) {
        return { error: '模型档案能力类型与当前表单不匹配' };
      }
      const existing = existingRaw;
      const rawUrl = target.baseUrl !== undefined
        ? target.baseUrl
        : (existing?.baseUrl ?? (cap === 'decision' ? DEFAULT_DECISION_BASE_URL : ''));
      if (typeof rawUrl === 'string' && rawUrl.trim() && !sanitizeBaseUrl(rawUrl)) {
        return { error: `无效的接口地址：${redactUrlForError(rawUrl)}` };
      }
      const baseUrl = sanitizeBaseUrl(rawUrl);
      const model = target.model !== undefined
        ? target.model.trim()
        : (existing?.model ?? (cap === 'decision' ? DEFAULT_DECISION_MODEL : ''));
      if (!baseUrl || !model) return { error: '接口地址或模型名称未填写完整' };
      if (typeof target.apiKey === 'string') {
        try {
          sanitizeSecret(target.apiKey);
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      }
      profile = {
        id: existing?.id ?? '__draft__',
        name: target.name?.trim() || existing?.name || model,
        capability: cap,
        enabled: true,
        baseUrl,
        model,
        ...(cap === 'chat' ? { thinking: typeof target.thinking === 'boolean' ? target.thinking : Boolean(existing?.thinking) } : {}),
        ...(cap === 'embedding' ? { dimensions: sanitizeDimensions(target.dimensions, existing?.dimensions ?? null) } : {}),
        ...(cap === 'decision' ? {
          imageResolution: sanitizeImageResolution(target.imageResolution, existing?.imageResolution ?? 'low'),
          reusePrimaryGeminiKey: typeof target.reusePrimaryGeminiKey === 'boolean'
            ? target.reusePrimaryGeminiKey
            : Boolean(existing?.reusePrimaryGeminiKey),
        } : {}),
      };
    }

    if (!profile.baseUrl || !profile.model) {
      return { error: '接口地址或模型名称未填写完整' };
    }
    const apiKey = this.resolveSecretForProfile(profile, draft);
    if (profile.capability === 'chat') {
      return {
        capability: 'chat',
        endpoint: {
          profileId: profile.id,
          source: 'custom',
          baseUrl: profile.baseUrl,
          model: profile.model,
          apiKey,
          thinking: Boolean(profile.thinking),
        },
      };
    }
    if (profile.capability === 'embedding') {
      return {
        capability: 'embedding',
        endpoint: {
          profileId: profile.id,
          baseUrl: profile.baseUrl,
          model: profile.model,
          apiKey,
          dimensions: profile.dimensions ?? null,
        },
      };
    }
    if (!apiKey && profile.reusePrimaryGeminiKey) {
      return { error: '主模型未配置可用的 Gemini 密钥，请取消复用并填写 API Key' };
    }
    return {
      capability: 'decision',
      endpoint: {
        profileId: profile.id,
        baseUrl: profile.baseUrl,
        model: profile.model,
        apiKey,
        imageResolution: profile.imageResolution ?? 'low',
      },
    };
  }
}
