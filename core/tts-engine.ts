/**
 * Low-latency Streaming TTS Engine (Phase 2D).
 *
 * Features:
 * - Clean provider abstraction:
 *   1. `off`: disabled (falls back to desktop-pet's original syllable/babble sound).
 *   2. `muted`: completely silent (external TTS off AND suppresses desktop-pet's built-in talk babble).
 *   3. `openai_compat`: universal OpenAI-compatible `POST <baseUrl>/audio/speech` (supports OpenAI,
 *      relay APIs, and local self-hosted GPT-SoVITS / Fish-Speech / CosyVoice / Kokoro gateways).
 *   4. `edge_tts`: built-in zero-key Microsoft Edge neural TTS over WebSocket (`ws`) routed through
 *      `https.globalAgent` (honors system & manual HTTP/HTTPS/SOCKS5 proxies).
 * - Punctuation-driven streaming sentence splitting + bounded concurrent pre-synthesis (concurrency = 2)
 *   so the first clause starts playing within ~300–600ms while later sentences synthesize in parallel.
 * - Multi-bubble append queue (`speak(text, { append: true })`): sequential `pet_say` bubbles within
 *   the same turn queue seamlessly without cutting each other off.
 * - Instant interruption (`interrupt()`): aborts all in-flight HTTP/WS synthesis & stops audio playback immediately.
 * - Stage markup stripping (`【...】`, `<...>`, `*...*`, Markdown, URLs) while preserving `**bold**` speech.
 * - API keys stored via the shared single-owner `CompanionEnvStore` (`<deployDir>/.env.companion`, mode 0600).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import WebSocket from 'ws';
import { CompanionEnvStore, FileWriteQueue, readFileSafe } from 'companion-runtime';

export type TtsMode = 'off' | 'muted' | 'openai_compat' | 'edge_tts';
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
  /** Releases the hidden audio renderer process when disabled/off/muted while keeping IPC listeners ready for later re-enable. */
  release?(): void;
  onPlaybackState?(listener: (playing: boolean) => void): () => void;
  dispose(): void;
}

export interface TtsStatusView {
  config: TtsConfig;
  hasApiKey: boolean;
  speaking: boolean;
  lastError: string | null;
}

const TTS_SECRET_KEY = 'COMPANION_TTS_API_KEY';
const VALID_MODES = new Set<TtsMode>(['off', 'muted', 'openai_compat', 'edge_tts']);
const VALID_FORMATS = new Set<TtsAudioFormat>(['mp3', 'wav', 'opus']);
const EDGE_PITCH_RE = /^[+-]?\d+(?:Hz|%|st)$/i;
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

function validateHttpUrl(raw: unknown, opts: { allowEmpty?: boolean; strict?: boolean; fallback?: string } = {}): string {
  if (typeof raw !== 'string') return opts.fallback ?? '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    if (opts.allowEmpty) return '';
    return opts.fallback ?? '';
  }
  try {
    const u = new URL(trimmed);
    const proto = u.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') {
      if (opts.strict) throw new Error('TTS 接口地址必须以 http:// 或 https:// 开头');
      return opts.fallback ?? '';
    }
    if (u.username || u.password) {
      if (opts.strict) throw new Error('TTS 接口地址不能包含内嵌账号密码');
      return opts.fallback ?? '';
    }
    return trimmed;
  } catch (err) {
    if (opts.strict) {
      throw err instanceof Error && err.message.startsWith('TTS ')
        ? err
        : new Error(`无效的 TTS 接口地址：${trimmed}`);
    }
    return opts.fallback ?? '';
  }
}

function normalizeEdgePitch(raw: unknown, fallback: string, strict = false): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return '+0Hz';
  if (!EDGE_PITCH_RE.test(trimmed)) {
    if (strict) throw new Error('音调格式无效，请使用如 +0Hz、+5Hz、-10% 或 +2st');
    return fallback;
  }
  return trimmed;
}

