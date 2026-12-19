/**
 * Cortico World extension: `world:web-search`.
 *
 * - When `enabled === false`, `tools()` returns `[]` for zero tool overhead.
 * - Engines:
 *   1. `gemini_google`: isolated Gemini `generateContent` request with `tools: [{ googleSearch: {} }]`
 *      (and `{ urlContext: {} }` for `web_fetch`).
 *   2. `deepseek_search`: OpenAI-compatible search (`enable_search: true` | `:online` suffix | `web_search_options` | `plain`),
 *      omitting `temperature`.
 *   3. `tavily` | `bocha` | `searxng`: standard search engine APIs.
 * - API keys are stored in `<deployDir>/.env.companion` (mode 0600 on POSIX), never in JSON config files.
 */
import { lookup as dnsLookupNative } from 'node:dns/promises';
import { mkdirSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { Agent as UndiciAgent, fetch as undiciFetch } from 'undici';
import type { Language } from 'cortico/core/language.ts';
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { describeTools, type WorldContext, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import { geminiThinkingConfig } from 'cortico-provider-coo';
import { CompanionEnvStore, FileWriteQueue, readFileSafe, stripThinkingBlocks, truncateToTokens } from 'companion-runtime';

export const WEB_SEARCH_WORLD_ID = 'web-search';

export type WebSearchEngine = 'gemini_google' | 'deepseek_search' | 'tavily' | 'bocha' | 'searxng';
export type DeepSeekSearchMode = 'enable_search' | 'online_suffix' | 'web_search_options' | 'plain';

export interface WebSearchConfig {
  enabled: boolean;
  engine: WebSearchEngine;
  maxResults: number;
  gemini: {
    usePrimaryEndpoint: boolean;
    baseUrl: string;
    model: string;
    enableUrlContext: boolean;
  };
  deepseek: {
    usePrimaryEndpoint: boolean;
    baseUrl: string;
    model: string;
    searchMode: DeepSeekSearchMode;
    /** Optional JSON object merged into DeepSeek/relay request body (`temperature` is stripped). */
    extraBodyJson?: string;
  };
  tavily: {
    baseUrl: string;
  };
  bocha: {
    baseUrl: string;
  };
  searxng: {
    baseUrl: string;
  };
}

export interface ProviderCredentialSnapshot {
  baseUrl: string;
  model: string;
  apiKey: string;
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface WebSearchWorldAssembly {
  deployDir?: string;
  /** Shared single-owner `.env.companion` store (created automatically if omitted). */
  envStore?: CompanionEnvStore;
  /** Reads the user's active or saved Gemini provider credentials (supports custom relay URLs). */
  readGeminiEndpoint?: () => ProviderCredentialSnapshot | null;
  /** Reads the user's active or saved DeepSeek / OpenAI-compatible search credentials. */
  readDeepSeekEndpoint?: () => ProviderCredentialSnapshot | null;
  /** Reloads Cortico system prefix whenever `enabled` changes so tools appear/disappear immediately. */
  reloadPrefix?: () => Promise<void>;
  /** Optional proxy resolver for direct HTTP `web_fetch`; returns proxy URL or empty string for direct connection. */
  lookupProxy?: (origin: string) => Promise<string>;
  language?: () => Language;
  fetchImpl?: typeof fetch;
  /** Optional DNS lookup override for deterministic SSRF/DNS-rebinding tests. */
  dnsLookup?: DnsLookupFn;
}

const VALID_ENGINES = new Set<WebSearchEngine>(['gemini_google', 'deepseek_search', 'tavily', 'bocha', 'searxng']);
const VALID_DS_MODES = new Set<DeepSeekSearchMode>(['enable_search', 'online_suffix', 'web_search_options', 'plain']);

const SECRET_KEYS = {
  gemini: 'COMPANION_SEARCH_GEMINI_API_KEY',
  deepseek: 'COMPANION_SEARCH_DEEPSEEK_API_KEY',
  tavily: 'COMPANION_SEARCH_TAVILY_API_KEY',
  bocha: 'COMPANION_SEARCH_BOCHA_API_KEY',
} as const;

export function defaultWebSearchConfig(): WebSearchConfig {
  return {
    enabled: true,
    engine: 'gemini_google',
    maxResults: 5,
    gemini: {
      usePrimaryEndpoint: true,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.5-flash',
      enableUrlContext: true,
    },
    deepseek: {
      usePrimaryEndpoint: true,
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      searchMode: 'enable_search',
      extraBodyJson: '',
    },
    tavily: {
      baseUrl: 'https://api.tavily.com',
    },
    bocha: {
      baseUrl: 'https://api.bochaai.com/v1/web-search',
    },
    searxng: {
      baseUrl: '',
    },
  };
}

function sanitizeHttpUrl(raw: unknown, fallback = '', allowEmpty = false, strict = false): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return allowEmpty ? '' : fallback;
  try {
    const u = new URL(trimmed);
    const proto = u.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') {
      if (strict) throw new Error('接口地址必须以 http:// 或 https:// 开头');
      return fallback;
    }
    if (u.username || u.password) {
      if (strict) throw new Error('接口地址不能包含内嵌账号密码');
      return fallback;
    }
    return trimmed;
  } catch (err) {
    if (strict) {
      throw err instanceof Error && err.message.startsWith('接口地址')
        ? err
        : new Error(`无效的接口地址：${trimmed}`);
    }
    return fallback;
  }
}

function isPrivateIpv4(a: number, b: number): boolean {
  return a < 0 || a > 255 || b < 0 || b > 255
    || a === 0 || a === 127 || a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127)
    || a >= 224; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
}

