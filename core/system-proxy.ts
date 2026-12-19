/**
 * The network proxy router for Core's outbound requests.
 *
 * Priority per non-loopback / non-NO_PROXY origin:
 * 1. Manual override configured in settings (`companion.proxyUrl`, hot-reloadable via `setManualProxy`).
 * 2. System proxy asked of the Electron app process per host (`companion:proxy`, honoring PAC scripts),
 *    or initial environment proxy variables (`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`) captured at boot.
 *
 * Supports HTTP, HTTPS, and SOCKS5 / SOCKS5H proxies seamlessly for both `fetch` (undici)
 * and `node:http` / `node:https`. Loopback & NO_PROXY origins always go direct.
 * Embedded proxy credentials are redacted from all log output.
 */
import http from 'node:http';
import https from 'node:https';
import { Agent, Dispatcher, ProxyAgent, setGlobalDispatcher } from 'undici';
import {
  createSocks5NodeAgents,
  createSocks5UndiciAgent,
  isSocks5ProxyUrl,
  matchesNoProxy,
  normalizeProxyUrl,
  redactProxyUrl,
} from './socks5.ts';

/** How long an answer for an origin is used before it is asked again. */
export const PROXY_TTL_MS = 10_000;
/** An answer the app process has not given after this long counts as direct. */
export const ASK_MS = 6_000;
/** Max cached origin answers to keep memory bounded. */
const MAX_CACHED_ORIGINS = 256;
/** Origins whose answers node:http, node:https and child processes follow independently per scheme. */
const SHARED_HTTP_ORIGIN = 'http://registry.npmjs.org';
const SHARED_HTTPS_ORIGIN = 'https://registry.npmjs.org';
const HTTP_VARS = ['HTTP_PROXY', 'http_proxy'] as const;
const HTTPS_VARS = ['HTTPS_PROXY', 'https_proxy'] as const;

/** The app process's answer: a proxy URL Node can use, or null for direct, and the rule it came from. */
export interface ProxyAnswer { proxy: string | null; rule: string }
export type AskProxy = (url: string) => Promise<ProxyAnswer>;

/** Active global SystemProxy controller (installed by boot.ts or companion.ts). */
let activeSystemProxy: SystemProxy | null = null;
let activeRefreshShared: (() => Promise<void>) | null = null;

/** Updates the manual proxy override at runtime (empty/null returns to system/env proxy). */
export function setManualProxy(rawProxyUrl: string | null | undefined): string | null {
  const normalized = normalizeProxyUrl(rawProxyUrl);
  activeSystemProxy?.setManualProxy(normalized);
  void activeRefreshShared?.();
  return normalized;
}

/** Resolves the active proxy URL for `origin` (honoring manual override, PAC scripts, and NO_PROXY), or empty string for direct. */
export async function lookupSystemProxy(origin: string): Promise<string> {
  if (!activeSystemProxy) return '';
  return (await activeSystemProxy.lookup(origin)) ?? '';
}

/** Answers per origin, asked again once PROXY_TTL_MS old; one question per origin at a time. Never rejects. */
export class SystemProxy {
  private readonly answers = new Map<string, { proxy: string | null; rule: string; at: number }>();
  private readonly asking = new Map<string, Promise<string | null>>();
  private manualProxy: string | null = null;
  private generation = 0;

  constructor(
    private readonly ask: AskProxy,
    private readonly log: (line: string) => void = (line) => console.log(line),
    private readonly ttlMs = PROXY_TTL_MS,
    private readonly now: () => number = Date.now,
    private readonly noProxyEnv: () => string = () => process.env.NO_PROXY || process.env.no_proxy || '',
  ) {}

