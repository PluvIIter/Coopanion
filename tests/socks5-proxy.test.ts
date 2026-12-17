import { afterEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer } from 'node:http';
import { connect, createServer as createNetServer, type Socket } from 'node:net';
import { request } from 'undici';
import { isLoopbackHost, isSocks5ProxyUrl, matchesNoProxy, normalizeProxyUrl, parseSocks5ProxyUrl, redactProxyUrl } from '../core/socks5.ts';
import { askEnvProxy, installSystemProxy, SystemProxy, SystemProxyDispatcher } from '../core/system-proxy.ts';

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
});