/** Validates that a literal IPv4 or IPv6 address is globally routable (rejects loopback, private, link-local, multicast, reserved, and tunneled private IPv4). */
export function isPublicIpAddress(rawIp: string): boolean {
  const host = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.+$/, '');
  if (!host) return false;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const octets = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
    return !isPrivateIpv4(octets[0]!, octets[1]!);
  }
  if (host.includes(':')) {
    if (net.isIPv6(host) === false) return false;
    // Reject loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10), deprecated site-local (fec0::/10), multicast (ff00::/8)
    if (host === '::' || host === '::1' || /^f[cd]/i.test(host) || /^fe[89a-f]/i.test(host) || /^ff/i.test(host)) return false;
    // Block NAT64 (64:ff9b::/96, 64:ff9b:1::/48), discard (100::/64), 6to4 (2002::/16), documentation (2001:db8::/32)
    if (/^64:ff9b:/i.test(host) || /^100:/i.test(host) || /^2002:/i.test(host) || /^2001:0?db8:/i.test(host)) return false;
    // Block IPv4-mapped IPv6 (`::ffff:127.0.0.1` or normalized `::ffff:7f00:1`) unless the mapped IPv4 is public
    if (host.startsWith('::ffff:')) {
      const tail = host.slice('::ffff:'.length);
      const mappedV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tail);
      if (mappedV4) return !isPrivateIpv4(Number(mappedV4[1]), Number(mappedV4[2]));
      const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
      if (hexPair) {
        const hi = parseInt(hexPair[1]!, 16);
        return !isPrivateIpv4((hi >> 8) & 0xff, hi & 0xff);
      }
      return false;
    }
    // Block deprecated IPv4-compatible (`::127.0.0.1` / `::7f00:1`) and any `::` leading unspecified/0000::/8 prefix
    if (host.startsWith('::') || /^0{1,4}:/.test(host)) return false;
    return /^[0-9a-f:]+$/.test(host);
  }
  return false;
}

/** Rejects private/loopback hosts for `web_fetch` SSRF protection (strips trailing dots & blocks special-use IPv6 prefixes). */
export function isPublicHttpUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  const proto = u.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') return false;
  if (u.username || u.password) return false;
  // Strip brackets and trailing DNS root dots (`localhost.` / `host.local.`) so FQDN form never bypasses local checks
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || /\.(local|lan|internal|home\.arpa)$/.test(host)) return false;
  if (net.isIP(host) !== 0 || host.includes(':')) {
    return isPublicIpAddress(host);
  }
  return host.includes('.');
}

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const records = await dnsLookupNative(hostname, { all: true, verbatim: true });
  return records.map((r) => ({ address: r.address, family: r.family }));
};

/** Resolves `rawUrl`'s hostname via DNS and verifies EVERY resolved IPv4/IPv6 address is publicly routable. */
export async function resolveAndValidatePublicHost(
  rawUrl: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup,
): Promise<{ ok: true; host: string; pinnedIp: string; family: number } | { ok: false; error: string }> {
  if (!isPublicHttpUrl(rawUrl)) {
    return { ok: false, error: '仅允许读取公开的 http:// 或 https:// 网页地址（已拦截内网/本地地址）。' };
  }
  const u = new URL(rawUrl);
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const literalFamily = net.isIP(host);
  if (literalFamily !== 0) {
    return { ok: true, host, pinnedIp: host, family: literalFamily };
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = await dnsLookup(host);
  } catch {
    return { ok: false, error: '无法解析目标网页域名，请检查链接是否正确。' };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, error: '目标网页域名未返回有效 IP 地址。' };
  }
  for (const rec of records) {
    if (!rec?.address || !isPublicIpAddress(rec.address)) {
      return { ok: false, error: '目标域名解析至内网或保留地址，已拦截请求以保护本地网络安全。' };
    }
  }
  return { ok: true, host, pinnedIp: records[0]!.address, family: records[0]!.family || (net.isIP(records[0]!.address) || 4) };
}

function stripModelsPrefix(model: string): string {
  return model.trim().replace(/^models\//i, '');
}

function validateExtraBodyJson(raw: string, strict: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (strict) throw new Error('扩展请求体必须是合法的 JSON 对象（例如 {"search_options": {}}）');
      return '';
    }
    return trimmed;
  } catch (err) {
    if (strict) {
      throw err instanceof Error && err.message.startsWith('扩展请求体')
        ? err
        : new Error('扩展请求体不是合法的 JSON 格式，请检查引号与括号');
    }
    return '';
  }
}

const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 3;

interface HttpResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: {
    getReader?: () => { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<unknown>; releaseLock(): void };
    locked?: boolean;
    cancel?: () => Promise<unknown>;
  } | null;
  text(): Promise<string>;
}

function cancelBodyBestEffort(res: HttpResponseLike | null | undefined): void {
  if (!res?.body || res.body.locked) return;
  void res.body.cancel?.().catch((err) => {
    console.warn('[web-search] failed to cancel response body:', err instanceof Error ? err.message : String(err));
  });
}

async function readLimitedText(res: HttpResponseLike, maxBytes = MAX_FETCH_BYTES): Promise<string> {
  const lenHeader = Number(res.headers?.get?.('content-length') ?? '');
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    cancelBodyBestEffort(res);
    throw new Error(`网页体积超过限制（>${Math.round(maxBytes / 1024 / 1024)} MB）`);
  }
  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    const raw = await res.text();
    return raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, Math.max(0, maxBytes - total)));
        await reader.cancel().catch((err) => {
          console.warn('[web-search] failed to cancel truncated stream:', err instanceof Error ? err.message : String(err));
        });
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(?:p|div|li|h[1-6]|br|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const WEB_SEARCH_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'web_search',
  tags: ['read'],
  description: 'Search the live web for game walkthroughs, boss guides, recent news, documentation, or real-time facts. Returns a concise summary and verified source URLs.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Concise, specific search query (include game/software name and exact topic).' },
      maxResults: { type: 'integer', minimum: 1, maximum: 10, description: 'Maximum source links to return (default from settings).' },
    },
    required: ['query'],
  },
};

export const WEB_FETCH_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'web_fetch',
  tags: ['read'],
  description: 'Fetch and read the main text content of a specific public webpage URL (e.g. a wiki guide or link shared by the user).',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Full public http:// or https:// URL to read.' },
      focus: { type: 'string', description: 'Optional question or aspect to focus on when summarizing the page.' },
    },
    required: ['url'],
  },
};

