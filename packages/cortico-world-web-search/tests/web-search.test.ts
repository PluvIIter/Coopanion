import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LANGUAGES } from 'cortico/core/language.ts';
import { nullLogger } from 'cortico/core/util.ts';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { dryMountWorld } from 'cortico/extensions/dry-mount.ts';
import defaultDefinition, {
  WEB_SEARCH_TOOL_DECLS,
  WEB_SEARCH_WORLD_ID,
  WebSearchWorld,
  defaultWebSearchConfig,
  isPublicHttpUrl,
  isPublicIpAddress,
  resolveAndValidatePublicHost,
  webSearchWorldDefinition,
} from '../src/index.ts';

const toolCtx: ToolCallContext = { role: 'main', log: nullLogger() };

describe('cortico-world-web-search', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const tempDir = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };

  it('validates public IPv4/IPv6 addresses and blocks lexical SSRF URLs', () => {
    // Public addresses allowed
    expect(isPublicIpAddress('93.184.216.34')).toBe(true);
    expect(isPublicIpAddress('2606:4700:4700::1111')).toBe(true);
    expect(isPublicIpAddress('::ffff:8.8.8.8')).toBe(true);
    expect(isPublicHttpUrl('https://example.com/guide')).toBe(true);
    expect(isPublicHttpUrl('https://[2606:4700:4700::1111]/')).toBe(true);

    // Loopback, private, link-local, CGNAT, multicast, reserved rejected
    expect(isPublicIpAddress('127.0.0.1')).toBe(false);
    expect(isPublicIpAddress('10.0.0.1')).toBe(false);
    expect(isPublicIpAddress('172.16.0.1')).toBe(false);
    expect(isPublicIpAddress('192.168.1.1')).toBe(false);
    expect(isPublicIpAddress('169.254.169.254')).toBe(false);
    expect(isPublicIpAddress('100.64.0.1')).toBe(false);
    expect(isPublicIpAddress('224.0.0.1')).toBe(false);
    expect(isPublicIpAddress('240.0.0.1')).toBe(false);

    // Non-global IPv6 & tunneled private IPv4 rejected
    expect(isPublicIpAddress('::1')).toBe(false);
    expect(isPublicIpAddress('::ffff:127.0.0.1')).toBe(false);
    expect(isPublicIpAddress('::7f00:1')).toBe(false);
    expect(isPublicIpAddress('64:ff9b::7f00:1')).toBe(false);
    expect(isPublicIpAddress('2002:7f00:1::')).toBe(false);
    expect(isPublicIpAddress('2001:db8::1')).toBe(false);
    expect(isPublicIpAddress('fe80::1')).toBe(false);
    expect(isPublicIpAddress('fc00::1')).toBe(false);
    expect(isPublicIpAddress('ff02::1')).toBe(false);

    // Trailing-dot FQDN, local suffixes, non-HTTP schemes, embedded credentials rejected
    expect(isPublicHttpUrl('http://localhost/admin')).toBe(false);
    expect(isPublicHttpUrl('http://localhost.:17788/api/status')).toBe(false);
    expect(isPublicHttpUrl('http://printer.local./status')).toBe(false);
    expect(isPublicHttpUrl('http://router.lan/')).toBe(false);
    expect(isPublicHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isPublicHttpUrl('https://user:pass@example.com/')).toBe(false);
    expect(isPublicHttpUrl('http://[::ffff:127.0.0.1]/')).toBe(false);
    expect(isPublicHttpUrl('http://224.0.0.1/test')).toBe(false);
  });

  it('blocks DNS wildcard/rebinding, dual-stack private leaks, and SSRF redirects in web_fetch', async () => {
    const dnsMap: Record<string, Array<{ address: string; family: number }>> = {
      '127.0.0.1.nip.io': [{ address: '127.0.0.1', family: 4 }],
      'dualstack.attacker.test': [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
      'public.bounce.test': [{ address: '93.184.216.34', family: 4 }],
      'internal.rebind.test': [{ address: '169.254.169.254', family: 4 }],
      'public.ok.test': [{ address: '93.184.216.34', family: 4 }],
    };
    const dnsLookup = async (host: string) => {
      const rec = dnsMap[host];
      if (!rec) throw new Error(`ENOTFOUND ${host}`);
      return rec;
    };

    expect((await resolveAndValidatePublicHost('https://127.0.0.1.nip.io/admin', dnsLookup)).ok).toBe(false);
    expect((await resolveAndValidatePublicHost('https://dualstack.attacker.test/', dnsLookup)).ok).toBe(false);
    expect((await resolveAndValidatePublicHost('https://public.ok.test/', dnsLookup)).ok).toBe(true);

    const dir = tempDir('ws-ssrf-');
    let fetchHits = 0;
    const fakeFetch: typeof fetch = async (url) => {
      fetchHits += 1;
      const u = String(url);
      if (u === 'https://public.bounce.test/literal') {
        return new Response('', { status: 302, headers: { location: 'http://127.0.0.1:48911/secret' } });
      }
      if (u === 'https://public.bounce.test/rebind') {
        return new Response('', { status: 302, headers: { location: 'http://internal.rebind.test/latest/meta-data' } });
      }
      if (u === 'https://public.ok.test/binary') {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }
      if (u === 'https://public.ok.test/page') {
        return new Response('<html><body><script>bad()</script><h1>Title</h1><p>Guide text</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const world = new WebSearchWorld({
      deployDir: dir,
      fetchImpl: fakeFetch,
      dnsLookup,
    });
    // Use non-Gemini engine so fetchPage exercises direct HTTP GET path
    world.updateConfig({ engine: 'searxng', searxng: { baseUrl: 'https://searx.example' } });

    // Initial wildcard-DNS SSRF never reaches fetchImpl
    const blockedInit = await world.fetchPage('https://127.0.0.1.nip.io/secret');
    expect(blockedInit.ok).toBe(false);
    expect(fetchHits).toBe(0);

    // Redirect to literal loopback blocked
    const blockedLiteral = await world.fetchPage('https://public.bounce.test/literal');
    expect(blockedLiteral.ok).toBe(false);
    expect(blockedLiteral.text).toContain('重定向');
    expect(fetchHits).toBe(1);

    // Redirect to DNS name resolving to link-local 169.254.169.254 blocked before second hop
    const blockedRebind = await world.fetchPage('https://public.bounce.test/rebind');
    expect(blockedRebind.ok).toBe(false);
    expect(blockedRebind.text).toContain('重定向');
    expect(fetchHits).toBe(2);

    // Non-text content type rejected
    const binRes = await world.fetchPage('https://public.ok.test/binary');
    expect(binRes.ok).toBe(false);
    expect(binRes.text).toContain('非文本');

    // Clean public HTML stripped to readable text
    const okRes = await world.fetchPage('https://public.ok.test/page');
    expect(okRes.ok).toBe(true);
    expect(okRes.text).toContain('Title');
    expect(okRes.text).toContain('Guide text');
    expect(okRes.text).not.toContain('bad()');

    await world.stop();
  });

  it('supports all 5 search engines, enforces redirect: error, and strips temperature/thinking blocks', async () => {
    const dir = tempDir('ws-engines-');
    let geminiModel = 'gemini-2.5-flash';
    const seen: Array<{ url: string; redirect: RequestInit['redirect']; body: Record<string, unknown> | null }> = [];
    const fakeFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      seen.push({ url: u, redirect: init?.redirect, body });

      if (u.includes(':generateContent')) {
        const tools = body?.tools as Array<Record<string, unknown>> | undefined;
        if (tools?.some((t) => 'urlContext' in t)) {
          return new Response(JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'URL Context summary' }] } }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          candidates: [{
            content: { parts: [{ text: 'thought', thought: true }, { text: 'Gemini search answer' }] },
            groundingMetadata: {
              groundingChunks: [{ web: { uri: 'https://example.com/g', title: 'Gemini Src' } }],
            },
          }],
        }), { status: 200 });
      }
      if (u.includes('/chat/completions')) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: '<think>plan</think>DeepSeek answer',
              annotations: [{ url_citation: { url: 'https://example.com/ds', title: 'DS Src' } }],
            },
          }],
        }), { status: 200 });
      }
      if (u.includes('tavily')) {
        return new Response(JSON.stringify({
          answer: 'Tavily direct answer',
          results: [{ title: 'Tavily Src', url: 'https://example.com/t', content: 'Snippet T' }],
        }), { status: 200 });
      }
      if (u.includes('bocha')) {
        return new Response(JSON.stringify({
          data: { webPages: { value: [{ name: 'Bocha Src', url: 'https://example.com/b', summary: 'Summary B' }] } },
        }), { status: 200 });
      }
      if (u.includes('searx')) {
        return new Response(JSON.stringify({
          results: [{ title: 'SearX Src', url: 'https://example.com/s', content: 'Content S' }],
        }), { status: 200 });
      }
      return new Response('err', { status: 500 });
    };

    const world = new WebSearchWorld({
      deployDir: dir,
      readGeminiEndpoint: () => ({ baseUrl: 'https://relay.gemini.test/v1beta', model: geminiModel, apiKey: 'gk-test' }),
      readDeepSeekEndpoint: () => ({ baseUrl: 'https://ds.test/v1', model: 'deepseek-chat', apiKey: 'dk-test' }),
      fetchImpl: fakeFetch,
    });

    // 1. gemini_google + urlContext + thinkingConfig rules
    const gRes = await world.search('test gemini');
    expect(gRes.ok).toBe(true);
    expect(gRes.text).toContain('Gemini search answer');
    expect(gRes.text).not.toContain('thought');
    expect(gRes.sources).toEqual([{ title: 'Gemini Src', url: 'https://example.com/g' }]);
    expect(seen.at(-1)?.body?.tools).toEqual([{ googleSearch: {} }]);
    expect((seen.at(-1)?.body?.generationConfig as Record<string, unknown>)?.thinkingConfig).toEqual({
      includeThoughts: false,
      thinkingBudget: 0,
    });

    geminiModel = 'gemini-2.0-flash';
    await world.search('test gemini 2.0');
    expect(seen.at(-1)?.body?.generationConfig).not.toHaveProperty('thinkingConfig');

    const urlCtxRes = await world.fetchPage('https://example.com/doc', 'summary');
    expect(urlCtxRes.ok).toBe(true);
    expect(urlCtxRes.text).toContain('URL Context summary');

    // 2. deepseek_search (strips temperature & merges valid extraBodyJson)
    world.updateConfig({
      engine: 'deepseek_search',
      deepseek: {
        ...world.getStatus().config.deepseek,
        searchMode: 'enable_search',
        extraBodyJson: '{"temperature":0.9,"search_options":{"forced_search":true}}',
      },
    });
    const dRes = await world.search('test deepseek');
    expect(dRes.ok).toBe(true);
    expect(dRes.text).toContain('DeepSeek answer');
    expect(dRes.text).not.toContain('<think>');
    expect(dRes.sources).toEqual([{ title: 'DS Src', url: 'https://example.com/ds' }]);
    expect(seen.at(-1)?.body?.enable_search).toBe(true);
    expect(seen.at(-1)?.body?.search_options).toEqual({ forced_search: true });
    expect(seen.at(-1)?.body).not.toHaveProperty('temperature');

    // Invalid extraBodyJson fails fast
    expect(() => world.updateConfig({
      engine: 'deepseek_search',
      deepseek: { ...world.getStatus().config.deepseek, extraBodyJson: '{bad' },
    })).toThrow(/JSON/);
    expect(() => world.updateConfig({
      engine: 'deepseek_search',
      deepseek: { ...world.getStatus().config.deepseek, extraBodyJson: '[1,2]' },
    })).toThrow(/JSON 对象/);

    // DeepSeek HTTP 400 surfaces directly in 1 call without silently retrying with max_tokens
    let fail400Calls = 0;
    const fail400World = new WebSearchWorld({
      deployDir: dir,
      readDeepSeekEndpoint: () => ({ baseUrl: 'https://ds.test/v1', model: 'deepseek-chat', apiKey: 'dk-test' }),
      fetchImpl: async () => {
        fail400Calls += 1;
        return new Response('unknown field max_completion_tokens', { status: 400 });
      },
    });
    fail400World.updateConfig({ engine: 'deepseek_search' });
    const ds400 = await fail400World.search('test 400');
    expect(ds400.ok).toBe(false);
    expect(ds400.text).toContain('HTTP 400');
    expect(ds400.text).toContain('max_completion_tokens');
    expect(fail400Calls).toBe(1);
    await fail400World.stop();

    // 3. tavily (empty baseUrl preserves official default)
    world.updateConfig({ engine: 'tavily', tavily: { baseUrl: '' }, secrets: { tavily: 'tk-123' } });
    expect(world.getStatus().config.tavily.baseUrl).toBe('https://api.tavily.com');
    const tRes = await world.search('test tavily');
    expect(tRes.ok).toBe(true);
    expect(tRes.text).toContain('Tavily direct answer');
    expect(tRes.sources).toEqual([{ title: 'Tavily Src', url: 'https://example.com/t' }]);

    // 4. bocha
    world.updateConfig({ engine: 'bocha', secrets: { bocha: 'bk-123' } });
    const bRes = await world.search('test bocha');
    expect(bRes.ok).toBe(true);
    expect(bRes.text).toContain('Summary B');
    expect(bRes.sources).toEqual([{ title: 'Bocha Src', url: 'https://example.com/b' }]);

    // 5. searxng
    world.updateConfig({ engine: 'searxng', searxng: { baseUrl: 'https://searx.test' } });
    const sRes = await world.search('test searx');
    expect(sRes.ok).toBe(true);
    expect(sRes.text).toContain('Content S');
    expect(sRes.sources).toEqual([{ title: 'SearX Src', url: 'https://example.com/s' }]);

    // Every search API call enforced redirect: 'error'
    expect(seen.length).toBeGreaterThanOrEqual(6);
    expect(seen.every((r) => r.redirect === 'error')).toBe(true);

    // Tools expose both web_search and web_fetch and propagate failure flag
    const tools = Object.fromEntries(world.tools().map((t) => [t.name, t]));
    expect(Object.keys(tools)).toEqual(WEB_SEARCH_TOOL_DECLS.map((d) => d.name));
    const emptyQuery = await tools.web_search!.handler({ query: '   ' }, toolCtx);
    expect(typeof emptyQuery === 'object' && emptyQuery.failed).toBe(true);

    await world.stop();
  });

  it('stores API keys in .env.companion instead of JSON config and supports clearing keys', async () => {
    const dir = tempDir('ws-secrets-');
    const world = new WebSearchWorld({ deployDir: dir });

    await world.webUi('en').invoke!('search', 'save', [{
      engine: 'tavily',
      secrets: { tavily: 'secret-tavily-token', bocha: 'secret-bocha-token' },
    }]);

    expect(world.getStatus().hasSecrets.tavily).toBe(true);
    expect(world.getStatus().hasSecrets.bocha).toBe(true);

    const cfgJson = readFileSync(join(dir, 'plugins', 'web-search.json'), 'utf8');
    expect(cfgJson).not.toContain('secret-tavily-token');
    expect(cfgJson).not.toContain('secret-bocha-token');

    const envText = readFileSync(join(dir, '.env.companion'), 'utf8');
    expect(envText).toContain('COMPANION_SEARCH_TAVILY_API_KEY=secret-tavily-token');
    expect(envText).toContain('COMPANION_SEARCH_BOCHA_API_KEY=secret-bocha-token');

    // Clear tavily secret
    await world.webUi('en').invoke!('search', 'save', [{ secrets: { tavily: null } }]);
    expect(world.getStatus().hasSecrets.tavily).toBe(false);
    expect(world.getStatus().hasSecrets.bocha).toBe(true);

    await world.stop();
  });

  it('localizes webUi across all 11 languages, syncs enabled with worldCtx, and passes dryMountWorld standalone', async () => {
    const dir = tempDir('ws-webui-');
    const cfg = { enabled: true };
    let restarts = 0;
    const world = new WebSearchWorld(
      { deployDir: dir },
      {
        cfg,
        persist: (patch) => { Object.assign(cfg, patch); },
        restart: async () => { restarts += 1; },
      },
    );

    for (const lang of LANGUAGES) {
      const decl = world.webUi(lang);
      expect(decl.label).toBeTruthy();
      expect(decl.panels).toHaveLength(1);
      expect(decl.panels![0]!.id).toBe('search');
      expect(decl.panels![0]!.title).toBeTruthy();
    }
    expect(world.webUi('en').label).toBe('Web Search');
    expect(world.webUi('ja').label).toBe('ウェブ検索');

    await world.webUi('en').invoke!('search', 'save', [{ enabled: false }]);
    expect(cfg.enabled).toBe(false);
    expect(restarts).toBe(1);
    expect(world.tools()).toEqual([]);
    await world.stop();

    // Standalone default definition
    expect(defaultDefinition.id).toBe(WEB_SEARCH_WORLD_ID);
    expect(defaultDefinition.defaults()).toEqual({ enabled: false });
    expect(defaultWebSearchConfig().engine).toBe('gemini_google');

    const scratch = tempDir('ws-dry-');
    const report = await dryMountWorld(defaultDefinition, {
      scratchDir: scratch,
      packageDir: fileURLToPath(new URL('../', import.meta.url)),
      hasWebUiClient: true,
    });
    expect(report.failures).toEqual([]);
    expect(report.warnings).toEqual([]);

    // Standalone create resolves deployDir from WorldContext.botDir
    const botDir = tempDir('ws-standalone-');
    const standaloneCfg = { enabled: true };
    const inst = webSearchWorldDefinition().create({
      id: WEB_SEARCH_WORLD_ID,
      cfg: standaloneCfg,
      timezone: 'UTC',
      botName: 'Test',
      botDir,
      packageDir: botDir,
      dataDir: botDir,
      repoRoot: botDir,
      secret: () => '',
      storeSecret: () => {},
      persist: (patch) => { Object.assign(standaloneCfg, patch); },
      restart: async () => {},
    });
    await inst.webUi!('en').invoke!('search', 'save', [{ maxResults: 7 }]);
    expect(existsSync(join(botDir, 'plugins', 'web-search.json'))).toBe(true);
    await inst.stop();
  });
});
