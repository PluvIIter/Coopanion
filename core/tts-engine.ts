/**
 * Low-latency Streaming TTS Engine (Phase 2D).
 *
 * Features:
 * - Clean provider abstraction:
 *   1. `off`: disabled (falls back to desktop-pet's original syllable beeps or silent).
 *   2. `openai_compat`: universal OpenAI-compatible `POST <baseUrl>/audio/speech` (supports OpenAI,
 *      relay APIs, and local self-hosted GPT-SoVITS / Fish-Speech / CosyVoice / Kokoro gateways).
 *   3. `edge_tts`: built-in zero-key Microsoft Edge neural TTS over WebSocket (`ws`).
 * - Punctuation-driven streaming sentence splitting + bounded concurrent pre-synthesis (concurrency = 2)
 *   so the first clause starts playing within ~300–600ms while later sentences synthesize in parallel.
 * - Instant interruption (`interrupt()`): aborts all in-flight HTTP/WS synthesis & stops audio playback immediately.
 * - Stage markup stripping (`【...】`, `<...>`, `*...*`, Markdown, URLs) so only natural speech is read aloud.
 * - API keys stored exclusively in `<deployDir>/.env.companion` (mode 0600 on POSIX).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { FileWriteQueue } from 'companion-runtime';

export type TtsMode = 'off' | 'openai_compat' | 'edge_tts';
export type TtsAudioFormat = 'mp3' | 'wav' | 'opus';

export interface TtsConfig {
  mode: TtsMode;
  volume: number;
  speed: number;
  openai: {
    baseUrl: string;
    model: string;
    voice: string;
    format: TtsAudioFormat;
  };
  edge: {
    voice: string;
    pitch: string;
  };
}

export interface TtsPlaybackTransport {
  enqueueChunk(chunk: { generationId: number; seq: number; mime: string; audioBase64: string; volume: number }): void;
  stop(generationId: number): void;
  dispose(): void;
}

export interface TtsStatusView {
  config: TtsConfig;
  hasApiKey: boolean;
  speaking: boolean;
  lastError: string | null;
}

const TTS_SECRET_KEY = 'COMPANION_TTS_API_KEY';
const VALID_MODES = new Set<TtsMode>(['off', 'openai_compat', 'edge_tts']);
const VALID_FORMATS = new Set<TtsAudioFormat>(['mp3', 'wav', 'opus']);
const FORMAT_MIMES: Record<TtsAudioFormat, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  opus: 'audio/ogg',
};

const EDGE_TRUSTED_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_WS_BASE = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
const EDGE_SEC_MS_GEC_VERSION = '1-130.0.2849.68';
const WIN_EPOCH_SEC = 11644473600;

export function defaultTtsConfig(): TtsConfig {
  return {
    mode: 'off',
    volume: 0.85,
    speed: 1.0,
    openai: {
      baseUrl: 'https://api.openai.com/v1',
      model: 'tts-1',
      voice: 'nova',
      format: 'mp3',
    },
    edge: {
      voice: 'zh-CN-XiaoxiaoNeural',
      pitch: '+0Hz',
    },
  };
}

function clampFloat(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n * 100) / 100));
}

function sanitizeBaseUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    const proto = u.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return fallback;
    if (u.username || u.password) return fallback;
    return trimmed;
  } catch {
    return fallback;
  }
}

function parseDotEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
  }
  return out;
}

function serializeDotEnv(map: Record<string, string>): string {
  return Object.entries(map)
    .filter(([, v]) => v.length > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n') + '\n';
}

/** Strips stage action tags, Markdown formatting, and URLs so TTS reads only natural spoken text. */
export function cleanTtsText(raw: string): string {
  return raw
    .replace(/【[^】]*】/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/＜[^＞]*＞/g, ' ')
    .replace(/\*[^*\n]{1,40}\*/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[#_~>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Splits cleaned speech into low-latency chunks for streaming concurrent synthesis.
 * Keeps the first chunk short (breaking on a comma if > 24 chars) to minimize time-to-first-audio.
 */
export function splitSentencesForStreaming(text: string): string[] {
  const clean = cleanTtsText(text);
  if (!clean) return [];
  const rawParts = clean.split(/(?<=[。！？!?；;\n])/u).map((s) => s.trim()).filter(Boolean);
  const out: string[] = [];

  for (const part of rawParts) {
    if (part.length <= 42 && (out.length > 0 || part.length <= 26)) {
      out.push(part);
      continue;
    }
    // Sub-split long sentences on commas/pauses so first audio arrives fast
    const sub = part.split(/(?<=[，,、：:])/u).map((s) => s.trim()).filter(Boolean);
    let buf = '';
    const limit = out.length === 0 ? 24 : 44;
    for (const seg of sub) {
      if (buf && buf.length + seg.length > limit) {
        out.push(buf);
        buf = seg;
      } else {
        buf += seg;
      }
    }
    if (buf) out.push(buf);
  }
  // Merge tiny trailing fragments (< 4 chars) into the previous sentence to avoid choppy micro-clips
  const merged: string[] = [];
  for (const s of out) {
    if (merged.length > 0 && s.length < 4 && merged[merged.length - 1]!.length < 48) {
      merged[merged.length - 1] += s;
    } else {
      merged.push(s);
    }
  }
  return merged.slice(0, 24);
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function generateEdgeSecMsGec(nowMs = Date.now()): string {
  let ticks = Math.floor(nowMs / 1000) + WIN_EPOCH_SEC;
  ticks -= ticks % 300;
  const ticks100ns = BigInt(ticks) * 10_000_000n;
  const input = `${ticks100ns.toString()}${EDGE_TRUSTED_TOKEN}`;
  return createHash('sha256').update(input, 'ascii').digest('hex').toUpperCase();
}

function speedToEdgeRate(speed: number): string {
  const pct = Math.round((speed - 1) * 100);
  return `${pct >= 0 ? '+' : ''}${pct}%`;
}

/** Synthesizes a single sentence via Microsoft Edge neural TTS WebSocket (zero API key required). */
export function synthesizeEdgeTts(
  text: string,
  opts: { voice: string; speed: number; pitch: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<{ bytes: Buffer; mime: string }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('已取消语音合成'));
      return;
    }
    const connId = randomUUID().replace(/-/g, '');
    const muid = randomBytes(16).toString('hex').toUpperCase();
    const secGec = generateEdgeSecMsGec();
    const wsUrl = `${EDGE_WS_BASE}?TrustedClientToken=${EDGE_TRUSTED_TOKEN}&Sec-MS-GEC=${secGec}&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}&ConnectionId=${connId}`;

    const ws = new WebSocket(wsUrl, {
      headers: {
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
        Cookie: `muid=${muid};`,
      },
    });

    const audioChunks: Buffer[] = [];
    let settled = false;
    const finish = (err: Error | null, data?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      try { ws.close(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve({ bytes: data ?? Buffer.alloc(0), mime: 'audio/mpeg' });
    };
    const onAbort = () => finish(new Error('已中断语音合成'));
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(new Error('Edge-TTS 合成超时')), opts.timeoutMs ?? 15_000);

    ws.on('open', () => {
      const ts = new Date().toUTCString();
      const cfgMsg = `X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n`
        + JSON.stringify({
          context: {
            synthesis: {
              audio: {
                metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
                outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
              },
            },
          },
        });
      const reqId = randomUUID().replace(/-/g, '');
      const lang = opts.voice.split('-').slice(0, 2).join('-') || 'zh-CN';
      const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${escapeXml(lang)}'>`
        + `<voice name='${escapeXml(opts.voice)}'>`
        + `<prosody pitch='${escapeXml(opts.pitch || '+0Hz')}' rate='${escapeXml(speedToEdgeRate(opts.speed))}'>`
        + `${escapeXml(text)}`
        + `</prosody></voice></speak>`;
      const ssmlMsg = `X-RequestId:${reqId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}Z\r\nPath:ssml\r\n\r\n${ssml}`;
      ws.send(cfgMsg);
      ws.send(ssmlMsg);
    });

    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        const str = data.toString('utf8');
        if (str.includes('Path:turn.end')) {
          const buf = Buffer.concat(audioChunks);
          if (buf.byteLength === 0) finish(new Error('Edge-TTS 未返回音频数据'));
          else finish(null, buf);
        }
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (buf.byteLength < 2) return;
      const headerLen = buf.readUInt16BE(0);
      const header = buf.subarray(2, 2 + headerLen).toString('utf8');
      if (header.includes('Path:audio')) {
        audioChunks.push(buf.subarray(2 + headerLen));
      }
    });

    ws.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
    ws.on('close', () => {
      if (!settled) {
        const buf = Buffer.concat(audioChunks);
        if (buf.byteLength > 0) finish(null, buf);
        else finish(new Error('Edge-TTS 连接提前关闭'));
      }
    });
  });
}