export const WEB_SEARCH_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  WEB_SEARCH_TOOL_DECL,
  WEB_FETCH_TOOL_DECL,
];

export interface WebSearchStatusView {
  config: WebSearchConfig;
  primaryGeminiReady: boolean;
  primaryGeminiModel: string;
  primaryDeepSeekReady: boolean;
  primaryDeepSeekModel: string;
  hasSecrets: {
    gemini: boolean;
    deepseek: boolean;
    tavily: boolean;
    bocha: boolean;
  };
}

export type WebSearchConfigPatch = Partial<WebSearchConfig> & {
  secrets?: Partial<Record<keyof typeof SECRET_KEYS, string | null>>;
};

export class WebSearchWorld implements World {
  readonly id = WEB_SEARCH_WORLD_ID;
  private readonly cfgFile: string;
  private readonly envStore: CompanionEnvStore;
  private readonly writer = new FileWriteQueue();
  private readonly readGeminiEndpoint: () => ProviderCredentialSnapshot | null;
  private readonly readDeepSeekEndpoint: () => ProviderCredentialSnapshot | null;
  private readonly reloadPrefix: () => Promise<void>;
  private readonly lookupProxy: (origin: string) => Promise<string>;
  private config: WebSearchConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly customFetch: boolean;
  private readonly dnsLookup: DnsLookupFn | null;

  constructor(
    assembly: WebSearchWorldAssembly = {},
    private readonly worldCtx?: Pick<WorldContext<WorldSection>, 'cfg' | 'persist' | 'restart'>
      & Partial<Pick<WorldContext<WorldSection>, 'botDir' | 'dataDir'>>,
  ) {
    const deployDir = assembly.deployDir || worldCtx?.botDir || worldCtx?.dataDir || process.cwd();
    const dir = join(deployDir, 'plugins');
    mkdirSync(dir, { recursive: true });
    this.cfgFile = join(dir, 'web-search.json');
    this.envStore = assembly.envStore ?? new CompanionEnvStore(deployDir);
    this.readGeminiEndpoint = assembly.readGeminiEndpoint ?? (() => null);
    this.readDeepSeekEndpoint = assembly.readDeepSeekEndpoint ?? (() => null);
    this.reloadPrefix = assembly.reloadPrefix ?? (async () => {});
    this.lookupProxy = assembly.lookupProxy ?? (async () => '');
    this.fetchImpl = assembly.fetchImpl ?? fetch;
    this.customFetch = Boolean(assembly.fetchImpl);
    this.dnsLookup = assembly.dnsLookup ?? (assembly.fetchImpl ? null : defaultDnsLookup);
    this.config = this.loadConfig();
  }

  private isEnabled(): boolean {
    return this.worldCtx ? this.worldCtx.cfg.enabled : this.config.enabled;
  }

  private loadConfig(): WebSearchConfig {
    const def = defaultWebSearchConfig();
    try {
      const res = readFileSafe(this.cfgFile);
      if (res.readError) throw res.readError;
      if (!res.exists || res.content === null) return def;
      const parsed = JSON.parse(res.content) as Partial<WebSearchConfig>;
      return {
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : def.enabled,
        engine: parsed.engine && VALID_ENGINES.has(parsed.engine) ? parsed.engine : def.engine,
        maxResults: Math.max(1, Math.min(10, Math.round(Number(parsed.maxResults) || def.maxResults))),
        gemini: {
          usePrimaryEndpoint: typeof parsed.gemini?.usePrimaryEndpoint === 'boolean'
            ? parsed.gemini.usePrimaryEndpoint
            : def.gemini.usePrimaryEndpoint,
          baseUrl: sanitizeHttpUrl(parsed.gemini?.baseUrl, def.gemini.baseUrl, false),
          model: typeof parsed.gemini?.model === 'string' && parsed.gemini.model.trim()
            ? parsed.gemini.model.trim()
            : def.gemini.model,
          enableUrlContext: typeof parsed.gemini?.enableUrlContext === 'boolean'
            ? parsed.gemini.enableUrlContext
            : def.gemini.enableUrlContext,
        },
        deepseek: {
          usePrimaryEndpoint: typeof parsed.deepseek?.usePrimaryEndpoint === 'boolean'
            ? parsed.deepseek.usePrimaryEndpoint
            : def.deepseek.usePrimaryEndpoint,
          baseUrl: sanitizeHttpUrl(parsed.deepseek?.baseUrl, def.deepseek.baseUrl, false),
          model: typeof parsed.deepseek?.model === 'string' && parsed.deepseek.model.trim()
            ? parsed.deepseek.model.trim()
            : def.deepseek.model,
          searchMode: parsed.deepseek?.searchMode && VALID_DS_MODES.has(parsed.deepseek.searchMode)
            ? parsed.deepseek.searchMode
            : def.deepseek.searchMode,
          extraBodyJson: typeof parsed.deepseek?.extraBodyJson === 'string'
            ? validateExtraBodyJson(parsed.deepseek.extraBodyJson, false)
            : '',
        },
        tavily: { baseUrl: sanitizeHttpUrl(parsed.tavily?.baseUrl, def.tavily.baseUrl, false) },
        bocha: { baseUrl: sanitizeHttpUrl(parsed.bocha?.baseUrl, def.bocha.baseUrl, false) },
        searxng: { baseUrl: sanitizeHttpUrl(parsed.searxng?.baseUrl, '', true) },
      };
    } catch (err) {
      console.warn('[web-search] failed to load plugins/web-search.json; using defaults:', err instanceof Error ? err.message : String(err));
      return def;
    }
  }

  private getSecret(slot: keyof typeof SECRET_KEYS, draftSecrets?: WebSearchConfigPatch['secrets']): string {
    const draftVal = draftSecrets?.[slot];
    if (draftVal === null) return '';
    if (typeof draftVal === 'string' && draftVal.trim()) return draftVal.trim();
    return this.envStore.get(SECRET_KEYS[slot]);
  }

