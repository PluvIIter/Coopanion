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
  PROTOCOLS,
  chatgptEntry,
  connectionVendor,
  endpointName,
  siteOf,
  vendorEntry,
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

export interface ConnectVendorOptions {
  /** Custom base URL (e.g. relay / OneAPI / NewAPI). Empty string resets to the vendor's official URL. */
  baseUrl?: string;
  /** Optional protocol override ('responses' | 'chat' | 'anthropic' | 'gemini'). Empty string resets to vendor default. */
  protocol?: Protocol | '';
}

export interface VendorEndpointSnapshot {
  exists: boolean;
  baseUrl: string;
  customBaseUrl: string;
  protocol: Protocol | '';
  model: string;
  hasSecret: boolean;
}

function normalizeCustomBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('接口地址格式不正确，请填写完整的 http:// 或 https:// 地址');
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') {
    throw new Error('接口地址必须以 http:// 或 https:// 开头');
  }
  if (parsed.username || parsed.password) {
    throw new Error('接口地址不能包含内嵌账号密码');
  }
  return trimmed;
}

/** Reads the saved configuration of `vendor` on `region` so the Start page can pre-fill custom relay URL & protocol. */
export async function readVendorEndpoint(call: WebUiCall, vendor: Vendor, region: Region = 'cn'): Promise<VendorEndpointSnapshot> {
  const site = siteOf(vendor, region);
  const name = endpointName(vendor, region);
  try {
    const d = await call<Detail>(`/api/providers/${encodeURIComponent(name)}`);
    const savedUrl = typeof d.entry?.baseUrl === 'string' ? d.entry.baseUrl.trim().replace(/\/+$/, '') : site.baseUrl;
    const isCustom = Boolean(savedUrl && savedUrl !== site.baseUrl);
    const rawProto = (d.entry?.options as Record<string, unknown> | undefined)?.protocol;
    const validProto = typeof rawProto === 'string' && PROTOCOLS.includes(rawProto as Protocol) ? (rawProto as Protocol) : '';
    const specModel = typeof (d.entry?.spec as Record<string, unknown> | undefined)?.model === 'string'
      ? String((d.entry.spec as Record<string, unknown>).model).trim()
      : '';
    return {
      exists: true,
      baseUrl: savedUrl || site.baseUrl,
      customBaseUrl: isCustom ? savedUrl : '',
      // Show explicit override only when it differs from the vendor's native protocol (keeps UI clean as "自动")
      protocol: validProto && validProto !== site.protocol ? validProto : '',
      model: specModel || vendor.model,
      hasSecret: d.secretConfigured !== undefined && d.secretConfigured !== 'none',
    };
  } catch {
    return {
      exists: false,
      baseUrl: site.baseUrl,
      customBaseUrl: '',
      protocol: '',
      model: vendor.model,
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

/** Tests the endpoint `name` as it is saved. */
export async function testEndpoint(call: WebUiCall, name: string): Promise<ConnectResult> {
  try {
    const r = await call<TestReply>(`/api/providers/${encodeURIComponent(name)}/test`, {});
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
    const customUrl = opts?.baseUrl !== undefined ? normalizeCustomBaseUrl(opts.baseUrl) : undefined;
    const explicitProtocol: Protocol | '' | undefined = opts?.protocol !== undefined
      ? (opts.protocol === '' ? '' : (PROTOCOLS.includes(opts.protocol) ? opts.protocol : undefined))
      : undefined;
    const list = await call<{ providers: Array<{ name: string }> }>('/api/providers');
    if (list.providers.some((p) => p.name === name)) {
      const d = await call<Detail>(`/api/providers/${encodeURIComponent(name)}`);
      const entry: Record<string, unknown> = { ...d.entry };
      if (typed) {
        entry.spec = { ...(d.entry.spec as Record<string, unknown> | undefined), model: typed };
        entry.multimodal = (vendor.vision ?? []).includes(typed);
      }
      if (customUrl !== undefined) {
        entry.baseUrl = customUrl || site.baseUrl;
      }
      if (customUrl !== undefined || explicitProtocol !== undefined) {
        const finalUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.trim().replace(/\/+$/, '') : site.baseUrl;
        const options = { ...((d.entry.options as Record<string, unknown> | undefined) ?? {}) };
        if (explicitProtocol) {
          options.protocol = explicitProtocol;
        } else if (explicitProtocol === '') {
          if (finalUrl !== site.baseUrl) options.protocol = site.protocol;
          else delete options.protocol;
        } else if (finalUrl !== site.baseUrl && !options.protocol) {
          options.protocol = site.protocol;
        } else if (finalUrl === site.baseUrl && options.protocol === site.protocol) {
          delete options.protocol;
        }
        entry.options = options;
      }
      await call(`/api/providers/${encodeURIComponent(name)}/save`, { name: d.name, entry, expectedRevision: d.revision, secretValue });
    } else {
      const overrides = (customUrl || explicitProtocol)
        ? {
          ...(customUrl ? { baseUrl: customUrl } : {}),
          ...(explicitProtocol ? { protocol: explicitProtocol } : {}),
        }
        : undefined;
      await call('/api/providers', { name, entry: vendorEntry(vendor, typed || vendor.model, region, overrides), secretValue });
    }
  } catch (err) {
    return { ok: false, ms: null, why: errText(err) };
  }
  return testAndStart(call, name);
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
        const entry = { ...d.entry, spec: { ...spec, model: first }, multimodal: (CHATGPT.vision ?? []).includes(first) };
        await call(`/api/providers/${encodeURIComponent(name)}/save`, { name: d.name, entry, expectedRevision: d.revision });
      }
    }
  } catch (err) {
    return { ok: false, ms: null, why: errText(err) };
  }
  return testAndStart(call, name);
}
