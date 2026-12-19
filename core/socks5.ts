/**
 * Zero-dependency RFC 1928 / RFC 1929 SOCKS5 & SOCKS5H tunnel connector for undici (`fetch`)
 * and `node:http` / `node:https`.
 *
 * Domain hostnames are sent with ATYP=0x03 (domain name) so DNS resolves on the proxy side
 * (preventing local DNS poisoning for endpoints like Gemini/OpenAI). Literal IPv4/IPv6 addresses
 * (including IPv4-mapped IPv6 like ::ffff:127.0.0.1) use ATYP=0x01 / ATYP=0x04.
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { Agent as UndiciAgent } from 'undici';

export interface ParsedSocks5Proxy {
  host: string;
  port: number;
  username?: string;
  password?: string;
}

const SOCKS5_PROTOCOLS = new Set(['socks:', 'socks5:', 'socks5h:']);

/** Strips surrounding IPv6 brackets `[...]` and trailing dot from a hostname. */
export function cleanHostname(host: string): string {
  return host.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

/** Returns true for loopback/local hosts that must NEVER be proxied. */
export function isLoopbackHost(host: string): boolean {
  const h = cleanHostname(host);
  if (!h) return false;
  return h === 'localhost'
    || h.endsWith('.localhost')
    || h === '0.0.0.0'
    || h === '::1'
    || h === '0:0:0:0:0:0:0:1'
    || /^127(?:\.\d{1,3}){3}$/.test(h)
    || /^::ffff:127(?:\.\d{1,3}){3}$/.test(h)
    || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(h);
}

/** Evaluates `NO_PROXY` / `no_proxy` comma-separated rules against a hostname. */
export function matchesNoProxy(host: string, noProxyRaw = process.env.NO_PROXY || process.env.no_proxy || ''): boolean {
  const h = cleanHostname(host);
  if (!h) return false;
  if (isLoopbackHost(h)) return true;
  if (!noProxyRaw) return false;
  for (const rawEntry of noProxyRaw.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let cleaned: string;
    if (entry.startsWith('[')) {
      cleaned = cleanHostname(entry.replace(/\]:\d+$/, ']'));
    } else {
      // Only strip :port when there is a single colon so bare IPv6 entries (`fd00::10`, `fe80::1`, `::1`) stay intact
      const stripped = (entry.match(/:/g)?.length ?? 0) === 1
        ? entry.replace(/:\d+$/, '')
        : entry;
      cleaned = cleanHostname(stripped.replace(/^\*\./, '').replace(/^\./, ''));
    }
    if (!cleaned) continue;
    if (h === cleaned || h.endsWith(`.${cleaned}`)) return true;
  }
  return false;
}

/** Redacts embedded `user:pass@` credentials from a proxy URL before writing to logs. */
export function redactProxyUrl(proxyUrl: string | null | undefined): string {
  if (!proxyUrl) return 'DIRECT';
  try {
    const u = new URL(proxyUrl);
    if (u.username || u.password) {
      u.username = '***';
      u.password = '';
    }
    return u.toString().replace(/\/$/, '');
  } catch {
    return '[invalid-proxy-url]';
  }
}

/** Returns true when `proxyUrl` uses a SOCKS5 scheme (`socks://`, `socks5://`, `socks5h://`). */
export function isSocks5ProxyUrl(proxyUrl: string | null | undefined): boolean {
  if (!proxyUrl) return false;
  try {
    return SOCKS5_PROTOCOLS.has(new URL(proxyUrl).protocol.toLowerCase());
  } catch {
    return false;
  }
}