/** Strips stage action tags, Markdown formatting, and URLs while preserving `**bold**` spoken words. */
export function cleanTtsText(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/【[^】]*】/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/＜[^＞]*＞/g, ' ')
    .replace(/\*[^*\n]{1,40}\*/g, ' ')
    .replace(/[#_~>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Splits cleaned speech into low-latency chunks for streaming concurrent synthesis.
 * Handles Chinese & English sentence boundaries and keeps the first chunk short to minimize TTFA.
 */
export function splitSentencesForStreaming(text: string): string[] {
  const clean = cleanTtsText(text);
  if (!clean) return [];
  const rawParts = clean
    .split(/(?<=[。！？!?；;\n])|(?<=[.!?])\s+(?=[A-Z0-9\u4e00-\u9fff])/u)
    .map((s) => s.trim())
    .filter(Boolean);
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
  return merged.slice(0, 120);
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

export interface EdgeTtsOptions {
  voice: string;
  speed: number;
  pitch: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  agent?: https.Agent;
}

/** Synthesizes a single sentence via Microsoft Edge neural TTS WebSocket (zero API key required, honors `https.globalAgent` proxy). */
export function synthesizeEdgeTts(
  text: string,
  opts: EdgeTtsOptions,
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
      agent: opts.agent ?? https.globalAgent,
      headers: {
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
        Cookie: `muid=${muid};`,
      },
    });

    const audioChunks: Buffer[] = [];
    let settled = false;
    const finish = (err: Error | null, data?: Buffer, hardTerminate = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      try {
        if (hardTerminate) ws.terminate();
        else ws.close();
      } catch { /* ignore */ }
      if (err) reject(err);
      else resolve({ bytes: data ?? Buffer.alloc(0), mime: 'audio/mpeg' });
    };
    const onAbort = () => finish(new Error('已中断语音合成'), undefined, true);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(new Error('Edge-TTS 合成超时'), undefined, true), opts.timeoutMs ?? 15_000);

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
      const safePitch = normalizeEdgePitch(opts.pitch, '+0Hz');
      const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${escapeXml(lang)}'>`
        + `<voice name='${escapeXml(opts.voice)}'>`
        + `<prosody pitch='${escapeXml(safePitch)}' rate='${escapeXml(speedToEdgeRate(opts.speed))}'>`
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
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);
      if (buf.byteLength < 2) return;
      const headerLen = buf.readUInt16BE(0);
      const header = buf.subarray(2, 2 + headerLen).toString('utf8');
      if (header.includes('Path:audio')) {
        audioChunks.push(buf.subarray(2 + headerLen));
      }
    });

    ws.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err)), undefined, true));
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
  const playbackListeners = new Set<(playing: boolean) => void>();
  const onMessage = (msg: Record<string, unknown>) => {
    if (msg && typeof msg === 'object' && msg.type === 'companion:tts-playback') {
      const playing = Boolean(msg.playing);
      for (const fn of playbackListeners) {
        try { fn(playing); } catch { /* ignore */ }
      }
    }
  };
  process.on('message', onMessage);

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
    release() {
      if (!process.send) return;
      try {
        process.send({ type: 'companion:tts-dispose' });
      } catch { /* channel closing */ }
    },
    onPlaybackState(listener) {
      playbackListeners.add(listener);
      return () => { playbackListeners.delete(listener); };
    },
    dispose() {
      process.off('message', onMessage);
      playbackListeners.clear();
      if (!process.send) return;
      try {
        process.send({ type: 'companion:tts-dispose' });
      } catch { /* channel closing */ }
    },
  };
}

export class TtsEngine {
  private readonly cfgFile: string;
  private readonly envStore: CompanionEnvStore;
  private readonly writer = new FileWriteQueue();
  private readonly transport: TtsPlaybackTransport;
  private readonly fetchImpl: typeof fetch;
  private readonly edgeSynthesizer: typeof synthesizeEdgeTts;
  private config: TtsConfig;

  private generationId = 0;
  private activeGen = 0;
  private activeAbort: AbortController | null = null;
  private pendingSentences: Array<{ seq: number; text: string }> = [];
  private nextEnqueueSeq = 0;
  private nextEmitSeq = 0;
  private readyChunks = new Map<number, { bytes: Buffer; mime: string }>();
  private activeWorkers = 0;
  private synthesizing = false;
  private playbackActive = false;
  private lastChunkEmittedAt = 0;
  private lastNotifiedSpeaking = false;
  private lastError: string | null = null;
  private worldEnabled = true;
  private activeTasks = new Set<Promise<void>>();
  private unsubPlayback: (() => void) | null = null;
  private readonly speakingListeners = new Set<(speaking: boolean) => void>();

