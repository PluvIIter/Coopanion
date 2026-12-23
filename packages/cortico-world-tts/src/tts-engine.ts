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
import {
  CompanionEnvStore,
  FileWriteQueue,
  readFileSafe,
  type HostAudioChunk,
  type HostAudioPlayer,
  type HostNetworkProxy,
} from 'companion-runtime';

export type TtsMode = 'off' | 'muted' | 'openai_compat' | 'edge_tts';
export type TtsAudioFormat = 'mp3' | 'wav' | 'opus' | 'pcm';

export interface TtsConfig {
  mode: TtsMode;
  volume: number;
  speed: number;
  /** Optional spoken TTS language override (`''` = follow display language; e.g. `'ja'`, `'en'`, `'ko'`, or a custom language name). */
  speechLanguage: string;
  /** Optional tone/persona guidance for spoken TTS lines (e.g. first-person pronoun, casual/anime speech style). */
  speechStyle: string;
  /** Fallback for models prone to early EOS: split ellipsis and keep subsequent clauses short. */
  shortClauseSplit: boolean;
  /** Keep always-on microphone VAD from self-interrupting during synthesis, inter-sentence gaps, and tail echo. */
  protectInterruptDuringSpeech: boolean;
  /** Drive desktop-pet bubble beat pacing from live TTS audio playback cues instead of character-count timers. */
  syncBubbleWithSpeech: boolean;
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

export interface CrossLanguageSpeechConfig {
  language: string;
  languageName: string;
  style: string;
}

export const SPEECH_LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  ja: 'Japanese',
  en: 'English',
  ko: 'Korean',
  zh: 'Chinese',
  'zh-Hant': 'Traditional Chinese',
  fr: 'French',
  de: 'German',
  es: 'Spanish',
  pt: 'Portuguese',
  it: 'Italian',
  ru: 'Russian',
};

const PREVIEW_SAMPLES_BY_LANG: Readonly<Record<string, string>> = {
  ja: 'こんにちは！今日も一緒に頑張ろうね！',
  en: 'Hello! Let us have a great day together!',
  ko: '안녕하세요! 오늘도 함께 힘내요!',
  zh: '你好呀，今天也一起加油吧！',
  'zh-Hant': '你好呀，今天也一起加油吧！',
  fr: 'Bonjour ! Passons une belle journée ensemble !',
  de: 'Hallo! Lass uns heute gemeinsam einen tollen Tag haben!',
  es: '¡Hola! ¡Vamos a tener un gran día juntos!',
  pt: 'Olá! Vamos ter um ótimo dia juntos!',
  it: 'Ciao! Passiamo una splendida giornata insieme!',
  ru: 'Привет! Давай отлично проведём этот день вместе!',
};

function normalizeSpeechLanguage(raw: unknown, fallback = ''): string {
  if (typeof raw !== 'string') return fallback;
  return raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 32);
}

function normalizeSpeechStyle(raw: unknown, fallback = ''): string {
  if (typeof raw !== 'string') return fallback;
  return raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
}

export type TtsAudioChunk = HostAudioChunk;
export type TtsPlaybackTransport = HostAudioPlayer;

export interface TtsSpeakCue {
  /** Desktop-pet `pet_say` utterance id (e.g. `s1`). */
  sayId: string;
  /** Display beat texts sent to the pet page, in original beat-index order. */
  beatTexts: readonly string[];
}

export interface TtsCueEvent {
  generationId: number;
  sayId: string;
  beatIndex: number;
  phase: 'playing' | 'done' | 'fallback';
}

export interface TtsStatusView {
  config: TtsConfig;
  worldEnabled: boolean;
  hasApiKey: boolean;
  speaking: boolean;
  lastError: string | null;
}

const TTS_SECRET_KEY = 'COMPANION_TTS_API_KEY';
const VALID_MODES = new Set<TtsMode>(['off', 'muted', 'openai_compat', 'edge_tts']);
const VALID_FORMATS = new Set<TtsAudioFormat>(['mp3', 'wav', 'opus', 'pcm']);
const EDGE_PITCH_RE = /^[+-]?\d+(?:Hz|%|st)$/i;
const FORMAT_MIMES: Record<TtsAudioFormat, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  opus: 'audio/ogg',
  pcm: 'audio/pcm',
};
const DEFAULT_PCM_SAMPLE_RATE = 24_000;
const FIRST_STREAM_CHUNK_BYTES = 2048;
const FIRST_PCM_CHUNK_BYTES = 3840; // ~80 ms @ 24 kHz mono 16-bit LE
const NEXT_STREAM_CHUNK_BYTES = 8192;
const STREAM_FLUSH_INTERVAL_MS = 45;
export const MAX_TTS_RESPONSE_BYTES = 24 * 1024 * 1024;
/** IPC grace window while queued chunks wait for the renderer to report playback start. */
export const TTS_PLAYBACK_START_GRACE_MS = 1_500;
/** Post-playback acoustic echo tail guard window when `protectInterruptDuringSpeech` is enabled. */
export const TTS_ECHO_TAIL_PROTECT_MS = 400;
/** Head-of-line timeout waiting for the first audio payload bytes before abandoning TTS. */
export const TTS_FIRST_CHUNK_TIMEOUT_MS = 5_000;
const WAV_HEADER_BYTES = 44;
const MAX_BUFFERED_SENTENCES = 3;

function createFirstAudioTracker(mime: string, onFirstAudio?: () => void): (chunk: Buffer) => void {
  let fired = false;
  if (!onFirstAudio) return () => {};
  const isWav = mime === 'audio/wav' || mime === 'audio/x-wav' || mime === 'audio/wave';
  let totalBytes = 0;
  let riffHeader: Buffer = Buffer.alloc(0);
  let riffChecked = !isWav;
  let hasRiffPrefix = false;
  return (chunk: Buffer) => {
    if (fired || chunk.byteLength === 0) return;
    totalBytes += chunk.byteLength;
    if (!riffChecked) {
      const need = 4 - riffHeader.byteLength;
      const piece = Buffer.from(chunk.subarray(0, Math.min(need, chunk.byteLength)));
      riffHeader = riffHeader.byteLength === 0 ? piece : Buffer.concat([riffHeader, piece]);
      if (riffHeader.byteLength < 4) return;
      riffChecked = true;
      hasRiffPrefix = riffHeader.toString('ascii', 0, 4) === 'RIFF';
    }
    if (!hasRiffPrefix || totalBytes > WAV_HEADER_BYTES) {
      fired = true;
      onFirstAudio();
    }
  };
}

const EDGE_TRUSTED_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_WS_BASE = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
const EDGE_PROXY_ORIGIN = 'https://speech.platform.bing.com';
const EDGE_SEC_MS_GEC_VERSION = '1-130.0.2849.68';
const WIN_EPOCH_SEC = 11644473600;

interface CachedEdgeProxy {
  url: string;
  agent: https.Agent | null;
  pending: Promise<https.Agent> | null;
}

const edgeProxyCache = new WeakMap<HostNetworkProxy, CachedEdgeProxy>();