/** Electron parent-process IPC playback transport for low-latency gapless audio playback. */
export function createElectronTtsTransport(): TtsPlaybackTransport {
  return {
    enqueueChunk(chunk) {
      if (!process.send) return;
      try {
        process.send({ type: 'companion:tts-chunk', ...chunk });
      } catch { /* channel closing */ }
    },
    stop(generationId) {
      if (!process.send) return;
      try {
        process.send({ type: 'companion:tts-stop', generationId });
      } catch { /* channel closing */ }
    },
    dispose() {
      if (!process.send) return;
      try {
        process.send({ type: 'companion:tts-dispose' });
      } catch { /* channel closing */ }
    },
  };
}

export class TtsEngine {
  private readonly cfgFile: string;
  private readonly envFile: string;
  private readonly writer = new FileWriteQueue();
  private readonly fetchImpl: typeof fetch;
  private readonly edgeSynthesizer: typeof synthesizeEdgeTts;
  private config: TtsConfig;
  private generationId = 0;
  private activeAbort: AbortController | null = null;
  private speaking = false;
  private lastError: string | null = null;
  private activeTasks = new Set<Promise<void>>();

  constructor(opts: {
    deployDir: string;
    transport: TtsPlaybackTransport;
    fetchImpl?: typeof fetch;
    edgeSynthesizer?: typeof synthesizeEdgeTts;
  }) {
    const dir = join(opts.deployDir, 'tts');
    mkdirSync(dir, { recursive: true });
    this.cfgFile = join(dir, 'tts_config.json');
    this.envFile = join(opts.deployDir, '.env.companion');
    this.transport = opts.transport;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.edgeSynthesizer = opts.edgeSynthesizer ?? synthesizeEdgeTts;
    this.config = this.loadConfig();
  }

