import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorldHost } from 'cortico/core/types.ts';
import { CompanionGuardrails } from '../core/guardrails.ts';
import { PomodoroWorld } from 'cortico-world-pomodoro';
import { isPublicHttpUrl, isPublicIpAddress, resolveAndValidatePublicHost, WebSearchWorld } from 'cortico-world-web-search';

describe('Phase 2C: world:web-search & world:pomodoro plugins', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('supports isolated Gemini Google Search, URL Context, DeepSeek search (no temperature), SSRF blocking, and zero tools when disabled', async () => {
    expect(isPublicHttpUrl('http://127.0.0.1:8080/admin')).toBe(false);
    expect(isPublicHttpUrl('http://192.168.1.10/secret')).toBe(false);
    expect(isPublicHttpUrl('http://localhost/x')).toBe(false);
    expect(isPublicHttpUrl('https://eldenring.wiki.fextralife.com/Messmer')).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), 'companion-search-2c-'));
    dirs.push(dir);
    const seenBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      seenBodies.push({ url: u, body });

      if (u.includes(':generateContent')) {
        const tools = body.tools as Array<Record<string, unknown>> | undefined;
        if (tools?.some((t) => 'urlContext' in t)) {
          return new Response(JSON.stringify({
            candidates: [{ content: { parts: [{ text: '网页核心摘要：梅瑟莫弱出血与冻伤。' }] } }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          candidates: [{
            content: { parts: [{ text: '打法要点：第一阶段注意躲避火焰突刺。' }] },
            groundingMetadata: {
              webSearchQueries: ['梅瑟莫 打法'],
              groundingChunks: [{ web: { uri: 'https://wiki.example/messmer', title: '梅瑟莫攻略' } }],
            },
          }],
        }), { status: 200 });
      }
      if (u.includes('/chat/completions')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: '<think>search</think>DeepSeek 联网结果：推荐先升幽影树庇佑。' } }],
        }), { status: 200 });
      }
      return new Response('<html><body><p>Plain guide</p></body></html>', { status: 200 });
    }) as typeof fetch;

    const world = new WebSearchWorld({
      deployDir: dir,
      readGeminiEndpoint: () => ({ baseUrl: 'https://relay.gemini.test/v1beta', model: 'gemini-2.5-flash', apiKey: 'gk-test' }),
      readDeepSeekEndpoint: () => ({ baseUrl: 'https://dashscope.test/compatible-mode/v1', model: 'deepseek-v4-pro', apiKey: 'dk-test' }),
      reloadPrefix: async () => {},
      fetchImpl: fakeFetch,
    });

    // 1. Gemini Google Search sends pure `{ googleSearch: {} }` over custom relay URL
    const gRes = await world.search('梅瑟莫怎么打');
    expect(gRes.ok).toBe(true);
    expect(gRes.text).toContain('第一阶段');
    expect(gRes.sources).toEqual([{ title: '梅瑟莫攻略', url: 'https://wiki.example/messmer' }]);
    expect(seenBodies[0]!.url).toBe('https://relay.gemini.test/v1beta/models/gemini-2.5-flash:generateContent');
    expect(seenBodies[0]!.body.tools).toEqual([{ googleSearch: {} }]);

    // 2. web_fetch uses Gemini urlContext & blocks SSRF
    expect((await world.fetchPage('http://127.0.0.1:48911')).ok).toBe(false);
    const pageRes = await world.fetchPage('https://wiki.example/messmer', '弱点');
    expect(pageRes.ok).toBe(true);
    expect(pageRes.text).toContain('弱出血与冻伤');

    // 3. DeepSeek Search sends `enable_search: true` with ZERO `temperature`
    world.updateConfig({ engine: 'deepseek_search' });
    const dRes = await world.search('幽影树庇佑');
    expect(dRes.ok).toBe(true);
    expect(dRes.text).toContain('幽影树庇佑');
    expect(dRes.text).not.toContain('<think>');
    const dsReq = seenBodies.at(-1)!;
    expect(dsReq.body.enable_search).toBe(true);
    expect(dsReq.body).not.toHaveProperty('temperature');

    // 4. Disabled plugin exposes 0 tools (zero context token overhead)
    world.updateConfig({ enabled: false });
    expect(world.tools()).toEqual([]);

    // Draft search validates baseUrl strictly (never silently falls back to official default URLs on a typo)
    const beforeBodies = seenBodies.length;
    const badDraft = await world.search('test', 3, undefined, {
      engine: 'tavily',
      tavily: { baseUrl: 'htp://bad-relay.local' },
      secrets: { tavily: 'private-relay-key' },
    });
    expect(badDraft.ok).toBe(false);
    expect(seenBodies.length).toBe(beforeBodies);

    await world.stop();
  });

  it('runs Pomodoro lifecycle, publishes/releases FocusSignalBus lock, tracks daily stats, and removes tools when disabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-pomo-2c-'));
    dirs.push(dir);
    let now = new Date(2026, 11, 17, 15, 0, 0).getTime();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const guardrails = new CompanionGuardrails();
      const events: string[] = [];
      const pushed: string[] = [];
      guardrails.onTemporaryDndEnded((ev) => events.push(`${ev.ownerId}:break_started`));

      const pomo = new PomodoroWorld({
        deployDir: dir,
        guardrails,
        reloadPrefix: async () => {},
        now: () => now,
      });
      const host: WorldHost = {
        push: () => {},
        pushDeferred: (ev) => {
          const rendered = ev.render();
          if (typeof rendered === 'string') pushed.push(rendered);
          else if (rendered && typeof rendered === 'object' && 'text' in rendered && typeof rendered.text === 'string') pushed.push(rendered.text);
        },
      } as Partial<WorldHost> as WorldHost;
      await pomo.start(host);

      expect(pomo.tools().map((t) => t.name)).toContain('pomodoro_start');

      // Start 25m focus -> locks temporary DND on HostGuardrails
      pomo.startFocus(25, '写设计文档');
      expect(guardrails.getTemporaryDnd(now).active).toBe(true);
      expect(guardrails.getTemporaryDnd(now).label).toContain('写设计文档');

      // Pause -> releases lock temporarily; resume -> re-locks
      pomo.pause();
      expect(guardrails.getTemporaryDnd(now).active).toBe(false);
      pomo.resume();
      expect(guardrails.getTemporaryDnd(now).active).toBe(true);

      // Complete 25m focus -> releases lock, enters short_break, increments daily stats, notifies break
      now += 26 * 60_000;
      vi.setSystemTime(now);
      pomo.tick();
      const st = pomo.getStatus();
      expect(st.phase).toBe('short_break');
      expect(st.today.completedFocus).toBe(1);
      expect(st.today.focusedMinutes).toBe(25);
      expect(guardrails.getTemporaryDnd(now).active).toBe(false);
      expect(events).toContain('pomodoro:break_started');
      expect(pushed.some((t) => t.includes('写设计文档'))).toBe(true);

      // Disabling plugin stops timer & unloads all tools
      pomo.updateConfig({ enabled: false });
      expect(pomo.tools()).toEqual([]);
      expect(pomo.getStatus().phase).toBe('idle');

      await pomo.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('blocks SSRF redirects on web_fetch, preserves Tavily default URL on empty string, and prevents skipped Pomodoro focus from crediting stats', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-audit-2c-'));
    dirs.push(dir);
    const redirectFetch = (async (url: string | URL | Request) => {
      if (String(url) === 'https://evil.example/bounce') {
        return new Response('', { status: 302, headers: { location: 'http://127.0.0.1:48911/secret' } });
      }
      return new Response('should not reach', { status: 200 });
    }) as typeof fetch;

    const search = new WebSearchWorld({
      deployDir: dir,
      readGeminiEndpoint: () => null,
      readDeepSeekEndpoint: () => null,
      reloadPrefix: async () => {},
      fetchImpl: redirectFetch,
    });
    // Empty tavily baseUrl preserves official default instead of clearing to ""
    search.updateConfig({ engine: 'tavily', tavily: { baseUrl: '' } });
    expect(search.getStatus().config.tavily.baseUrl).toBe('https://api.tavily.com');
    // Public IPv6 is allowed while IPv4-mapped loopback IPv6 is blocked
    expect(isPublicHttpUrl('https://[2606:4700:4700::1111]/')).toBe(true);
    expect(isPublicHttpUrl('http://[::ffff:127.0.0.1]/')).toBe(false);
    // Redirect to loopback is blocked
    const bounced = await search.fetchPage('https://evil.example/bounce');
    expect(bounced.ok).toBe(false);
    expect(bounced.text).toContain('重定向');
    await search.stop();

    // Skipping Pomodoro focus (even while paused!) must NOT credit stats, and MUST restart break timer cleanly
    let now = new Date(2026, 11, 17, 16, 0, 0).getTime();
    const pomo = new PomodoroWorld({ deployDir: dir, guardrails: new CompanionGuardrails(), reloadPrefix: async () => {}, now: () => now });
    pomo.startFocus(25, '旧任务');
    pomo.pause();
    pomo.skipPhase();
    expect(pomo.getStatus().phase).toBe('short_break');
    expect(pomo.getStatus().today.completedFocus).toBe(0);
    expect(pomo.getStatus().today.focusedMinutes).toBe(0);
    pomo.stopTimer();
    expect(pomo.getStatus().task).toBe('');

    // Complete 1 round today, advance 1 day -> weekly stats still include yesterday's round
    pomo.startFocus(25, '真实专注');
    now += 26 * 60_000;
    pomo.tick();
    now += 24 * 3600_000;
    const nextDay = pomo.getStatus();
    expect(nextDay.today.completedFocus).toBe(0);
    expect(nextDay.week.completedFocus).toBe(1);
    expect(nextDay.week.focusedMinutes).toBe(25);
    await pomo.stop();
  });

  it('blocks trailing-dot localhost & non-global IPv6 SSRF, omits thinkingConfig on Gemini 2.0, and syncs enabled via worldCtx', async () => {
    // Trailing-dot FQDN & special IPv6 ranges must all be rejected
    expect(isPublicHttpUrl('http://localhost.:17788/api/status')).toBe(false);
    expect(isPublicHttpUrl('http://printer.local./status')).toBe(false);
    expect(isPublicHttpUrl('http://[::7f00:1]/')).toBe(false);
    expect(isPublicHttpUrl('http://[64:ff9b::7f00:1]/')).toBe(false);
    expect(isPublicHttpUrl('http://[2002:7f00:1::]/')).toBe(false);
    expect(isPublicHttpUrl('http://[ff02::1]/')).toBe(false);
    expect(isPublicHttpUrl('http://[fe80::1]/')).toBe(false);
    expect(isPublicHttpUrl('http://[fc00::1]/')).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), 'companion-r3-2c-'));
    dirs.push(dir);
    let currentModel = 'gemini-2.0-flash';
    const capturedGenConfigs: Array<Record<string, unknown>> = [];
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      capturedGenConfigs.push((body.generationConfig ?? {}) as Record<string, unknown>);
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'ok' }] } }],
      }), { status: 200 });
    }) as typeof fetch;

    const searchCfg = { enabled: true };
    let searchRestarts = 0;
    const search = new WebSearchWorld({
      deployDir: dir,
      readGeminiEndpoint: () => ({ baseUrl: 'https://relay.gemini.test/v1beta', model: currentModel, apiKey: 'gk-test' }),
      readDeepSeekEndpoint: () => null,
      reloadPrefix: async () => {},
      fetchImpl: fakeFetch,
    }, {
      cfg: searchCfg,
      persist: (patch) => { Object.assign(searchCfg, patch); },
      restart: async () => { searchRestarts += 1; },
    });

    // Gemini 2.0 omits thinkingConfig; Gemini 2.5 Flash/Pro use thinkingBudget; Gemini 5+ uses thinkingLevel (no upper cap!)
    await search.search('test 2.0');
    expect(capturedGenConfigs[0]).not.toHaveProperty('thinkingConfig');
    currentModel = 'gemini-2.5-flash';
    await search.search('test 2.5 flash');
    expect(capturedGenConfigs[1]?.thinkingConfig).toEqual({ includeThoughts: false, thinkingBudget: 0 });
    currentModel = 'gemini-2.5-pro';
    await search.search('test 2.5 pro');
    expect(capturedGenConfigs[2]?.thinkingConfig).toEqual({ includeThoughts: false, thinkingBudget: 128 });
    currentModel = 'gemini-5-flash';
    await search.search('test 5 flash');
    expect(capturedGenConfigs[3]?.thinkingConfig).toEqual({ includeThoughts: false, thinkingLevel: 'low' });

    // Invalid extraBodyJson in DeepSeek search mode must fail fast instead of saving corrupt JSON
    expect(() => search.updateConfig({
      engine: 'deepseek_search',
      deepseek: { ...search.getStatus().config.deepseek, extraBodyJson: '{not valid json' },
    })).toThrow(/JSON/);
    expect(() => search.updateConfig({
      engine: 'deepseek_search',
      deepseek: { ...search.getStatus().config.deepseek, extraBodyJson: '[1,2,3]' },
    })).toThrow(/JSON 对象/);

    // Toggling enabled via panel RPC syncs to Cortico worldCtx.persist + worldCtx.restart
    await search.webUi().invoke!('search', 'save', [{ enabled: false }]);
    expect(searchCfg.enabled).toBe(false);
    expect(searchRestarts).toBe(1);
    expect(search.tools()).toEqual([]);
    await search.stop();

    // Same single-source-of-truth enabled sync for PomodoroWorld
    const pomoCfg = { enabled: true };
    let pomoRestarts = 0;
    const pomo = new PomodoroWorld({
      deployDir: dir,
      guardrails: new CompanionGuardrails(),
      reloadPrefix: async () => {},
    }, {
      cfg: pomoCfg,
      persist: (patch) => { Object.assign(pomoCfg, patch); },
      restart: async () => { pomoRestarts += 1; },
    });
    await pomo.webUi().invoke!('pomodoro', 'save', [{ enabled: false }]);
    expect(pomoCfg.enabled).toBe(false);
    expect(pomoRestarts).toBe(1);
    expect(pomo.tools()).toEqual([]);
    await pomo.stop();
  });

  it('blocks DNS-level SSRF & rebinding (initial + redirect + dual-stack + multicast/reserved), sets redirect:error on authenticated APIs, and handles Pomodoro invalid phases / OS sleep / localization', async () => {
    // P0-1: multicast 224.0.0.0/4 & reserved 240.0.0.0/4 rejected
    expect(isPublicIpAddress('224.0.0.1')).toBe(false);
    expect(isPublicIpAddress('240.0.0.1')).toBe(false);
    expect(isPublicHttpUrl('http://224.0.0.1/test')).toBe(false);
    expect(isPublicHttpUrl('http://240.0.0.1/test')).toBe(false);

    // P0-1: wildcard DNS / DNS rebinding (e.g. 127.0.0.1.nip.io) blocked on initial URL, redirect hop, and mixed dual-stack
    const dnsMap: Record<string, Array<{ address: string; family: number }>> = {
      '127.0.0.1.nip.io': [{ address: '127.0.0.1', family: 4 }],
      'dualstack.attacker.test': [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
      'public.bounce.test': [{ address: '93.184.216.34', family: 4 }],
      'internal.rebind.test': [{ address: '169.254.169.254', family: 4 }],
    };
    const dnsLookup = async (host: string) => {
      const rec = dnsMap[host];
      if (!rec) throw new Error(`ENOTFOUND ${host}`);
      return rec;
    };
    expect((await resolveAndValidatePublicHost('https://127.0.0.1.nip.io/admin', dnsLookup)).ok).toBe(false);
    expect((await resolveAndValidatePublicHost('https://dualstack.attacker.test/', dnsLookup)).ok).toBe(false);
    expect((await resolveAndValidatePublicHost('https://public.bounce.test/', dnsLookup)).ok).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), 'companion-p01-p218-'));
    dirs.push(dir);
    let fetchHits = 0;
    const seenRedirects: Array<{ url: string; redirect: RequestInit['redirect'] }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      fetchHits += 1;
      const u = String(url);
      seenRedirects.push({ url: u, redirect: init?.redirect });
      if (u === 'https://public.bounce.test/start') {
        return new Response('', { status: 302, headers: { location: 'http://internal.rebind.test/latest/meta-data' } });
      }
      return new Response('err', { status: 500 });
    }) as typeof fetch;

    const search = new WebSearchWorld({
      deployDir: dir,
      readGeminiEndpoint: () => ({ baseUrl: 'https://relay.gemini.test/v1beta', model: 'gemini-2.5-flash', apiKey: 'gk' }),
      readDeepSeekEndpoint: () => ({ baseUrl: 'https://ds.test/v1', model: 'deepseek-chat', apiKey: 'dk' }),
      reloadPrefix: async () => {},
      fetchImpl: fakeFetch,
      dnsLookup,
    });

    // Initial wildcard-DNS SSRF never even hits fetchImpl
    const blockedInit = await search.fetchPage('https://127.0.0.1.nip.io/secret');
    expect(blockedInit.ok).toBe(false);
    expect(fetchHits).toBe(0);

    // Redirect hop to DNS name resolving to link-local 169.254.169.254 is blocked before second fetch
    search.updateConfig({ engine: 'tavily', secrets: { tavily: 'tk' } });
    const blockedHop = await search.fetchPage('https://public.bounce.test/start');
    expect(blockedHop.ok).toBe(false);
    expect(blockedHop.text).toContain('重定向');
    expect(fetchHits).toBe(1);

    // P1-5: authenticated search APIs enforce redirect: 'error'
    await search.search('test tavily');
    search.updateConfig({ engine: 'bocha', secrets: { bocha: 'bk' } });
    await search.search('test bocha');
    search.updateConfig({ engine: 'searxng', searxng: { baseUrl: 'https://searx.test' } });
    await search.search('test searx');
    search.updateConfig({ engine: 'deepseek_search' });
    await search.search('test ds');
    search.updateConfig({ engine: 'gemini_google' });
    await search.search('test gemini');
    const apiCalls = seenRedirects.filter((r) => !r.url.includes('public.bounce.test'));
    expect(apiCalls.length).toBeGreaterThanOrEqual(5);
    expect(apiCalls.every((r) => r.redirect === 'error')).toBe(true);

    // P3: webUi localization across languages
    expect(search.webUi('en').label).toBe('Web Search');
    expect(search.webUi('ja').label).toBe('ウェブ検索');
    await search.stop();

    // P2-18: Pomodoro invalid phase tool errors, OS sleep jump pause, skipPhase clearing pausedRemainingMs, localization
    let now = new Date(2026, 11, 17, 10, 0, 0).getTime();
    const pomo = new PomodoroWorld({
      deployDir: dir,
      guardrails: new CompanionGuardrails(),
      reloadPrefix: async () => {},
      now: () => now,
    });
    const tools = Object.fromEntries(pomo.tools().map((t) => [t.name, t]));
    const extIdle = await tools.pomodoro_extend!.handler({ minutes: 5 }, {} as never) as { failed?: boolean };
    const pauseIdle = await tools.pomodoro_pause!.handler({}, {} as never) as { failed?: boolean };
    const resumeIdle = await tools.pomodoro_resume!.handler({}, {} as never) as { failed?: boolean };
    expect(extIdle.failed).toBe(true);
    expect(pauseIdle.failed).toBe(true);
    expect(resumeIdle.failed).toBe(true);

    // OS sleep/hibernate jump (> 5m between ticks) pauses cleanly without crediting asleep time
    pomo.startFocus(25, '深度阅读');
    now += 60_000;
    pomo.tick({ detectClockJump: true });
    expect(pomo.getStatus().phase).toBe('focus');
    now += 40 * 60_000; // 40-minute laptop sleep!
    pomo.tick({ detectClockJump: true });
    const afterSleep = pomo.getStatus();
    expect(afterSleep.phase).toBe('paused');
    expect(afterSleep.today.completedFocus).toBe(0);
    expect(afterSleep.today.focusedMinutes).toBe(0);
    expect(afterSleep.remainingSeconds).toBe(24 * 60);

    // skipPhase clears pausedRemainingMs
    pomo.skipPhase();
    expect(pomo.getStatus().phase).toBe('short_break');
    expect(pomo.webUi('en').label).toBe('Pomodoro');
    expect(pomo.webUi('ru').label).toBe('Помодоро');
    await pomo.stop();
  });
});
