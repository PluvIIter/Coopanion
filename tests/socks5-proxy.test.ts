import { afterEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { connect, createServer as createNetServer, type Socket } from 'node:net';
import { request } from 'undici';
import {
  createSocks5NodeAgents,
  isLoopbackHost,
  isSocks5ProxyUrl,
  matchesNoProxy,
  normalizeProxyUrl,
  openSocks5Tunnel,
  parseSocks5ProxyUrl,
  redactProxyUrl,
} from '../core/socks5.ts';
import { askEnvProxy, installSystemProxy, lookupSystemProxy, SystemProxy, SystemProxyDispatcher } from '../core/system-proxy.ts';

const require = createRequire(import.meta.url);
const { lookupProxy } = require('../app/core-env.cjs') as {
  lookupProxy: (url: string, resolveProxy: (url: string) => Promise<string>) => Promise<{ proxy: string | null; rule: string }>;
};

/** Minimal RFC 1928 + RFC 1929 SOCKS5 test server forwarding all CONNECT requests to `forwardPort`. */
async function startMockSocks5(forwardPort: number, auth?: { user: string; pass: string }) {
  const seenTargets: string[] = [];
  const sockets = new Set<Socket>();
  const server = createNetServer((client) => {
    sockets.add(client);
    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stage: 'greeting' | 'auth' | 'connect' | 'tunnel' = 'greeting';

    client.on('data', (chunk) => {
      if (stage === 'tunnel') return;
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const nmethods = buf[1]!;
        if (buf.length < 2 + nmethods) return;
        const methods = [...buf.subarray(2, 2 + nmethods)];
        buf = buf.subarray(2 + nmethods);
        if (auth) {
          if (!methods.includes(0x02)) { client.end(Buffer.from([0x05, 0xff])); return; }
          stage = 'auth';
          client.write(Buffer.from([0x05, 0x02]));
        } else {
          stage = 'connect';
          client.write(Buffer.from([0x05, 0x00]));
        }
      }
      if (stage === 'auth') {
        if (buf.length < 2) return;
        const ulen = buf[1]!;
        if (buf.length < 2 + ulen + 1) return;
        const plen = buf[2 + ulen]!;
        if (buf.length < 3 + ulen + plen) return;
        const u = buf.subarray(2, 2 + ulen).toString('utf8');
        const p = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
        buf = buf.subarray(3 + ulen + plen);
        const ok = auth && u === auth.user && p === auth.pass;
        client.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
        if (!ok) { client.end(); return; }
        stage = 'connect';
      }
      if (stage === 'connect') {
        if (buf.length < 5) return;
        const atyp = buf[3]!;
        let host = '';
        let offset = 4;
        if (atyp === 0x03) {
          const len = buf[4]!;
          if (buf.length < 5 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString('utf8');
          offset = 5 + len;
        } else if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = [...buf.subarray(4, 8)].join('.');
          offset = 8;
        } else {
          client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const port = buf.readUInt16BE(offset);
        const leftover = buf.subarray(offset + 2);
        seenTargets.push(`${host}:${port}`);
        stage = 'tunnel';
        const upstream = connect(forwardPort, '127.0.0.1', () => {
          sockets.add(upstream);
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (leftover.length) upstream.write(leftover);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on('error', () => client.destroy());
        client.on('error', () => upstream.destroy());
      }
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    seenTargets,
    stop: () => { server.close(); for (const s of sockets) s.destroy(); },
  };
}

describe('SOCKS5 proxy routing', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

  it('parses and normalizes proxy URLs', () => {
    expect(isSocks5ProxyUrl('socks5h://127.0.0.1:1080')).toBe(true);
    expect(isSocks5ProxyUrl('socks5://u:p@127.0.0.1:1080')).toBe(true);
    expect(isSocks5ProxyUrl('http://127.0.0.1:7890')).toBe(false);
    expect(normalizeProxyUrl('  socks5h://127.0.0.1:1080  ')).toBe('socks5h://127.0.0.1:1080');
    expect(normalizeProxyUrl('socks5h://127.0.0.1:0')).toBeNull();
    expect(normalizeProxyUrl('socks5h://%ZZ:p@127.0.0.1:1080')).toBeNull();
    expect(normalizeProxyUrl('   ')).toBeNull();
    expect(normalizeProxyUrl('ftp://bad:21')).toBeNull();
    expect(redactProxyUrl('socks5h://alice:secret@127.0.0.1:1080')).toBe('socks5h://***@127.0.0.1:1080');
    expect(isLoopbackHost('localhost.')).toBe(true);
    expect(isLoopbackHost('[::ffff:127.0.0.1]')).toBe(true);
    expect(matchesNoProxy('api.internal.lan', '.internal.lan')).toBe(true);
    expect(parseSocks5ProxyUrl('socks5h://alice:s%40cret@127.0.0.1:1088')).toEqual({
      host: '127.0.0.1', port: 1088, username: 'alice', password: 's@cret',
    });
  });

  it('snapshots initial env proxy so clearing manual proxy does not loop back, and preserves HTTP_PROXY-only configs on refresh', async () => {
    const envCopy: NodeJS.ProcessEnv = { HTTPS_PROXY: 'http://env.test:7890' };
    const ask = askEnvProxy(envCopy);
    envCopy.HTTPS_PROXY = 'http://mutated.test:9999';
    expect((await ask('https://api.test')).proxy).toBe('http://env.test:7890');

    // P1 #13: HTTP_PROXY-only config must survive refresh() without being wiped by HTTPS DIRECT probe
    const savedHttp = process.env.HTTP_PROXY;
    const savedHttps = process.env.HTTPS_PROXY;
    const savedHttpLo = process.env.http_proxy;
    const savedHttpsLo = process.env.https_proxy;
    try {
      const httpOnlyAsk = askEnvProxy({ HTTP_PROXY: 'http://http-only.test:7890' });
      const proxy = new SystemProxy(httpOnlyAsk, () => {});
      const stopProxy = await installSystemProxy(proxy);
      try {
        expect(process.env.HTTP_PROXY).toBe('http://http-only.test:7890');
        expect(process.env.HTTPS_PROXY).toBeUndefined();
      } finally {
        stopProxy();
      }
    } finally {
      if (savedHttp === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = savedHttp;
      if (savedHttps === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = savedHttps;
      if (savedHttpLo === undefined) delete process.env.http_proxy; else process.env.http_proxy = savedHttpLo;
      if (savedHttpsLo === undefined) delete process.env.https_proxy; else process.env.https_proxy = savedHttpsLo;
    }
  });

  it('routes undici requests through SOCKS5H (no-auth and username/password) while keeping loopback direct', async () => {
    const target = createHttpServer((req, res) => res.end(`ok:${req.url}`));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    cleanups.push(() => { target.closeAllConnections(); target.close(); });
    const targetPort = (target.address() as { port: number }).port;

    const socks = await startMockSocks5(targetPort);
    cleanups.push(socks.stop);

    const system = new SystemProxy(async () => ({ proxy: null, rule: 'DIRECT' }), () => {});
    const dispatcher = new SystemProxyDispatcher(system);
    cleanups.push(() => void dispatcher.close());

    system.setManualProxy(`socks5h://127.0.0.1:${socks.port}`);
    const res1 = await request(`http://gemini.invalid:${targetPort}/v1/test`, { dispatcher });
    expect(await res1.body.text()).toBe('ok:/v1/test');
    expect(socks.seenTargets).toEqual([`gemini.invalid:${targetPort}`]);

    // Loopback stays direct even with manual proxy set
    const resLocal = await request(`http://127.0.0.1:${targetPort}/local`, { dispatcher });
    expect(await resLocal.body.text()).toBe('ok:/local');
    expect(socks.seenTargets).toHaveLength(1);

    // Username / password RFC 1929 auth
    const authSocks = await startMockSocks5(targetPort, { user: 'neko', pass: 'pass123' });
    cleanups.push(authSocks.stop);
    system.setManualProxy(`socks5h://neko:pass123@127.0.0.1:${authSocks.port}`);
    const res2 = await request(`http://auth.invalid:${targetPort}/secret`, { dispatcher });
    expect(await res2.body.text()).toBe('ok:/secret');
    expect(authSocks.seenTargets).toEqual([`auth.invalid:${targetPort}`]);
  });

  it('preserves coalesced initial payload bytes arriving in the same TCP packet as the SOCKS5 CONNECT reply (P0-2)', async () => {
    const sockets = new Set<Socket>();
    const payload = Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nHELLO');
    const server = createNetServer((client) => {
      sockets.add(client);
      let stage: 'greeting' | 'connect' = 'greeting';
      client.on('data', () => {
        if (stage === 'greeting') {
          stage = 'connect';
          client.write(Buffer.from([0x05, 0x00]));
        } else {
          // Coalesce RFC 1928 CONNECT reply + initial server payload into ONE single write
          const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
          client.write(Buffer.concat([reply, payload]));
          client.end();
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => { server.close(); for (const s of sockets) s.destroy(); });
    const port = (server.address() as { port: number }).port;

    const tunnel = await openSocks5Tunnel({ host: '127.0.0.1', port }, 'example.com', 80, 5_000);
    cleanups.push(() => tunnel.destroy());
    const received = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      tunnel.on('data', (c: Buffer) => chunks.push(c));
      tunnel.on('end', () => resolve(Buffer.concat(chunks)));
      tunnel.on('error', reject);
    });
    expect(received.toString('utf8')).toBe(payload.toString('utf8'));
  });

  it('aborts pending SystemProxyDispatcher requests during slow IPC lookup without dispatching upstream (P1-4)', async () => {
    let upstreamHits = 0;
    const target = createHttpServer((_req, res) => { upstreamHits += 1; res.end('late'); });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    cleanups.push(() => { target.closeAllConnections(); target.close(); });
    const targetPort = (target.address() as { port: number }).port;

    let resolveLookup!: (ans: { proxy: string | null; rule: string }) => void;
    const system = new SystemProxy(
      () => new Promise((r) => { resolveLookup = r; }),
      () => {},
    );
    const dispatcher = new SystemProxyDispatcher(system);
    cleanups.push(() => void dispatcher.close());

    const ac = new AbortController();
    const pendingReq = request(`http://slow-lookup.invalid:${targetPort}/ping`, { dispatcher, signal: ac.signal });
    // Abort while system.lookup() is still pending
    ac.abort(new Error('cancelled-during-lookup'));
    await expect(pendingReq).rejects.toThrow();

    // Now resolve the stale lookup: dispatcher must NOT fire an upstream request
    resolveLookup({ proxy: `http://127.0.0.1:${targetPort}`, rule: `PROXY 127.0.0.1:${targetPort}` });
    await new Promise((r) => setTimeout(r, 40));
    expect(upstreamHits).toBe(0);
  });

  it('handles IPv6 NO_PROXY/lookupProxy bracketing, .localhost loopback, generation counter, per-origin lookupSystemProxy, and SOCKS agent errors (P1-4, P2-10, P2-15, P3)', async () => {
    // P2-10: .localhost loopback & bare IPv6 NO_PROXY entries
    expect(isLoopbackHost('app.localhost')).toBe(true);
    expect(isLoopbackHost('sub.app.localhost.')).toBe(true);
    expect(matchesNoProxy('fd00::10', 'fd00::10')).toBe(true);
    expect(matchesNoProxy('fe80::1', 'fe80::1,internal.corp:8443')).toBe(true);
    expect(matchesNoProxy('api.internal.corp', 'fe80::1,internal.corp:8443')).toBe(true);
    expect(matchesNoProxy('fd00::10', '[fd00::10]:8443')).toBe(true);

    // P1-4: app/core-env.cjs brackets bare IPv6 proxies
    expect((await lookupProxy('https://api.test', async () => 'PROXY ::1:7890; DIRECT')).proxy).toBe('http://[::1]:7890');
    expect((await lookupProxy('https://api.test', async () => 'SOCKS5 fe80::1:1080')).proxy).toBe('socks5h://[fe80::1]:1080');
    expect((await lookupProxy('https://api.test', async () => 'PROXY ::1')).proxy).toBe('http://[::1]');
    expect((await lookupProxy('https://api.test', async () => 'PROXY [::1]:7890')).proxy).toBe('http://[::1]:7890');

    // P2-15: SOCKS5 node agent errors cleanly without dummy socket and throws without callback
    const { httpAgent } = createSocks5NodeAgents('socks5h://127.0.0.1:1', 300);
    cleanups.push(() => httpAgent.destroy());
    expect(() => httpAgent.createConnection({ host: 'example.com', port: 80 })).toThrow(/callback/i);
    const cbResult = await new Promise<{ err: Error | null; stream: unknown }>((resolve) => {
      httpAgent.createConnection({ host: 'example.com', port: 80 }, (err, stream) => {
        resolve({ err, stream });
      });
    });
    expect(cbResult.err).toBeInstanceOf(Error);
    expect(cbResult.stream).toBeUndefined();

    // P3: generation counter prevents stale in-flight IPC answer from polluting answers after setManualProxy toggle
    let resolveSlow!: (ans: { proxy: string | null; rule: string }) => void;
    let askCount = 0;
    const genSystem = new SystemProxy(
      () => {
        askCount += 1;
        if (askCount === 1) return new Promise((r) => { resolveSlow = r; });
        return Promise.resolve({ proxy: 'http://fresh.test:8080', rule: 'PROXY fresh.test:8080' });
      },
      () => {},
    );
    const firstLookup = genSystem.lookup('https://pac.test');
    genSystem.setManualProxy('http://manual.test:7890');
    genSystem.setManualProxy(null);
    resolveSlow({ proxy: 'http://stale.test:9999', rule: 'PROXY stale.test:9999' });
    await firstLookup;
    expect(await genSystem.lookup('https://pac.test')).toBe('http://fresh.test:8080');

    // P2-15: lookupSystemProxy resolves per-origin PAC proxy
    const pacSystem = new SystemProxy(async (origin) => (
      origin.includes('speech.platform.bing.com')
        ? { proxy: 'socks5h://127.0.0.1:1080', rule: 'SOCKS5 127.0.0.1:1080' }
        : { proxy: null, rule: 'DIRECT' }
    ), () => {});
    const stopInstall = await installSystemProxy(pacSystem, 60_000);
    cleanups.push(stopInstall);
    expect(await lookupSystemProxy('https://speech.platform.bing.com')).toBe('socks5h://127.0.0.1:1080');
    expect(await lookupSystemProxy('https://other.test')).toBe('');
  });

  it('invokes v7 onRequestStart once and aborts promptly during slow SOCKS5 connect after lookup resolves', async () => {
    const target = createHttpServer((_req, res) => res.end('ok'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    cleanups.push(() => { target.closeAllConnections(); target.close(); });
    const targetPort = (target.address() as { port: number }).port;

    const system = new SystemProxy(async () => ({ proxy: null, rule: 'DIRECT' }), () => {});
    const dispatcher = new SystemProxyDispatcher(system);
    cleanups.push(() => void dispatcher.close());

    // 1. Custom undici v7 handler must see onRequestStart exactly once with a single stable controller
    const seenControllers: unknown[] = [];
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      dispatcher.dispatch(
        { origin: `http://127.0.0.1:${targetPort}`, path: '/single-start', method: 'GET' },
        {
          onRequestStart(ctrl) { seenControllers.push(ctrl); },
          onResponseData(ctrl, chunk) {
            expect(ctrl).toBe(seenControllers[0]);
            chunks.push(chunk);
          },
          onResponseEnd(ctrl) {
            expect(ctrl).toBe(seenControllers[0]);
            resolve();
          },
          onResponseError(_ctrl, err) { reject(err); },
        },
      );
    });
    expect(seenControllers).toHaveLength(1);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('ok');

    // 2. Abort after lookup resolves while downstream SOCKS5 handshake is stalled must reject promptly
    const stalledSockets = new Set<Socket>();
    const stalledSocks = createNetServer((sock) => { stalledSockets.add(sock); });
    await new Promise<void>((r) => stalledSocks.listen(0, '127.0.0.1', r));
    cleanups.push(() => { stalledSocks.close(); for (const s of stalledSockets) s.destroy(); });
    const stalledPort = (stalledSocks.address() as { port: number }).port;

    system.setManualProxy(`socks5h://127.0.0.1:${stalledPort}`);
    const ac = new AbortController();
    const start = Date.now();
    const req = request('http://stalled.invalid:80/slow', { dispatcher, signal: ac.signal });
    setTimeout(() => ac.abort(new Error('abort-during-connect')), 80);
    await expect(req).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(1500);
  });
});