  /** Sets or clears a manual proxy override (`http://`, `https://`, `socks5://`, `socks5h://`). */
  setManualProxy(proxyUrl: string | null): void {
    const next = normalizeProxyUrl(proxyUrl);
    if (next === this.manualProxy) return;
    this.manualProxy = next;
    this.generation += 1;
    this.answers.clear();
    this.asking.clear();
    this.log(`proxy: manual override ${next ? redactProxyUrl(next) : 'OFF (follow system/env)'}`);
  }

  getManualProxy(): string | null {
    return this.manualProxy;
  }

  /** The proxy URL for `origin`, or null to go direct. */
  lookup(origin: string): Promise<string | null> {
    let host: string;
    try { host = new URL(origin).hostname; } catch { return Promise.resolve(null); }
    if (matchesNoProxy(host, this.noProxyEnv())) return Promise.resolve(null);
    if (this.manualProxy) return Promise.resolve(this.manualProxy);
    const known = this.answers.get(origin);
    if (known && this.now() - known.at < this.ttlMs) return Promise.resolve(known.proxy);
    const pending = this.asking.get(origin);
    if (pending) return pending;
    const gen = this.generation;
    const asked = this.ask(origin)
      .catch((e: unknown): ProxyAnswer => ({ proxy: null, rule: `DIRECT (no answer: ${e instanceof Error ? e.message : e})` }))
      .then(({ proxy, rule }) => {
        if (this.generation !== gen) {
          return this.manualProxy ?? proxy;
        }
        if (!known || known.rule !== rule) this.log(`proxy: ${origin} ${rule}`);
        if (this.answers.size >= MAX_CACHED_ORIGINS && !this.answers.has(origin)) {
          const oldest = this.answers.keys().next().value;
          if (oldest !== undefined) this.answers.delete(oldest);
        }
        this.answers.set(origin, { proxy, rule, at: this.now() });
        this.asking.delete(origin);
        return proxy;
      });
    this.asking.set(origin, asked);
    return asked;
  }
}

type Handler = Dispatcher.DispatchHandler & { onError?: (err: Error) => void };
const MAX_PROXY_AGENTS = 16;

/** fetch's dispatcher: each request goes direct or through the HTTP/HTTPS/SOCKS5 proxy its origin has now. */
export class SystemProxyDispatcher extends Dispatcher {
  private readonly direct = new Agent();
  private readonly proxies = new Map<string, Dispatcher>();

  constructor(private readonly system: SystemProxy) { super(); }

  override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    let aborted = false;
    let paused = false;
    let terminalCalled = false;
    let abortReason: Error | null = null;
    let innerController: Dispatcher.DispatchController | null = null;
    let innerAbort: ((err?: Error) => void) | null = null;

    const notifyError = (err: Error) => {
      if (terminalCalled) return;
      terminalCalled = true;
      if (typeof handler.onResponseError === 'function') {
        handler.onResponseError(controller, err);
      } else {
        (handler as Handler).onError?.(err);
      }
    };
    const abort = (reason?: Error) => {
      if (aborted) return;
      aborted = true;
      abortReason = reason instanceof Error ? reason : new Error(reason ? String(reason) : 'Request aborted');
      if (innerController) {
        innerController.abort(abortReason);
      } else if (innerAbort) {
        innerAbort(abortReason);
      } else {
        notifyError(abortReason);
      }
    };
    const controller: Dispatcher.DispatchController = {
      get aborted() { return aborted; },
      get paused() { return innerController ? innerController.paused : paused; },
      get reason() { return abortReason; },
      get rawHeaders() { return innerController?.rawHeaders ?? null; },
      get rawTrailers() { return innerController?.rawTrailers ?? null; },
      abort: (reason: Error) => abort(reason),
      pause() {
        paused = true;
        innerController?.pause();
      },
      resume() {
        paused = false;
        innerController?.resume();
      },
    };

    const isV7 = typeof handler.onRequestStart === 'function';
    if (isV7) {
      try {
        handler.onRequestStart!(controller, {});
      } catch (err) {
        abort(err instanceof Error ? err : new Error(String(err)));
        return false;
      }
    } else if (typeof handler.onConnect === 'function') {
      try {
        handler.onConnect(abort);
      } catch (err) {
        abort(err instanceof Error ? err : new Error(String(err)));
        return false;
      }
    }
    if (aborted) return false;