  private readonly transport: TtsPlaybackTransport;

  private loadConfig(): TtsConfig {
    const def = defaultTtsConfig();
    if (!existsSync(this.cfgFile)) return def;
    try {
      const parsed = JSON.parse(readFileSync(this.cfgFile, 'utf8')) as Partial<TtsConfig>;
      return {
        mode: parsed.mode && VALID_MODES.has(parsed.mode) ? parsed.mode : def.mode,
        volume: clampFloat(parsed.volume, 0.1, 1.0, def.volume),
        speed: clampFloat(parsed.speed, 0.5, 2.0, def.speed),
        openai: {
          ...def.openai,
          ...(parsed.openai ?? {}),
          format: parsed.openai?.format && VALID_FORMATS.has(parsed.openai.format) ? parsed.openai.format : def.openai.format,
        },
        edge: { ...def.edge, ...(parsed.edge ?? {}) },
      };
    } catch {
      return def;
    }
  }

  private readEnvMap(): Record<string, string> {
    if (!existsSync(this.envFile)) return {};
    try { return parseDotEnv(readFileSync(this.envFile, 'utf8')); } catch { return {}; }
  }

  private getApiKey(): string {
    const fromFile = this.readEnvMap()[TTS_SECRET_KEY];
    if (fromFile) return fromFile;
    return (process.env[TTS_SECRET_KEY] ?? '').trim();
  }

  private setApiKey(apiKey: string | null): void {
    const next = { ...this.readEnvMap() };
    if (apiKey === null || apiKey === '') {
      delete next[TTS_SECRET_KEY];
    } else {
      if (/[\r\n]/.test(apiKey)) throw new Error('TTS API Key 不能包含换行符');
      next[TTS_SECRET_KEY] = apiKey.trim();
    }
    void this.writer.writeAtomic(this.envFile, serializeDotEnv(next), { secret: true }).catch(() => {});
  }