/** Parses a `socks5[h]://[user:pass@]host[:port]` URL. Throws on invalid URLs or schemes. */
export function parseSocks5ProxyUrl(proxyUrl: string): ParsedSocks5Proxy {
  const url = new URL(proxyUrl);
  if (!SOCKS5_PROTOCOLS.has(url.protocol.toLowerCase())) {
    throw new Error(`Unsupported SOCKS5 protocol: ${url.protocol}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new Error('SOCKS5 proxy URL is missing hostname');
  const port = url.port ? Number(url.port) : 1080;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid SOCKS5 proxy port: ${url.port}`);
  }
  const hasCreds = url.username !== '' || url.password !== '';
  const username = hasCreds ? decodeURIComponent(url.username) : undefined;
  const password = hasCreds ? decodeURIComponent(url.password) : undefined;
  return { host, port, ...(username !== undefined ? { username } : {}), ...(password !== undefined ? { password } : {}) };
}

/** Normalizes and validates a user-typed proxy URL (`http:`, `https:`, `socks:`, `socks5:`, `socks5h:`). */
export function normalizeProxyUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    const proto = u.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:' && !SOCKS5_PROTOCOLS.has(proto)) return null;
    if (!u.hostname) return null;
    if (u.port) {
      const port = Number(u.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    if (u.username) decodeURIComponent(u.username);
    if (u.password) decodeURIComponent(u.password);
    return trimmed;
  } catch {
    return null;
  }
}

/** Expands any valid IPv6 address (including IPv4-mapped like `::ffff:192.0.2.128`) into 16 bytes. */
function expandIpv6(ip: string): Buffer {
  let addr = ip.replace(/%.+$/, ''); // drop zone index if present
  // Convert trailing dotted IPv4 segment into two 16-bit hex groups
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map(Number);
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      throw new Error(`Invalid IPv4-mapped IPv6 address: ${ip}`);
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const [left, right] = addr.split('::');
  const leftParts = left ? left.split(':').filter(Boolean) : [];
  const rightParts = right ? right.split(':').filter(Boolean) : [];
  const missing = 8 - (leftParts.length + rightParts.length);
  const full = [...leftParts, ...Array(Math.max(0, missing)).fill('0'), ...rightParts];
  if (full.length !== 8) throw new Error(`Invalid IPv6 address: ${ip}`);
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) out.writeUInt16BE(parseInt(full[i] || '0', 16), i * 2);
  return out;
}

/** Encodes a target host + port into RFC 1928 ATYP + DST.ADDR + DST.PORT bytes. */
function encodeTargetAddress(targetHost: string, targetPort: number): Buffer {
  const cleanHost = targetHost.replace(/^\[|\]$/g, '');
  const ipKind = net.isIP(cleanHost);
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(targetPort, 0);

  if (ipKind === 4) {
    const octets = cleanHost.split('.').map(Number);
    return Buffer.concat([Buffer.from([0x01, ...octets]), portBuf]);
  }
  if (ipKind === 6) {
    const ipv6Bytes = expandIpv6(cleanHost);
    return Buffer.concat([Buffer.from([0x04]), ipv6Bytes, portBuf]);
  }
  const nameBuf = Buffer.from(cleanHost, 'utf8');
  if (nameBuf.length === 0 || nameBuf.length > 255) {
    throw new Error(`Invalid SOCKS5 target hostname length: ${nameBuf.length}`);
  }
  return Buffer.concat([Buffer.from([0x03, nameBuf.length]), nameBuf, portBuf]);
}

const REPLY_MESSAGES: Record<number, string> = {
  0x01: 'general SOCKS server failure',
  0x02: 'connection not allowed by ruleset',
  0x03: 'network unreachable',
  0x04: 'host unreachable',
  0x05: 'connection refused by destination host',
  0x06: 'TTL expired',
  0x07: 'command not supported',
  0x08: 'address type not supported',
};

/**
 * Opens a raw TCP tunnel through `proxy` to `targetHost:targetPort` using SOCKS5 CONNECT.
 * Invokes `onReady` synchronously on completion so the caller attaches its own error/TLS
 * listeners with zero microtask window for unhandled `'error'` crashes.
 */
