/**
 * Built-in Pluggable World Plugin: `world:web-search` (Phase 2C)
 *
 * Completely decoupled from Core:
 * - When `enabled === false`, `tools()` returns `[]` -> zero tool definitions in system prompt, zero token overhead.
 * - Supports:
 *   1. `gemini_google` (Recommended): isolated pure Gemini `generateContent` request with `tools: [{ googleSearch: {} }]`
 *      (and `{ urlContext: {} }` for `web_fetch`), reusing the user's configured Gemini endpoint (official or custom relay)
 *      with zero custom-function mixing 400 errors and zero third-party search keys.
 *   2. `deepseek_search`: OpenAI-compatible DeepSeek / Alibaba Bailian / Volcengine / OpenRouter / custom relay search
 *      (`enable_search: true` | `:online` suffix | `web_search_options` | `plain`), zero `temperature`, strict timeout + token cap.
 *   3. `tavily` | `bocha` | `searxng`: standard search engine APIs.
 * - API keys are stored in `<deployDir>/.env.companion` (mode 0600 on POSIX), never in JSON config files.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Language } from 'cortico/core/language.ts';
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { describeTools, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import { FileWriteQueue, stripThinkingBlocks, truncateToTokens } from 'companion-runtime';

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

export interface WebSearchWorldAssembly {
  deployDir: string;
  /** Reads the user's active or saved Gemini provider credentials (supports custom relay URLs). */
  readGeminiEndpoint: () => ProviderCredentialSnapshot | null;
  /** Reads the user's active or saved DeepSeek / OpenAI-compatible search credentials. */
  readDeepSeekEndpoint: () => ProviderCredentialSnapshot | null;
  /** Reloads Cortico system prefix whenever `enabled` changes so tools appear/disappear immediately. */
  reloadPrefix: () => Promise<void>;
  fetchImpl?: typeof fetch;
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

function sanitizeHttpUrl(raw: unknown, fallback = ''): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    const proto = u.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return fallback;
    if (u.username || u.password) return fallback;
    return trimmed;
  } catch {
    return fallback;
  }
}

/** Rejects private/loopback hosts for `web_fetch` SSRF protection. */
export function isPublicHttpUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  const proto = u.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || /\.(local|lan|internal|home\.arpa)$/.test(host)) return false;
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 0 || a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)) {
      return false;
    }
  }
  if (host.includes(':') && (host === '::1' || /^f[cd]/i.test(host) || /^fe[89ab]/i.test(host))) return false;
  return host.includes('.');
}

function parseDotEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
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

