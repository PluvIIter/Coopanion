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
});