export function openSocks5TunnelCallback(
  proxy: ParsedSocks5Proxy,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  cb: (err: Error | null, socket?: net.Socket) => void,
  signal?: AbortSignal | null,
): void {
  if (signal?.aborted) {
    cb(new Error('SOCKS5 tunnel aborted'));
    return;
  }
  const socket = net.connect({ host: proxy.host, port: proxy.port });
  let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let stage: 'greeting' | 'auth' | 'connect' | 'done' = 'greeting';
  let settled = false;

  const onAbort = () => fail(new Error('SOCKS5 tunnel aborted'));
  const cleanup = () => {
    socket.pause();
    socket.removeListener('data', onData);
    socket.removeListener('error', onError);
    socket.removeListener('close', onClose);
    socket.removeListener('timeout', onTimeout);
    signal?.removeEventListener('abort', onAbort);
    socket.setTimeout(0);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const fail = (err: Error) => {
    if (settled) return;
    settled = true;
    cleanup();
    socket.destroy();
    cb(err);
  };
  const succeed = (leftover: Buffer) => {
    if (settled) return;
    settled = true;
    cleanup();
    if (leftover.length > 0) socket.unshift(leftover);
    // cleanup() paused the socket before unshift() so leftover bytes are never dropped in flowing mode;
    // since pause() leaves readableFlowing === false, auto-resume once the caller attaches its first 'data' listener.
    const onNewListener = (event: string | symbol) => {
      if (event !== 'data') return;
      socket.removeListener('newListener', onNewListener);
      queueMicrotask(() => {
        if (!socket.destroyed && socket.listenerCount('data') > 0) socket.resume();
      });
    };
    socket.on('newListener', onNewListener);
    cb(null, socket);
  };

  const sendConnectRequest = () => {
    stage = 'connect';
    const addr = encodeTargetAddress(targetHost, targetPort);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addr]));
  };

  const onData = (chunk: Buffer) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    try {
      while (true) {
        if (stage === 'greeting') {
          if (buf.length < 2) return;
          const ver = buf[0]!;
          const method = buf[1]!;
          buf = buf.subarray(2);
          if (ver !== 0x05) return fail(new Error(`Invalid SOCKS5 version: ${ver}`));
          if (method === 0x00) {
            sendConnectRequest();
            continue;
          }
          if (method === 0x02) {
            if (proxy.username === undefined) return fail(new Error('SOCKS5 proxy requires username/password'));
            const uBuf = Buffer.from(proxy.username, 'utf8');
            const pBuf = Buffer.from(proxy.password ?? '', 'utf8');
            if (uBuf.length > 255 || pBuf.length > 255) return fail(new Error('SOCKS5 credentials exceed 255 bytes'));
            stage = 'auth';
            socket.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
            continue;
          }
          return fail(new Error(`SOCKS5 proxy rejected authentication methods (0x${method.toString(16)})`));
        }

        if (stage === 'auth') {
          if (buf.length < 2) return;
          const authVer = buf[0]!;
          const status = buf[1]!;
          buf = buf.subarray(2);
          if (authVer !== 0x01) return fail(new Error(`Invalid SOCKS5 auth reply version: ${authVer}`));
          if (status !== 0x00) return fail(new Error(`SOCKS5 authentication failed (status 0x${status.toString(16)})`));
          sendConnectRequest();
          continue;
        }

        if (stage === 'connect') {
          if (buf.length < 4) return;
          const ver = buf[0]!;
          const rep = buf[1]!;
          const atyp = buf[3]!;
          if (ver !== 0x05) return fail(new Error(`Invalid SOCKS5 connect reply version: ${ver}`));
          if (rep !== 0x00) {
            return fail(new Error(`SOCKS5 connect failed: ${REPLY_MESSAGES[rep] ?? `code 0x${rep.toString(16)}`}`));
          }
          let needed: number;
          if (atyp === 0x01) needed = 4 + 4 + 2;
          else if (atyp === 0x04) needed = 4 + 16 + 2;
          else if (atyp === 0x03) {
            if (buf.length < 5) return;
            needed = 4 + 1 + buf[4]! + 2;
          } else {
            return fail(new Error(`Unknown SOCKS5 reply ATYP: 0x${atyp.toString(16)}`));
          }
          if (buf.length < needed) return;
          const leftover = buf.subarray(needed);
          stage = 'done';
          succeed(leftover);
          return;
        }
        return;
      }
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const onError = (err: Error) => fail(err);
  const onClose = () => fail(new Error('SOCKS5 proxy closed connection during handshake'));
  const onTimeout = () => fail(new Error(`SOCKS5 handshake timed out after ${timeoutMs} ms`));

  socket.setTimeout(timeoutMs);
  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);
  socket.on('timeout', onTimeout);
  socket.once('connect', () => {
    const hasAuth = proxy.username !== undefined;
    const methods = hasAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00];
    socket.write(Buffer.from(methods));
  });
}