    const wrappedHandler: Dispatcher.DispatchHandler = isV7
      ? {
          onRequestStart(innerCtrl) {
            innerController = innerCtrl;
            if (aborted) {
              innerCtrl.abort(abortReason ?? new Error('Request aborted'));
            } else if (paused) {
              innerCtrl.pause();
            }
          },
          ...(handler.onRequestUpgrade
            ? {
                onRequestUpgrade(_c, statusCode, headers, socket) {
                  handler.onRequestUpgrade!(controller, statusCode, headers, socket);
                },
              }
            : {}),
          ...(handler.onResponseStart
            ? {
                onResponseStart(_c, statusCode, headers, statusMessage) {
                  handler.onResponseStart!(controller, statusCode, headers, statusMessage);
                },
              }
            : {}),
          ...(handler.onResponseData
            ? {
                onResponseData(_c, chunk) {
                  handler.onResponseData!(controller, chunk);
                },
              }
            : {}),
          ...(handler.onResponseEnd
            ? {
                onResponseEnd(_c, trailers) {
                  terminalCalled = true;
                  handler.onResponseEnd!(controller, trailers);
                },
              }
            : {}),
          onResponseError(_c, error) {
            notifyError(error);
          },
          ...(handler.onBodySent
            ? {
                onBodySent(chunkSize, totalBytesSent) {
                  handler.onBodySent!(chunkSize, totalBytesSent);
                },
              }
            : {}),
        }
      : {
          onConnect(rawAbort) {
            innerAbort = rawAbort;
            if (aborted) {
              rawAbort(abortReason ?? new Error('Request aborted'));
            }
          },
          onError(error) {
            notifyError(error);
          },
          ...(handler.onUpgrade
            ? {
                onUpgrade(statusCode, headers, socket) {
                  handler.onUpgrade!(statusCode, headers, socket);
                },
              }
            : {}),
          ...(handler.onResponseStarted
            ? {
                onResponseStarted() {
                  handler.onResponseStarted!();
                },
              }
            : {}),
          ...(handler.onHeaders
            ? {
                onHeaders(statusCode, headers, resume, statusText) {
                  return handler.onHeaders!(statusCode, headers, resume, statusText);
                },
              }
            : {}),
          ...(handler.onData
            ? {
                onData(chunk) {
                  return handler.onData!(chunk);
                },
              }
            : {}),
          ...(handler.onComplete
            ? {
                onComplete(trailers) {
                  terminalCalled = true;
                  handler.onComplete!(trailers);
                },
              }
            : {}),
          ...(handler.onBodySent
            ? {
                onBodySent(chunkSize, totalBytesSent) {
                  handler.onBodySent!(chunkSize, totalBytesSent);
                },
              }
            : {}),
        };

