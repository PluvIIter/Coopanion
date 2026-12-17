import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanTtsText,
  splitSentencesForStreaming,
  TtsEngine,
  type TtsPlaybackTransport,
} from '../core/tts-engine.ts';

describe('Phase 2D: Streaming TTS Engine', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('strips pet stage tags, Markdown, and URLs, and splits sentences for low first-audio latency', () => {
    const cleaned = cleanTtsText('【开心】*挥挥手* 查看[攻略链接](https://wiki.example/boss) `code` 和 https://foo.bar/x 吧！');
    expect(cleaned).toBe('查看攻略链接 code 和 吧！');

    const chunks = splitSentencesForStreaming('今天这把操作简直太精彩了，虽然中途差点翻车，但最后稳住了！我们等会再开一局？');
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    // First chunk stays concise for fast time-to-first-audio
    expect(chunks[0]!.length).toBeLessThanOrEqual(28);
  });

  it('synthesizes sentences concurrently while emitting playback chunks in strict sequence, keeps API keys out of JSON, and interrupts immediately', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-tts-2d-'));
    dirs.push(dir);
    const emitted: Array<{ generationId: number; seq: number; audioBase64: string }> = [];
    const stops: number[] = [];
    const transport: TtsPlaybackTransport = {
      enqueueChunk: (c) => emitted.push({ generationId: c.generationId, seq: c.seq, audioBase64: c.audioBase64 }),
      stop: (g) => stops.push(g),
      dispose: () => {},
    };

    const requests: Array<{ input: string; auth: string | null }> = [];
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string };
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      requests.push({ input: body.input, auth });
      // Intentionally make sentence 0 slower than sentence 1 to verify strict in-order emission!
      const delay = body.input.includes('第一句') ? 45 : 5;
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, delay);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
      });
      return new Response(Buffer.from(`AUDIO:${body.input}`), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      });
    }) as typeof fetch;

    const engine = new TtsEngine({ deployDir: dir, transport, fetchImpl: fakeFetch });
    engine.updateConfig({
      mode: 'openai_compat',
      speed: 1.1,
      volume: 0.9,
      openai: { baseUrl: 'https://tts.relay.test/v1', model: 'tts-1', voice: 'nova', format: 'mp3' },
      apiKey: 'sk-tts-secret',
    });
    await engine.flush();

    // Secret must never appear in tts_config.json
    const cfgJson = readFileSync(join(dir, 'tts', 'tts_config.json'), 'utf8');
    expect(cfgJson).not.toContain('sk-tts-secret');
    expect(engine.getStatus().hasApiKey).toBe(true);

    // Speak 2 sentences -> sentence 1 finishes first, but emitted order MUST be seq 0 then seq 1!
    engine.speak('【微笑】这是第一句话。这是第二句话！');
    await new Promise((r) => setTimeout(r, 120));
    expect(emitted).toHaveLength(2);
    expect(emitted.map((e) => e.seq)).toEqual([0, 1]);
    expect(Buffer.from(emitted[0]!.audioBase64, 'base64').toString('utf8')).toBe('AUDIO:这是第一句话。');
    expect(Buffer.from(emitted[1]!.audioBase64, 'base64').toString('utf8')).toBe('AUDIO:这是第二句话！');
    expect(requests[0]!.auth).toBe('Bearer sk-tts-secret');

    // Interrupt mid-flight -> aborts cleanly and sends stop signal
    const stopsBefore = stops.length;
    engine.speak('这是第一句会被打断的话。');
    engine.interrupt();
    expect(stops.length).toBeGreaterThan(stopsBefore);

    // Draft preview works for edge_tts without saving
    const edgeEngine = new TtsEngine({
      deployDir: dir,
      transport,
      edgeSynthesizer: async (text) => ({ bytes: Buffer.from(`EDGE:${text}`), mime: 'audio/mpeg' }),
    });
    const prev = await edgeEngine.preview('试听一下', { mode: 'edge_tts' });
    expect(prev.ok).toBe(true);
    expect(Buffer.from(prev.audioBase64!, 'base64').toString('utf8')).toBe('EDGE:试听一下');

    await engine.stop();
    await edgeEngine.stop();
  });

  it('preserves bold text, splits English sentences, queues sequential pet_say with append, aborts sibling worker on error, and validates pitch/baseUrl', async () => {
    expect(cleanTtsText('请看 **重要提示** 和 *挥手* 吧')).toBe('请看 重要提示 和 吧');
    const enChunks = splitSentencesForStreaming('Nice dodge there! Watch out for the second phase. Stay calm and heal up.');
    expect(enChunks.length).toBeGreaterThanOrEqual(2);

    const dir = mkdtempSync(join(tmpdir(), 'companion-tts-audit-'));
    dirs.push(dir);
    const emitted: Array<{ generationId: number; seq: number; text: string }> = [];
    const stops: number[] = [];
    const playbackHolder: { cb: ((p: boolean) => void) | null } = { cb: null };
    const transport: TtsPlaybackTransport = {
      enqueueChunk: (c) => emitted.push({
        generationId: c.generationId,
        seq: c.seq,
        text: Buffer.from(c.audioBase64, 'base64').toString('utf8'),
      }),
      stop: (g) => stops.push(g),
      onPlaybackState: (cb) => { playbackHolder.cb = cb; return () => { playbackHolder.cb = null; }; },
      dispose: () => {},
    };

    const engine = new TtsEngine({
      deployDir: dir,
      transport,
      edgeSynthesizer: async (text) => {
        await new Promise((r) => setTimeout(r, 15));
        return { bytes: Buffer.from(text), mime: 'audio/mpeg' };
      },
    });
    expect(() => engine.updateConfig({ mode: 'edge_tts', edge: { voice: 'zh-CN-XiaoxiaoNeural', pitch: 'bad-pitch' } })).toThrow(/音调/);
    expect(() => engine.updateConfig({ mode: 'openai_compat', openai: { baseUrl: 'ftp://bad.test', model: 'tts-1', voice: 'nova', format: 'mp3' } })).toThrow(/接口地址/);
    // Cross-mode safety: invalid inactive openai.baseUrl does NOT block saving `edge_tts`
    expect(() => engine.updateConfig({ mode: 'edge_tts', openai: { baseUrl: 'ftp://ignored.test', model: 'tts-1', voice: 'nova', format: 'mp3' } })).not.toThrow();

    const speakingEvents: boolean[] = [];
    engine.onSpeakingChange((s) => speakingEvents.push(s));

    engine.updateConfig({ mode: 'edge_tts' });
    // Sequential `pet_say` with `{ append: true }` shares generationId even if bubble 2 arrives right after bubble 1 finishes synthesis (within IPC grace window!)
    engine.speak('第一条气泡。', { append: true });
    await new Promise((r) => setTimeout(r, 40)); // bubble 1 synthesis done, playback IPC not yet back
    engine.speak('第二条气泡。', { append: true });
    await new Promise((r) => setTimeout(r, 60));
    expect(emitted).toHaveLength(2);
    expect(emitted[0]!.generationId).toBe(emitted[1]!.generationId);
    expect(emitted.map((e) => e.seq)).toEqual([0, 1]);
    expect(emitted.map((e) => e.text)).toEqual(['第一条气泡。', '第二条气泡。']);

    // Playback state keeps `speaking` true and emits lip-sync callbacks
    playbackHolder.cb?.(true);
    expect(engine.getStatus().speaking).toBe(true);
    playbackHolder.cb?.(false);
    expect(engine.getStatus().speaking).toBe(false);
    expect(speakingEvents).toEqual([true, false]);

    // Worker failure aborts sibling worker cleanly
    let siblingAborted = false;
    let callIdx = 0;
    const failEngine = new TtsEngine({
      deployDir: dir,
      transport,
      edgeSynthesizer: async (_text, opts) => {
        const idx = callIdx++;
        if (idx === 0) throw new Error('upstream 500');
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 200);
          opts.signal?.addEventListener('abort', () => { clearTimeout(t); siblingAborted = true; reject(new Error('aborted')); }, { once: true });
        });
        return { bytes: Buffer.from('x'), mime: 'audio/mpeg' };
      },
    });
    failEngine.updateConfig({ mode: 'edge_tts' });
    failEngine.speak('第一句出错。第二句应当被立即取消。');
    await new Promise((r) => setTimeout(r, 60));
    expect(siblingAborted).toBe(true);
    expect(failEngine.getStatus().lastError).toContain('upstream 500');

    await engine.stop();
    await failEngine.stop();
  });

  it('never deadlocks or corrupts worker count when interrupt() + speak() happen while 2 workers are in-flight', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-tts-r3-'));
    dirs.push(dir);
    const emitted: Array<{ generationId: number; seq: number; text: string }> = [];
    const transport: TtsPlaybackTransport = {
      enqueueChunk: (c) => emitted.push({
        generationId: c.generationId,
        seq: c.seq,
        text: Buffer.from(c.audioBase64, 'base64').toString('utf8'),
      }),
      stop: () => {},
      dispose: () => {},
    };

    const engine = new TtsEngine({
      deployDir: dir,
      transport,
      edgeSynthesizer: async (text, opts) => {
        // Simulate old workers that ignore abort for a brief moment before resolving/rejecting
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, text.includes('旧') ? 35 : 10);
          opts.signal?.addEventListener('abort', () => {
            clearTimeout(t);
            // Delay settlement slightly to verify old-gen finally does not decrement new-gen activeWorkers
            setTimeout(resolve, 20);
          }, { once: true });
        });
        return { bytes: Buffer.from(text), mime: 'audio/mpeg' };
      },
    });
    engine.updateConfig({ mode: 'edge_tts' });

    // Start 2 concurrent workers (fills maxWorkers = 2)
    engine.speak('旧第一句。旧第二句。');
    // Immediately interrupt and speak a new generation while both old workers are still settling
    engine.interrupt();
    engine.speak('新第三句。新第四句。');
    await new Promise((r) => setTimeout(r, 90));

    expect(emitted.map((e) => e.text)).toEqual(['新第三句。', '新第四句。']);
    expect(emitted[0]!.generationId).toBe(emitted[1]!.generationId);
    expect(engine.getStatus().speaking).toBe(false);

    await engine.stop();
  });
});