  private updateSecrets(patch: Partial<Record<keyof typeof SECRET_KEYS, string | null>>): void {
    const envPatch: Record<string, string | null> = {};
    for (const [slot, val] of Object.entries(patch)) {
      if (val === undefined) continue;
      const envKey = SECRET_KEYS[slot as keyof typeof SECRET_KEYS];
      if (!envKey) continue;
      envPatch[envKey] = val === null || val === '' ? null : val;
    }
    if (Object.keys(envPatch).length > 0) {
      this.envStore.setMany(envPatch);
    }
  }

  private mergeConfig(base: WebSearchConfig, patch?: Partial<WebSearchConfig>, strict = false): WebSearchConfig {
    if (!patch) return base;
    const def = defaultWebSearchConfig();
    const targetEngine = patch.engine && VALID_ENGINES.has(patch.engine) ? patch.engine : base.engine;
    const gUsePrimary = typeof patch.gemini?.usePrimaryEndpoint === 'boolean' ? patch.gemini.usePrimaryEndpoint : base.gemini.usePrimaryEndpoint;
    const dUsePrimary = typeof patch.deepseek?.usePrimaryEndpoint === 'boolean' ? patch.deepseek.usePrimaryEndpoint : base.deepseek.usePrimaryEndpoint;
    return {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : base.enabled,
      engine: targetEngine,
      maxResults: patch.maxResults !== undefined
        ? Math.max(1, Math.min(10, Math.round(Number(patch.maxResults) || base.maxResults)))
        : base.maxResults,
      gemini: {
        usePrimaryEndpoint: gUsePrimary,
        baseUrl: patch.gemini?.baseUrl !== undefined
          ? sanitizeHttpUrl(patch.gemini.baseUrl, def.gemini.baseUrl, false, strict && targetEngine === 'gemini_google' && !gUsePrimary)
          : base.gemini.baseUrl,
        model: typeof patch.gemini?.model === 'string' ? patch.gemini.model.trim() : base.gemini.model,
        enableUrlContext: typeof patch.gemini?.enableUrlContext === 'boolean' ? patch.gemini.enableUrlContext : base.gemini.enableUrlContext,
      },
      deepseek: {
        usePrimaryEndpoint: dUsePrimary,
        baseUrl: patch.deepseek?.baseUrl !== undefined
          ? sanitizeHttpUrl(patch.deepseek.baseUrl, def.deepseek.baseUrl, false, strict && targetEngine === 'deepseek_search' && !dUsePrimary)
          : base.deepseek.baseUrl,
        model: typeof patch.deepseek?.model === 'string' ? patch.deepseek.model.trim() : base.deepseek.model,
        searchMode: patch.deepseek?.searchMode && VALID_DS_MODES.has(patch.deepseek.searchMode)
          ? patch.deepseek.searchMode
          : base.deepseek.searchMode,
        extraBodyJson: typeof patch.deepseek?.extraBodyJson === 'string'
          ? validateExtraBodyJson(patch.deepseek.extraBodyJson, strict && targetEngine === 'deepseek_search')
          : (base.deepseek.extraBodyJson ?? ''),
      },
      tavily: {
        baseUrl: patch.tavily?.baseUrl !== undefined
          ? sanitizeHttpUrl(patch.tavily.baseUrl, def.tavily.baseUrl, false, strict && targetEngine === 'tavily')
          : base.tavily.baseUrl,
      },
      bocha: {
        baseUrl: patch.bocha?.baseUrl !== undefined
          ? sanitizeHttpUrl(patch.bocha.baseUrl, def.bocha.baseUrl, false, strict && targetEngine === 'bocha')
          : base.bocha.baseUrl,
      },
      searxng: {
        baseUrl: patch.searxng?.baseUrl !== undefined
          ? sanitizeHttpUrl(patch.searxng.baseUrl, '', true, strict && targetEngine === 'searxng')
          : base.searxng.baseUrl,
      },
    };
  }

  getStatus(): WebSearchStatusView {
    const primG = this.readGeminiEndpoint();
    const primD = this.readDeepSeekEndpoint();
    return {
      config: { ...structuredClone(this.config), enabled: this.isEnabled() },
      primaryGeminiReady: Boolean(primG?.baseUrl && primG.model && primG.apiKey),
      primaryGeminiModel: primG?.model ?? '',
      primaryDeepSeekReady: Boolean(primD?.baseUrl && primD.model && primD.apiKey),
      primaryDeepSeekModel: primD?.model ?? '',
      hasSecrets: {
        gemini: this.getSecret('gemini').length > 0,
        deepseek: this.getSecret('deepseek').length > 0,
        tavily: this.getSecret('tavily').length > 0,
        bocha: this.getSecret('bocha').length > 0,
      },
    };
  }