function destroyFreeSockets(agent: https.Agent | null): void {
  if (!agent) return;
  try {
    for (const list of Object.values(agent.freeSockets ?? {})) {
      for (const sock of list ?? []) {
        try { sock.destroy(); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

async function resolveEdgeAgent(proxy?: HostNetworkProxy): Promise<https.Agent> {
  if (!proxy) return https.globalAgent;
  let state = edgeProxyCache.get(proxy);
  if (!state) {
    state = { url: '', agent: null, pending: null };
    edgeProxyCache.set(proxy, state);
  }
  if (state.pending) return state.pending;
  const run = (async (): Promise<https.Agent> => {
    const proxyUrl = await proxy.lookupProxy(EDGE_PROXY_ORIGIN);
    if (!proxyUrl) {
      const prev = state.agent;
      state.agent = null;
      state.url = '';
      destroyFreeSockets(prev);
      return https.globalAgent;
    }
    if (proxyUrl === state.url && state.agent) {
      return state.agent;
    }
    const prev = state.agent;
    const nextAgent = proxy.isSocks5ProxyUrl(proxyUrl)
      ? (proxy.createSocks5NodeAgents(proxyUrl).httpsAgent as https.Agent)
      : new https.Agent({ keepAlive: true, proxyEnv: { HTTPS_PROXY: proxyUrl } } as https.AgentOptions);
    state.url = proxyUrl;
    state.agent = nextAgent;
    destroyFreeSockets(prev);
    return nextAgent;
  })();
  state.pending = run;
  try {
    return await run;
  } finally {
    if (state.pending === run) state.pending = null;
  }
}

export function defaultTtsConfig(): TtsConfig {
  return {
    mode: 'off',
    volume: 0.85,
    speed: 1.0,
    speechLanguage: '',
    speechStyle: '',
    shortClauseSplit: false,
    protectInterruptDuringSpeech: false,
    syncBubbleWithSpeech: false,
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

function parseStrictBoolean(raw: unknown, fallback: boolean, strict: boolean, label: string): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw === 'boolean') return raw;
  if (strict) throw new Error(`${label}必须为布尔值`);
  return fallback;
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

const CJK_CHAR_RE = /[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/;

function joinChunks(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  const last = a[a.length - 1] ?? '';
  const first = b[0] ?? '';
  const needsSpace = (
    ('.,:;!?'.includes(last) && /[\p{L}\p{N}¡¿"'«(]/u.test(first) && !CJK_CHAR_RE.test(first))
    || (/[\p{L}\p{N}]/u.test(last) && !CJK_CHAR_RE.test(last) && /[\p{L}\p{N}]/u.test(first) && !CJK_CHAR_RE.test(first))
  );
  return needsSpace ? `${a} ${b}` : `${a}${b}`;
}

export interface SentenceSplitOptions {
  /** Fallback for models prone to early EOS: split ellipsis and keep subsequent clauses concise. */
  shortClauseSplit?: boolean;
}

const DEFAULT_PRIMARY_SPLIT_RE = /(?<=[。！？!?；;\n])(?![。！？!?；;」』”"'）)])|(?<=[.!?])\s+(?=[\p{Lu}\p{Lo}\d¡¿"«「『])/u;
const SHORT_CLAUSE_PRIMARY_SPLIT_RE = /(?<=[。！？!?；;\n])(?![。！？!?；;」』”"'）)])|(?<=[^\s。！？!?；;\n…]…+)(?![…，、,:：。！？!?；;」』”"'）)])|(?<=[^\s。！？!?；;\n.]\.{3,})(?![.，、,:：。！？!?；;」』”"'）)])|(?<=[.!?])\s+(?=[\p{Lu}\p{Lo}\d¡¿"«「『])/u;

/**
 * Splits cleaned speech into low-latency chunks for streaming concurrent synthesis.
 * Keeps runs of terminal punctuation together and preserves spacing for Latin/Cyrillic scripts.
 */
export function splitSentencesForStreaming(text: string, opts: SentenceSplitOptions = {}): string[] {
  const clean = cleanTtsText(text);
  if (!clean) return [];
  const shortMode = opts.shortClauseSplit === true;
  const rawParts = clean
    .split(shortMode ? SHORT_CLAUSE_PRIMARY_SPLIT_RE : DEFAULT_PRIMARY_SPLIT_RE)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  const firstPassMax = 26;
  const nextPassMax = shortMode ? 26 : 42;
  const firstSubLimit = 24;
  const nextSubLimit = shortMode ? 24 : 44;

  for (const part of rawParts) {
    if (part.length <= (out.length === 0 ? firstPassMax : nextPassMax)) {
      out.push(part);
      continue;
    }
    // Sub-split long sentences on commas/pauses so first audio arrives fast (avoid splitting times like 12:30 or numbers like 1,500)
    const sub = part.split(/(?<=[，、：])|(?<=[,:])(?!\d)/u).map((s) => s.trim()).filter(Boolean);
    let buf = '';
    const limit = out.length === 0 ? firstSubLimit : nextSubLimit;
    for (const seg of sub) {
      if (buf && buf.length + seg.length > limit) {
        out.push(buf);
        buf = seg;
      } else {
        buf = joinChunks(buf, seg);
      }
    }
    if (buf) out.push(buf);
  }
  // Merge punctuation-only or tiny trailing fragments (< 4 chars) into the previous sentence
  const merged: string[] = [];
  for (const s of out) {
    const speakable = /[\p{L}\p{N}]/u.test(s);
    if (!speakable) {
      if (merged.length > 0) merged[merged.length - 1] += s;
      continue;
    }
    if (merged.length > 0 && s.length < 4 && merged[merged.length - 1]!.length < 48) {
      merged[merged.length - 1] = joinChunks(merged[merged.length - 1]!, s);
    } else {
      merged.push(s);
    }
  }
  return merged.slice(0, 120);
}

function splitPrimarySentences(raw: string): string[] {
  const clean = cleanTtsText(raw);
  if (!clean) return [];
  return clean
    .split(DEFAULT_PRIMARY_SPLIT_RE)
    .map((s) => s.trim())
    .filter((s) => /[\p{L}\p{N}]/u.test(s));
}

/**
 * Aligns spoken TTS text chunks to desktop-pet display beat indices (`0..beatTexts.length-1`).
 * Priority:
 * 1. Explicit `【...】` beat markers mirrored in `ttsText` (always exact in same-language mode and opt-in in cross-language).
 * 2. Symmetric primary sentence-count match between display beats and spoken sentences.
 * 3. Monotonic cumulative character-progress fallback when sentence counts differ (pinning chunk 0 to Beat 0).
 */
export function alignSpeechToBeats(
  beatTexts: readonly string[],
  ttsText: string,
  opts: SentenceSplitOptions = {},
): Array<{ text: string; beatIndex: number }> {
  const textBeats = beatTexts
    .map((text, index) => ({ index, clean: cleanTtsText(text) }))
    .filter((b) => b.clean.length > 0);
  if (textBeats.length === 0) return [];

  if (textBeats.length === 1) {
    return splitSentencesForStreaming(ttsText, opts).map((text) => ({
      text,
      beatIndex: textBeats[0]!.index,
    }));
  }

  // Tier 1: Explicit `【...】` beat markers matching the number of non-empty display beats
  if (ttsText.includes('【')) {
    const markedBeats = ttsText
      .split(/【[^】]*】/)
      .map((s) => cleanTtsText(s))
      .filter((s) => s.length > 0);
    if (markedBeats.length === textBeats.length) {
      const aligned: Array<{ text: string; beatIndex: number }> = [];
      for (let i = 0; i < markedBeats.length; i++) {
        const beatIndex = textBeats[i]!.index;
        for (const chunk of splitSentencesForStreaming(markedBeats[i]!, opts)) {
          aligned.push({ text: chunk, beatIndex });
        }
      }
      if (aligned.length > 0) return aligned.slice(0, 120);
    }
  }

  // Tier 2: Symmetric primary sentence-count alignment (handles cross-language speech without beat markers)
  const displaySentCounts = textBeats.map((b) => Math.max(1, splitPrimarySentences(b.clean).length));
  const totalDisplaySents = displaySentCounts.reduce((a, b) => a + b, 0);
  const baseSpeechSents = splitPrimarySentences(ttsText);
  if (baseSpeechSents.length === totalDisplaySents) {
    const aligned: Array<{ text: string; beatIndex: number }> = [];
    let cursor = 0;
    for (let i = 0; i < textBeats.length; i++) {
      const count = displaySentCounts[i]!;
      const beatIndex = textBeats[i]!.index;
      for (let j = 0; j < count; j++) {
        const sent = baseSpeechSents[cursor++]!;
        for (const chunk of splitSentencesForStreaming(sent, opts)) {
          aligned.push({ text: chunk, beatIndex });
        }
      }
    }
    if (aligned.length > 0) return aligned.slice(0, 120);
  }

  // Tier 3: Monotonic character-progress fallback (chunk 0 always stays pinned to opening beat)
  const chunks = splitSentencesForStreaming(ttsText, opts);
  if (chunks.length === 0) return [];
  const totalDisplayChars = textBeats.reduce((sum, b) => sum + b.clean.length, 0);
  const displayEnds: number[] = [];
  let accDisplay = 0;
  for (const b of textBeats) {
    accDisplay += b.clean.length;
    displayEnds.push(accDisplay / Math.max(1, totalDisplayChars));
  }
  const totalSpeechChars = chunks.reduce((sum, c) => sum + c.length, 0);
  let accSpeech = 0;
  let beatPos = 0;
  return chunks.map((text, idx) => {
    const midRatio = (accSpeech + text.length * 0.5) / Math.max(1, totalSpeechChars);
    accSpeech += text.length;
    if (idx > 0) {
      while (beatPos < displayEnds.length - 1 && midRatio > displayEnds[beatPos]!) {
        beatPos += 1;
      }
    }
    return { text, beatIndex: textBeats[beatPos]!.index };
  });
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

/** Wraps signed 16-bit little-endian PCM bytes in a standard 44-byte RIFF/WAVE header (used for browser preview). */
export function wrapPcmAsWav(pcm: Buffer, sampleRate = DEFAULT_PCM_SAMPLE_RATE, channels = 1, bitsPerSample = 16): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM linear quantization
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

function parseSampleRateFromContentType(contentType: string | null, fallback = DEFAULT_PCM_SAMPLE_RATE): number {
  if (!contentType) return fallback;
  const match = contentType.match(/(?:^|;)\s*rate=(\d+)/i);
  if (!match) return fallback;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 8_000 && parsed <= 96_000 ? Math.round(parsed) : fallback;
}

function parseChannelsFromContentType(contentType: string | null, fallback = 1): number {
  if (!contentType) return fallback;
  const match = contentType.match(/(?:^|;)\s*channels=(\d+)/i);
  if (!match) return fallback;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 2 ? parsed : fallback;
}

export interface EdgeTtsOptions {
  voice: string;
  speed: number;
  pitch: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  agent?: https.Agent;
  proxy?: HostNetworkProxy;
  /** Optional byte-streaming callback invoked immediately for each incoming MP3 frame. */
  onChunk?: (chunk: Buffer) => void;
}

/** Synthesizes a single sentence via Microsoft Edge neural TTS WebSocket (supports live byte streaming via `onChunk`). */
export async function synthesizeEdgeTts(
  text: string,
  opts: EdgeTtsOptions,
): Promise<{ bytes: Buffer; mime: string }> {
  if (opts.signal?.aborted) {
    throw new Error('已取消语音合成');
  }
  const agent = opts.agent ?? await resolveEdgeAgent(opts.proxy);
  if (opts.signal?.aborted) {
    throw new Error('已取消语音合成');
  }
  return new Promise((resolve, reject) => {
    const connId = randomUUID().replace(/-/g, '');
    const muid = randomBytes(16).toString('hex').toUpperCase();
    const secGec = generateEdgeSecMsGec();
    const wsUrl = `${EDGE_WS_BASE}?TrustedClientToken=${EDGE_TRUSTED_TOKEN}&Sec-MS-GEC=${secGec}&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}&ConnectionId=${connId}`;

    const ws = new WebSocket(wsUrl, {
      agent,
      headers: {
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
        Cookie: `muid=${muid};`,
      },
    });

    const audioChunks: Buffer[] = [];
    let totalBytes = 0;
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
      if (settled) return;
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
      const ssmlMsg = `X-RequestId:${reqId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}\r\nPath:ssml\r\n\r\n${ssml}`;
      try {
        ws.send(cfgMsg);
        ws.send(ssmlMsg);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)), undefined, true);
      }
    });

    ws.on('message', (data, isBinary) => {
      if (settled) return;
      if (!isBinary) {
        const str = data.toString('utf8');
        if (str.includes('Path:turn.end')) {
          if (totalBytes === 0) finish(new Error('Edge-TTS 未返回音频数据'));
          else finish(null, opts.onChunk ? Buffer.alloc(0) : Buffer.concat(audioChunks));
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
        const frame = buf.subarray(2 + headerLen);
        if (frame.byteLength > 0) {
          totalBytes += frame.byteLength;
          if (totalBytes > MAX_TTS_RESPONSE_BYTES) {
            finish(new Error('Edge-TTS 返回音频体积超过上限'), undefined, true);
            return;
          }
          if (opts.onChunk) {
            try { opts.onChunk(frame); } catch (err) { finish(err instanceof Error ? err : new Error(String(err)), undefined, true); }
          } else {
            audioChunks.push(frame);
          }
        }
      }
    });

    ws.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err)), undefined, true));
    ws.on('close', () => {
      if (!settled) {
        if (totalBytes > 0) finish(null, opts.onChunk ? Buffer.alloc(0) : Buffer.concat(audioChunks));
        else finish(new Error('Edge-TTS 连接提前关闭'));
      }
    });
  });
}

interface SentenceStreamState {
  mime: string;
  sampleRate?: number;
  channels?: number;
  nextPartSeq: number;
  accum: Buffer[];
  accumBytes: number;
  lastFlushAt: number;
  bufferedParts: Array<{ bytes: Buffer; final: boolean }>;
  done: boolean;
  firstAudioReceived: boolean;
  firstChunkAbort: AbortController;
  firstChunkTimedOut: boolean;
  firstChunkTimer: ReturnType<typeof setTimeout> | null;
}

export class TtsEngine {
  private readonly cfgFile: string;
  private readonly envStore: CompanionEnvStore;
  private readonly writer = new FileWriteQueue();
  private readonly transport: HostAudioPlayer;
  private readonly proxy?: HostNetworkProxy;
  private readonly fetchImpl: typeof fetch;
  private readonly edgeSynthesizer: typeof synthesizeEdgeTts;
  private readonly firstChunkTimeoutMs: number;
  private config: TtsConfig;

  private generationId = 0;
  private activeGen = 0;
  private activeAbort: AbortController | null = null;
  private activeCfg: TtsConfig | null = null;
  private activeApiKey = '';
  private pendingSentences: Array<{ seq: number; text: string }> = [];
  private nextEnqueueSeq = 0;
  private nextEmitSeq = 0;
  private sentenceStreams = new Map<number, SentenceStreamState>();
  private activeWorkers = 0;
  private synthesizing = false;
  private playbackActive = false;
  private lastPlaybackEndedAt = 0;
  private lastChunkEmittedAt = 0;
  private lastPlayedSeq = -1;
  private seqToCue = new Map<number, { sayId: string; beatIndex: number }>();
  private activeCueSayIds = new Set<string>();
  private lastEmittedCue: { sayId: string; beatIndex: number; phase: 'playing' | 'done' | 'fallback' } | null = null;
  private cueGapFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private lastNotifiedSpeaking = false;
  private lastError: string | null = null;
  private worldEnabled = true;
  private activeTasks = new Set<Promise<void>>();
  private unsubPlayback: (() => void) | null = null;
  private readonly speakingListeners = new Set<(speaking: boolean) => void>();
  private readonly cueListeners = new Set<(ev: TtsCueEvent) => void>();

  constructor(opts: {
    deployDir: string;
    transport: HostAudioPlayer;
    proxy?: HostNetworkProxy;
    envStore?: CompanionEnvStore;
    fetchImpl?: typeof fetch;
    edgeSynthesizer?: typeof synthesizeEdgeTts;
    firstChunkTimeoutMs?: number;
  }) {
    const dir = join(opts.deployDir, 'tts');
    mkdirSync(dir, { recursive: true });
    this.cfgFile = join(dir, 'tts_config.json');
    this.envStore = opts.envStore ?? new CompanionEnvStore(opts.deployDir);
    this.transport = opts.transport;
    this.proxy = opts.proxy;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.edgeSynthesizer = opts.edgeSynthesizer ?? synthesizeEdgeTts;
    this.firstChunkTimeoutMs = typeof opts.firstChunkTimeoutMs === 'number' && Number.isFinite(opts.firstChunkTimeoutMs) && opts.firstChunkTimeoutMs > 0
      ? Math.max(1, Math.round(opts.firstChunkTimeoutMs))
      : TTS_FIRST_CHUNK_TIMEOUT_MS;
    this.config = this.loadConfig();
    this.unsubPlayback = opts.transport.onPlaybackState?.((playing, gen, seq) => {
      if (gen !== undefined && gen !== this.generationId) return;
      if (playing && !this.isExternalSpeechActive()) return;
      if (this.playbackActive && !playing) {
        this.lastPlaybackEndedAt = Date.now();
      } else if (playing) {
        this.lastPlaybackEndedAt = 0;
      }
      this.playbackActive = playing;
      this.notifySpeakingChange();
      this.handleCuePlaybackState(playing, seq);
    }) ?? null;
  }

  private emitCue(ev: TtsCueEvent): void {
    if (
      this.lastEmittedCue
      && this.lastEmittedCue.sayId === ev.sayId
      && this.lastEmittedCue.beatIndex === ev.beatIndex
      && this.lastEmittedCue.phase === ev.phase
    ) {
      return;
    }
    if (ev.phase === 'done' || ev.phase === 'fallback') {
      this.activeCueSayIds.delete(ev.sayId);
    }
    this.lastEmittedCue = { sayId: ev.sayId, beatIndex: ev.beatIndex, phase: ev.phase };
    for (const fn of this.cueListeners) {
      try { fn(ev); } catch { /* ignore */ }
    }
  }

  private clearCueGapFallbackTimer(): void {
    if (this.cueGapFallbackTimer) {
      clearTimeout(this.cueGapFallbackTimer);
      this.cueGapFallbackTimer = null;
    }
  }

  private emitCueFallback(sayId: string, gen = this.generationId): void {
    for (const fn of this.cueListeners) {
      try { fn({ generationId: gen, sayId, beatIndex: 0, phase: 'fallback' }); } catch { /* ignore */ }
    }
  }

  private emitFallbackForActiveCues(gen: number): void {
    this.clearCueGapFallbackTimer();
    const sayIds = [...this.activeCueSayIds];
    this.seqToCue.clear();
    this.activeCueSayIds.clear();
    this.lastEmittedCue = null;
    this.lastPlayedSeq = -1;
    for (const sayId of sayIds) {
      this.emitCueFallback(sayId, gen);
    }
  }

  private handleCuePlaybackState(playing: boolean, seq?: number): void {
    if (this.activeCueSayIds.size === 0 && this.seqToCue.size === 0) return;
    const gen = this.generationId;
    if (playing && seq !== undefined) {
      this.clearCueGapFallbackTimer();
      this.lastPlayedSeq = Math.max(this.lastPlayedSeq, seq);
      const cue = this.seqToCue.get(seq);
      // Finish any previously active sayId whose audio has ended (including handoff to an uncued utterance like `pet_ask`)
      if (
        this.lastEmittedCue
        && this.lastEmittedCue.phase === 'playing'
        && this.activeCueSayIds.has(this.lastEmittedCue.sayId)
        && (!cue || cue.sayId !== this.lastEmittedCue.sayId)
      ) {
        const prevSayId = this.lastEmittedCue.sayId;
        let hasRemaining = false;
        for (const [k, v] of this.seqToCue) {
          if (k >= seq && v.sayId === prevSayId) {
            hasRemaining = true;
            break;
          }
        }
        if (!hasRemaining) {
          this.emitCue({
            generationId: gen,
            sayId: prevSayId,
            beatIndex: this.lastEmittedCue.beatIndex,
            phase: 'done',
          });
        }
      }
      // Settle any earlier skipped sayId whose max seq < current seq so it never stalls the pet page queue
      for (const activeId of [...this.activeCueSayIds]) {
        if (cue && activeId === cue.sayId) continue;
        let maxSeq = -1;
        for (const [k, v] of this.seqToCue) {
          if (v.sayId === activeId && k > maxSeq) maxSeq = k;
        }
        if (maxSeq >= 0 && maxSeq < seq) {
          this.emitCue({ generationId: gen, sayId: activeId, beatIndex: 0, phase: 'fallback' });
        }
      }
      if (!cue) return;
      this.emitCue({ generationId: gen, sayId: cue.sayId, beatIndex: cue.beatIndex, phase: 'playing' });
      return;
    }
    if (!playing) {
      if (
        this.lastEmittedCue
        && this.lastEmittedCue.phase === 'playing'
        && this.activeCueSayIds.has(this.lastEmittedCue.sayId)
      ) {
        const curSayId = this.lastEmittedCue.sayId;
        let hasMoreForSay = false;
        for (const [k, v] of this.seqToCue) {
          if (k > this.lastPlayedSeq && v.sayId === curSayId) {
            hasMoreForSay = true;
            break;
          }
        }
        if (!hasMoreForSay) {
          this.emitCue({
            generationId: gen,
            sayId: curSayId,
            beatIndex: this.lastEmittedCue.beatIndex,
            phase: 'done',
          });
        }
      }
      if (!this.synthesizing && this.pendingSentences.length === 0) {
        let hasUnplayedCue = false;
        for (const k of this.seqToCue.keys()) {
          if (k > this.lastPlayedSeq) {
            hasUnplayedCue = true;
            break;
          }
        }
        const elapsedSinceEmit = this.lastChunkEmittedAt > 0 ? Date.now() - this.lastChunkEmittedAt : Infinity;
        if (hasUnplayedCue && elapsedSinceEmit >= 0 && elapsedSinceEmit < TTS_PLAYBACK_START_GRACE_MS) {
          // Chunks for later beats/says are already in IPC flight; wait up to the grace window before falling back
          if (!this.cueGapFallbackTimer) {
            const waitMs = Math.max(50, TTS_PLAYBACK_START_GRACE_MS - elapsedSinceEmit);
            this.cueGapFallbackTimer = setTimeout(() => {
              this.cueGapFallbackTimer = null;
              if (gen !== this.generationId || this.playbackActive || this.synthesizing || this.pendingSentences.length > 0) return;
              this.emitFallbackForActiveCues(gen);
            }, waitMs);
          }
          return;
        }
        this.clearCueGapFallbackTimer();
        for (const orphanSayId of [...this.activeCueSayIds]) {
          this.emitCue({ generationId: gen, sayId: orphanSayId, beatIndex: 0, phase: 'fallback' });
        }
        this.seqToCue.clear();
        this.lastEmittedCue = null;
        this.lastPlayedSeq = -1;
      }
    }
  }

  /** Subscribes to beat-level speech playback cues when `syncBubbleWithSpeech` is enabled. */
  onCueChange(listener: (ev: TtsCueEvent) => void): () => void {
    this.cueListeners.add(listener);
    return () => { this.cueListeners.delete(listener); };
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
        speechLanguage: normalizeSpeechLanguage(parsed.speechLanguage, def.speechLanguage),
        speechStyle: normalizeSpeechStyle(parsed.speechStyle, def.speechStyle),
        shortClauseSplit: parseStrictBoolean(parsed.shortClauseSplit, def.shortClauseSplit, false, 'shortClauseSplit'),
        protectInterruptDuringSpeech: parseStrictBoolean(
          parsed.protectInterruptDuringSpeech,
          def.protectInterruptDuringSpeech,
          false,
          'protectInterruptDuringSpeech',
        ),
        syncBubbleWithSpeech: parseStrictBoolean(
          parsed.syncBubbleWithSpeech,
          def.syncBubbleWithSpeech,
          false,
          'syncBubbleWithSpeech',
        ),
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

  /** True when desktop-pet bubbles should pace beat transitions from live TTS audio cues. */
  isBubbleSyncActive(): boolean {
    return this.isExternalSpeechActive() && this.config.syncBubbleWithSpeech === true;
  }

  /**
   * True when always-on microphone VAD should skip self-interruption for external TTS.
   * When `protectInterruptDuringSpeech` is enabled, covers synthesis lead-in, inter-sentence gaps,
   * active playback, and a short post-playback acoustic tail window.
   */
  isVadInterruptProtected(nowMs = Date.now()): boolean {
    if (!this.isExternalSpeechActive()) return false;
    if (this.playbackActive) return true;
    if (!this.config.protectInterruptDuringSpeech) return false;
    const awaitingPlaybackStart = this.lastChunkEmittedAt > 0
      && this.lastPlaybackEndedAt === 0
      && nowMs >= this.lastChunkEmittedAt
      && nowMs - this.lastChunkEmittedAt < TTS_PLAYBACK_START_GRACE_MS;
    if (this.synthesizing || this.pendingSentences.length > 0 || awaitingPlaybackStart) return true;
    const tailElapsed = nowMs - this.lastPlaybackEndedAt;
    return this.lastPlaybackEndedAt > 0 && tailElapsed >= 0 && tailElapsed < TTS_ECHO_TAIL_PROTECT_MS;
  }

  /** Active cross-language speech configuration when external TTS is active and a spoken language override is set. */
  getCrossLanguageSpeech(): CrossLanguageSpeechConfig | null {
    if (!this.isExternalSpeechActive()) return null;
    const language = this.config.speechLanguage.trim();
    if (!language) return null;
    const languageName = Object.hasOwn(SPEECH_LANGUAGE_NAMES, language)
      ? SPEECH_LANGUAGE_NAMES[language]!
      : language;
    return {
      language,
      languageName,
      style: this.config.speechStyle.trim(),
    };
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
      worldEnabled: this.worldEnabled,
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
      speechLanguage: patch.speechLanguage !== undefined
        ? normalizeSpeechLanguage(patch.speechLanguage, '')
        : this.config.speechLanguage,
      speechStyle: patch.speechStyle !== undefined
        ? normalizeSpeechStyle(patch.speechStyle, '')
        : this.config.speechStyle,
      shortClauseSplit: parseStrictBoolean(patch.shortClauseSplit, this.config.shortClauseSplit, true, 'shortClauseSplit'),
      protectInterruptDuringSpeech: parseStrictBoolean(
        patch.protectInterruptDuringSpeech,
        this.config.protectInterruptDuringSpeech,
        true,
        'protectInterruptDuringSpeech',
      ),
      syncBubbleWithSpeech: parseStrictBoolean(
        patch.syncBubbleWithSpeech,
        this.config.syncBubbleWithSpeech,
        true,
        'syncBubbleWithSpeech',
      ),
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
    if (!next.protectInterruptDuringSpeech) {
      this.lastPlaybackEndedAt = 0;
    }
    if (!next.syncBubbleWithSpeech) {
      this.emitFallbackForActiveCues(this.generationId);
    }
    if (next.mode === 'off' || next.mode === 'muted') {
      this.interrupt();
      this.transport.release?.();
    }
    void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(next, null, 2)}\n`).catch(() => {});
    return this.getStatus();
  }

  /** Serializes concurrent `saveConfig` calls so rollback never clobbers a newer save. */
  private saveChain: Promise<void> = Promise.resolve();

  /** Atomically applies and persists a config patch, rolling back disk and memory if persistence fails. */
  saveConfig(patch: Partial<TtsConfig> & { apiKey?: string; clearApiKey?: boolean }): Promise<TtsStatusView> {
    const run = this.saveChain.then(async (): Promise<TtsStatusView> => {
      const prevConfig = structuredClone(this.config);
      const prevStoredKey = this.envStore.getStored(TTS_SECRET_KEY);
      const touchedSecret = Boolean(patch.clearApiKey || (typeof patch.apiKey === 'string' && patch.apiKey.trim()));
      const cfgMark = this.writer.markSeq();
      const envMark = this.envStore.markSeq();
      const st = this.updateConfig(patch);
      const [cfgRes, envRes] = await Promise.allSettled([
        this.writer.flushStrictSince(cfgMark),
        touchedSecret ? this.envStore.flushStrictSince(envMark) : Promise.resolve(),
      ]);
      if (cfgRes.status === 'fulfilled' && envRes.status === 'fulfilled') {
        return st;
      }
      const err = cfgRes.status === 'rejected'
        ? cfgRes.reason
        : (envRes as PromiseRejectedResult).reason;
      this.config = prevConfig;
      if (cfgRes.status === 'fulfilled') {
        const rbCfgMark = this.writer.markSeq();
        void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(prevConfig, null, 2)}\n`).catch(() => {});
        await this.writer.flushStrictSince(rbCfgMark).catch(() => {});
      }
      if (touchedSecret) {
        if (envRes.status === 'fulfilled') {
          const rbEnvMark = this.envStore.markSeq();
          this.setApiKey(prevStoredKey || null);
          await this.envStore.flushStrictSince(rbEnvMark).catch(() => {});
        } else {
          this.envStore.restoreMemory(TTS_SECRET_KEY, prevStoredKey || null);
        }
      }
      throw err;
    });
    this.saveChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private formatFirstChunkTimeoutError(): string {
    const label = this.firstChunkTimeoutMs >= 1000 && this.firstChunkTimeoutMs % 1000 === 0
      ? `${this.firstChunkTimeoutMs / 1000} 秒`
      : `${this.firstChunkTimeoutMs}ms`;
    return `TTS 首字超时（${label}内未收到音频，已放弃）`;
  }

  private clearFirstChunkTimer(state: SentenceStreamState): void {
    if (state.firstChunkTimer) {
      clearTimeout(state.firstChunkTimer);
      state.firstChunkTimer = null;
    }
  }

  private armFirstChunkTimer(gen: number, seq: number, state: SentenceStreamState): void {
    if (
      gen !== this.generationId
      || seq !== this.nextEmitSeq
      || state.firstAudioReceived
      || state.done
      || state.firstChunkTimer
      || state.firstChunkAbort.signal.aborted
    ) {
      return;
    }
    state.firstChunkTimer = setTimeout(() => {
      state.firstChunkTimer = null;
      if (gen !== this.generationId || seq !== this.nextEmitSeq || state.firstAudioReceived || state.done) return;
      state.firstChunkTimedOut = true;
      try { state.firstChunkAbort.abort(); } catch { /* ignore */ }
    }, this.firstChunkTimeoutMs);
    state.firstChunkTimer.unref?.();
  }

  private async synthesizeSentenceStream(
    text: string,
    cfg: TtsConfig,
    apiKey: string,
    signal: AbortSignal,
    onChunk: (chunk: Buffer, mime: string, sampleRate?: number, channels?: number) => void,
    onFirstAudio?: () => void,
  ): Promise<{ mime: string; sampleRate?: number; channels?: number }> {
    if (cfg.mode === 'edge_tts') {
      let streamed = false;
      let streamedBytes = 0;
      const trackEdgeFirst = createFirstAudioTracker('audio/mpeg', onFirstAudio);
      const res = await this.edgeSynthesizer(text, {
        ...(this.proxy ? { proxy: this.proxy } : {}),
        voice: cfg.edge.voice,
        speed: cfg.speed,
        pitch: cfg.edge.pitch,
        signal,
        timeoutMs: Math.max(15_000, this.firstChunkTimeoutMs),
        onChunk: (frame) => {
          if (frame.byteLength > 0) {
            streamedBytes += frame.byteLength;
            if (streamedBytes > MAX_TTS_RESPONSE_BYTES) {
              throw new Error('Edge-TTS 返回音频体积超过上限');
            }
            streamed = true;
            trackEdgeFirst(frame);
            onChunk(frame, 'audio/mpeg');
          }
        },
      });
      if (!streamed) {
        if (res.bytes.byteLength === 0) throw new Error('Edge-TTS 未返回音频数据');
        if (res.bytes.byteLength > MAX_TTS_RESPONSE_BYTES) {
          throw new Error('Edge-TTS 返回音频体积超过上限');
        }
        trackEdgeFirst(res.bytes);
        onChunk(res.bytes, res.mime);
      }
      return { mime: res.mime || 'audio/mpeg' };
    }
    if (cfg.mode === 'openai_compat') {
      const base = validateHttpUrl(cfg.openai.baseUrl, { allowEmpty: true, strict: true });
      if (!base) throw new Error('请先填写 OpenAI 兼容 TTS 接口地址');
      const u = new URL(base);
      const cleanPath = u.pathname.replace(/\/+$/, '');
      u.pathname = cleanPath.endsWith('/audio/speech') ? cleanPath : `${cleanPath}/audio/speech`;
      const endpoint = u.toString();
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const timeoutSig = AbortSignal.timeout(Math.max(25_000, this.firstChunkTimeoutMs));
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
        redirect: 'error',
        signal: sig,
      });
      if (!res.ok) {
        const errText = (await res.text().catch(() => '')).slice(0, 220);
        void res.body?.cancel().catch(() => {});
        throw new Error(`TTS 接口返回 HTTP ${res.status}${errText ? `：${errText}` : ''}`);
      }
      const lenHeader = Number(res.headers.get('content-length') ?? '');
      if (Number.isFinite(lenHeader) && lenHeader > MAX_TTS_RESPONSE_BYTES) {
        void res.body?.cancel().catch(() => {});
        throw new Error('TTS 返回音频体积超过上限');
      }
      const rawCt = res.headers.get('content-type');
      const ctBase = rawCt?.split(';')[0]?.trim().toLowerCase() || '';
      const isGenericBinary = !ctBase || ctBase === 'application/octet-stream';
      const isPcm = cfg.openai.format === 'pcm' && (isGenericBinary || ctBase === 'audio/pcm' || ctBase === 'audio/l16');
      const mime = isPcm ? 'audio/pcm' : (isGenericBinary ? FORMAT_MIMES[cfg.openai.format] : ctBase);
      const sampleRate = mime === 'audio/pcm' ? parseSampleRateFromContentType(rawCt, DEFAULT_PCM_SAMPLE_RATE) : undefined;
      const channels = mime === 'audio/pcm' ? parseChannelsFromContentType(rawCt, 1) : undefined;
      const trackFirst = createFirstAudioTracker(mime, onFirstAudio);

      const abortError = () => new Error(timeoutSig.aborted && !signal.aborted ? 'TTS 合成超时' : '已中断语音合成');

      if (res.body && typeof res.body.getReader === 'function') {
        if (sig.aborted) {
          void res.body.cancel().catch(() => {});
          throw abortError();
        }
        const reader = res.body.getReader();
        const onAbort = () => { void reader.cancel().catch(() => {}); };
        sig.addEventListener('abort', onAbort, { once: true });
        let totalBytes = 0;
        let streamDone = false;
        try {
          while (true) {
            if (sig.aborted) throw abortError();
            const { done, value } = await reader.read();
            if (done) {
              streamDone = true;
              break;
            }
            if (sig.aborted) throw abortError();
            if (value && value.byteLength > 0) {
              totalBytes += value.byteLength;
              if (totalBytes > MAX_TTS_RESPONSE_BYTES) {
                throw new Error('TTS 返回音频体积超过上限');
              }
              const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
              trackFirst(chunk);
              onChunk(chunk, mime, sampleRate, channels);
            }
          }
        } finally {
          sig.removeEventListener('abort', onAbort);
          if (!streamDone) {
            void reader.cancel().catch(() => {});
          }
          try { reader.releaseLock(); } catch { /* ignore */ }
        }
        if (sig.aborted) throw abortError();
        if (totalBytes === 0) throw new Error('TTS 接口返回空音频');
        return { mime, sampleRate, channels };
      }

      if (sig.aborted) throw abortError();
      const arr = await res.arrayBuffer();
      if (sig.aborted) throw abortError();
      const bytes = Buffer.from(arr);
      if (bytes.byteLength === 0) throw new Error('TTS 接口返回空音频');
      if (bytes.byteLength > MAX_TTS_RESPONSE_BYTES) {
        throw new Error('TTS 返回音频体积超过上限');
      }
      trackFirst(bytes);
      onChunk(bytes, mime, sampleRate, channels);
      return { mime, sampleRate, channels };
    }
    throw new Error('TTS 语音合成当前已关闭或静音');
  }

  private flushReadyChunks(gen: number, volume: number): void {
    let freed = false;
    while (this.sentenceStreams.has(this.nextEmitSeq)) {
      if (gen !== this.generationId) return;
      const seq = this.nextEmitSeq;
      const entry = this.sentenceStreams.get(seq)!;
      if (entry.bufferedParts.length > 0) {
        const parts = entry.bufferedParts.splice(0);
        for (const part of parts) {
          if (gen !== this.generationId) return;
          this.transport.enqueueChunk({
            generationId: gen,
            seq,
            partSeq: entry.nextPartSeq++,
            final: part.final,
            mime: entry.mime,
            audioBase64: part.bytes.toString('base64'),
            volume,
            ...(entry.sampleRate ? { sampleRate: entry.sampleRate } : {}),
            ...(entry.channels ? { channels: entry.channels } : {}),
          });
          this.lastChunkEmittedAt = Date.now();
        }
      }
      if (entry.done) {
        this.clearFirstChunkTimer(entry);
        this.sentenceStreams.delete(seq);
        this.nextEmitSeq += 1;
        freed = true;
      } else {
        break;
      }
    }
    if (gen === this.generationId) {
      const nextHead = this.sentenceStreams.get(this.nextEmitSeq);
      if (nextHead) this.armFirstChunkTimer(gen, this.nextEmitSeq, nextHead);
    }
    if (
      freed
      && gen === this.generationId
      && this.pendingSentences.length > 0
      && this.sentenceStreams.size < MAX_BUFFERED_SENTENCES
      && this.activeAbort
      && !this.activeAbort.signal.aborted
      && this.activeCfg
    ) {
      this.pumpSynthesis(gen, this.activeAbort, this.activeCfg, this.activeApiKey);
    }
  }

  private pumpSynthesis(gen: number, abort: AbortController, cfg: TtsConfig, apiKey: string): void {
    const maxConcurrency = 2;
    const availableStreamSlots = Math.max(0, MAX_BUFFERED_SENTENCES - this.sentenceStreams.size);
    const toSpawn = Math.min(maxConcurrency - this.activeWorkers, this.pendingSentences.length, availableStreamSlots);
    for (let i = 0; i < toSpawn; i++) {
      this.activeWorkers += 1;
      const workerTask = (async () => {
        let currentState: SentenceStreamState | null = null;
        try {
          while (!abort.signal.aborted && gen === this.generationId) {
            if (this.sentenceStreams.size >= MAX_BUFFERED_SENTENCES) break;
            const next = this.pendingSentences.shift();
            if (!next) break;
            const state: SentenceStreamState = {
              mime: cfg.mode === 'edge_tts' ? 'audio/mpeg' : FORMAT_MIMES[cfg.openai.format],
              nextPartSeq: 0,
              accum: [],
              accumBytes: 0,
              lastFlushAt: Date.now(),
              bufferedParts: [],
              done: false,
              firstAudioReceived: false,
              firstChunkAbort: new AbortController(),
              firstChunkTimedOut: false,
              firstChunkTimer: null,
            };
            currentState = state;
            this.sentenceStreams.set(next.seq, state);
            this.armFirstChunkTimer(gen, next.seq, state);

            const sentSignal = AbortSignal.any([abort.signal, state.firstChunkAbort.signal]);
            await this.synthesizeSentenceStream(next.text, cfg, apiKey, sentSignal, (chunk, mime, sampleRate, channels) => {
              if (abort.signal.aborted || gen !== this.generationId) return;
              state.mime = mime;
              if (sampleRate) state.sampleRate = sampleRate;
              if (channels) state.channels = channels;
              else if (mime === 'audio/pcm' && !state.channels) state.channels = 1;
              state.accum.push(chunk);
              state.accumBytes += chunk.byteLength;

              const isFirstPart = state.nextPartSeq === 0 && state.bufferedParts.length === 0;
              const minBytes = isFirstPart
                ? (mime === 'audio/pcm' ? FIRST_PCM_CHUNK_BYTES : FIRST_STREAM_CHUNK_BYTES)
                : NEXT_STREAM_CHUNK_BYTES;
              const now = Date.now();
              if (state.accumBytes >= minBytes || (!isFirstPart && state.accumBytes > 0 && now - state.lastFlushAt >= STREAM_FLUSH_INTERVAL_MS)) {
                const packed = state.accum.length === 1 ? state.accum[0]! : Buffer.concat(state.accum);
                state.accum = [];
                state.accumBytes = 0;
                state.lastFlushAt = now;
                state.bufferedParts.push({ bytes: packed, final: false });
                this.flushReadyChunks(gen, cfg.volume);
              }
            }, () => {
              state.firstAudioReceived = true;
              this.clearFirstChunkTimer(state);
            });

            this.clearFirstChunkTimer(state);
            if (abort.signal.aborted || gen !== this.generationId) break;
            const tail = state.accum.length === 0
              ? Buffer.alloc(0)
              : state.accum.length === 1 ? state.accum[0]! : Buffer.concat(state.accum);
            state.accum = [];
            state.accumBytes = 0;
            state.bufferedParts.push({ bytes: tail, final: true });
            state.done = true;
            currentState = null;
            this.flushReadyChunks(gen, cfg.volume);
          }
        } catch (err) {
          if (!abort.signal.aborted && gen === this.generationId) {
            for (const st of this.sentenceStreams.values()) {
              this.clearFirstChunkTimer(st);
            }
            const isAbortLike = err instanceof Error && (err.name === 'AbortError' || /abort|已中断语音合成/i.test(err.message));
            this.lastError = currentState?.firstChunkTimedOut && isAbortLike
              ? this.formatFirstChunkTimeoutError()
              : (err instanceof Error ? err.message : String(err));
            console.warn('[tts-engine] synthesis failed:', this.lastError);
            // Close any partially-streamed head sentence (whether this worker or its sibling) so the player never stalls
            const head = this.sentenceStreams.get(this.nextEmitSeq);
            if (head && head.nextPartSeq > 0) {
              this.transport.enqueueChunk({
                generationId: gen,
                seq: this.nextEmitSeq,
                partSeq: head.nextPartSeq++,
                final: true,
                mime: head.mime,
                audioBase64: '',
                volume: cfg.volume,
                ...(head.sampleRate ? { sampleRate: head.sampleRate } : {}),
                ...(head.channels ? { channels: head.channels } : {}),
              });
            }
            // Abort sibling worker immediately so no orphaned request keeps running after a failure
            this.pendingSentences = [];
            this.sentenceStreams.clear();
            this.emitFallbackForActiveCues(gen);
            try { abort.abort(); } catch { /* ignore */ }
          }
        } finally {
          if (currentState) this.clearFirstChunkTimer(currentState);
          if (gen === this.generationId) {
            this.activeWorkers = Math.max(0, this.activeWorkers - 1);
            if (
              !abort.signal.aborted
              && this.pendingSentences.length > 0
              && this.sentenceStreams.size < MAX_BUFFERED_SENTENCES
            ) {
              this.pumpSynthesis(gen, abort, cfg, apiKey);
            } else if (this.activeWorkers === 0 && this.pendingSentences.length === 0) {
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
  speak(rawText: string, opts: { append?: boolean; cue?: TtsSpeakCue } = {}): void {
    if (!this.worldEnabled || this.config.mode === 'off' || this.config.mode === 'muted') {
      if (opts.cue) this.emitCueFallback(opts.cue.sayId);
      return;
    }
    if (opts.cue && !this.config.syncBubbleWithSpeech) {
      this.emitCueFallback(opts.cue.sayId);
    }
    const syncCue = this.config.syncBubbleWithSpeech && opts.cue ? opts.cue : undefined;
    const aligned = syncCue
      ? alignSpeechToBeats(syncCue.beatTexts, rawText, { shortClauseSplit: this.config.shortClauseSplit })
      : splitSentencesForStreaming(rawText, { shortClauseSplit: this.config.shortClauseSplit }).map((text) => ({ text, beatIndex: -1 }));
    if (aligned.length === 0) {
      if (syncCue) this.emitCueFallback(syncCue.sayId);
      return;
    }

    const withinPlaybackGrace = this.lastChunkEmittedAt > 0 && Date.now() - this.lastChunkEmittedAt < TTS_PLAYBACK_START_GRACE_MS;
    const canAppend = Boolean(
      opts.append
      && this.activeAbort
      && !this.activeAbort.signal.aborted
      && this.activeGen === this.generationId
      && (this.synthesizing || this.playbackActive || this.pendingSentences.length > 0 || withinPlaybackGrace),
    );

    if (!canAppend) {
      this.interrupt();
      // Advance past the stop generation so asynchronous stop-echo `{ playing: false, generationId }` is ignored
      this.generationId += 1;
      this.activeGen = this.generationId;
      this.activeAbort = new AbortController();
      this.nextEnqueueSeq = 0;
      this.nextEmitSeq = 0;
      this.lastError = null;
    }
    this.clearCueGapFallbackTimer();

    const gen = this.generationId;
    const abort = this.activeAbort!;
    if (syncCue) {
      this.activeCueSayIds.add(syncCue.sayId);
    }
    for (const seg of aligned) {
      const seq = this.nextEnqueueSeq++;
      this.pendingSentences.push({ seq, text: seg.text });
      if (syncCue && seg.beatIndex >= 0) {
        this.seqToCue.set(seq, { sayId: syncCue.sayId, beatIndex: seg.beatIndex });
      }
    }
    this.activeCfg = this.getConfig();
    this.activeApiKey = this.getApiKey();
    this.lastPlaybackEndedAt = 0;
    this.synthesizing = true;
    this.pumpSynthesis(gen, abort, this.activeCfg, this.activeApiKey);
  }

  /** Synthesizes a preview clip (supporting unsaved UI drafts) for the Console "试听音色" button. */
  async preview(
    sampleText?: string,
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
          speechLanguage: draft.speechLanguage !== undefined
            ? normalizeSpeechLanguage(draft.speechLanguage, '')
            : this.config.speechLanguage,
          speechStyle: draft.speechStyle !== undefined
            ? normalizeSpeechStyle(draft.speechStyle, '')
            : this.config.speechStyle,
          shortClauseSplit: parseStrictBoolean(draft.shortClauseSplit, this.config.shortClauseSplit, false, 'shortClauseSplit'),
          protectInterruptDuringSpeech: parseStrictBoolean(
            draft.protectInterruptDuringSpeech,
            this.config.protectInterruptDuringSpeech,
            false,
            'protectInterruptDuringSpeech',
          ),
          syncBubbleWithSpeech: parseStrictBoolean(
            draft.syncBubbleWithSpeech,
            this.config.syncBubbleWithSpeech,
            false,
            'syncBubbleWithSpeech',
          ),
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
      const fallbackSample = (cfg.speechLanguage && Object.hasOwn(PREVIEW_SAMPLES_BY_LANG, cfg.speechLanguage)
        ? PREVIEW_SAMPLES_BY_LANG[cfg.speechLanguage]
        : null) || '你好呀，我是你的桌面伴侣，现在已经可以用自然人声陪你聊天啦。';
      const clean = (typeof sampleText === 'string' ? cleanTtsText(sampleText) : '') || fallbackSample;
      const abort = new AbortController();
      const firstChunkAbort = new AbortController();
      let firstChunkTimedOut = false;
      let firstAudioReceived = false;
      let firstChunkTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        firstChunkTimer = null;
        if (firstAudioReceived) return;
        firstChunkTimedOut = true;
        try { firstChunkAbort.abort(); } catch { /* ignore */ }
      }, this.firstChunkTimeoutMs);
      firstChunkTimer.unref?.();
      const clearPreviewTimer = () => {
        if (firstChunkTimer) {
          clearTimeout(firstChunkTimer);
          firstChunkTimer = null;
        }
      };
      const chunks: Buffer[] = [];
      let previewBytes = 0;
      let resolvedMime = cfg.mode === 'edge_tts' ? 'audio/mpeg' : FORMAT_MIMES[cfg.openai.format];
      let resolvedRate: number | undefined;
      let resolvedChannels: number | undefined;
      try {
        await this.synthesizeSentenceStream(clean, cfg, apiKey, AbortSignal.any([abort.signal, firstChunkAbort.signal]), (chunk, mime, sampleRate, channels) => {
          previewBytes += chunk.byteLength;
          if (previewBytes > MAX_TTS_RESPONSE_BYTES) {
            abort.abort();
            throw new Error('TTS 试听音频体积超过上限');
          }
          chunks.push(chunk);
          resolvedMime = mime;
          if (sampleRate) resolvedRate = sampleRate;
          if (channels) resolvedChannels = channels;
        }, () => {
          firstAudioReceived = true;
          clearPreviewTimer();
        });
      } catch (err) {
        const isAbortLike = err instanceof Error && (err.name === 'AbortError' || /abort|已中断语音合成/i.test(err.message));
        if (firstChunkTimedOut && isAbortLike) {
          throw new Error(this.formatFirstChunkTimeoutError());
        }
        throw err;
      } finally {
        clearPreviewTimer();
      }
      let bytes: Buffer = Buffer.concat(chunks);
      if (resolvedMime === 'audio/pcm') {
        bytes = wrapPcmAsWav(bytes, resolvedRate ?? DEFAULT_PCM_SAMPLE_RATE, resolvedChannels ?? 1);
        resolvedMime = 'audio/wav';
      }
      return {
        ok: true,
        mime: resolvedMime,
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
    for (const st of this.sentenceStreams.values()) {
      this.clearFirstChunkTimer(st);
    }
    this.sentenceStreams.clear();
    this.activeCfg = null;
    this.activeApiKey = '';
    this.nextEnqueueSeq = 0;
    this.nextEmitSeq = 0;
    this.activeWorkers = 0;
    this.lastChunkEmittedAt = 0;
    this.lastPlaybackEndedAt = 0;
    this.synthesizing = false;
    this.playbackActive = false;
    this.emitFallbackForActiveCues(this.generationId);
    this.notifySpeakingChange();
    this.transport.stop(this.generationId);
  }

  async stop(): Promise<void> {
    this.unsubPlayback?.();
    this.unsubPlayback = null;
    this.speakingListeners.clear();
    this.cueListeners.clear();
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
