import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  alignSpeechToBeats,
  cleanTtsText,
  defaultTtsConfig,
  MAX_TTS_RESPONSE_BYTES,
  splitSentencesForStreaming,
  TTS_ECHO_TAIL_PROTECT_MS,
  TTS_FIRST_CHUNK_TIMEOUT_MS,
  TTS_PLAYBACK_START_GRACE_MS,
  TtsEngine,
  TtsWorld,
  wrapPcmAsWav,
  type TtsAudioChunk,
  type TtsCueEvent,
  type TtsPlaybackTransport,
} from 'cortico-world-tts';
import { coopanionPersona } from '../core/persona.ts';
import { Cormini } from '../vendor/cortico/bots/cormini/persona/persona.ts';
import type { ToolDef, WorldHost } from 'cortico/core/types.ts';

describe('Phase 2D: Streaming TTS Engine', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('strips pet stage tags, Markdown, and URLs, and splits sentences for low first-audio latency', () => {
    const cleaned = cleanTtsText('【开心】*挥挥手* 查看[攻略链接](https://wiki.example/boss) `code` 和 https://foo.bar/x 吧！');
    expect(cleaned).toBe('查看攻略链接 code 和 吧！');
    expect(cleanTtsText('【pout】べ、別に。【】待ってたわけじゃないんだからねっ')).toBe('べ、別に。 待ってたわけじゃないんだからねっ');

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

  it('streams audio bytes incrementally before stream EOF, preserves ordering across lookahead sentences, wraps PCM preview as WAV, and terminates cleanly on mid-stream error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-tts-stream-'));
    dirs.push(dir);
    const emitted: TtsAudioChunk[] = [];
    const transport: TtsPlaybackTransport = {
      enqueueChunk: (c) => emitted.push(c),
      stop: () => {},
      dispose: () => {},
    };

    // 1. Real ReadableStream chunked HTTP response: first chunk MUST arrive BEFORE second chunk is pushed!
    let releaseSecondChunk: (() => void) | null = null;
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string; response_format: string };
      if (body.response_format === 'pcm') {
        const pcmData = Buffer.alloc(4800, 0x11);
        return new Response(pcmData, {
          status: 200,
          headers: { 'content-type': 'audio/pcm; rate=24000' },
        });
      }
      if (body.input.includes('第一句')) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(2400).fill(0xaa)); // >= FIRST_STREAM_CHUNK_BYTES (2048)
            releaseSecondChunk = () => {
              controller.enqueue(new Uint8Array(1200).fill(0xbb));
              controller.close();
            };
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      }
      // Lookahead sentence 1 returns generic `application/octet-stream` -> MUST normalize to `audio/mpeg` so MSE streaming still engages
      return new Response(new Uint8Array(3000).fill(0xcc), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });
    }) as typeof fetch;

    const engine = new TtsEngine({ deployDir: dir, transport, fetchImpl: fakeFetch });
    engine.updateConfig({
      mode: 'openai_compat',
      openai: { baseUrl: 'https://tts.stream.test/v1', model: 'tts-1', voice: 'nova', format: 'mp3' },
    });

    engine.speak('这是第一句流式音频。这是第二句预取音频！');
    // Wait until sentence 0's FIRST streaming chunk is emitted while stream 0 is STILL OPEN!
    for (let i = 0; i < 40 && emitted.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(emitted.length).toBe(1);
    expect(emitted[0]!.seq).toBe(0);
    expect(emitted[0]!.partSeq).toBe(0);
    expect(emitted[0]!.final).toBe(false);
    expect(Buffer.from(emitted[0]!.audioBase64, 'base64').byteLength).toBe(2400);

    // Now release the tail of sentence 0 -> sentence 0 closes (`final: true`) AND buffered lookahead sentence 1 flushes immediately!
    releaseSecondChunk!();
    await new Promise((r) => setTimeout(r, 50));
    const seq0Parts = emitted.filter((c) => c.seq === 0);
    const seq1Parts = emitted.filter((c) => c.seq === 1);
    expect(seq0Parts.map((c) => [c.partSeq, c.final])).toEqual([[0, false], [1, true]]);
    expect(Buffer.from(seq0Parts[1]!.audioBase64, 'base64').byteLength).toBe(1200);
    expect(seq1Parts.length).toBeGreaterThanOrEqual(1);
    expect(seq1Parts[0]!.mime).toBe('audio/mpeg');
    expect(seq1Parts.at(-1)!.final).toBe(true);
    const seq1TotalBytes = seq1Parts.reduce((sum, c) => sum + Buffer.from(c.audioBase64, 'base64').byteLength, 0);
    expect(seq1TotalBytes).toBe(3000);

    // 2. PCM preview automatically wraps raw PCM in a 44-byte RIFF/WAVE header so browser <audio> can play it
    const pcmPrev = await engine.preview('试听极速流式', {
      mode: 'openai_compat',
      openai: { baseUrl: 'https://tts.stream.test/v1', model: 'tts-1', voice: 'nova', format: 'pcm' },
    });
    expect(pcmPrev.ok).toBe(true);
    expect(pcmPrev.mime).toBe('audio/wav');
    const wavBuf = Buffer.from(pcmPrev.audioBase64!, 'base64');
    expect(wavBuf.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wavBuf.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wavBuf.readUInt32LE(24)).toBe(24_000);
    expect(wavBuf.byteLength).toBe(44 + 4800);
    expect(wrapPcmAsWav(Buffer.alloc(100), 16_000).readUInt32LE(24)).toBe(16_000);

    // 3. Mid-stream error on an already-streaming sentence emits a clean `final: true` terminator so player never hangs
    const errEmitted: TtsAudioChunk[] = [];
    const errEngine = new TtsEngine({
      deployDir: dir,
      transport: { enqueueChunk: (c) => errEmitted.push(c), stop: () => {}, dispose: () => {} },
      edgeSynthesizer: async (_text, opts) => {
        opts.onChunk?.(Buffer.alloc(2400, 0x55));
        await new Promise((r) => setTimeout(r, 15));
        throw new Error('stream dropped mid-sentence');
      },
    });
    errEngine.updateConfig({ mode: 'edge_tts' });
    errEngine.speak('流式中断测试。');
    await new Promise((r) => setTimeout(r, 60));
    expect(errEmitted.length).toBe(2);
    expect(errEmitted[0]!.final).toBe(false);
    expect(errEmitted[1]!.final).toBe(true);
    expect(errEmitted[1]!.audioBase64).toBe('');
    expect(errEngine.getStatus().lastError).toContain('stream dropped mid-sentence');

    await engine.stop();
    await errEngine.stop();
  });

  it('ignores stale generation playback events, preserves baseUrl query params, parses PCM channels, caps response bytes, and enforces backpressure across many sentences', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-tts-p1p2-'));
    dirs.push(dir);

    const emitted: TtsAudioChunk[] = [];
    const playbackHolder: { cb: ((playing: boolean, gen?: number) => void) | null } = { cb: null };
    const seenUrls: string[] = [];
    let activeSynth = 0;
    let maxConcurrentSynth = 0;

    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      seenUrls.push(u);
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string; response_format: string };
      if (body.input.includes('超大音频')) {
        return new Response(new Uint8Array(16), {
          status: 200,
          headers: {
            'content-type': 'audio/mpeg',
            'content-length': String(MAX_TTS_RESPONSE_BYTES + 1024),
          },
        });
      }
      if (body.response_format === 'pcm') {
        return new Response(Buffer.alloc(4800, 0x22), {
          status: 200,
          headers: { 'content-type': 'audio/pcm; rate=24000; channels=2' },
        });
      }
      activeSynth += 1;
      if (activeSynth > maxConcurrentSynth) maxConcurrentSynth = activeSynth;
      await new Promise((r) => setTimeout(r, body.input.includes('第一句') ? 40 : 5));
      activeSynth -= 1;
      return new Response(Buffer.from(`OK:${body.input}`), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      });
    }) as typeof fetch;

    const engine = new TtsEngine({
      deployDir: dir,
      transport: {
        enqueueChunk: (c) => emitted.push(c),
        stop: () => {},
        onPlaybackState: (cb) => { playbackHolder.cb = cb; return () => { playbackHolder.cb = null; }; },
        dispose: () => {},
      },
      fetchImpl: fakeFetch,
    });

    // Base URL with query params preserves query string when appending /audio/speech
    engine.updateConfig({
      mode: 'openai_compat',
      openai: { baseUrl: 'https://tts.azure.test/v1?api-version=2024-06-01', model: 'tts-1', voice: 'nova', format: 'pcm' },
    });
    const pcmPrev = await engine.preview('双声道测试');
    expect(pcmPrev.ok).toBe(true);
    expect(seenUrls[0]).toBe('https://tts.azure.test/v1/audio/speech?api-version=2024-06-01');
    const wav = Buffer.from(pcmPrev.audioBase64!, 'base64');
    expect(wav.readUInt16LE(22)).toBe(2); // stereo channels parsed from Content-Type

    // Oversized TTS response rejected cleanly by MAX_TTS_RESPONSE_BYTES
    const hugePrev = await engine.preview('超大音频测试', {
      mode: 'openai_compat',
      openai: { baseUrl: 'https://tts.azure.test/v1', model: 'tts-1', voice: 'nova', format: 'mp3' },
    });
    expect(hugePrev.ok).toBe(false);
    expect(hugePrev.error).toContain('上限');

    // Backpressure across 6 sentences emits all 6 in strict order without exceeding concurrency
    engine.updateConfig({
      mode: 'openai_compat',
      openai: { baseUrl: 'https://tts.azure.test/v1', model: 'tts-1', voice: 'nova', format: 'mp3' },
    });
    engine.speak('第一句较慢。第二句快。第三句快。第四句快。第五句快。第六句快。');
    await new Promise((r) => setTimeout(r, 150));
    expect(emitted.map((c) => c.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(maxConcurrentSynth).toBeLessThanOrEqual(2);

    // Stale generationId playback state report is ignored after interrupt()
    const staleGen = emitted[0]!.generationId;
    engine.interrupt();
    playbackHolder.cb?.(true, staleGen);
    expect(engine.getStatus().speaking).toBe(false);

    await engine.stop();
  });

  it('supports cross-language spoken output: persists speechLanguage/speechStyle, emits TtsWorld envPromptVars, and extends Persona pet_say/pet_ask with speech', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-tts-crosslang-'));
    dirs.push(dir);

    const engine = new TtsEngine({
      deployDir: dir,
      transport: {
        enqueueChunk: () => {},
        stop: () => {},
        dispose: () => {},
      },
    });
    let reloadCount = 0;
    let simulateStaleCoalesce = false;
    let world!: TtsWorld;
    world = new TtsWorld({
      tts: engine,
      reloadPrefix: async () => {
        reloadCount += 1;
        if (simulateStaleCoalesce) {
          simulateStaleCoalesce = false;
          return; // Simulates coalescing onto another caller's reload that already passed envPromptVars()
        }
        world.envPromptVars();
      },
    });

    // Disabled by default: getCrossLanguageSpeech() is null, envPromptVars() is null, and promptDocs tab is hidden
    expect(engine.getCrossLanguageSpeech()).toBeNull();
    expect(world.envPromptVars()).toBeNull();
    expect(world.webUi('zh').promptDocs).toBeUndefined();

    // Setting speechLanguage while mode === 'off' keeps cross-language inactive
    await world.webUi('zh').invoke!('tts', 'save', [{ speechLanguage: 'ja', speechStyle: '活泼傲娇，第一人称用あたし' }]);
    expect(engine.getCrossLanguageSpeech()).toBeNull();
    expect(world.envPromptVars()).toBeNull();
    expect(world.webUi('zh').promptDocs).toBeUndefined();
    expect(reloadCount).toBe(0);

    // Enabling Edge-TTS activates cross-language prompt, exposes promptDocs tab, & triggers reloadPrefix
    await world.webUi('zh').invoke!('tts', 'save', [{ mode: 'edge_tts' }]);
    expect(world.webUi('zh').promptDocs).toHaveLength(1);
    expect(engine.getCrossLanguageSpeech()).toEqual({
      language: 'ja',
      languageName: 'Japanese',
      style: '活泼傲娇，第一人称用あたし',
    });
    const vars = world.envPromptVars();
    expect(vars?.['tts.speech']).toContain('Japanese');
    expect(vars?.['tts.speech']).toContain('speech');
    expect(vars?.['tts.speech']).toContain('活泼傲娇，第一人称用あたし');
    expect(reloadCount).toBe(1);

    // Persists across reload
    await engine.flushStrict();
    const reloaded = new TtsEngine({
      deployDir: dir,
      transport: { enqueueChunk: () => {}, stop: () => {}, dispose: () => {} },
    });
    expect(reloaded.getConfig().speechLanguage).toBe('ja');
    expect(reloaded.getConfig().speechStyle).toBe('活泼傲娇，第一人称用あたし');
    await reloaded.stop();

    // Verify Persona.ioTools() dynamically adds `speech`, strips it from desktop-pet args, and routes it to onSpoken
    const forwardedArgs: Array<Record<string, unknown>> = [];
    const spokenForTts: string[] = [];
    const recordedForBrain: string[] = [];
    const baseSay: ToolDef = {
      name: 'pet_say',
      tags: [],
      description: 'say',
      parameters: { type: 'object', properties: { script: { type: 'string' } }, required: ['script'] },
      handler: async (args) => {
        forwardedArgs.push({ ...args });
        return 'ok';
      },
    };
    const fakeBase = class extends Cormini {
      protected override ioTools(): ToolDef[] { return [baseSay]; }
    };
    const PersonaCls = coopanionPersona(fakeBase);
    class TestPersona extends PersonaCls {
      exposedIoTools(): ToolDef[] { return this.ioTools(); }
    }
    const persona = new TestPersona({ memoryDir: join(dir, 'ws'), model: 'test', language: 'zh' } as ConstructorParameters<typeof PersonaCls>[0]);
    const validatedTexts: string[] = [];
    let blockKeyword = '';
    persona.registerHook({
      id: 'proactive',
      priority: 30,
      validateSpeech: (text) => {
        validatedTexts.push(text);
        return blockKeyword && text.includes(blockKeyword) ? '[blocked] directive hit' : null;
      },
    });
    persona.registerHook({
      id: 'expression',
      priority: 40,
      onAfterSpeak: (ctx) => {
        if (ctx.displayText.trim()) recordedForBrain.push(ctx.displayText);
      },
    });
    persona.registerHook({
      id: 'tts-speech',
      priority: 10,
      crossLanguageSpeech: () => engine.getCrossLanguageSpeech(),
      onAfterSpeak: (ctx) => {
        if (ctx.hasDisplayText && ctx.speechText.trim()) spokenForTts.push(ctx.speechText);
      },
    });

    const ioToolsOf = () => persona.exposedIoTools();
    const activeSay = ioToolsOf().find((t) => t.name === 'pet_say')!;
    const activeProps = (activeSay.parameters as { properties: Record<string, unknown> }).properties;
    expect('speech' in activeProps).toBe(true);

    // Dual-track call: bubble & brain receive Chinese script (with `speech` stripped); TTS receives Japanese `speech`
    await activeSay.handler({ script: '【pout】哼，才不是特意等你呢。', speech: 'べ、別にわざわざ待ってたわけじゃないんだからねっ' }, {} as Parameters<ToolDef['handler']>[1]);
    expect(forwardedArgs[0]).toEqual({ script: '【pout】哼，才不是特意等你呢。' });
    expect(recordedForBrain).toEqual(['【pout】哼，才不是特意等你呢。']);
    expect(spokenForTts).toEqual(['べ、別にわざわざ待ってたわけじゃないんだからねっ']);
    expect(validatedTexts).toEqual(['【pout】哼，才不是特意等你呢。', 'べ、別にわざわざ待ってたわけじゃないんだからねっ']);

    // Directive blocking on `speech` blocks the call before reaching desktop-pet or TTS
    blockKeyword = '禁止語';
    const blockedRes = await activeSay.handler({ script: '正常中文', speech: 'これは禁止語だよ' }, {} as Parameters<ToolDef['handler']>[1]);
    expect(blockedRes).toMatchObject({ failed: true });
    expect(forwardedArgs).toHaveLength(1);
    expect(spokenForTts).toHaveLength(1);
    blockKeyword = '';

    // Pure silent action marker or empty script does NOT speak `args.speech` aloud
    await activeSay.handler({ script: '【wave】', speech: 'やっほー' }, {} as Parameters<ToolDef['handler']>[1]);
    await activeSay.handler({ script: '', speech: '無言の絵' }, {} as Parameters<ToolDef['handler']>[1]);
    expect(spokenForTts).toHaveLength(1);

    // Long `<...>` (> INLINE_TAG_MAX=32) is plain spoken text in parseScript and MUST still invoke onSpoken
    const longBracket = '<this angle bracket expression is longer than thirty-two characters>';
    await activeSay.handler({ script: longBracket, speech: '長い括弧のテキスト' }, {} as Parameters<ToolDef['handler']>[1]);
    expect(spokenForTts[1]).toBe('長い括弧のテキスト');

    // If model omits `speech`, falls back cleanly to `script`
    await activeSay.handler({ script: '早安！' }, {} as Parameters<ToolDef['handler']>[1]);
    expect(spokenForTts[2]).toBe('早安！');

    // Prototype key custom speechLanguage ('toString') is treated as plain string, never Object.prototype function
    // Also verify coalesced stale reload triggers exactly one bounded retry so the updated envPromptVars() is observed
    simulateStaleCoalesce = true;
    const beforeCoalesced = reloadCount;
    await world.webUi('zh').invoke!('tts', 'save', [{ speechLanguage: 'toString' }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(reloadCount).toBe(beforeCoalesced + 2);
    expect(engine.getCrossLanguageSpeech()?.languageName).toBe('toString');

    // Multilingual streaming sentence splitting: Cyrillic, Spanish, English spacing, and repeated punctuation
    expect(splitSentencesForStreaming('Привет. Как дела. Пойдём гулять.')).toEqual([
      'Привет.', 'Как дела.', 'Пойдём гулять.',
    ]);
    expect(splitSentencesForStreaming('¿Cómo estás? ¡Muy bien!')).toEqual([
      '¿Cómo estás?', '¡Muy bien!',
    ]);
    expect(splitSentencesForStreaming('Are you ready? No!')).toEqual(['Are you ready? No!']);
    expect(splitSentencesForStreaming('Hey, wait a second, let me check this carefully before we proceed.')).toEqual([
      'Hey, wait a second,', 'let me check this carefully before we proceed.',
    ]);
    const repeated = splitSentencesForStreaming('This is a fairly long sentence that exceeds forty eight characters right here?!');
    expect(repeated.every((s) => /[\p{L}\p{N}]/u.test(s))).toBe(true);
    expect(repeated[repeated.length - 1]).toMatch(/\?!$/);
    // Times (12:30) and comma-formatted numbers (1,500) are never split or corrupted with spaces
    expect(splitSentencesForStreaming('The train leaves at 12:30 today, so we should hurry up and get ready.')).toEqual([
      'The train leaves at 12:30 today,', 'so we should hurry up and get ready.',
    ]);
    expect(splitSentencesForStreaming('I paid 1,500 yen, and then went home early.')).toEqual([
      'I paid 1,500 yen,', 'and then went home early.',
    ]);
    expect(splitSentencesForStreaming('我们今天下午12:30在车站东口集合，记得早点出门别迟到啦！')).toEqual([
      '我们今天下午12:30在车站东口集合，', '记得早点出门别迟到啦！',
    ]);

    // Stopping TtsWorld does NOT fire a premature reloadPrefix() (Core.unmountWorld handles post-removal reload)
    const reloadsBeforeStop = reloadCount;
    await world.stop();
    expect(reloadCount).toBe(reloadsBeforeStop);
    expect(engine.getCrossLanguageSpeech()).toBeNull();
    expect(world.envPromptVars()).toBeNull();
    expect(world.webUi('zh').promptDocs).toBeUndefined();
    const inactiveProps = (ioToolsOf().find((t) => t.name === 'pet_say')!.parameters as { properties: Record<string, unknown> }).properties;
    expect('speech' in inactiveProps).toBe(false);

    // Restarting TtsWorld restores cross-language mode cleanly
    await world.start({} as WorldHost);
    expect(engine.getCrossLanguageSpeech()?.language).toBe('toString');

    await engine.stop();
  });

  it('supports opt-in shortClauseSplit and protectInterruptDuringSpeech toggles with strict validation and persistence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-tts-toggles-'));
    dirs.push(dir);
    const defaults = defaultTtsConfig();
    expect(defaults.shortClauseSplit).toBe(false);
    expect(defaults.protectInterruptDuringSpeech).toBe(false);

    const playbackHolder: { cb: ((playing: boolean, gen?: number) => void) | null } = { cb: null };
    const transport: TtsPlaybackTransport = {
      enqueueChunk: () => {},
      stop: () => {},
      onPlaybackState: (cb) => { playbackHolder.cb = cb; return () => { playbackHolder.cb = null; }; },
      dispose: () => {},
    };

    const spokenInputs: string[] = [];
    const synthResolvers: Array<() => void> = [];
    const engine = new TtsEngine({
      deployDir: dir,
      transport,
      edgeSynthesizer: async (text, opts) => {
        spokenInputs.push(text);
        if (text.includes('HOLD')) {
          await new Promise<void>((resolve, reject) => {
            synthResolvers.push(resolve);
            opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return { bytes: Buffer.from(text), mime: 'audio/mpeg' };
      },
    });

    // Defaults match exported defaultTtsConfig()
    expect(engine.getConfig().shortClauseSplit).toBe(defaults.shortClauseSplit);
    expect(engine.getConfig().protectInterruptDuringSpeech).toBe(defaults.protectInterruptDuringSpeech);

    // Strict boolean validation rejects non-boolean RPC patches (fail-loud)
    expect(() => engine.updateConfig({ shortClauseSplit: 'true' as unknown as boolean })).toThrow(/布尔/);
    expect(() => engine.updateConfig({ protectInterruptDuringSpeech: 1 as unknown as boolean })).toThrow(/布尔/);
    expect(() => engine.updateConfig({ protectInterruptDuringSpeech: null as unknown as boolean })).toThrow(/布尔/);

    // Short-clause split OFF preserves wide subsequent-clause threshold; ON splits ellipsis and long clauses
    const twoSentence = '暗い石造りの遺跡に、巨大な鈍器を装備していますね。ストレス発散にはなりますが、この圧迫感は……深夜の安眠には向かないようです。';
    expect(splitSentencesForStreaming(twoSentence, { shortClauseSplit: false })).toEqual([
      '暗い石造りの遺跡に、巨大な鈍器を装備していますね。',
      'ストレス発散にはなりますが、この圧迫感は……深夜の安眠には向かないようです。',
    ]);
    expect(splitSentencesForStreaming(twoSentence, { shortClauseSplit: true })).toEqual([
      '暗い石造りの遺跡に、巨大な鈍器を装備していますね。',
      'ストレス発散にはなりますが、この圧迫感は……',
      '深夜の安眠には向かないようです。',
    ]);
    expect(splitSentencesForStreaming('第一句。建议先远离屏幕蓝光，闭上眼睛调整呼吸频率，我会在这里安静陪着你的。', { shortClauseSplit: true })).toEqual([
      '第一句。',
      '建议先远离屏幕蓝光，闭上眼睛调整呼吸频率，',
      '我会在这里安静陪着你的。',
    ]);
    // Edge cases: comma after ellipsis never strands leading punctuation; sentence-leading ellipsis stays on sentence 2
    expect(splitSentencesForStreaming('那个……，我先走了。', { shortClauseSplit: true })).toEqual([
      '那个……，我先走了。',
    ]);
    expect(splitSentencesForStreaming('あの……、やっぱりやめよう。', { shortClauseSplit: true })).toEqual([
      'あの……、やっぱりやめよう。',
    ]);
    expect(splitSentencesForStreaming('Well..., I guess so.', { shortClauseSplit: true })).toEqual([
      'Well..., I guess so.',
    ]);
    expect(splitSentencesForStreaming('第一句。……第二句很长很长。', { shortClauseSplit: true })).toEqual([
      '第一句。',
      '……第二句很长很长。',
    ]);
    expect(splitSentencesForStreaming('Wait.... really?', { shortClauseSplit: true })).toEqual([
      'Wait....',
      'really?',
    ]);

    // Live speak() follows shortClauseSplit toggle and persists across reload
    await engine.saveConfig({ mode: 'edge_tts', shortClauseSplit: true, protectInterruptDuringSpeech: true });
    const dummyTransport: TtsPlaybackTransport = { enqueueChunk: () => {}, stop: () => {}, dispose: () => {} };
    const reloaded = new TtsEngine({ deployDir: dir, transport: dummyTransport });
    expect(reloaded.getConfig().shortClauseSplit).toBe(true);
    expect(reloaded.getConfig().protectInterruptDuringSpeech).toBe(true);
    await reloaded.stop();

    // Corrupt non-boolean values on disk fall back to defaults instead of truthy coercion
    const corruptDir = mkdtempSync(join(tmpdir(), 'companion-tts-corrupt-'));
    dirs.push(corruptDir);
    const seedEngine = new TtsEngine({ deployDir: corruptDir, transport: dummyTransport });
    await seedEngine.saveConfig({ mode: 'edge_tts' });
    await seedEngine.stop();
    const cfgPath = join(corruptDir, 'tts', 'tts_config.json');
    const rawCfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    rawCfg.shortClauseSplit = 'true';
    rawCfg.protectInterruptDuringSpeech = 1;
    const { writeFileSync } = await import('node:fs');
    writeFileSync(cfgPath, JSON.stringify(rawCfg), 'utf8');
    const fromCorrupt = new TtsEngine({ deployDir: corruptDir, transport: dummyTransport });
    expect(fromCorrupt.getConfig().shortClauseSplit).toBe(defaults.shortClauseSplit);
    expect(fromCorrupt.getConfig().protectInterruptDuringSpeech).toBe(defaults.protectInterruptDuringSpeech);
    await fromCorrupt.stop();

    // Toggle OFF vs ON for VAD interrupt protection across synthesis, playback, tail echo, and interrupt
    await engine.saveConfig({ protectInterruptDuringSpeech: false });
    engine.speak('HOLD first clause.');
    expect(engine.isVadInterruptProtected()).toBe(false);
    playbackHolder.cb?.(true);
    expect(engine.isVadInterruptProtected()).toBe(true);
    playbackHolder.cb?.(false);
    expect(engine.isVadInterruptProtected()).toBe(false);
    engine.interrupt();
    synthResolvers.length = 0;

    await engine.saveConfig({ protectInterruptDuringSpeech: true });
    engine.speak('HOLD second clause.');
    // Protected during synthesis lead-in before playback starts
    expect(engine.isVadInterruptProtected()).toBe(true);
    synthResolvers.splice(0).forEach((r) => r());
    await new Promise((r) => setTimeout(r, 30));
    // Still protected during the synthesis-done -> playback-IPC-start handoff window
    const afterSynth = Date.now();
    expect(engine.isVadInterruptProtected(afterSynth)).toBe(true);
    expect(engine.isVadInterruptProtected(afterSynth + TTS_PLAYBACK_START_GRACE_MS + 10)).toBe(false);
    playbackHolder.cb?.(true);
    expect(engine.isVadInterruptProtected()).toBe(true);
    playbackHolder.cb?.(false);
    const endedAt = Date.now();
    // Protected within post-playback echo tail window, released once window elapses
    expect(engine.isVadInterruptProtected(endedAt + TTS_ECHO_TAIL_PROTECT_MS - 50)).toBe(true);
    expect(engine.isVadInterruptProtected(endedAt + TTS_ECHO_TAIL_PROTECT_MS + 10)).toBe(false);
    // Explicit interrupt, disabling world, or disabling toggle clears protection immediately
    playbackHolder.cb?.(true);
    playbackHolder.cb?.(false);
    engine.interrupt();
    expect(engine.isVadInterruptProtected()).toBe(false);
    playbackHolder.cb?.(true);
    engine.setWorldEnabled(false);
    expect(engine.isVadInterruptProtected()).toBe(false);
    // Playback IPC arriving while world is disabled is ignored
    playbackHolder.cb?.(true);
    expect(engine.isVadInterruptProtected()).toBe(false);
    engine.setWorldEnabled(true);
    playbackHolder.cb?.(true);
    playbackHolder.cb?.(false);
    await engine.saveConfig({ protectInterruptDuringSpeech: false });
    expect(engine.isVadInterruptProtected()).toBe(false);

    // Failed disk write in saveConfig rolls back in-memory toggle state
    const failDir = mkdtempSync(join(tmpdir(), 'companion-tts-rollback-'));
    dirs.push(failDir);
    const rbEngine = new TtsEngine({ deployDir: failDir, transport: dummyTransport });
    await rbEngine.saveConfig({ mode: 'edge_tts' });
    const { mkdirSync: mkd } = await import('node:fs');
    rmSync(join(failDir, 'tts', 'tts_config.json'));
    mkd(join(failDir, 'tts', 'tts_config.json'));
    await expect(rbEngine.saveConfig({ shortClauseSplit: true, protectInterruptDuringSpeech: true })).rejects.toThrow();
    expect(rbEngine.getConfig().shortClauseSplit).toBe(false);
    expect(rbEngine.getConfig().protectInterruptDuringSpeech).toBe(false);
    await rbEngine.stop();

    // Live speak() with shortClauseSplit ON dispatches split chunks
    spokenInputs.length = 0;
    engine.speak(twoSentence);
    await new Promise((r) => setTimeout(r, 40));
    expect(spokenInputs).toEqual([
      '暗い石造りの遺跡に、巨大な鈍器を装備していますね。',
      'ストレス発散にはなりますが、この圧迫感は……',
      '深夜の安眠には向かないようです。',
    ]);

    await engine.stop();
  });

  it('aligns speech to display beats and drives TtsCueEvent lifecycle when syncBubbleWithSpeech is enabled', async () => {
    const defaults = defaultTtsConfig();
    expect(defaults.syncBubbleWithSpeech).toBe(false);

    // Tier 1: explicit 【】 markers with leading action-only beat and shortClauseSplit sub-chunks
    expect(alignSpeechToBeats(
      ['', '画面呈阴暗风格。', '虽然能释放压力，但这种压迫感……似乎不太适合深夜助眠。'],
      '【wave】【thinking】暗い石造りの遺跡ですね。【】ストレス発散にはなりますが、この圧迫感は……深夜の安眠には向かないようです。',
      { shortClauseSplit: true },
    )).toEqual([
      { text: '暗い石造りの遺跡ですね。', beatIndex: 1 },
      { text: 'ストレス発散にはなりますが、この圧迫感は……', beatIndex: 2 },
      { text: '深夜の安眠には向かないようです。', beatIndex: 2 },
    ]);

    // Tier 2: cross-language sentence-count alignment without markers + shortClauseSplit
    expect(alignSpeechToBeats(
      ['画面呈阴暗石砌遗迹风格，手持重型钝器。', '虽然能有效释放压力，但这种压迫感……似乎不太适合深夜助眠。'],
      '暗い石造りの遺跡に、巨大な鈍器を装備していますね。ストレス発散にはなりますが、この圧迫感は……深夜の安眠には向かないようです。',
      { shortClauseSplit: true },
    )).toEqual([
      { text: '暗い石造りの遺跡に、巨大な鈍器を装備していますね。', beatIndex: 0 },
      { text: 'ストレス発散にはなりますが、この圧迫感は……', beatIndex: 1 },
      { text: '深夜の安眠には向かないようです。', beatIndex: 1 },
    ]);

    // Tier 3: monotonic character-progress fallback when sentence counts differ + Beat 0 pinned on chunk 0
    const ratioAligned = alignSpeechToBeats(
      ['第一段很短。', '第二段有很多很多很多内容在这里。'],
      'First short line. Second line here. Third line here. Fourth line here.',
      { shortClauseSplit: false },
    );
    expect(ratioAligned).toHaveLength(4);
    expect(ratioAligned[0]!.beatIndex).toBe(0);
    expect(ratioAligned[3]!.beatIndex).toBe(1);
    for (let i = 1; i < ratioAligned.length; i++) {
      expect(ratioAligned[i]!.beatIndex).toBeGreaterThanOrEqual(ratioAligned[i - 1]!.beatIndex);
    }
    // Even a very short Beat 0 + 1 long spoken chunk must pin chunk 0 to Beat 0 (never skip Beat 0 on frame 1)
    expect(alignSpeechToBeats(
      ['嗯！', '今天的事情真的很多，我们慢慢来整理一下吧。'],
      'Single spoken summary line.',
      { shortClauseSplit: false },
    )).toEqual([{ text: 'Single spoken summary line.', beatIndex: 0 }]);

    // End-to-end cue progression, stop-echo isolation, IPC gap grace, uncued pet_ask handoff, and fallback
    const dir = mkdtempSync(join(tmpdir(), 'companion-tts-cue-'));
    dirs.push(dir);
    const playbackHolder: { cb: ((playing: boolean, gen?: number, seq?: number) => void) | null } = { cb: null };
    const stoppedGens: number[] = [];
    const emittedGens: number[] = [];
    const transport: TtsPlaybackTransport = {
      enqueueChunk: (c) => emittedGens.push(c.generationId),
      stop: (g) => stoppedGens.push(g),
      onPlaybackState: (cb) => { playbackHolder.cb = cb; return () => { playbackHolder.cb = null; }; },
      dispose: () => {},
    };
    const synthResolvers: Array<() => void> = [];
    let failSynth = false;
    const engine = new TtsEngine({
      deployDir: dir,
      transport,
      edgeSynthesizer: async (text, opts) => {
        if (failSynth) throw new Error('tts down');
        if (text.includes('WAIT')) {
          await new Promise<void>((resolve, reject) => {
            synthResolvers.push(resolve);
            opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return { bytes: Buffer.from(text), mime: 'audio/mpeg' };
      },
    });
    expect(() => engine.updateConfig({ syncBubbleWithSpeech: 'yes' as unknown as boolean })).toThrow(/布尔/);

    // Persistence & corrupt non-boolean fallback for syncBubbleWithSpeech
    await engine.saveConfig({ mode: 'edge_tts', syncBubbleWithSpeech: true });
    const dummyTransport: TtsPlaybackTransport = { enqueueChunk: () => {}, stop: () => {}, dispose: () => {} };
    const reloadedSync = new TtsEngine({ deployDir: dir, transport: dummyTransport });
    expect(reloadedSync.getConfig().syncBubbleWithSpeech).toBe(true);
    await reloadedSync.stop();

    const cues: TtsCueEvent[] = [];
    engine.onCueChange((ev) => cues.push(ev));

    // When toggle is OFF, speaking with a cue emits fallback immediately so a racing bubble never stalls
    await engine.saveConfig({ mode: 'edge_tts', syncBubbleWithSpeech: false });
    expect(engine.isBubbleSyncActive()).toBe(false);
    engine.speak('第一句。第二句。', { cue: { sayId: 's0', beatTexts: ['第一句。', '第二句。'] } });
    await new Promise((r) => setTimeout(r, 30));
    playbackHolder.cb?.(true, emittedGens.at(-1), 0);
    playbackHolder.cb?.(false, emittedGens.at(-1));
    expect(cues.map((c) => `${c.sayId}:${c.phase}`)).toEqual(['s0:fallback']);
    cues.length = 0;

    // Enable syncBubbleWithSpeech + shortClauseSplit: beat 1 has 2 sub-chunks (seq 1 & 2)
    await engine.saveConfig({ mode: 'edge_tts', syncBubbleWithSpeech: true, shortClauseSplit: true });
    expect(engine.isBubbleSyncActive()).toBe(true);
    engine.speak('第一句。前半截……WAIT后半截。', {
      cue: { sayId: 's1', beatTexts: ['第一句。', '前半截……后半截。'] },
    });
    const stopGenFromSpeak = stoppedGens.at(-1)!;
    await new Promise((r) => setTimeout(r, 30));
    const activeGen = emittedGens.at(-1)!;
    // Regression: stop(stopGen) echo arriving AFTER fast synthesis must be ignored because speak() uses stopGen + 1
    expect(activeGen).toBeGreaterThan(stopGenFromSpeak);
    playbackHolder.cb?.(false, stopGenFromSpeak);
    expect(cues).toEqual([]);

    // seq=0 (beat 0) starts
    playbackHolder.cb?.(true, activeGen, 0);
    // seq=0 ends while seq=2 (WAIT) is still synthesizing -> must NOT emit done yet!
    playbackHolder.cb?.(false, activeGen);
    expect(cues.map((c) => `${c.sayId}:${c.beatIndex}:${c.phase}`)).toEqual(['s1:0:playing']);

    // Release seq=2 synthesis; simulate inter-sentence IPC gap (`playing: false` after synthesis finished!)
    synthResolvers.splice(0).forEach((r) => r());
    await new Promise((r) => setTimeout(r, 30));
    playbackHolder.cb?.(false, activeGen);
    // Must preserve seqToCue during IPC grace window so seq=1 & seq=2 still drive beat 1!
    expect(cues.map((c) => `${c.sayId}:${c.beatIndex}:${c.phase}`)).toEqual(['s1:0:playing']);
    playbackHolder.cb?.(true, activeGen, 1);
    playbackHolder.cb?.(true, activeGen, 2);
    expect(cues.map((c) => `${c.sayId}:${c.beatIndex}:${c.phase}`)).toEqual(['s1:0:playing', 's1:1:playing']);

    // Append second say `s2` then an uncued `pet_ask` (seq=4) -> `s1` finishes on `s2`, `s2` finishes on uncued `pet_ask`
    engine.speak('新的一轮。', { append: true, cue: { sayId: 's2', beatTexts: ['新的一轮。'] } });
    engine.speak('要继续吗？', { append: true });
    await new Promise((r) => setTimeout(r, 40));
    playbackHolder.cb?.(true, activeGen, 3);
    playbackHolder.cb?.(true, activeGen, 4);
    playbackHolder.cb?.(false, activeGen);
    expect(cues.map((c) => `${c.sayId}:${c.beatIndex}:${c.phase}`)).toEqual([
      's1:0:playing',
      's1:1:playing',
      's1:1:done',
      's2:0:playing',
      's2:0:done',
    ]);

    // Synthesis failure emits fallback immediately so bubble never stalls
    cues.length = 0;
    failSynth = true;
    engine.speak('出错的句子。', { cue: { sayId: 's3', beatTexts: ['出错的句子。'] } });
    await new Promise((r) => setTimeout(r, 30));
    expect(cues.map((c) => `${c.sayId}:${c.phase}`)).toEqual(['s3:fallback']);
    failSynth = false;

    // Disabling syncBubbleWithSpeech mid-speech emits fallback immediately
    cues.length = 0;
    engine.speak('WAIT 还没说完。', { cue: { sayId: 's4', beatTexts: ['还没说完。'] } });
    await new Promise((r) => setTimeout(r, 20));
    await engine.saveConfig({ syncBubbleWithSpeech: false });
    expect(cues.map((c) => `${c.sayId}:${c.phase}`)).toEqual(['s4:fallback']);

    // TtsWorld cross-language prompt adds beat-mirroring guidance when syncBubbleWithSpeech is enabled
    let reloads = 0;
    const world = new TtsWorld({ tts: engine, reloadPrefix: async () => { reloads += 1; } });
    await world.start({} as WorldHost);
    await world.webUi('zh').invoke!('tts', 'save', [{ speechLanguage: 'ja', syncBubbleWithSpeech: false }]);
    expect(world.envPromptVars()?.['tts.speech']).not.toContain('mirror `【】`');
    const reloadsBefore = reloads;
    await world.webUi('zh').invoke!('tts', 'save', [{ syncBubbleWithSpeech: true }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(reloads).toBeGreaterThan(reloadsBefore);
    expect(world.envPromptVars()?.['tts.speech']).toContain('mirror `【】`');

    await world.stop();
    await engine.stop();
  });

  it('emits fallback cue when speak() exits early (off/muted/disabled/syncBubbleWithSpeech=false)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-tts-fallback-'));
    try {
      const transport: TtsPlaybackTransport = { enqueueChunk: () => {}, stop: () => {}, dispose: () => {} };
      const engine = new TtsEngine({ deployDir: dir, transport });
      const phases: string[] = [];
      engine.onCueChange((ev) => phases.push(`${ev.sayId}:${ev.phase}`));

      // mode: off
      engine.speak('测试。', { cue: { sayId: 'c-off', beatTexts: ['测试。'] } });
      expect(phases).toEqual(['c-off:fallback']);

      // mode: muted
      phases.length = 0;
      await engine.saveConfig({ mode: 'muted', syncBubbleWithSpeech: true });
      engine.speak('测试。', { cue: { sayId: 'c-muted', beatTexts: ['测试。'] } });
      expect(phases).toEqual(['c-muted:fallback']);

      // world disabled
      phases.length = 0;
      await engine.saveConfig({ mode: 'edge_tts', syncBubbleWithSpeech: true });
      engine.setWorldEnabled(false);
      engine.speak('测试。', { cue: { sayId: 'c-disabled', beatTexts: ['测试。'] } });
      expect(phases).toEqual(['c-disabled:fallback']);

      await engine.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces head-aware 5s first-audio timeout across openai_compat, WAV headers, edge_tts, lookahead queues, and preview', async () => {
    expect(TTS_FIRST_CHUNK_TIMEOUT_MS).toBe(5_000);
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (cond: () => boolean, timeoutMs = 1_500) => {
      const start = Date.now();
      while (!cond()) {
        if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
        await delay(10);
      }
    };
    const wavHeaderOnly = wrapPcmAsWav(Buffer.alloc(0));
    expect(wavHeaderOnly.byteLength).toBe(44);

    const engines: TtsEngine[] = [];
    const track = (e: TtsEngine) => { engines.push(e); return e; };
    try {
      // 1. OpenAI-compat hangs before response headers -> aborts at firstChunkTimeoutMs, aborts sibling, emits fallback, speaking=false
      const dir1 = mkdtempSync(join(tmpdir(), 'companion-tts-fc-hang-'));
      dirs.push(dir1);
      const cues1: TtsCueEvent[] = [];
      const aborts1: number[] = [];
      const transport1: TtsPlaybackTransport = { enqueueChunk: () => {}, stop: () => {}, dispose: () => {} };
      const engine1 = track(new TtsEngine({
        deployDir: dir1,
        transport: transport1,
        firstChunkTimeoutMs: 120,
        fetchImpl: (async (_url, init) => {
          const idx = aborts1.length;
          aborts1.push(0);
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              aborts1[idx] = 1;
              reject(new Error('aborted'));
            }, { once: true });
          });
        }) as typeof fetch,
      }));
      engine1.onCueChange((ev) => cues1.push(ev));
      await engine1.saveConfig({ mode: 'openai_compat', syncBubbleWithSpeech: true, openai: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm', voice: 'v', format: 'pcm' } });
      engine1.speak('第一句。第二句。', { cue: { sayId: 'fc1', beatTexts: ['第一句。', '第二句。'] } });
      await waitFor(() => cues1.some((c) => c.sayId === 'fc1' && c.phase === 'fallback'));
      await waitFor(() => !engine1.getStatus().speaking);
      expect(aborts1).toHaveLength(2);
      expect(aborts1.every((v) => v === 1)).toBe(true);
      expect(engine1.getStatus().lastError).toContain('首字超时');

      // 1b. interrupt() clears armed timer cleanly without setting lastError
      const dirInt = mkdtempSync(join(tmpdir(), 'companion-tts-fc-int-'));
      dirs.push(dirInt);
      const engineInt = track(new TtsEngine({
        deployDir: dirInt,
        transport: { enqueueChunk: () => {}, stop: () => {}, dispose: () => {} },
        firstChunkTimeoutMs: 80,
        fetchImpl: (async (_url, init) => await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        })) as typeof fetch,
      }));
      await engineInt.saveConfig({ mode: 'openai_compat', openai: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm', voice: 'v', format: 'pcm' } });
      engineInt.speak('马上被打断。');
      await delay(10);
      engineInt.interrupt();
      await delay(120);
      expect(engineInt.getStatus().lastError).toBeNull();

      // 1c. HTTP 500 error whose body hangs past firstChunkTimeoutMs keeps HTTP status error (not masked as timeout)
      const dirHttp = mkdtempSync(join(tmpdir(), 'companion-tts-fc-http-'));
      dirs.push(dirHttp);
      const engineHttp = track(new TtsEngine({
        deployDir: dirHttp,
        transport: { enqueueChunk: () => {}, stop: () => {}, dispose: () => {} },
        firstChunkTimeoutMs: 80,
        fetchImpl: (async () => ({
          ok: false,
          status: 500,
          text: () => new Promise<string>((r) => setTimeout(() => r('boom'), 140)),
          body: null,
        } as unknown as Response)) as typeof fetch,
      }));
      await engineHttp.saveConfig({ mode: 'openai_compat', openai: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm', voice: 'v', format: 'pcm' } });
      engineHttp.speak('服务端报错。');
      await waitFor(() => Boolean(engineHttp.getStatus().lastError));
      expect(engineHttp.getStatus().lastError).toContain('HTTP 500');

      // 2. OpenAI-compat returns split streaming WAV header ('RI' + 'FF' + 40 bytes = 44 bytes) in a reused mutable buffer then stalls -> still times out
      const dir2 = mkdtempSync(join(tmpdir(), 'companion-tts-fc-wav-'));
      dirs.push(dir2);
      const cues2: TtsCueEvent[] = [];
      const engine2 = track(new TtsEngine({
        deployDir: dir2,
        transport: { enqueueChunk: () => {}, stop: () => {}, dispose: () => {} },
        firstChunkTimeoutMs: 120,
        fetchImpl: (async (_url, init) => {
          const reusable = Buffer.alloc(4);
          let step = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (step === 0) {
                wavHeaderOnly.copy(reusable, 0, 0, 2);
                controller.enqueue(new Uint8Array(reusable.buffer, 0, 2));
              } else if (step === 1) {
                // Overwrite reused backing bytes AFTER chunk 0 was read and BEFORE delivering 'FF'
                reusable.fill(0x58);
                wavHeaderOnly.copy(reusable, 0, 2, 4);
                controller.enqueue(new Uint8Array(reusable.buffer, 0, 2));
              } else if (step === 2) {
                controller.enqueue(new Uint8Array(wavHeaderOnly.subarray(4)));
              }
              step += 1;
            },
            start(controller) {
              init?.signal?.addEventListener('abort', () => {
                try { controller.error(new Error('aborted')); } catch { /* ignore */ }
              }, { once: true });
            },
          }, { highWaterMark: 0 });
          return new Response(stream, { status: 200, headers: { 'content-type': 'audio/wav' } });
        }) as typeof fetch,
      }));
      engine2.onCueChange((ev) => cues2.push(ev));
      await engine2.saveConfig({ mode: 'openai_compat', syncBubbleWithSpeech: true, openai: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm', voice: 'v', format: 'wav' } });
      engine2.speak('只发头不发声音。', { cue: { sayId: 'fc2', beatTexts: ['只发头不发声音。'] } });
      await waitFor(() => cues2.some((c) => c.sayId === 'fc2' && c.phase === 'fallback'));
      await waitFor(() => !engine2.getStatus().speaking);
      expect(engine2.getStatus().lastError).toContain('首字超时');

      // 2b. audio/wav with > 44 bytes clears timer and continues past firstChunkTimeoutMs
      const dir2b = mkdtempSync(join(tmpdir(), 'companion-tts-fc-wav-ok-'));
      dirs.push(dir2b);
      const emitted2b: TtsAudioChunk[] = [];
      const engine2b = track(new TtsEngine({
        deployDir: dir2b,
        transport: { enqueueChunk: (c) => emitted2b.push(c), stop: () => {}, dispose: () => {} },
        firstChunkTimeoutMs: 120,
        fetchImpl: (async (_url, init) => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(Buffer.concat([wavHeaderOnly, Buffer.alloc(128, 7)])));
              const t = setTimeout(() => {
                controller.enqueue(new Uint8Array(Buffer.alloc(2048, 8)));
                controller.close();
              }, 220);
              init?.signal?.addEventListener('abort', () => {
                clearTimeout(t);
                try { controller.error(new Error('aborted')); } catch { /* ignore */ }
              }, { once: true });
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'audio/x-wav' } });
        }) as typeof fetch,
      }));
      await engine2b.saveConfig({ mode: 'openai_compat', openai: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm', voice: 'v', format: 'wav' } });
      engine2b.speak('有音频正文。');
      await waitFor(() => emitted2b.some((c) => c.final));
      expect(engine2b.getStatus().lastError).toBeNull();

      // 2c. Non-RIFF audio/wav disarms immediately on first 4 bytes
      const dir2c = mkdtempSync(join(tmpdir(), 'companion-tts-fc-wav-raw-'));
      dirs.push(dir2c);
      const emitted2c: TtsAudioChunk[] = [];
      const engine2c = track(new TtsEngine({
        deployDir: dir2c,
        transport: { enqueueChunk: (c) => emitted2c.push(c), stop: () => {}, dispose: () => {} },
        firstChunkTimeoutMs: 120,
        fetchImpl: (async (_url, init) => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(Buffer.from('ID3\x04test')));
              const t = setTimeout(() => {
                controller.enqueue(new Uint8Array(Buffer.alloc(2048, 9)));
                controller.close();
              }, 220);
              init?.signal?.addEventListener('abort', () => {
                clearTimeout(t);
                try { controller.error(new Error('aborted')); } catch { /* ignore */ }
              }, { once: true });
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-type': 'audio/wave' } });
        }) as typeof fetch,
      }));
      await engine2c.saveConfig({ mode: 'openai_compat', openai: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm', voice: 'v', format: 'wav' } });
      engine2c.speak('非RIFF载荷。');
      await waitFor(() => emitted2c.some((c) => c.final));
      expect(engine2c.getStatus().lastError).toBeNull();

      // 3. Head-aware lookahead protection: seq=1 waits deterministically until seq=0 ends (> firstChunkTimeoutMs)
      //    without false timeout, then succeeds once seq=0 finishes and seq=1 becomes head
      const dir3 = mkdtempSync(join(tmpdir(), 'companion-tts-fc-head-'));
      dirs.push(dir3);
      const emitted3: TtsAudioChunk[] = [];
      let releaseSeq1!: () => void;
      const seq1Gate = new Promise<void>((r) => { releaseSeq1 = r; });
      let callIdx = 0;
      const engine3 = track(new TtsEngine({
        deployDir: dir3,
        transport: { enqueueChunk: (c) => emitted3.push(c), stop: () => {}, dispose: () => {} },
        firstChunkTimeoutMs: 180,
        fetchImpl: (async (_url, init) => {
          const myIdx = callIdx++;
          if (myIdx === 0) {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                const t1 = setTimeout(() => controller.enqueue(new Uint8Array(Buffer.alloc(4096, 1))), 20);
                const t2 = setTimeout(() => {
                  controller.enqueue(new Uint8Array(Buffer.alloc(4096, 2)));
                  controller.close();
                  setTimeout(releaseSeq1, 20);
                }, 300);
                init?.signal?.addEventListener('abort', () => {
                  clearTimeout(t1);
                  clearTimeout(t2);
                  releaseSeq1();
                  try { controller.error(new Error('aborted')); } catch { /* ignore */ }
                }, { once: true });
              },
            });
            return new Response(stream, { status: 200, headers: { 'content-type': 'audio/pcm; rate=24000' } });
          }
          init?.signal?.addEventListener('abort', releaseSeq1, { once: true });
          await seq1Gate;
          if (init?.signal?.aborted) throw new Error('aborted');
          return new Response(new Uint8Array(Buffer.alloc(4096, 3)), { status: 200, headers: { 'content-type': 'audio/pcm; rate=24000' } });
        }) as typeof fetch,
      }));
      await engine3.saveConfig({ mode: 'openai_compat', openai: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm', voice: 'v', format: 'pcm' } });
      engine3.speak('第一句慢慢流。第二句排队等。');
      await waitFor(() => emitted3.some((c) => c.seq === 1 && c.final), 2_000);
      expect(engine3.getStatus().lastError).toBeNull();
      expect(emitted3.some((c) => c.seq === 0 && c.final)).toBe(true);

      // 4. Lookahead seq=1 stalling AFTER becoming head times out cleanly
      const dir4 = mkdtempSync(join(tmpdir(), 'companion-tts-fc-head-stall-'));
      dirs.push(dir4);
      const emitted4: TtsAudioChunk[] = [];
      const cues4: TtsCueEvent[] = [];
      let callIdx4 = 0;
      const engine4 = track(new TtsEngine({
        deployDir: dir4,
        transport: { enqueueChunk: (c) => emitted4.push(c), stop: () => {}, dispose: () => {} },
        firstChunkTimeoutMs: 120,
        fetchImpl: (async (_url, init) => {
          const myIdx = callIdx4++;
          if (myIdx === 0) {
            return new Response(new Uint8Array(Buffer.alloc(2048, 1)), { status: 200, headers: { 'content-type': 'audio/pcm; rate=24000' } });
          }
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }) as typeof fetch,
      }));
      engine4.onCueChange((ev) => cues4.push(ev));
      await engine4.saveConfig({ mode: 'openai_compat', syncBubbleWithSpeech: true, openai: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm', voice: 'v', format: 'pcm' } });
      engine4.speak('第一句很快。第二句卡死。', { cue: { sayId: 'fc4', beatTexts: ['第一句很快。', '第二句卡死。'] } });
      await waitFor(() => cues4.some((c) => c.sayId === 'fc4' && c.phase === 'fallback'));
      expect(emitted4.some((c) => c.seq === 0 && c.final)).toBe(true);
      expect(engine4.getStatus().lastError).toContain('首字超时');

      // 5. edge_tts hanging before first chunk times out and aborts via signal
      const dir5 = mkdtempSync(join(tmpdir(), 'companion-tts-fc-edge-'));
      dirs.push(dir5);
      let edgeAborted = false;
      const engine5 = track(new TtsEngine({
        deployDir: dir5,
        transport: { enqueueChunk: () => {}, stop: () => {}, dispose: () => {} },
        firstChunkTimeoutMs: 100,
        edgeSynthesizer: async (_text, opts) => await new Promise((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => {
            edgeAborted = true;
            reject(new Error('aborted'));
          }, { once: true });
        }),
      }));
      await engine5.saveConfig({ mode: 'edge_tts' });
      engine5.speak('等不到首字。');
      await waitFor(() => edgeAborted);
      await waitFor(() => !engine5.getStatus().speaking);
      expect(engine5.getStatus().lastError).toContain('首字超时');

      // 6. preview() also enforces firstChunkTimeoutMs and clears timer when audio arrives in time
      const prev = await engine5.preview('试听超时');
      expect(prev.ok).toBe(false);
      expect(prev.error).toContain('首字超时');

      const dir6 = mkdtempSync(join(tmpdir(), 'companion-tts-fc-edge-ok-'));
      dirs.push(dir6);
      const emitted6: TtsAudioChunk[] = [];
      const engine6 = track(new TtsEngine({
        deployDir: dir6,
        transport: { enqueueChunk: (c) => emitted6.push(c), stop: () => {}, dispose: () => {} },
        firstChunkTimeoutMs: 120,
        edgeSynthesizer: async (_text, opts) => {
          opts.onChunk?.(Buffer.alloc(1024, 1));
          await delay(200);
          if (opts.signal?.aborted) throw new Error('aborted');
          opts.onChunk?.(Buffer.alloc(1024, 2));
          return { bytes: Buffer.alloc(0), mime: 'audio/mpeg' };
        },
      }));
      await engine6.saveConfig({ mode: 'edge_tts' });
      engine6.speak('流式持续播报。');
      await waitFor(() => emitted6.some((c) => c.final));
      expect(engine6.getStatus().lastError).toBeNull();
      const prevOk = await engine6.preview('试听成功');
      expect(prevOk.ok).toBe(true);
    } finally {
      await Promise.allSettled(engines.map((e) => e.stop()));
    }
  });
});