  getConfig(): TtsConfig {
    return structuredClone(this.config);
  }

  getStatus(): TtsStatusView {
    return {
      config: this.getConfig(),
      hasApiKey: this.getApiKey().length > 0,
      speaking: this.speaking,
      lastError: this.lastError,
    };
  }

  updateConfig(patch: Partial<TtsConfig> & { apiKey?: string; clearApiKey?: boolean }): TtsStatusView {
    const next: TtsConfig = {
      mode: patch.mode && VALID_MODES.has(patch.mode) ? patch.mode : this.config.mode,
      volume: clampFloat(patch.volume, 0.1, 1.0, this.config.volume),
      speed: clampFloat(patch.speed, 0.5, 2.0, this.config.speed),
      openai: {
        baseUrl: patch.openai?.baseUrl !== undefined ? sanitizeBaseUrl(patch.openai.baseUrl, this.config.openai.baseUrl) : this.config.openai.baseUrl,
        model: typeof patch.openai?.model === 'string' ? patch.openai.model.trim() : this.config.openai.model,
        voice: typeof patch.openai?.voice === 'string' ? patch.openai.voice.trim() : this.config.openai.voice,
        format: patch.openai?.format && VALID_FORMATS.has(patch.openai.format) ? patch.openai.format : this.config.openai.format,
      },
      edge: {
        voice: typeof patch.edge?.voice === 'string' && patch.edge.voice.trim() ? patch.edge.voice.trim() : this.config.edge.voice,
        pitch: typeof patch.edge?.pitch === 'string' && patch.edge.pitch.trim() ? patch.edge.pitch.trim() : this.config.edge.pitch,
      },
    };
    if (patch.clearApiKey) this.setApiKey(null);
    else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) this.setApiKey(patch.apiKey);

