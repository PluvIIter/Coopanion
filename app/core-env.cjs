const net = require('node:net');

/** Local IPC stays direct even when a proxy is configured for downloads and model requests. */
function coreEnvironment(env) {
  const bypass = [...new Set([
    ...(env.NO_PROXY ?? '').split(','), ...(env.no_proxy ?? '').split(','),
    '127.0.0.1', 'localhost', '::1', '[::1]',
  ].map(s => s.trim()).filter(Boolean))].join(',');
  const own = PROXY_VARS.some(k => env[k]);
  // without proxy variables of its own the Core asks the app process per host (core/system-proxy.ts)
  return { ...env, ELECTRON_RUN_AS_NODE: '1', NODE_USE_ENV_PROXY: '1', NO_PROXY: bypass, no_proxy: bypass, ...(own ? {} : { COOPANION_SYSTEM_PROXY: '1' }) };
}

const PROXY_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
/** A lookup still unanswered after this long (an unreachable PAC script) counts as failed, and the request goes direct. */
const PROXY_LOOKUP_MS = 5000;

/** Where the Core's proxy comes from, as the line for core.log: proxy variables in `env` win over the system's. */
function proxySource(env) {
  return PROXY_VARS.some(k => env[k]) ? 'proxy: environment variables' : 'proxy: system, looked up per host as requests go out';
}

/** Wraps bare IPv6 proxy host/host:port entries in brackets (e.g. `::1:7890` -> `[::1]:7890`). */
function formatProxyHost(host) {
  if (!host || host.startsWith('[')) return host;
  if ((host.match(/:/g) || []).length <= 1) return host;
  const lastColon = host.lastIndexOf(':');
  const maybeAddr = host.slice(0, lastColon);
  const maybePort = host.slice(lastColon + 1);
  if (/^\d{1,5}$/.test(maybePort)) {
    const port = Number(maybePort);
    if (port >= 1 && port <= 65535 && net.isIPv6(maybeAddr)) {
      return `[${maybeAddr}]:${port}`;
    }
  }
  return net.isIPv6(host) ? `[${host}]` : host;
}

/**
 * The system proxy for `url`, as the Core asks for it (`companion:proxy`): `proxy` is the URL Node can use, or null
 * to go direct, and `rule` the first entry of the answer for the log. `resolveProxy` answers in Chromium's form
 * (`PROXY host:port; DIRECT`), PAC scripts included; its first entry decides. Supports HTTP, HTTPS and SOCKS5/SOCKS
 * proxies (resolved remotely via `socks5h://`). A lookup that fails or outlasts PROXY_LOOKUP_MS goes direct.
 * @param {string} url
 * @param {(url: string) => Promise<string>} resolveProxy
 * @returns {Promise<{ proxy: string | null, rule: string }>}
 */
async function lookupProxy(url, resolveProxy) {
  let answer;
  let timer;
  try {
    answer = await Promise.race([
      resolveProxy(url),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${PROXY_LOOKUP_MS} ms`)), PROXY_LOOKUP_MS); }),
    ]);
  } catch (e) {
    return { proxy: null, rule: `DIRECT (system proxy lookup failed: ${e instanceof Error ? e.message : e})` };
  } finally { clearTimeout(timer); }
  const first = String(answer).split(';')[0].trim();
  const [scheme, rawHost] = first.split(/\s+/);
  const host = rawHost ? formatProxyHost(rawHost) : '';
  if ((scheme === 'PROXY' || scheme === 'HTTPS') && host) return { proxy: `${scheme === 'HTTPS' ? 'https' : 'http'}://${host}`, rule: first };
  if ((scheme === 'SOCKS5' || scheme === 'SOCKS') && host) return { proxy: `socks5h://${host}`, rule: first };
  if (scheme?.startsWith('SOCKS')) return { proxy: null, rule: `DIRECT (unsupported SOCKS scheme ${first})` };
  return { proxy: null, rule: 'DIRECT' };
}

module.exports = { coreEnvironment, proxySource, lookupProxy, PROXY_LOOKUP_MS };