    void this.system.lookup(String(opts.origin)).then((proxy) => {
      if (aborted) return;
      try {
        this.route(proxy).dispatch(opts, wrappedHandler);
      } catch (err) {
        notifyError(err instanceof Error ? err : new Error(String(err)));
      }
    });
    return true;
  }

  private route(proxy: string | null): Dispatcher {
    if (!proxy) return this.direct;
    let agent = this.proxies.get(proxy);
    if (!agent) {
      if (this.proxies.size >= MAX_PROXY_AGENTS) {
        const oldestKey = this.proxies.keys().next().value;
        if (oldestKey !== undefined) {
          const evicted = this.proxies.get(oldestKey);
          this.proxies.delete(oldestKey);
          void evicted?.close().catch(() => {});
        }
      }
      agent = isSocks5ProxyUrl(proxy) ? createSocks5UndiciAgent(proxy) : new ProxyAgent(proxy);
      this.proxies.set(proxy, agent);
    }
    return agent;
  }

  override close(callback: () => void): void;
  override close(): Promise<void>;
  override close(callback?: () => void): Promise<void> | void {
    const done = Promise.all([this.direct, ...this.proxies.values()].map((d) => d.close())).then(() => {});
    if (!callback) return done;
    void done.then(callback);
  }

  override destroy(err: Error | null, callback: () => void): void;
  override destroy(callback: () => void): void;
  override destroy(err: Error | null): Promise<void>;
  override destroy(): Promise<void>;
  override destroy(a?: Error | null | (() => void), b?: () => void): Promise<void> | void {
    const err = typeof a === 'function' ? null : a ?? null;
    const callback = typeof a === 'function' ? a : b;
    const done = Promise.all([this.direct, ...this.proxies.values()].map((d) => d.destroy(err))).then(() => {});
    if (!callback) return done;
    void done.then(callback);
  }
}

function destroyIdleSockets(agent: http.Agent | https.Agent): void {
  const free = agent.freeSockets;
  if (!free) return;
  for (const list of Object.values(free)) {
    for (const sock of list ?? []) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
  }
}

function buildNoProxyWithLoopback(): string {
  const raw = process.env.NO_PROXY || process.env.no_proxy || '';
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  for (const host of ['127.0.0.1', 'localhost', '::1']) {
    if (!parts.some((p) => p.toLowerCase() === host)) parts.push(host);
  }
  return parts.join(',');
}

/** Points node:http, node:https and child-process proxy env vars independently for HTTP vs HTTPS (preserving HTTP-only / split configs). */
function shareProxy(httpProxy: string | null, httpsProxy: string | null): void {
  const prevHttp = http.globalAgent;
  const prevHttps = https.globalAgent;
  const noProxy = buildNoProxyWithLoopback();

  const httpSocks = Boolean(httpProxy && isSocks5ProxyUrl(httpProxy));
  const httpsSocks = Boolean(httpsProxy && isSocks5ProxyUrl(httpsProxy));

  // Configure env vars for child processes
  if (httpSocks || httpsSocks) {
    process.env.ALL_PROXY = (httpsSocks ? httpsProxy : httpProxy)!;
    process.env.all_proxy = process.env.ALL_PROXY;
  } else {
    delete process.env.ALL_PROXY;
    delete process.env.all_proxy;
  }
  for (const key of HTTP_VARS) {
    if (httpProxy && !httpSocks) process.env[key] = httpProxy;
    else delete process.env[key];
  }
  for (const key of HTTPS_VARS) {
    if (httpsProxy && !httpsSocks) process.env[key] = httpsProxy;
    else delete process.env[key];
  }

  // Configure `http.globalAgent` & `https.globalAgent` independently (deduplicating when both share one SOCKS5 proxy)
  if (httpSocks && httpsSocks && httpProxy === httpsProxy) {
    const shared = createSocks5NodeAgents(httpProxy!);
    http.globalAgent = shared.httpAgent;
    https.globalAgent = shared.httpsAgent;
  } else {
    if (httpSocks) {
      http.globalAgent = createSocks5NodeAgents(httpProxy!).httpAgent;
    } else {
      const proxyEnv = httpProxy ? { HTTP_PROXY: httpProxy, NO_PROXY: noProxy } : {};
      http.globalAgent = new http.Agent({ keepAlive: true, proxyEnv } as http.AgentOptions);
    }
    if (httpsSocks) {
      https.globalAgent = createSocks5NodeAgents(httpsProxy!).httpsAgent;
    } else {
      const proxyEnv = httpsProxy ? { HTTPS_PROXY: httpsProxy, NO_PROXY: noProxy } : {};
      https.globalAgent = new https.Agent({ keepAlive: true, proxyEnv } as http.AgentOptions);
    }
  }

  // Only close idle keep-alive sockets on the previous agents so active in-flight HTTP requests finish cleanly
  destroyIdleSockets(prevHttp);
  destroyIdleSockets(prevHttps);
}