  constructor(opts: {
    deployDir: string;
    transport: TtsPlaybackTransport;
    envStore?: CompanionEnvStore;
    fetchImpl?: typeof fetch;
    edgeSynthesizer?: typeof synthesizeEdgeTts;
  }) {
    const dir = join(opts.deployDir, 'tts');
    mkdirSync(dir, { recursive: true });
    this.cfgFile = join(dir, 'tts_config.json');
    this.envStore = opts.envStore ?? new CompanionEnvStore(opts.deployDir);
    this.transport = opts.transport;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.edgeSynthesizer = opts.edgeSynthesizer ?? synthesizeEdgeTts;
    this.config = this.loadConfig();
    this.unsubPlayback = opts.transport.onPlaybackState?.((playing) => {
      this.playbackActive = playing;
      this.notifySpeakingChange();
    }) ?? null;
  }

  private notifySpeakingChange(): void {
    const speaking = this.playbackActive;
    if (speaking === this.lastNotifiedSpeaking) return;
    this.lastNotifiedSpeaking = speaking;
    for (const fn of this.speakingListeners) {
      try { fn(speaking); } catch { /* ignore */ }
    }
  }

  /** Subscribes to real audio playback transitions (`true` when audio is playing, `false` when finished/interrupted). */
  onSpeakingChange(listener: (speaking: boolean) => void): () => void {
    this.speakingListeners.add(listener);
    return () => { this.speakingListeners.delete(listener); };
  }

  private loadConfig(): TtsConfig {
    const def = defaultTtsConfig();
    const res = readFileSafe(this.cfgFile);
    if (!res.exists) return def;
    if (res.readError || res.content === null) {
      console.warn(`[tts-engine] failed to read ${this.cfgFile}:`, res.readError);
      return def;
    }
    try {
      const parsed = JSON.parse(res.content) as Partial<TtsConfig>;
      return {
        mode: parsed.mode && VALID_MODES.has(parsed.mode) ? parsed.mode : def.mode,
        volume: clampFloat(parsed.volume, 0.1, 1.0, def.volume),
        speed: clampFloat(parsed.speed, 0.5, 2.0, def.speed),
        openai: {
          baseUrl: validateHttpUrl(parsed.openai?.baseUrl, { allowEmpty: true, fallback: def.openai.baseUrl }),
          model: typeof parsed.openai?.model === 'string' && parsed.openai.model.trim() ? parsed.openai.model.trim() : def.openai.model,
          voice: typeof parsed.openai?.voice === 'string' && parsed.openai.voice.trim() ? parsed.openai.voice.trim() : def.openai.voice,
          format: parsed.openai?.format && VALID_FORMATS.has(parsed.openai.format) ? parsed.openai.format : def.openai.format,
        },
        edge: {
          voice: typeof parsed.edge?.voice === 'string' && parsed.edge.voice.trim() ? parsed.edge.voice.trim() : def.edge.voice,
          pitch: normalizeEdgePitch(parsed.edge?.pitch, def.edge.pitch, false),
        },
      };
    } catch (err) {
      console.warn(`[tts-engine] invalid JSON in ${this.cfgFile}, using defaults:`, err);
      return def;
    }
  }

  /** Tracks whether the owning `world:tts` plugin is active; disabling immediately stops playback, releases hidden player & restores native pet audio. */
  setWorldEnabled(enabled: boolean): void {
    this.worldEnabled = enabled;
    if (!enabled) {
      this.interrupt();
      this.transport.release?.();
    }
  }

  isWorldEnabled(): boolean {
    return this.worldEnabled;
  }

  /** True when external TTS should handle desktop speech (World enabled & mode is `edge_tts` or `openai_compat`). */
  isExternalSpeechActive(): boolean {
    return this.worldEnabled && (this.config.mode === 'edge_tts' || this.config.mode === 'openai_compat');
  }

  /** True when TTS plugin explicitly mutes desktop speech (`muted` mode while World enabled). */
  isSpeechMuted(): boolean {
    return this.worldEnabled && this.config.mode === 'muted';
  }

  private getApiKey(): string {
    return this.envStore.get(TTS_SECRET_KEY);
  }

  private setApiKey(apiKey: string | null): void {
    this.envStore.set(TTS_SECRET_KEY, apiKey);
  }

  getConfig(): TtsConfig {
    return structuredClone(this.config);
  }

  getStatus(): TtsStatusView {
    return {
      config: this.getConfig(),
      hasApiKey: this.getApiKey().length > 0,
      speaking: this.synthesizing || this.playbackActive,
      lastError: this.lastError,
    };
  }