  updateConfig(
    patch: WebSearchConfigPatch,
    opts?: { deferWorldPersist?: boolean },
  ): { status: WebSearchStatusView; toolsChanged: boolean; pendingWorldEnabled?: boolean } {
    const prevEnabled = this.isEnabled();
    const next = this.mergeConfig(this.config, patch, true);
    if (patch.secrets) this.updateSecrets(patch.secrets);
    this.config = next;
    let pendingWorldEnabled: boolean | undefined;
    if (typeof patch.enabled === 'boolean' && this.worldCtx && patch.enabled !== this.worldCtx.cfg.enabled) {
      if (opts?.deferWorldPersist) {
        pendingWorldEnabled = patch.enabled;
      } else {
        this.worldCtx.persist({ enabled: patch.enabled });
      }
    }
    // Single source of truth for `enabled`: when managed by Cortico World config, do not persist a shadow copy
    const diskPayload = this.worldCtx
      ? (({ enabled: _omit, ...rest }) => rest)(next)
      : next;
    void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(diskPayload, null, 2)}\n`).catch((err) => {
      console.warn('[web-search] failed to write plugins/web-search.json:', err instanceof Error ? err.message : String(err));
    });
    const nextEnabled = pendingWorldEnabled !== undefined ? pendingWorldEnabled : this.isEnabled();
    return { status: this.getStatus(), toolsChanged: prevEnabled !== nextEnabled, pendingWorldEnabled };
  }

  private resolveGeminiCreds(cfg = this.config, draftSecrets?: WebSearchConfigPatch['secrets']): ProviderCredentialSnapshot | null {
    if (cfg.gemini.usePrimaryEndpoint) {
      const p = this.readGeminiEndpoint();
      if (p?.baseUrl && p.model && p.apiKey) return p;
    }
    const baseUrl = cfg.gemini.baseUrl;
    const model = cfg.gemini.model;
    const apiKey = this.getSecret('gemini', draftSecrets);
    if (baseUrl && model && apiKey) return { baseUrl, model, apiKey };
    return null;
  }

  private resolveDeepSeekCreds(cfg = this.config, draftSecrets?: WebSearchConfigPatch['secrets']): ProviderCredentialSnapshot | null {
    if (cfg.deepseek.usePrimaryEndpoint) {
      const p = this.readDeepSeekEndpoint();
      if (p?.baseUrl && p.model && p.apiKey) return p;
    }
    const baseUrl = cfg.deepseek.baseUrl;
    const model = cfg.deepseek.model;
    const apiKey = this.getSecret('deepseek', draftSecrets);
    if (baseUrl && model && apiKey) return { baseUrl, model, apiKey };
    return null;
  }

  /** Executes a live web search using the active (or draft) configured engine. */
  async search(
    query: string,
    maxResults = this.config.maxResults,
    signal?: AbortSignal,
    draft?: WebSearchConfigPatch,
  ): Promise<{ ok: boolean; text: string; sources: Array<{ title: string; url: string }> }> {
    const q = query.trim();
    if (!q) return { ok: false, text: '搜索关键词不能为空', sources: [] };
    const limit = Math.max(1, Math.min(10, Math.round(maxResults)));
    const timeoutSig = AbortSignal.timeout(22_000);
    const sig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;

    try {
      const cfg = draft ? this.mergeConfig(this.config, draft, true) : this.config;
      switch (cfg.engine) {
        case 'gemini_google':
          return await this.searchGeminiGoogle(q, limit, sig, cfg, draft?.secrets);
        case 'deepseek_search':
          return await this.searchDeepSeek(q, limit, sig, cfg, draft?.secrets);
        case 'tavily':
          return await this.searchTavily(q, limit, sig, cfg, draft?.secrets);
        case 'bocha':
          return await this.searchBocha(q, limit, sig, cfg, draft?.secrets);
        case 'searxng':
          return await this.searchSearxng(q, limit, sig, cfg);
      }
    } catch (err) {
      return { ok: false, text: `联网搜索失败：${err instanceof Error ? err.message : String(err)}`, sources: [] };
    }
  }

  /** Isolated pure Gemini request with `tools: [{ googleSearch: {} }]` (zero custom function mixing). */
  private async searchGeminiGoogle(
    query: string,
    limit: number,
    signal: AbortSignal,
    cfg: WebSearchConfig,
    draftSecrets?: WebSearchConfigPatch['secrets'],
  ): Promise<{ ok: boolean; text: string; sources: Array<{ title: string; url: string }> }> {
    const creds = this.resolveGeminiCreds(cfg, draftSecrets);
    if (!creds) {
      return { ok: false, text: '未检测到可用的 Gemini 端点或密钥：请在主页连接 Gemini，或在联网搜索扩展中填写独立 Gemini 接口与 API Key。', sources: [] };
    }
    const modelId = stripModelsPrefix(creds.model);
    const url = `${creds.baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(modelId)}:generateContent`;
    const thinking = geminiThinkingConfig({ model: modelId, thinking: false });
    const body = {
      contents: [{
        role: 'user',
        parts: [{ text: `请使用 Google 搜索查询以下问题，并用简明中文整理最新、准确的要点（不超过 400 字）：\n${query}` }],
      }],
      tools: [{ googleSearch: {} }],
      generationConfig: {
        maxOutputTokens: 2048,
        ...(thinking ? { thinkingConfig: thinking } : {}),
      },
    };
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': creds.apiKey },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 260);
      cancelBodyBestEffort(res);
      return { ok: false, text: `Gemini Google 搜索接口返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`, sources: [] };
    }
    const data = await res.json() as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
        groundingMetadata?: {
          webSearchQueries?: string[];
          groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
        };
      }>;
    };
    const cand = data.candidates?.[0];
    const answer = (cand?.content?.parts ?? [])
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text!)
      .join('\n')
      .trim();
    const sources: Array<{ title: string; url: string }> = [];
    const seen = new Set<string>();
    for (const chunk of cand?.groundingMetadata?.groundingChunks ?? []) {
      const uri = chunk.web?.uri?.trim();
      if (!uri || seen.has(uri)) continue;
      seen.add(uri);
      sources.push({ title: chunk.web?.title?.trim() || uri, url: uri });
      if (sources.length >= limit) break;
    }
    if (!answer && sources.length === 0) {
      return { ok: false, text: 'Gemini Google 搜索未返回有效结果。', sources: [] };
    }
    const lines = [answer || '（已检索到相关来源）'];
    if (sources.length) {
      lines.push('', '参考来源：', ...sources.map((s, i) => `${i + 1}. ${s.title} (${s.url})`));
    }
    return { ok: true, text: truncateToTokens(lines.join('\n'), 900), sources };
  }

  /** DeepSeek / Bailian / Volcengine / OpenRouter / Relay OpenAI-compatible search call (zero temperature). */
  private async searchDeepSeek(
    query: string,
    limit: number,
    signal: AbortSignal,
    cfg: WebSearchConfig,
    draftSecrets?: WebSearchConfigPatch['secrets'],
  ): Promise<{ ok: boolean; text: string; sources: Array<{ title: string; url: string }> }> {
    const creds = this.resolveDeepSeekCreds(cfg, draftSecrets);
    if (!creds) {
      return { ok: false, text: '未检测到可用的 DeepSeek 联网端点：请在扩展设置中填写支持联网的接口地址、模型名与 API Key。', sources: [] };
    }
    const mode = cfg.deepseek.searchMode;
    const modelName = mode === 'online_suffix' && !creds.model.endsWith(':online')
      ? `${creds.model}:online`
      : creds.model;
    const base = creds.baseUrl.replace(/\/+$/, '');
    const endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const body: Record<string, unknown> = {
      model: modelName,
      messages: [
        { role: 'system', content: '你是实时联网搜索助手。请结合联网搜索结果，用简明准确的中文回答用户问题，并在末尾附上参考来源链接（如有）。' },
        { role: 'user', content: query },
      ],
      max_completion_tokens: 1024,
    };
    if (mode === 'enable_search') body.enable_search = true;
    else if (mode === 'web_search_options') body.web_search_options = {};
    if (cfg.deepseek.extraBodyJson) {
      try {
        const extra = JSON.parse(cfg.deepseek.extraBodyJson) as unknown;
        if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
          for (const [k, v] of Object.entries(extra as Record<string, unknown>)) {
            if (k === 'temperature' || k === 'messages' || k === 'model' || k === 'stream') continue;
            body[k] = v;
          }
        }
      } catch (err) {
        console.warn('[web-search] ignored invalid extraBodyJson:', err instanceof Error ? err.message : String(err));
      }
    }

    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.apiKey}` },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 240);
      cancelBodyBestEffort(res);
      return { ok: false, text: `DeepSeek 搜索接口返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`, sources: [] };
    }
    const data = await res.json() as {
      choices?: Array<{ message?: { content?: string; annotations?: Array<{ url_citation?: { url?: string; title?: string } }> } }>;
    };
    const msg = data.choices?.[0]?.message;
    const answer = stripThinkingBlocks(msg?.content ?? '').trim();
    const sources: Array<{ title: string; url: string }> = [];
    const seen = new Set<string>();
    for (const ann of msg?.annotations ?? []) {
      const u = ann.url_citation?.url?.trim();
      if (!u || seen.has(u)) continue;
      seen.add(u);
      sources.push({ title: ann.url_citation?.title?.trim() || u, url: u });
      if (sources.length >= limit) break;
    }
    if (!answer) return { ok: false, text: 'DeepSeek 搜索未返回内容。', sources: [] };
    const lines = [answer];
    if (sources.length) {
      lines.push('', '参考来源：', ...sources.map((s, i) => `${i + 1}. ${s.title} (${s.url})`));
    }
    return { ok: true, text: truncateToTokens(lines.join('\n'), 900), sources };
  }

  private async searchTavily(
    query: string,
    limit: number,
    signal: AbortSignal,
    cfg: WebSearchConfig,
    draftSecrets?: WebSearchConfigPatch['secrets'],
  ): Promise<{ ok: boolean; text: string; sources: Array<{ title: string; url: string }> }> {
    const apiKey = this.getSecret('tavily', draftSecrets);
    if (!apiKey) return { ok: false, text: '请先在联网搜索扩展中配置 Tavily API Key。', sources: [] };
    const base = cfg.tavily.baseUrl.replace(/\/+$/, '');
    const endpoint = base.endsWith('/search') ? base : `${base}/search`;
    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: apiKey, query, max_results: limit, include_answer: true }),
      redirect: 'error',
      signal,
    });
    if (!res.ok) {
      cancelBodyBestEffort(res);
      return { ok: false, text: `Tavily 搜索返回 HTTP ${res.status}`, sources: [] };
    }
    const data = await res.json() as { answer?: string; results?: Array<{ title?: string; url?: string; content?: string }> };
    const results = (data.results ?? []).slice(0, limit);
    const sources = results.filter((r) => r.url).map((r) => ({ title: r.title || r.url!, url: r.url! }));
    const lines: string[] = [];
    if (data.answer) lines.push(data.answer.trim(), '');
    for (const [i, r] of results.entries()) {
      lines.push(`${i + 1}. ${r.title ?? r.url ?? '结果'} (${r.url ?? ''})\n${(r.content ?? '').slice(0, 220)}`);
    }
    return { ok: true, text: truncateToTokens(lines.join('\n').trim() || '未找到相关结果。', 900), sources };
  }

  private async searchBocha(
    query: string,
    limit: number,
    signal: AbortSignal,
    cfg: WebSearchConfig,
    draftSecrets?: WebSearchConfigPatch['secrets'],
  ): Promise<{ ok: boolean; text: string; sources: Array<{ title: string; url: string }> }> {
    const apiKey = this.getSecret('bocha', draftSecrets);
    if (!apiKey) return { ok: false, text: '请先在联网搜索扩展中配置博查（Bocha）API Key。', sources: [] };
    const res = await this.fetchImpl(cfg.bocha.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query, count: limit, summary: true }),
      redirect: 'error',
      signal,
    });
    if (!res.ok) {
      cancelBodyBestEffort(res);
      return { ok: false, text: `博查搜索返回 HTTP ${res.status}`, sources: [] };
    }
    const data = await res.json() as {
      data?: { webPages?: { value?: Array<{ name?: string; url?: string; snippet?: string; summary?: string }> } };
    };
    const items = (data.data?.webPages?.value ?? []).slice(0, limit);
    const sources = items.filter((r) => r.url).map((r) => ({ title: r.name || r.url!, url: r.url! }));
    const lines = items.map((r, i) => `${i + 1}. ${r.name ?? r.url ?? '结果'} (${r.url ?? ''})\n${(r.summary || r.snippet || '').slice(0, 240)}`);
    return { ok: true, text: truncateToTokens(lines.join('\n\n') || '未找到相关结果。', 900), sources };
  }

  private async searchSearxng(
    query: string,
    limit: number,
    signal: AbortSignal,
    cfg: WebSearchConfig,
  ): Promise<{ ok: boolean; text: string; sources: Array<{ title: string; url: string }> }> {
    const base = cfg.searxng.baseUrl.replace(/\/+$/, '');
    if (!base) return { ok: false, text: '请先在联网搜索扩展中配置 SearXNG 实例地址。', sources: [] };
    const searchBase = base.endsWith('/search') ? base : `${base}/search`;
    const url = `${searchBase}?format=json&q=${encodeURIComponent(query)}`;
    const res = await this.fetchImpl(url, { redirect: 'error', signal });
    if (!res.ok) {
      cancelBodyBestEffort(res);
      return { ok: false, text: `SearXNG 返回 HTTP ${res.status}`, sources: [] };
    }
    const data = await res.json() as { results?: Array<{ title?: string; url?: string; content?: string }> };
    const items = (data.results ?? []).slice(0, limit);
    const sources = items.filter((r) => r.url).map((r) => ({ title: r.title || r.url!, url: r.url! }));
    const lines = items.map((r, i) => `${i + 1}. ${r.title ?? r.url ?? '结果'} (${r.url ?? ''})\n${(r.content ?? '').slice(0, 220)}`);
    return { ok: true, text: truncateToTokens(lines.join('\n\n') || '未找到相关结果。', 900), sources };
  }

  /** Fetches a public webpage (via Gemini native `urlContext` when available, else direct HTTP GET with DNS SSRF/rebinding protection). */
  async fetchPage(url: string, focus?: string, signal?: AbortSignal): Promise<{ ok: boolean; text: string }> {
    const cleanUrl = url.trim();
    if (!isPublicHttpUrl(cleanUrl)) {
      return { ok: false, text: '仅允许读取公开的 http:// 或 https:// 网页地址（已拦截内网/本地地址）。' };
    }
    let initialResolved: { host: string; pinnedIp: string; family: number } | null = null;
    if (this.dnsLookup) {
      const checked = await resolveAndValidatePublicHost(cleanUrl, this.dnsLookup);
      if (!checked.ok) return { ok: false, text: checked.error };
      initialResolved = checked;
    }
    const timeoutSig = AbortSignal.timeout(18_000);
    const sig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;

    // 1. Prefer Gemini native URL Context when Gemini engine is active & enabled
    if (this.config.engine === 'gemini_google' && this.config.gemini.enableUrlContext) {
      const creds = this.resolveGeminiCreds();
      if (creds) {
        try {
          const modelId = stripModelsPrefix(creds.model);
          const endpoint = `${creds.baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(modelId)}:generateContent`;
          const prompt = focus?.trim()
            ? `请阅读网页 ${cleanUrl}，围绕「${focus.trim()}」提取关键要点（不超过 500 字）。`
            : `请阅读网页 ${cleanUrl} 并用简明中文总结核心内容（不超过 500 字）。`;
          const thinking = geminiThinkingConfig({ model: modelId, thinking: false });
          const res = await this.fetchImpl(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': creds.apiKey },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              tools: [{ urlContext: {} }],
              generationConfig: {
                maxOutputTokens: 2048,
                ...(thinking ? { thinkingConfig: thinking } : {}),
              },
            }),
            redirect: 'error',
            signal: sig,
          });
          if (res.ok) {
            const data = await res.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }> };
            const text = (data.candidates?.[0]?.content?.parts ?? [])
              .filter((p) => !p.thought && typeof p.text === 'string')
              .map((p) => p.text!)
              .join('\n')
              .trim();
            if (text) return { ok: true, text: truncateToTokens(text, 900) };
          } else {
            cancelBodyBestEffort(res);
          }
        } catch (err) {
          console.warn('[web-search] Gemini urlContext failed; falling back to direct HTTP fetch:', err instanceof Error ? err.message : String(err));
        }
      }
    }

    // 2. Fallback direct HTTP GET with per-hop DNS SSRF & rebinding validation, content-type check, and 2 MB body cap
    let activePinnedAgent: UndiciAgent | null = null;
    const closePinned = () => {
      if (activePinnedAgent) {
        const a = activePinnedAgent;
        activePinnedAgent = null;
        void a.close().catch((err) => {
          console.warn('[web-search] failed to close pinned HTTP agent:', err instanceof Error ? err.message : String(err));
        });
      }
    };
    try {
      let currentUrl = cleanUrl;
      let currentResolved = initialResolved;
      let res: HttpResponseLike | null = null;
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        closePinned();
        if (!this.customFetch && currentResolved) {
          const origin = new URL(currentUrl).origin;
          const activeProxy = await this.lookupProxy(origin);
          if (!activeProxy) {
            const pinnedIp = currentResolved.pinnedIp;
            const pinnedFamily = currentResolved.family;
            activePinnedAgent = new UndiciAgent({
              connect: {
                lookup: (_hostname, opts, cb) => {
                  if (opts && typeof opts === 'object' && opts.all) {
                    cb(null, [{ address: pinnedIp, family: pinnedFamily }]);
                  } else {
                    cb(null, pinnedIp, pinnedFamily);
                  }
                },
              },
            });
          }
        }
        res = activePinnedAgent
          ? await undiciFetch(currentUrl, {
            headers: { 'User-Agent': 'Coopanion/1.0 (+desktop-companion)' },
            redirect: 'manual',
            dispatcher: activePinnedAgent,
            signal: sig,
          })
          : await this.fetchImpl(currentUrl, {
            headers: { 'User-Agent': 'Coopanion/1.0 (+desktop-companion)' },
            redirect: 'manual',
            signal: sig,
          });
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers?.get?.('location');
          cancelBodyBestEffort(res);
          if (!loc) return { ok: false, text: `读取网页失败（HTTP ${res.status} 无重定向目标）` };
          if (hop === MAX_REDIRECT_HOPS) return { ok: false, text: '读取网页失败：重定向次数过多' };
          let nextUrl: string;
          try { nextUrl = new URL(loc, currentUrl).toString(); } catch { return { ok: false, text: '读取网页失败：重定向地址无效' }; }
          if (!isPublicHttpUrl(nextUrl)) {
            return { ok: false, text: '已拦截跳转至内网/本地地址的重定向请求。' };
          }
          if (this.dnsLookup) {
            const nextChecked = await resolveAndValidatePublicHost(nextUrl, this.dnsLookup);
            if (!nextChecked.ok) {
              return { ok: false, text: `已拦截跳转至内网/保留地址的重定向请求（${nextChecked.error}）。` };
            }
            currentResolved = nextChecked;
          } else {
            currentResolved = null;
          }
          currentUrl = nextUrl;
          continue;
        }
        break;
      }
      if (!res || !res.ok) {
        cancelBodyBestEffort(res);
        return { ok: false, text: `读取网页失败（HTTP ${res?.status ?? '?'}）` };
      }
      const ct = (res.headers?.get?.('content-type') ?? '').toLowerCase();
      if (ct && !/(?:^text\/|application\/(?:json|xml|xhtml\+xml)|charset=)/.test(ct)) {
        cancelBodyBestEffort(res);
        return { ok: false, text: `不支持的非文本网页内容类型（${ct.split(';')[0]}）` };
      }
      const raw = await readLimitedText(res, MAX_FETCH_BYTES);
      const plain = stripHtmlToText(raw);
      if (!plain) return { ok: false, text: '网页未提取到可读文本内容。' };
      return { ok: true, text: truncateToTokens(plain, 900) };
    } catch (err) {
      return { ok: false, text: `读取网页失败：${err instanceof Error ? err.message : String(err)}` };
    } finally {
      closePinned();
    }
  }

  envPromptVars(): Record<string, string> {
    return {};
  }

  tools(): ToolDef[] {
    if (!this.isEnabled()) return [];
    return [
      {
        ...WEB_SEARCH_TOOL_DECL,
        handler: async (args, ctx) => {
          const query = typeof args.query === 'string' ? args.query : '';
          const maxResults = typeof args.maxResults === 'number' ? args.maxResults : this.config.maxResults;
          const res = await this.search(query, maxResults, ctx?.signal);
          return res.ok ? res.text : { text: res.text, failed: true };
        },
      },
      {
        ...WEB_FETCH_TOOL_DECL,
        handler: async (args, ctx) => {
          const url = typeof args.url === 'string' ? args.url : '';
          const focus = typeof args.focus === 'string' ? args.focus : undefined;
          const res = await this.fetchPage(url, focus, ctx?.signal);
          return res.ok ? res.text : { text: res.text, failed: true };
        },
      },
    ];
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const ui = WEB_SEARCH_UI_TEXT[language] ?? WEB_SEARCH_UI_TEXT.en;
    return {
      label: ui.label,
      panels: [
        { id: 'search', title: ui.title, getMethods: ['status'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'search') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.getStatus();
        if (method === 'save') {
          const prevConfig = structuredClone(this.config);
          const { toolsChanged, pendingWorldEnabled } = this.updateConfig(
            (args[0] ?? {}) as WebSearchConfigPatch,
            { deferWorldPersist: true },
          );
          try {
            await Promise.all([this.writer.flushStrict(), this.envStore.flushStrict()]);
          } catch (err) {
            this.config = prevConfig;
            throw err;
          }
          if (pendingWorldEnabled !== undefined && this.worldCtx) {
            this.worldCtx.persist({ enabled: pendingWorldEnabled });
          }
          if (toolsChanged) {
            if (this.worldCtx) await this.worldCtx.restart();
            else await this.reloadPrefix();
          }
          return this.getStatus();
        }
        if (method === 'test') {
          const q = typeof args[0] === 'string' && args[0].trim() ? args[0].trim() : '今天北京天气';
          const draft = args[1] && typeof args[1] === 'object' ? (args[1] as WebSearchConfigPatch) : undefined;
          const started = Date.now();
          const res = await this.search(q, 3, undefined, draft);
          return { ...res, latencyMs: Date.now() - started };
        }
        throw new Error(`no method ${method}`);
      },
    };
  }

  async start(_host: WorldHost): Promise<void> {}
  async stop(): Promise<void> {
    await Promise.all([this.writer.flush(), this.envStore.flush()]);
  }
}