/** Promise wrapper around `openSocks5TunnelCallback`. */
export function openSocks5Tunnel(
  proxy: ParsedSocks5Proxy,
  targetHost: string,
  targetPort: number,
  timeoutMs = 15_000,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    openSocks5TunnelCallback(proxy, targetHost, targetPort, timeoutMs, (err, socket) => {
      if (err || !socket) reject(err ?? new Error('SOCKS5 tunnel failed'));
      else resolve(socket);
    });
  });
}

/** Creates an undici `Agent` whose connections tunnel through the given SOCKS5/SOCKS5H proxy. */
export function createSocks5UndiciAgent(proxyUrl: string, timeoutMs = 15_000): UndiciAgent {
  const parsed = parseSocks5ProxyUrl(proxyUrl);
  return new UndiciAgent({
    connect(opts, cb) {
      const isHttps = opts.protocol === 'https:';
      const targetPort = opts.port ? Number(opts.port) : isHttps ? 443 : 80;
      const targetHost = opts.hostname.replace(/^\[|\]$/g, '');
      const sig = (opts as { signal?: AbortSignal | null }).signal ?? null;
      openSocks5TunnelCallback(parsed, targetHost, targetPort, timeoutMs, (err, socket) => {
        if (err || !socket) {
          cb(err ?? new Error('SOCKS5 tunnel failed'), null);
          return;
        }
        if (sig?.aborted) {
          socket.destroy();
          cb(new Error('SOCKS5 tunnel aborted'), null);
          return;
        }
        if (!isHttps) {
          cb(null, socket);
          return;
        }
        const servername = (opts.servername || (net.isIP(targetHost) ? '' : targetHost)).replace(/^\[|\]$/g, '');
        const tlsSocket = tls.connect({
          socket,
          ...(servername ? { servername } : {}),
          ALPNProtocols: ['http/1.1'],
        });
        let done = false;
        const onTlsAbort = () => finishErr(new Error('TLS handshake over SOCKS5 aborted'));
        const finishErr = (e: Error) => {
          if (done) return;
          done = true;
          clearTimeout(tlsTimer);
          tlsSocket.removeListener('error', onError);
          tlsSocket.removeListener('close', onClose);
          tlsSocket.removeListener('secureConnect', onSecure);
          sig?.removeEventListener('abort', onTlsAbort);
          tlsSocket.destroy();
          cb(e, null);
        };
        const onError = (e: Error) => finishErr(e);
        const onClose = () => finishErr(new Error('TLS socket closed before handshake completed'));
        const onSecure = () => {
          if (done) return;
          done = true;
          clearTimeout(tlsTimer);
          tlsSocket.removeListener('error', onError);
          tlsSocket.removeListener('close', onClose);
          sig?.removeEventListener('abort', onTlsAbort);
          cb(null, tlsSocket);
        };
        const tlsTimer = setTimeout(() => finishErr(new Error(`TLS handshake over SOCKS5 timed out after ${timeoutMs} ms`)), timeoutMs);
        tlsTimer.unref();
        sig?.addEventListener('abort', onTlsAbort, { once: true });
        tlsSocket.once('error', onError);
        tlsSocket.once('close', onClose);
        tlsSocket.once('secureConnect', onSecure);
      }, sig);
    },
  });
}