    this.config = next;
    this.lastError = null;
    if (next.mode === 'off') this.interrupt();
    void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(next, null, 2)}\n`).catch(() => {});
    return this.getStatus();
  }

  private async synthesizeSentence(
    text: string,
    cfg: TtsConfig,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<{ bytes: Buffer; mime: string }> {
    if (cfg.mode === 'edge_tts') {
      return this.edgeSynthesizer(text, {
        voice: cfg.edge.voice,
        speed: cfg.speed,
        pitch: cfg.edge.pitch,
        signal,
        timeoutMs: 15_000,
      });
    }
    if (cfg.mode === 'openai_compat') {
      const base = cfg.openai.baseUrl.replace(/\/+$/, '');
      if (!base) throw new Error('请先填写 OpenAI 兼容 TTS 接口地址');
      const endpoint = base.endsWith('/audio/speech') ? base : `${base}/audio/speech`;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const timeoutSig = AbortSignal.timeout(18_000);
      const sig = AbortSignal.any([signal, timeoutSig]);
      const res = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: cfg.openai.model || 'tts-1',
          voice: cfg.openai.voice || 'nova',
          input: text,
          response_format: cfg.openai.format,
          speed: cfg.speed,
        }),
        signal: sig,
      });
      if (!res.ok) {
        const errText = (await res.text().catch(() => '')).slice(0, 220);
        throw new Error(`TTS 接口返回 HTTP ${res.status}${errText ? `：${errText}` : ''}`);
      }
      const arr = await res.arrayBuffer();
      const bytes = Buffer.from(arr);
      if (bytes.byteLength === 0) throw new Error('TTS 接口返回空音频');
      const mime = res.headers.get('content-type')?.split(';')[0]?.trim() || FORMAT_MIMES[cfg.openai.format];
      return { bytes, mime };
    }
    throw new Error('TTS 语音合成当前已关闭');
  }

  /**
   * Speaks `rawText` through the streaming sentence-split concurrent synthesis pipeline.
   * Immediately queues synthesized chunks in strict order to the playback transport.
   */
  speak(rawText: string): void {
    if (this.config.mode === 'off') return;
    const sentences = splitSentencesForStreaming(rawText);
    if (sentences.length === 0) return;

    this.interrupt();
    const gen = this.generationId;
    const abort = new AbortController();
    this.activeAbort = abort;
    this.speaking = true;
    this.lastError = null;
    const cfg = this.getConfig();
    const apiKey = this.getApiKey();

    const task = (async () => {
      try {
        const concurrency = 2;
        const results = new Map<number, { bytes: Buffer; mime: string }>();
        let nextToEmit = 0;
        let cursor = 0;

        const flushReady = () => {
          while (results.has(nextToEmit)) {
            const item = results.get(nextToEmit)!;
            results.delete(nextToEmit);
            if (gen !== this.generationId || abort.signal.aborted) return;
            this.transport.enqueueChunk({
              generationId: gen,
              seq: nextToEmit,
              mime: item.mime,
              audioBase64: item.bytes.toString('base64'),
              volume: cfg.volume,
            });
            nextToEmit += 1;
          }
        };

        const worker = async () => {
          while (!abort.signal.aborted && gen === this.generationId) {
            const idx = cursor++;
            if (idx >= sentences.length) break;
            const sentence = sentences[idx]!;
            const audio = await this.synthesizeSentence(sentence, cfg, apiKey, abort.signal);
            if (abort.signal.aborted || gen !== this.generationId) break;
            results.set(idx, audio);
            flushReady();
          }
        };

        await Promise.all(Array.from({ length: Math.min(concurrency, sentences.length) }, () => worker()));
      } catch (err) {
        if (!abort.signal.aborted && gen === this.generationId) {
          this.lastError = err instanceof Error ? err.message : String(err);
          console.warn('[tts-engine] synthesis failed:', this.lastError);
        }
      } finally {
        if (gen === this.generationId) {
          this.speaking = false;
          if (this.activeAbort === abort) this.activeAbort = null;
        }
      }
    })();

    this.activeTasks.add(task);
    void task.finally(() => this.activeTasks.delete(task));
  }

  /** Synthesizes a preview clip (supporting unsaved UI drafts) for the Console "试听音色" button. */
  async preview(
    sampleText = '你好呀，我是你的桌面伴侣，现在已经可以用自然人声陪你聊天啦。',
    draft?: Partial<TtsConfig> & { apiKey?: string },
  ): Promise<{ ok: boolean; mime?: string; audioBase64?: string; latencyMs: number; error?: string }> {
    const started = Date.now();
    const cfg: TtsConfig = draft
      ? {
        mode: draft.mode && VALID_MODES.has(draft.mode) ? draft.mode : this.config.mode,
        volume: clampFloat(draft.volume, 0.1, 1.0, this.config.volume),
        speed: clampFloat(draft.speed, 0.5, 2.0, this.config.speed),
        openai: { ...this.config.openai, ...(draft.openai ?? {}) },
        edge: { ...this.config.edge, ...(draft.edge ?? {}) },
      }
      : this.getConfig();
    if (cfg.mode === 'off') {
      return { ok: false, latencyMs: 0, error: '请先选择一种语音引擎（OpenAI 兼容接口或免费 Edge-TTS）再试听' };
    }
    const apiKey = typeof draft?.apiKey === 'string' && draft.apiKey.trim() ? draft.apiKey.trim() : this.getApiKey();
    const clean = cleanTtsText(sampleText) || '你好呀，语音试听正常。';
    try {
      const abort = new AbortController();
      const { bytes, mime } = await this.synthesizeSentence(clean, cfg, apiKey, abort.signal);
      return {
        ok: true,
        mime,
        audioBase64: bytes.toString('base64'),
        latencyMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Immediately aborts in-flight synthesis and stops desktop playback (0ms user interruption). */
  interrupt(): void {
    this.generationId += 1;
    if (this.activeAbort) {
      try { this.activeAbort.abort(); } catch { /* ignore */ }
      this.activeAbort = null;
    }
    this.speaking = false;
    this.transport.stop(this.generationId);
  }

  async stop(): Promise<void> {
    this.interrupt();
    this.transport.dispose();
    await Promise.all([...this.activeTasks, this.writer.flush()]);
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }
}
