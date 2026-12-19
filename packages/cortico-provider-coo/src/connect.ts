/**
 * Connecting a service through the provider routes of Cortico's WebUI, as the app's guide and its
 * Start page do: each service gets its own endpoint for each of its platforms (`endpointName`), so
 * switching back and forth keeps each key. A ChatGPT plan is signed in instead (`connectChatGPT`),
 * through the `chatgpt` module's WebUI panel methods. `call` is the caller's way to reach the WebUI routes (fetch in the Core, the
 * settings window's own api in the browser); nothing here imports Node or the DOM.
 */
import {
  CHATGPT,
  CHATGPT_MODULE,
  GEMINI_MEDIA_RESOLUTIONS,
  GEMINI_SAFETY_MODES,
  PROTOCOLS,
  chatgptEntry,
  connectionVendor,
  endpointName,
  isLikelyVisionModel,
  localized,
  siteOf,
  vendorEntry,
  type GeminiMediaResolution,
  type GeminiSafetyMode,
  type Language,
  type Localized,
  type Protocol,
  type Region,
  type Vendor,
} from './vendors.ts';

/** GET when `body` is left out, POST otherwise; throws on an error status. */
export type WebUiCall = <T>(path: string, body?: unknown) => Promise<T>;

export interface Connection {
  /** The active endpoint has its model and key and its module is available. */
  ready: boolean;
  /** Which service the active endpoint is, when it is one of these. */
  vendor: Vendor | null;
  /** Which of the service's platforms; null for a service with one platform. */
  region: Region | null;
  model: string;
}

export interface ConnectResult { ok: boolean; why: string | null; ms: number | null }

interface Status { modelConnection?: { name?: string; ready: boolean; model: string | null; module?: string; baseUrl?: string } | null }
interface Detail { name: string; entry: Record<string, unknown>; revision: string; secretConfigured?: string }
interface TestReply { ok?: boolean; elapsedMs?: number; error?: string; status?: number; hint?: string }

export type ReasoningLevel = string;
export const REASONING_PRESETS: readonly string[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export interface ConnectVendorOptions {
  /** Custom base URL (e.g. relay / OneAPI / NewAPI). Empty string resets to the vendor's official URL. */
  baseUrl?: string;
  /** Optional protocol override ('responses' | 'chat' | 'anthropic' | 'gemini'). Empty string resets to vendor default. */
  protocol?: Protocol | '';
  /** Optional reasoning / thinking effort level ('off' | 'low' | 'medium' | 'high' | 'max'). */
  reasoningEffort?: ReasoningLevel;
  /** Gemini native safety filter preset. */
  safetyMode?: GeminiSafetyMode;
  /** Gemini native media resolution preset. */
  mediaResolution?: GeminiMediaResolution;
  /** Gemini native inline Google Search Grounding toggle. */
  googleSearch?: boolean;
  /** Gemini native inline URL Context toggle. */
  urlContext?: boolean;
  /** Language for validation error messages. */
  language?: Language;
}

const URL_ERRORS: Record<'invalid' | 'scheme' | 'credentials', Localized> = {
  invalid: {
    zh: '接口地址格式不正确，请填写完整的 http:// 或 https:// 地址',
    'zh-Hant': 'API 位址格式不正確，請填寫完整的 http:// 或 https:// 位址',
    en: 'Invalid base URL; enter a full http:// or https:// address',
    ja: 'ベース URL の形式が正しくありません。http:// または https:// から始まる完全なアドレスを入力してください',
    ko: '기본 URL 형식이 올바르지 않습니다. 전체 http:// 또는 https:// 주소를 입력하세요',
    fr: 'Format d’URL de base invalide ; saisissez une adresse http:// ou https:// complète',
    de: 'Ungültige Basis-URL; gib eine vollständige http://- oder https://-Adresse ein',
    'es-419': 'Formato de URL base no válido; ingresa una dirección http:// o https:// completa',
    'pt-BR': 'Formato de URL base inválido; informe um endereço http:// ou https:// completo',
    it: 'Formato URL di base non valido; inserisci un indirizzo http:// o https:// completo',
    ru: 'Некорректный формат базового URL; укажите полный адрес http:// или https://',
  },
  scheme: {
    zh: '接口地址必须以 http:// 或 https:// 开头',
    'zh-Hant': 'API 位址必須以 http:// 或 https:// 開頭',
    en: 'The base URL must start with http:// or https://',
    ja: 'ベース URL は http:// または https:// で始める必要があります',
    ko: '기본 URL은 http:// 또는 https://로 시작해야 합니다',
    fr: 'L’URL de base doit commencer par http:// ou https://',
    de: 'Die Basis-URL muss mit http:// oder https:// beginnen',
    'es-419': 'La URL base debe comenzar con http:// o https://',
    'pt-BR': 'A URL base deve começar com http:// ou https://',
    it: 'L’URL di base deve iniziare con http:// o https://',
    ru: 'Базовый URL должен начинаться с http:// или https://',
  },
  credentials: {
    zh: '接口地址不能包含内嵌账号密码',
    'zh-Hant': 'API 位址不能包含內嵌帳號密碼',
    en: 'The base URL must not include embedded credentials',
    ja: 'ベース URL に認証情報を含めることはできません',
    ko: '기본 URL에는 인증 정보를 포함할 수 없습니다',
    fr: 'L’URL de base ne doit pas contenir d’identifiants intégrés',
    de: 'Die Basis-URL darf keine eingebetteten Zugangsdaten enthalten',
    'es-419': 'La URL base no debe incluir credenciales integradas',
    'pt-BR': 'A URL base não pode incluir credenciais incorporadas',
    it: 'L’URL di base non deve contenere credenziali incorporate',
    ru: 'Базовый URL не должен содержать встроенные учётные данные',
  },
};

export interface VendorEndpointSnapshot {
  exists: boolean;
  baseUrl: string;
  customBaseUrl: string;
  protocol: Protocol | '';
  model: string;
  reasoningEffort: ReasoningLevel;
  safetyMode: GeminiSafetyMode;
  mediaResolution: GeminiMediaResolution;
  googleSearch: boolean;
  urlContext: boolean;
  hasSecret: boolean;
}

function normalizeCustomBaseUrl(raw: string, language: Language = 'en'): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(localized(URL_ERRORS.invalid, language));
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') {
    throw new Error(localized(URL_ERRORS.scheme, language));
  }
  if (parsed.username || parsed.password) {
    throw new Error(localized(URL_ERRORS.credentials, language));
  }
  if (parsed.search || parsed.hash) {
    throw new Error(localized(URL_ERRORS.invalid, language));
  }
  return trimmed;
}