  updateConfig(patch: Partial<TtsConfig> & { apiKey?: string; clearApiKey?: boolean }): TtsStatusView {
    const targetMode = patch.mode && VALID_MODES.has(patch.mode) ? patch.mode : this.config.mode;
    // Only enforce strict validation on the actively selected engine so a hidden inactive engine draft never blocks saving
    const nextBaseUrl = patch.openai?.baseUrl !== undefined
      ? validateHttpUrl(patch.openai.baseUrl, { allowEmpty: true, strict: targetMode === 'openai_compat', fallback: this.config.openai.baseUrl })
      : this.config.openai.baseUrl;
    const nextPitch = patch.edge?.pitch !== undefined
      ? normalizeEdgePitch(patch.edge.pitch, this.config.edge.pitch, targetMode === 'edge_tts')
      : this.config.edge.pitch;

    const next: TtsConfig = {
      mode: targetMode,
      volume: clampFloat(patch.volume, 0.1, 1.0, this.config.volume),
      speed: clampFloat(patch.speed, 0.5, 2.0, this.config.speed),
      openai: {
        baseUrl: nextBaseUrl,
        model: typeof patch.openai?.model === 'string' ? patch.openai.model.trim() : this.config.openai.model,
        voice: typeof patch.openai?.voice === 'string' ? patch.openai.voice.trim() : this.config.openai.voice,
        format: patch.openai?.format && VALID_FORMATS.has(patch.openai.format) ? patch.openai.format : this.config.openai.format,
      },
      edge: {
        voice: typeof patch.edge?.voice === 'string' && patch.edge.voice.trim() ? patch.edge.voice.trim() : this.config.edge.voice,
        pitch: nextPitch,
      },
    };
    if (patch.clearApiKey) this.setApiKey(null);
    else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) this.setApiKey(patch.apiKey);