/**
 * Snapshot-based fallback proxy resolver that reads initial process env variables ONCE
 * (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`) so mutations by `shareProxy()` never feed back.
 */
export function askEnvProxy(initialEnv: NodeJS.ProcessEnv = process.env): AskProxy {
  const snapshot = {
    https: normalizeProxyUrl(initialEnv.HTTPS_PROXY || initialEnv.https_proxy || ''),
    http: normalizeProxyUrl(initialEnv.HTTP_PROXY || initialEnv.http_proxy || ''),
    all: normalizeProxyUrl(initialEnv.ALL_PROXY || initialEnv.all_proxy || ''),
  };
  return async (url) => {
    const isHttps = url.startsWith('https:');
    const proxy = (isHttps ? snapshot.https : snapshot.http) || snapshot.all;
    return { proxy, rule: proxy ? `ENV ${redactProxyUrl(proxy)}` : 'DIRECT' };
  };
}

/** Asks the app process over the IPC channel; an answer that does not come within ASK_MS counts as direct. */
export function askAppProcess(): AskProxy {
  let seq = 0;
  const waiting = new Map<number, (answer: ProxyAnswer) => void>();
  process.on('message', (msg: { type?: string; id?: number; proxy?: unknown; rule?: unknown }) => {
    if (msg?.type !== 'companion:proxy' || typeof msg.id !== 'number') return;
    const rawProxy = typeof msg.proxy === 'string' ? msg.proxy : null;
    const proxy = rawProxy ? normalizeProxyUrl(rawProxy) : null;
    const rule = rawProxy && !proxy
      ? 'DIRECT (invalid proxy URL from app)'
      : (typeof msg.rule === 'string' ? msg.rule : 'DIRECT');
    waiting.get(msg.id)?.({ proxy, rule });
    waiting.delete(msg.id);
  });
  return (url) => new Promise<ProxyAnswer>((resolve) => {
    const id = ++seq;
    const timer = setTimeout(() => { waiting.delete(id); resolve({ proxy: null, rule: `DIRECT (no answer in ${ASK_MS} ms)` }); }, ASK_MS);
    timer.unref();
    waiting.set(id, (answer) => { clearTimeout(timer); resolve(answer); });
    if (!process.send?.({ type: 'companion:proxy', id, url })) { clearTimeout(timer); waiting.delete(id); resolve({ proxy: null, rule: 'DIRECT (no app process)' }); }
  });
}

/**
 * Routes fetch per origin through `system` and keeps node:http, node:https and child processes on the
 * shared answer, refreshed every `ttlMs`. Resolves once the first shared answer is in.
 * Returns a disposer that stops the refresh timer.
 */
export async function installSystemProxy(system: SystemProxy, ttlMs = PROXY_TTL_MS): Promise<() => void> {
  activeSystemProxy = system;
  setGlobalDispatcher(new SystemProxyDispatcher(system));
  let sharedKey: string | undefined;
  const refresh = async () => {
    try {
      const [httpProxy, httpsProxy] = await Promise.all([
        system.lookup(SHARED_HTTP_ORIGIN),
        system.lookup(SHARED_HTTPS_ORIGIN),
      ]);
      const key = `${httpProxy ?? ''}|${httpsProxy ?? ''}`;
      if (key !== sharedKey) {
        sharedKey = key;
        shareProxy(httpProxy, httpsProxy);
      }
    } catch (err) {
      console.warn('[system-proxy] refresh failed:', err instanceof Error ? err.message : String(err));
    }
  };
  activeRefreshShared = refresh;
  await refresh();
  const timer = setInterval(() => { void refresh(); }, ttlMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    if (activeSystemProxy === system) {
      activeSystemProxy = null;
      activeRefreshShared = null;
    }
  };
}