/** Reads the saved configuration of `vendor` on `region` so the Start page can pre-fill custom relay URL, protocol, thinking & Gemini native options. */
export async function readVendorEndpoint(call: WebUiCall, vendor: Vendor, region: Region = 'cn'): Promise<VendorEndpointSnapshot> {
  const site = siteOf(vendor, region);
  const name = endpointName(vendor, region);
  const defaultLevel: ReasoningLevel = (vendor.defaultEffort && vendor.defaultEffort !== 'none') ? vendor.defaultEffort : 'high';
  try {
    const d = await call<Detail>(`/api/providers/${encodeURIComponent(name)}`);
    const savedUrl = typeof d.entry?.baseUrl === 'string' ? d.entry.baseUrl.trim().replace(/\/+$/, '') : site.baseUrl;
    const isCustom = Boolean(savedUrl && savedUrl !== site.baseUrl);
    const opts = (d.entry?.options as Record<string, unknown> | undefined) ?? {};
    const rawProto = opts.protocol;
    const validProto = typeof rawProto === 'string' && PROTOCOLS.includes(rawProto as Protocol) ? (rawProto as Protocol) : '';
    const spec = (d.entry?.spec as Record<string, unknown> | undefined) ?? {};
    const specModel = typeof spec.model === 'string' ? spec.model.trim() : '';
    let reasoningEffort: ReasoningLevel = defaultLevel;
    if (spec.thinking === false) {
      reasoningEffort = 'none';
    } else if (typeof spec.reasoningEffort === 'string' && spec.reasoningEffort.trim()) {
      reasoningEffort = spec.reasoningEffort.trim();
    }
    const safetyMode: GeminiSafetyMode = opts.safetyMode === 'relaxed' ? 'relaxed' : 'default';
    const rawRes = opts.mediaResolution;
    const mediaResolution: GeminiMediaResolution = typeof rawRes === 'string' && GEMINI_MEDIA_RESOLUTIONS.includes(rawRes as GeminiMediaResolution)
      ? (rawRes as GeminiMediaResolution)
      : 'default';
    return {
      exists: true,
      baseUrl: savedUrl || site.baseUrl,
      customBaseUrl: isCustom ? savedUrl : '',
      // Show explicit override only when it differs from the vendor's native protocol (keeps UI clean as "自动")
      protocol: validProto && validProto !== site.protocol ? validProto : '',
      model: specModel || vendor.model,
      reasoningEffort,
      safetyMode,
      mediaResolution,
      googleSearch: opts.googleSearch === true,
      urlContext: opts.urlContext === true,
      hasSecret: d.secretConfigured !== undefined && d.secretConfigured !== 'none',
    };
  } catch {
    return {
      exists: false,
      baseUrl: site.baseUrl,
      customBaseUrl: '',
      protocol: '',
      model: vendor.model,
      reasoningEffort: defaultLevel,
      safetyMode: 'default',
      mediaResolution: 'default',
      googleSearch: false,
      urlContext: false,
      hasSecret: false,
    };
  }
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function currentConnection(call: WebUiCall): Promise<Connection> {
  const mc = (await call<Status>('/api/status').catch(() => null))?.modelConnection;
  const at = mc ? connectionVendor(mc) : null;
  return { ready: !!mc?.ready, vendor: at?.vendor ?? null, region: at?.region ?? null, model: mc?.model ?? '' };
}

/** Tests the endpoint `name` as it is saved, or probes an unsaved `draft` before committing it. */
export async function testEndpoint(
  call: WebUiCall,
  name: string,
  draft?: { entry: Record<string, unknown>; secretValue?: string },
): Promise<ConnectResult> {
  try {
    const r = await call<TestReply>(`/api/providers/${encodeURIComponent(name)}/test`, draft ?? {});
    const ok = r?.ok !== false && !r?.error;
    return { ok, ms: typeof r?.elapsedMs === 'number' ? Math.round(r.elapsedMs) : null, why: ok ? null : r?.hint ?? r?.error ?? `HTTP ${r?.status ?? '?'}` };
  } catch (err) {
    return { ok: false, ms: null, why: errText(err) };
  }
}

/**
 * Saves `key` and `model` for `vendor` on `region` (creating its endpoint the first time), tests it,
 * and once the test passes makes it the active endpoint and resumes the run, which starts paused
 * without a key. An empty `key` keeps the one the endpoint has; a new endpoint needs one. An empty
 * `model` keeps the endpoint's model, or takes the service's default for a new endpoint. `region`
 * matters only for a service with a platform per region.
 */
export async function connectVendor(
  call: WebUiCall,
  vendor: Vendor,
  key: string,
  model = '',
  region: Region = 'cn',
  opts?: ConnectVendorOptions,
): Promise<ConnectResult> {
  const secretValue = key.trim() || undefined;
  const typed = model.trim();
  const name = endpointName(vendor, region);
  const site = siteOf(vendor, region);
  try {
    const language: Language = opts?.language ?? (region === 'cn' ? 'zh' : 'en');
    const customUrl = opts?.baseUrl !== undefined ? normalizeCustomBaseUrl(opts.baseUrl, language) : undefined;
    const explicitProtocol: Protocol | '' | undefined = opts?.protocol !== undefined
      ? (opts.protocol === '' ? '' : (PROTOCOLS.includes(opts.protocol) ? opts.protocol : undefined))
      : undefined;
    const list = await call<{ providers: Array<{ name: string }> }>('/api/providers');
    const hasNativeOptionPatch = opts !== undefined && (
      opts.safetyMode !== undefined
      || opts.mediaResolution !== undefined
      || opts.googleSearch !== undefined
      || opts.urlContext !== undefined
    );
    if (list.providers.some((p) => p.name === name)) {
      const d = await call<Detail>(`/api/providers/${encodeURIComponent(name)}`);
      const entry: Record<string, unknown> = { ...d.entry };
      if (typed || opts?.reasoningEffort !== undefined) {
        const prevSpec = (d.entry.spec as Record<string, unknown> | undefined) ?? {};
        const nextSpec: Record<string, unknown> = { ...prevSpec };
        if (typed) {
          const prevModel = typeof prevSpec.model === 'string' ? prevSpec.model.trim() : '';
          nextSpec.model = typed;
          entry.multimodal = typed === prevModel && typeof d.entry.multimodal === 'boolean'
            ? d.entry.multimodal
            : isLikelyVisionModel(vendor, typed);
        }
        if (opts?.reasoningEffort !== undefined) {
          const eff = opts.reasoningEffort.trim();
          const lower = eff.toLowerCase();
          if (lower === 'off' || lower === 'none') {
            nextSpec.thinking = false;
            delete nextSpec.reasoningEffort;
          } else if (eff) {
            nextSpec.thinking = true;
            nextSpec.reasoningEffort = eff;
          } else {
            nextSpec.thinking = true;
            delete nextSpec.reasoningEffort;
          }
        }
        entry.spec = nextSpec;
      }
      if (customUrl !== undefined) {
        entry.baseUrl = customUrl || site.baseUrl;
      }
      if (customUrl !== undefined || explicitProtocol !== undefined || hasNativeOptionPatch) {
        const finalUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.trim().replace(/\/+$/, '') : site.baseUrl;
        const options = { ...((d.entry.options as Record<string, unknown> | undefined) ?? {}) };
        if (explicitProtocol) {
          options.protocol = explicitProtocol;
        } else if (explicitProtocol === '') {
          if (finalUrl !== site.baseUrl) options.protocol = site.protocol;
          else delete options.protocol;
        } else if (customUrl === '') {
          delete options.protocol;
        } else if (customUrl !== undefined && finalUrl !== site.baseUrl && !options.protocol) {
          options.protocol = site.protocol;
        } else if (customUrl !== undefined && finalUrl === site.baseUrl && options.protocol === site.protocol) {
          delete options.protocol;
        }
        const effectiveProtocol = (typeof options.protocol === 'string' && options.protocol ? options.protocol : site.protocol) as Protocol;
        if (effectiveProtocol === 'gemini') {
          if (opts?.safetyMode !== undefined && GEMINI_SAFETY_MODES.includes(opts.safetyMode)) {
            if (opts.safetyMode === 'relaxed') options.safetyMode = 'relaxed';
            else delete options.safetyMode;
          }
          if (opts?.mediaResolution !== undefined && GEMINI_MEDIA_RESOLUTIONS.includes(opts.mediaResolution)) {
            if (opts.mediaResolution !== 'default') options.mediaResolution = opts.mediaResolution;
            else delete options.mediaResolution;
          }
          if (opts?.googleSearch !== undefined) {
            if (opts.googleSearch) options.googleSearch = true;
            else delete options.googleSearch;
          }
          if (opts?.urlContext !== undefined) {
            if (opts.urlContext) options.urlContext = true;
            else delete options.urlContext;
          }
        } else {
          delete options.safetyMode;
          delete options.mediaResolution;
          delete options.googleSearch;
          delete options.urlContext;
        }
        entry.options = options;
      }
      // Probe the candidate draft BEFORE saving so a mistyped relay URL or bad key never corrupts a live endpoint
      const probe = await testEndpoint(call, name, { entry, ...(secretValue ? { secretValue } : {}) });
      if (!probe.ok) return probe;
      await call(`/api/providers/${encodeURIComponent(name)}/save`, { name: d.name, entry, expectedRevision: d.revision, secretValue });
      try {
        await call(`/api/providers/${encodeURIComponent(name)}/activate`, {});
        await call('/api/run/resume', {});
      } catch (err) {
        return { ok: false, ms: probe.ms, why: errText(err) };
      }
      return probe;
    } else {
      const overrides = (customUrl || explicitProtocol || opts?.reasoningEffort || hasNativeOptionPatch)
        ? {
          ...(customUrl ? { baseUrl: customUrl } : {}),
          ...(explicitProtocol ? { protocol: explicitProtocol } : {}),
          ...(typeof opts?.reasoningEffort === 'string' && opts.reasoningEffort.trim() ? { reasoningEffort: opts.reasoningEffort.trim() } : {}),
          ...(opts?.safetyMode && GEMINI_SAFETY_MODES.includes(opts.safetyMode) ? { safetyMode: opts.safetyMode } : {}),
          ...(opts?.mediaResolution && GEMINI_MEDIA_RESOLUTIONS.includes(opts.mediaResolution) ? { mediaResolution: opts.mediaResolution } : {}),
          ...(opts?.googleSearch !== undefined ? { googleSearch: opts.googleSearch } : {}),
          ...(opts?.urlContext !== undefined ? { urlContext: opts.urlContext } : {}),
        }
        : undefined;
      const entry = vendorEntry(vendor, typed || vendor.model, region, overrides);
      // Probe the candidate draft BEFORE creating on disk so a bad key or mistyped relay URL never pollutes config/.env
      const probe = await testEndpoint(call, name, { entry, ...(secretValue ? { secretValue } : {}) });
      if (!probe.ok) return probe;
      await call('/api/providers', { name, entry, secretValue });
      try {
        await call(`/api/providers/${encodeURIComponent(name)}/activate`, {});
        await call('/api/run/resume', {});
      } catch (err) {
        return { ok: false, ms: probe.ms, why: errText(err) };
      }
      return probe;
    }
  } catch (err) {
    return { ok: false, ms: null, why: errText(err) };
  }
}

/** Tests the endpoint `name` and, once the test passes, makes it the active endpoint and resumes the run. */
async function testAndStart(call: WebUiCall, name: string): Promise<ConnectResult> {
  const r = await testEndpoint(call, name);
  if (!r.ok) return r;
  try {
    await call(`/api/providers/${encodeURIComponent(name)}/activate`, {});
    await call('/api/run/resume', {});
  } catch (err) {
    return { ok: false, ms: r.ms, why: errText(err) };
  }
  return r;
}

/** A ChatGPT endpoint's sign-in as its `state` method reports it (`SignInStatus` in chatgpt/auth.ts). */
export interface SignInState {
  signedIn: boolean;
  email: string | null;
  phase: 'idle' | 'waiting' | 'done' | 'failed';
  reason: string | null;
  /** The plan's models, once a sign-in is done. */
  models?: string[];
}

/** The WebUI panel of the `chatgpt` module's sign-in methods. */
export const SIGN_IN_PANEL = 'chatgpt';

/** The WebUI route of a sign-in method of the `chatgpt` module. */
const signInRoute = (method: string) => `/api/webui/providers/${encodeURIComponent(`llm:${CHATGPT_MODULE}`)}/panels/${SIGN_IN_PANEL}/${method}`;

export const chatgptState = (call: WebUiCall, name: string) => call<SignInState>(signInRoute('state'), { args: [name] });

/** Revokes and removes the tokens of the ChatGPT endpoint `name`. */
export const signOutChatGPT = (call: WebUiCall, name: string) => call<SignInState>(signInRoute('signOut'), { args: [name] });

/** How often a sign-in under way is looked at. */
const SIGN_IN_POLL_MS = 1000;

const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((done, fail) => {
  if (signal?.aborted) return fail(new Error('cancelled'));
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); fail(new Error('cancelled')); }, { once: true });
});