    this.config = next;
    this.lastError = null;
    if (next.mode === 'off' || next.mode === 'muted') {
      this.interrupt();
      this.transport.release?.();
    }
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
      const base = validateHttpUrl(cfg.openai.baseUrl, { allowEmpty: true, strict: true });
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
    throw new Error('TTS 语音合成当前已关闭或静音');
  }

  private flushReadyChunks(gen: number, volume: number): void {
    while (this.readyChunks.has(this.nextEmitSeq)) {
      if (gen !== this.generationId) return;
      const item = this.readyChunks.get(this.nextEmitSeq)!;
      this.readyChunks.delete(this.nextEmitSeq);
      this.transport.enqueueChunk({
        generationId: gen,
        seq: this.nextEmitSeq,
        mime: item.mime,
        audioBase64: item.bytes.toString('base64'),
        volume,
      });
      this.lastChunkEmittedAt = Date.now();
      this.nextEmitSeq += 1;
    }
  }

  private pumpSynthesis(gen: number, abort: AbortController, cfg: TtsConfig, apiKey: string): void {
    const maxConcurrency = 2;
    const toSpawn = Math.min(maxConcurrency - this.activeWorkers, this.pendingSentences.length);
    for (let i = 0; i < toSpawn; i++) {
      this.activeWorkers += 1;
      const workerTask = (async () => {
        try {
          while (!abort.signal.aborted && gen === this.generationId) {
            const next = this.pendingSentences.shift();
            if (!next) break;
            const audio = await this.synthesizeSentence(next.text, cfg, apiKey, abort.signal);
            if (abort.signal.aborted || gen !== this.generationId) break;
            this.readyChunks.set(next.seq, audio);
            this.flushReadyChunks(gen, cfg.volume);
          }
        } catch (err) {
          if (!abort.signal.aborted && gen === this.generationId) {
            this.lastError = err instanceof Error ? err.message : String(err);
            console.warn('[tts-engine] synthesis failed:', this.lastError);
            // Abort sibling worker immediately so no orphaned request keeps running after a failure
            this.pendingSentences = [];
            this.readyChunks.clear();
            try { abort.abort(); } catch { /* ignore */ }
          }
        } finally {
          if (gen === this.generationId) {
            this.activeWorkers = Math.max(0, this.activeWorkers - 1);
            if (this.activeWorkers === 0 && this.pendingSentences.length === 0) {
              this.synthesizing = false;
            }
          }
        }
      })();
      this.activeTasks.add(workerTask);
      void workerTask.finally(() => this.activeTasks.delete(workerTask));
    }
  }

  /**
   * Speaks `rawText` through the streaming sentence-split concurrent synthesis pipeline.
   * Pass `{ append: true }` for consecutive `pet_say` bubbles within the same turn so they queue
   * smoothly instead of interrupting each other.
   */
  speak(rawText: string, opts: { append?: boolean } = {}): void {
    if (!this.worldEnabled || this.config.mode === 'off' || this.config.mode === 'muted') return;
    const sentences = splitSentencesForStreaming(rawText);
    if (sentences.length === 0) return;

    const withinPlaybackGrace = this.lastChunkEmittedAt > 0 && Date.now() - this.lastChunkEmittedAt < 1_500;
    const canAppend = Boolean(
      opts.append
      && this.activeAbort
      && !this.activeAbort.signal.aborted
      && this.activeGen === this.generationId
      && (this.synthesizing || this.playbackActive || this.pendingSentences.length > 0 || withinPlaybackGrace),
    );

    if (!canAppend) {
      this.interrupt();
      this.activeGen = this.generationId;
      this.activeAbort = new AbortController();
      this.nextEnqueueSeq = 0;
      this.nextEmitSeq = 0;
      this.lastError = null;
    }

    const gen = this.generationId;
    const abort = this.activeAbort!;
    for (const s of sentences) {
      this.pendingSentences.push({ seq: this.nextEnqueueSeq++, text: s });
    }
    this.synthesizing = true;
    this.pumpSynthesis(gen, abort, this.getConfig(), this.getApiKey());
  }

  /** Synthesizes a preview clip (supporting unsaved UI drafts) for the Console "试听音色" button. */
  async preview(
    sampleText = '你好呀，我是你的桌面伴侣，现在已经可以用自然人声陪你聊天啦。',
    draft?: Partial<TtsConfig> & { apiKey?: string; clearApiKey?: boolean },
  ): Promise<{ ok: boolean; mime?: string; audioBase64?: string; latencyMs: number; error?: string }> {
    const started = Date.now();
    try {
      const targetMode = draft?.mode && VALID_MODES.has(draft.mode) ? draft.mode : this.config.mode;
      const cfg: TtsConfig = draft
        ? {
          mode: targetMode,
          volume: clampFloat(draft.volume, 0.1, 1.0, this.config.volume),
          speed: clampFloat(draft.speed, 0.5, 2.0, this.config.speed),
          openai: {
            baseUrl: draft.openai?.baseUrl !== undefined
              ? validateHttpUrl(draft.openai.baseUrl, { allowEmpty: true, strict: targetMode === 'openai_compat', fallback: this.config.openai.baseUrl })
              : this.config.openai.baseUrl,
            model: typeof draft.openai?.model === 'string' ? draft.openai.model.trim() : this.config.openai.model,
            voice: typeof draft.openai?.voice === 'string' ? draft.openai.voice.trim() : this.config.openai.voice,
            format: draft.openai?.format && VALID_FORMATS.has(draft.openai.format) ? draft.openai.format : this.config.openai.format,
          },
          edge: {
            voice: typeof draft.edge?.voice === 'string' && draft.edge.voice.trim() ? draft.edge.voice.trim() : this.config.edge.voice,
            pitch: draft.edge?.pitch !== undefined
              ? normalizeEdgePitch(draft.edge.pitch, this.config.edge.pitch, targetMode === 'edge_tts')
              : this.config.edge.pitch,
          },
        }
        : this.getConfig();
      if (cfg.mode === 'off' || cfg.mode === 'muted') {
        return { ok: false, latencyMs: 0, error: '请先选择一种语音引擎（OpenAI 兼容接口或免费 Edge-TTS）再试听' };
      }
      const apiKey = draft?.clearApiKey
        ? ''
        : (typeof draft?.apiKey === 'string' && draft.apiKey.trim() ? draft.apiKey.trim() : this.getApiKey());
      const clean = cleanTtsText(sampleText) || '你好呀，语音试听正常。';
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
    this.pendingSentences = [];
    this.readyChunks.clear();
    this.nextEnqueueSeq = 0;
    this.nextEmitSeq = 0;
    this.activeWorkers = 0;
    this.lastChunkEmittedAt = 0;
    this.synthesizing = false;
    this.playbackActive = false;
    this.notifySpeakingChange();
    this.transport.stop(this.generationId);
  }

  async stop(): Promise<void> {
    this.unsubPlayback?.();
    this.unsubPlayback = null;
    this.speakingListeners.clear();
    this.interrupt();
    this.transport.dispose();
    await Promise.allSettled([...this.activeTasks, this.writer.flush(), this.envStore.flush()]);
  }

  async flush(): Promise<void> {
    await Promise.all([this.writer.flush(), this.envStore.flush()]);
  }

  async flushStrict(): Promise<void> {
    await Promise.all([this.writer.flushStrict(), this.envStore.flushStrict()]);
  }
}