function extractNodeTargetHost(options: { hostname?: string | null; host?: string | null }): string {
  if (options.hostname) return String(options.hostname).replace(/^\[|\]$/g, '');
  const raw = String(options.host || '');
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(1, end) : raw.replace(/^\[|\]$/g, '');
  }
  return raw.replace(/:\d+$/, '');
}

function extractNodeTargetPort(options: { host?: string | null; port?: number | string | null }, fallback: number): number {
  if (options.port !== undefined && options.port !== null && String(options.port).trim() !== '') {
    const n = Number(options.port);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  }
  const raw = String(options.host || '').trim();
  const m = raw.startsWith('[') ? raw.match(/\]:(\d+)$/) : raw.match(/:(\d+)$/);
  if (m) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  }
  return fallback;
}

/** Creates a `node:http.Agent` and `node:https.Agent` that tunnel non-local targets via SOCKS5/SOCKS5H. */
export function createSocks5NodeAgents(proxyUrl: string, timeoutMs = 15_000): { httpAgent: http.Agent; httpsAgent: https.Agent } {
  const parsed = parseSocks5ProxyUrl(proxyUrl);
  type CreateConnCb = (err: Error | null, stream?: Duplex) => void;
  const createHttpConnection = (options: http.ClientRequestArgs, cb: CreateConnCb) => {
    const host = extractNodeTargetHost(options);
    const port = extractNodeTargetPort(options, 80);
    if (matchesNoProxy(host)) {
      const direct = net.connect({ host, port });
      cb(null, direct);
      return;
    }
    openSocks5TunnelCallback(parsed, host, port, timeoutMs, (err, socket) => {
      if (err || !socket) cb(err ?? new Error('SOCKS5 tunnel failed'));
      else cb(null, socket);
    });
  };
  const createHttpsConnection = (options: https.RequestOptions & { servername?: string }, cb: CreateConnCb) => {
    const host = extractNodeTargetHost(options);
    const port = extractNodeTargetPort(options, 443);
    const servername = (options.servername || (net.isIP(host) ? '' : host)).replace(/^\[|\]$/g, '');
    if (matchesNoProxy(host)) {
      const direct = tls.connect({
        ...(options as tls.ConnectionOptions),
        host,
        port,
        ...(servername ? { servername } : {}),
      });
      cb(null, direct);
      return;
    }
    openSocks5TunnelCallback(parsed, host, port, timeoutMs, (err, socket) => {
      if (err || !socket) { cb(err ?? new Error('SOCKS5 tunnel failed')); return; }
      const tlsSocket = tls.connect({
        ...(options as tls.ConnectionOptions),
        socket,
        ...(servername ? { servername } : {}),
      });
      cb(null, tlsSocket);
    });
  };
  class SocksHttpAgent extends http.Agent {
    override createConnection(options: http.ClientRequestArgs, cb?: (err: Error | null, stream: Duplex) => void): Duplex | null | undefined {
      if (!cb) throw new Error('SOCKS5 agent requires an async callback in createConnection');
      createHttpConnection(options, cb as CreateConnCb);
      return undefined;
    }
  }
  class SocksHttpsAgent extends https.Agent {
    override createConnection(options: https.RequestOptions, cb?: (err: Error | null, stream: Duplex) => void): Duplex | null | undefined {
      if (!cb) throw new Error('SOCKS5 agent requires an async callback in createConnection');
      createHttpsConnection(options, cb as CreateConnCb);
      return undefined;
    }
  }
  return {
    httpAgent: new SocksHttpAgent({ keepAlive: true }),
    httpsAgent: new SocksHttpsAgent({ keepAlive: true }),
  };
}