interface SignInOptions { signal?: AbortSignal; pollMs?: number }

/**
 * Signs the saved ChatGPT endpoint `name` in: `open` takes the authorization URL to the system
 * browser, and the sign-in is looked at until the browser comes back, it fails or times out
 * (`SIGN_IN_MS` in chatgpt/auth.ts), or `signal` aborts the wait (which throws).
 */
export async function signInChatGPT(call: WebUiCall, name: string, open: (url: string) => void, opts: SignInOptions = {}): Promise<SignInState> {
  const { url } = await call<{ url: string }>(signInRoute('signIn'), { args: [name] });
  open(url);
  let state: SignInState;
  do {
    await wait(opts.pollMs ?? SIGN_IN_POLL_MS, opts.signal);
    state = await chatgptState(call, name);
  } while (state.phase === 'waiting');
  return state;
}

/**
 * Signs the ChatGPT endpoint `name` in (`signInChatGPT`), creating the app's endpoint the first time,
 * and once it is in and its test passes makes it active and resumes the run. When the plan's model
 * list leaves out the endpoint's model, the endpoint takes the first model it lists.
 */
export async function connectChatGPT(call: WebUiCall, open: (url: string) => void, opts: SignInOptions & { name?: string } = {}): Promise<ConnectResult> {
  const name = opts.name ?? endpointName(CHATGPT, 'cn');
  try {
    const list = await call<{ providers: Array<{ name: string }> }>('/api/providers');
    if (!list.providers.some((p) => p.name === name)) await call('/api/providers', { name, entry: chatgptEntry() });
    const state = await signInChatGPT(call, name, open, opts);
    if (state.phase !== 'done' || !state.signedIn) return { ok: false, ms: null, why: state.reason ?? state.phase };
    const first = state.models?.[0];
    if (first) {
      const d = await call<Detail>(`/api/providers/${encodeURIComponent(name)}`);
      const spec = d.entry.spec as Record<string, unknown> | undefined;
      if (!state.models!.includes(String(spec?.model ?? ''))) {
        const entry = { ...d.entry, spec: { ...spec, model: first }, multimodal: isLikelyVisionModel(CHATGPT, first) };
        await call(`/api/providers/${encodeURIComponent(name)}/save`, { name: d.name, entry, expectedRevision: d.revision });
      }
    }
  } catch (err) {
    return { ok: false, ms: null, why: errText(err) };
  }
  return testAndStart(call, name);
}