const WEB_SEARCH_TOOL_DECL: Omit<ToolDef, 'handler'> = {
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

const WEB_FETCH_TOOL_DECL: Omit<ToolDef, 'handler'> = {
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

export class WebSearchWorld implements World {
  readonly id = WEB_SEARCH_WORLD_ID;
  private readonly cfgFile: string;
  private readonly envFile: string;
  private readonly writer = new FileWriteQueue();
  private config: WebSearchConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly a: WebSearchWorldAssembly) {
    const dir = join(a.deployDir, 'plugins');
    mkdirSync(dir, { recursive: true });
    this.cfgFile = join(dir, 'web-search.json');
    this.envFile = join(a.deployDir, '.env.companion');
    this.fetchImpl = a.fetchImpl ?? fetch;
    this.config = this.loadConfig();
  }

  private loadConfig(): WebSearchConfig {
    const def = defaultWebSearchConfig();
    if (!existsSync(this.cfgFile)) return def;
    try {
      const parsed = JSON.parse(readFileSync(this.cfgFile, 'utf8')) as Partial<WebSearchConfig>;
      return {
        ...def,
        ...parsed,
        engine: parsed.engine && VALID_ENGINES.has(parsed.engine) ? parsed.engine : def.engine,
        maxResults: Math.max(1, Math.min(10, Math.round(Number(parsed.maxResults) || def.maxResults))),
        gemini: { ...def.gemini, ...(parsed.gemini ?? {}) },
        deepseek: {
          ...def.deepseek,
          ...(parsed.deepseek ?? {}),
          searchMode: parsed.deepseek?.searchMode && VALID_DS_MODES.has(parsed.deepseek.searchMode)
            ? parsed.deepseek.searchMode
            : def.deepseek.searchMode,
        },
        tavily: { ...def.tavily, ...(parsed.tavily ?? {}) },
        bocha: { ...def.bocha, ...(parsed.bocha ?? {}) },
        searxng: { ...def.searxng, ...(parsed.searxng ?? {}) },
      };
    } catch {
      return def;
    }
  }

  private readEnvMap(): Record<string, string> {
    if (!existsSync(this.envFile)) return {};
    try {
      return parseDotEnv(readFileSync(this.envFile, 'utf8'));
    } catch {
      return {};
    }
  }

  private getSecret(slot: keyof typeof SECRET_KEYS): string {
    const envKey = SECRET_KEYS[slot];
    const fromFile = this.readEnvMap()[envKey];
    if (fromFile) return fromFile;
    return (process.env[envKey] ?? '').trim();
  }

  private updateSecrets(patch: Partial<Record<keyof typeof SECRET_KEYS, string | null>>): void {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return;
    const next = { ...this.readEnvMap() };
    for (const [slot, val] of entries) {
      const envKey = SECRET_KEYS[slot as keyof typeof SECRET_KEYS];
      if (!envKey) continue;
      if (val === null || val === '') {
        delete next[envKey];
      } else {
        if (/[\r\n]/.test(val)) throw new Error('API Key 不能包含换行符');
        next[envKey] = val.trim();
      }
    }
    void this.writer.writeAtomic(this.envFile, serializeDotEnv(next), { secret: true }).catch(() => {});
  }

  getStatus(): WebSearchStatusView {
    const primG = this.a.readGeminiEndpoint();
    const primD = this.a.readDeepSeekEndpoint();
    return {
      config: structuredClone(this.config),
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

  updateConfig(patch: Partial<WebSearchConfig> & {
    secrets?: Partial<Record<keyof typeof SECRET_KEYS, string | null>>;
  }): { status: WebSearchStatusView; toolsChanged: boolean } {
    const prevEnabled = this.config.enabled;
    const next: WebSearchConfig = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : this.config.enabled,
      engine: patch.engine && VALID_ENGINES.has(patch.engine) ? patch.engine : this.config.engine,
      maxResults: patch.maxResults !== undefined
        ? Math.max(1, Math.min(10, Math.round(Number(patch.maxResults) || this.config.maxResults)))
        : this.config.maxResults,
      gemini: {
        usePrimaryEndpoint: typeof patch.gemini?.usePrimaryEndpoint === 'boolean' ? patch.gemini.usePrimaryEndpoint : this.config.gemini.usePrimaryEndpoint,
        baseUrl: patch.gemini?.baseUrl !== undefined ? sanitizeHttpUrl(patch.gemini.baseUrl, this.config.gemini.baseUrl) : this.config.gemini.baseUrl,
        model: typeof patch.gemini?.model === 'string' ? patch.gemini.model.trim() : this.config.gemini.model,
        enableUrlContext: typeof patch.gemini?.enableUrlContext === 'boolean' ? patch.gemini.enableUrlContext : this.config.gemini.enableUrlContext,
      },
      deepseek: {
        usePrimaryEndpoint: typeof patch.deepseek?.usePrimaryEndpoint === 'boolean' ? patch.deepseek.usePrimaryEndpoint : this.config.deepseek.usePrimaryEndpoint,
        baseUrl: patch.deepseek?.baseUrl !== undefined ? sanitizeHttpUrl(patch.deepseek.baseUrl, this.config.deepseek.baseUrl) : this.config.deepseek.baseUrl,
        model: typeof patch.deepseek?.model === 'string' ? patch.deepseek.model.trim() : this.config.deepseek.model,
        searchMode: patch.deepseek?.searchMode && VALID_DS_MODES.has(patch.deepseek.searchMode)
          ? patch.deepseek.searchMode
          : this.config.deepseek.searchMode,
      },
      tavily: {
        baseUrl: patch.tavily?.baseUrl !== undefined ? sanitizeHttpUrl(patch.tavily.baseUrl, this.config.tavily.baseUrl) : this.config.tavily.baseUrl,
      },
      bocha: {
        baseUrl: patch.bocha?.baseUrl !== undefined ? sanitizeHttpUrl(patch.bocha.baseUrl, this.config.bocha.baseUrl) : this.config.bocha.baseUrl,
      },
      searxng: {
        baseUrl: patch.searxng?.baseUrl !== undefined ? sanitizeHttpUrl(patch.searxng.baseUrl, '') : this.config.searxng.baseUrl,
      },
    };
    if (patch.secrets) this.updateSecrets(patch.secrets);
    this.config = next;
    void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(next, null, 2)}\n`).catch(() => {});
    return { status: this.getStatus(), toolsChanged: prevEnabled !== next.enabled };
  }

  private resolveGeminiCreds(): ProviderCredentialSnapshot | null {
    if (this.config.gemini.usePrimaryEndpoint) {
      const p = this.a.readGeminiEndpoint();
      if (p?.baseUrl && p.model && p.apiKey) return p;
    }
    const baseUrl = this.config.gemini.baseUrl;
    const model = this.config.gemini.model;
    const apiKey = this.getSecret('gemini');
    if (baseUrl && model && apiKey) return { baseUrl, model, apiKey };
    return null;
  }

  private resolveDeepSeekCreds(): ProviderCredentialSnapshot | null {
    if (this.config.deepseek.usePrimaryEndpoint) {
      const p = this.a.readDeepSeekEndpoint();
      if (p?.baseUrl && p.model && p.apiKey) return p;
    }
    const baseUrl = this.config.deepseek.baseUrl;
    const model = this.config.deepseek.model;
    const apiKey = this.getSecret('deepseek');
    if (baseUrl && model && apiKey) return { baseUrl, model, apiKey };
    return null;
  }

  /** Executes a live web search using the active configured engine. */
  async search(query: string, maxResults = this.config.maxResults, signal?: AbortSignal): Promise<{ ok: boolean; text: string; sources: Array<{ title: string; url: string }> }> {
    const q = query.trim();
    if (!q) return { ok: false, text: '搜索关键词不能为空', sources: [] };
    const limit = Math.max(1, Math.min(10, Math.round(maxResults)));
    const timeoutSig = AbortSignal.timeout(22_000);
    const sig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;

    try {
      switch (this.config.engine) {
        case 'gemini_google':
          return await this.searchGeminiGoogle(q, limit, sig);
        case 'deepseek_search':
          return await this.searchDeepSeek(q, limit, sig);
        case 'tavily':
          return await this.searchTavily(q, limit, sig);
        case 'bocha':
          return await this.searchBocha(q, limit, sig);
        case 'searxng':
          return await this.searchSearxng(q, limit, sig);
      }
    } catch (err) {
      return { ok: false, text: `联网搜索失败：${err instanceof Error ? err.message : String(err)}`, sources: [] };
    }
  }

  /** Isolated pure Gemini request with `tools: [{ googleSearch: {} }]` (zero custom function mixing!). */
  private async searchGeminiGoogle(query: string, limit: number, signal: AbortSignal): Promise<{ ok: boolean; text: string; sources: Array<{ title: string; url: string }> }> {
    const creds = this.resolveGeminiCreds();
    if (!creds) {
      return { ok: false, text: '未检测到可用的 Gemini 端点或密钥：请在主页连接 Gemini，或在联网搜索插件中填写独立 Gemini 接口与 API Key。', sources: [] };
    }
    const url = `${creds.baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(creds.model)}:generateContent`;
    const body = {
      contents: [{
        role: 'user',
        parts: [{ text: `请使用 Google 搜索查询以下问题，并用简明中文整理最新、准确的要点（不超过 400 字）：\n${query}` }],
      }],
      tools: [{ googleSearch: {} }],
      generationConfig: {
        maxOutputTokens: 1024,
      },
    };
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': creds.apiKey },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 260);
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
  private async searchDeepSeek(query: string, _limit: number, signal: AbortSignal): Promise<{ ok: boolean; text: string; sources: Array<{ title: string; url: string }> }> {
    const creds = this.resolveDeepSeekCreds();
    if (!creds) {
      return { ok: false, text: '未检测到可用的 DeepSeek 联网端点：请在插件设置中填写支持联网的接口地址、模型名与 API Key。', sources: [] };
    }
    const mode = this.config.deepseek.searchMode;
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

    const sendReq = async (payload: Record<string, unknown>) => this.fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.apiKey}` },
      body: JSON.stringify(payload),
      signal,
    });

    let res = await sendReq(body);
    if (res.status === 400) {
      const errText = await res.text().catch(() => '');
      if (/max_completion_tokens/i.test(errText)) {
        const retry = { ...body };
        delete retry.max_completion_tokens;
        retry.max_tokens = 1024;
        res = await sendReq(retry);
      } else {
        return { ok: false, text: `DeepSeek 搜索接口返回 HTTP 400：${errText.slice(0, 240)}`, sources: [] };
      }
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 240);
      return { ok: false, text: `DeepSeek 搜索接口返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`, sources: [] };
    }
    const data = await res.json() as {
      choices?: Array<{ message?: { content?: string; annotations?: Array<{ url_citation?: { url?: string; title?: string } }> } }>;
    };
    const msg = data.choices?.[0]?.message;
    const answer = stripThinkingBlocks(msg?.content ?? '').trim();
    const sources: Array<{ title: string; url: string }> = [];
    for (const ann of msg?.annotations ?? []) {
      const u = ann.url_citation?.url?.trim();
      if (u) sources.push({ title: ann.url_citation?.title?.trim() || u, url: u });
    }
    if (!answer) return { ok: false, text: 'DeepSeek 搜索未返回内容。', sources: [] };
    const lines = [answer];
    if (sources.length) {
      lines.push('', '参考来源：', ...sources.map((s, i) => `${i + 1}. ${s.title} (${s.url})`));
    }
    return { ok: true, text: truncateToTokens(lines.join('\n'), 900), sources };
  }

  private async searchTavily(query: string, limit: number, signal: AbortSignal): Promise<{ ok: boolean; text: string; sources: Array<{ title: string; url: string }> }> {
    const apiKey = this.getSecret('tavily');
    if (!apiKey) return { ok: false, text: '请先在联网搜索插件中配置 Tavily API Key。', sources: [] };
    const endpoint = `${this.config.tavily.baseUrl.replace(/\/+$/, '')}/search`;
    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: apiKey, query, max_results: limit, include_answer: true }),
      signal,
    });
    if (!res.ok) return { ok: false, text: `Tavily 搜索返回 HTTP ${res.status}`, sources: [] };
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

  private async searchBocha(query: string, limit: number, signal: AbortSignal): Promise<{ ok: boolean; text: string; sources: Array<{ title: string; url: string }> }> {
    const apiKey = this.getSecret('bocha');
    if (!apiKey) return { ok: false, text: '请先在联网搜索插件中配置博查（Bocha）API Key。', sources: [] };
    const res = await this.fetchImpl(this.config.bocha.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query, count: limit, summary: true }),
      signal,
    });
    if (!res.ok) return { ok: false, text: `博查搜索返回 HTTP ${res.status}`, sources: [] };
    const data = await res.json() as {
      data?: { webPages?: { value?: Array<{ name?: string; url?: string; snippet?: string; summary?: string }> } };
    };
    const items = (data.data?.webPages?.value ?? []).slice(0, limit);
    const sources = items.filter((r) => r.url).map((r) => ({ title: r.name || r.url!, url: r.url! }));
    const lines = items.map((r, i) => `${i + 1}. ${r.name ?? r.url ?? '结果'} (${r.url ?? ''})\n${(r.summary || r.snippet || '').slice(0, 240)}`);
    return { ok: true, text: truncateToTokens(lines.join('\n\n') || '未找到相关结果。', 900), sources };
  }

  private async searchSearxng(query: string, limit: number, signal: AbortSignal): Promise<{ ok: boolean; text: string; sources: Array<{ title: string; url: string }> }> {
    const base = this.config.searxng.baseUrl.replace(/\/+$/, '');
    if (!base) return { ok: false, text: '请先在联网搜索插件中配置 SearXNG 实例地址。', sources: [] };
    const url = `${base}/search?format=json&q=${encodeURIComponent(query)}`;
    const res = await this.fetchImpl(url, { signal });
    if (!res.ok) return { ok: false, text: `SearXNG 返回 HTTP ${res.status}`, sources: [] };
    const data = await res.json() as { results?: Array<{ title?: string; url?: string; content?: string }> };
    const items = (data.results ?? []).slice(0, limit);
    const sources = items.filter((r) => r.url).map((r) => ({ title: r.title || r.url!, url: r.url! }));
    const lines = items.map((r, i) => `${i + 1}. ${r.title ?? r.url ?? '结果'} (${r.url ?? ''})\n${(r.content ?? '').slice(0, 220)}`);
    return { ok: true, text: truncateToTokens(lines.join('\n\n') || '未找到相关结果。', 900), sources };
  }

  /** Fetches a public webpage (via Gemini native `urlContext` when available, else clean local HTTP fetch). */
  async fetchPage(url: string, focus?: string, signal?: AbortSignal): Promise<{ ok: boolean; text: string }> {
    const cleanUrl = url.trim();
    if (!isPublicHttpUrl(cleanUrl)) {
      return { ok: false, text: '仅允许读取公开的 http:// 或 https:// 网页地址（已拦截内网/本地地址）。' };
    }
    const timeoutSig = AbortSignal.timeout(18_000);
    const sig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;

    // 1. Prefer Gemini native URL Context when Gemini engine is active & enabled
    if (this.config.engine === 'gemini_google' && this.config.gemini.enableUrlContext) {
      const creds = this.resolveGeminiCreds();
      if (creds) {
        try {
          const endpoint = `${creds.baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(creds.model)}:generateContent`;
          const prompt = focus?.trim()
            ? `请阅读网页 ${cleanUrl}，围绕「${focus.trim()}」提取关键要点（不超过 500 字）。`
            : `请阅读网页 ${cleanUrl} 并用简明中文总结核心内容（不超过 500 字）。`;
          const res = await this.fetchImpl(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': creds.apiKey },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              tools: [{ urlContext: {} }],
              generationConfig: { maxOutputTokens: 1024 },
            }),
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
          }
        } catch { /* fall back to direct HTTP fetch */ }
      }
    }

    // 2. Fallback direct HTTP GET + HTML text extraction
    try {
      const res = await this.fetchImpl(cleanUrl, {
        headers: { 'User-Agent': 'Coopanion/1.0 (+desktop-companion)' },
        signal: sig,
      });
      if (!res.ok) return { ok: false, text: `读取网页失败（HTTP ${res.status}）` };
      const raw = await res.text();
      const plain = stripHtmlToText(raw);
      if (!plain) return { ok: false, text: '网页未提取到可读文本内容。' };
      return { ok: true, text: truncateToTokens(plain, 900) };
    } catch (err) {
      return { ok: false, text: `读取网页失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  envPromptVars(): Record<string, string> {
    return {};
  }

  tools(): ToolDef[] {
    if (!this.config.enabled) return [];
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

  webUi(_language: Language = 'zh'): WorldWebUiDecl {
    return {
      label: '联网搜索',
      panels: [
        { id: 'search', title: '联网搜索配置', getMethods: ['status'] },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'search') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.getStatus();
        if (method === 'save') {
          const { status, toolsChanged } = this.updateConfig((args[0] ?? {}) as Parameters<WebSearchWorld['updateConfig']>[0]);
          await this.writer.flush();
          if (toolsChanged) void this.a.reloadPrefix().catch(() => {});
          return status;
        }
        if (method === 'test') {
          const q = typeof args[0] === 'string' && args[0].trim() ? args[0].trim() : '今天北京天气';
          const started = Date.now();
          const res = await this.search(q, 3);
          return { ...res, latencyMs: Date.now() - started };
        }
        throw new Error(`no method ${method}`);
      },
    };
  }

  async start(_host: WorldHost): Promise<void> {}
  async stop(): Promise<void> {
    await this.writer.flush();
  }
}

const DESCRIBE: WorldDescribe = {
  tools: describeTools([WEB_SEARCH_TOOL_DECL, WEB_FETCH_TOOL_DECL], {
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

export function webSearchWorldDefinition(assembly: WebSearchWorldAssembly): WorldDefinition<WorldSection> {
  return {
    id: WEB_SEARCH_WORLD_ID,
    label: '联网搜索',
    defaults: () => ({ enabled: true }),
    create: () => new WebSearchWorld(assembly),
    describe: DESCRIBE,
  };
}