const WEB_SEARCH_UI_TEXT: Readonly<Record<Language, { label: string; title: string }>> = {
  zh: { label: '联网搜索', title: '联网搜索配置' },
  'zh-Hant': { label: '聯網搜尋', title: '聯網搜尋設定' },
  en: { label: 'Web Search', title: 'Web Search Settings' },
  ja: { label: 'ウェブ検索', title: 'ウェブ検索設定' },
  ko: { label: '웹 검색', title: '웹 검색 설정' },
  fr: { label: 'Recherche Web', title: 'Paramètres de recherche Web' },
  de: { label: 'Websuche', title: 'Websuche-Einstellungen' },
  'es-419': { label: 'Búsqueda web', title: 'Configuración de búsqueda web' },
  'pt-BR': { label: 'Pesquisa na Web', title: 'Configurações de pesquisa na Web' },
  it: { label: 'Ricerca Web', title: 'Impostazioni ricerca Web' },
  ru: { label: 'Поиск в сети', title: 'Настройки поиска в сети' },
};

const DESCRIBE: WorldDescribe = {
  tools: describeTools(WEB_SEARCH_TOOL_DECLS, {
    web_search: {
      zh: '联网检索实时攻略、资料与新闻（支持 Gemini 原生 Google 搜索、DeepSeek/中转联网、Tavily、博查与 SearXNG）。',
      en: 'Search the live web using Gemini Google Search, DeepSeek search, Tavily, Bocha, or SearXNG.',
    },
    web_fetch: {
      zh: '读取公开网页正文内容（Gemini 模式下优先使用原生 URL Context）。',
      en: 'Fetch and summarize a public webpage URL.',
    },
  }),
  events: [],
};

export function webSearchWorldDefinition(assembly: WebSearchWorldAssembly = {}): WorldDefinition<WorldSection> {
  return {
    id: WEB_SEARCH_WORLD_ID,
    get label() { return (WEB_SEARCH_UI_TEXT[assembly.language?.() ?? 'zh'] ?? WEB_SEARCH_UI_TEXT.zh).label; },
    defaults: () => ({ enabled: false }),
    create: (ctx) => new WebSearchWorld(assembly, ctx),
    describe: DESCRIBE,
  };
}
