/**
 * Windows OS sensors backend for `cortico-world-os-sensors`.
 *
 * - Media (SMTC) & Audio (Core Audio volume/mute/device): single persistent PowerShell helper.
 * - Battery: `koffi` `kernel32.dll` `GetSystemPowerStatus` (null on desktops).
 * - Notifications (default OFF): Node 22 `node:sqlite` read-only on `wpndatabase.db`.
 * - Clipboard (default OFF): `koffi` `user32.dll` `GetClipboardSequenceNumber` + `CF_UNICODETEXT`.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

export interface MediaPlaybackSnapshot {
  title: string;
  artist: string;
  album: string;
  appId: string;
  status: string;
}

export interface AudioEndpointSnapshot {
  volumePct: number;
  muted: boolean;
  deviceName: string;
}

export interface BatteryStatusSnapshot {
  percent: number;
  charging: boolean;
  onAc: boolean;
}

export interface ToastNotificationItem {
  id: number;
  appId: string;
  title: string;
  body: string;
  arrivalMs: number;
}

export interface ClipboardSnapshot {
  sequence: number;
  text: string;
  capturedAtMs: number;
}

export interface OsHelperPayload {
  media: MediaPlaybackSnapshot | null;
  audio: AudioEndpointSnapshot | null;
}

const DEFAULT_HELPER_SCRIPT = fileURLToPath(new URL('../../scripts/win-os-helper.ps1', import.meta.url));
const WINDOWS_EPOCH_OFFSET_MS = 11644473600000;
const CLIPBOARD_MAX_CHARS = 300;
const CLIPBOARD_MAX_DECODE_CHARS = 16_384;
const MAX_RESTARTS_PER_MIN = 3;

const IGNORED_MEDIA_TITLES = new Set(['tts streaming audio player']);
const IGNORED_MEDIA_APP_IDS = ['ai.pal.coopanion'];

/** Filters out Coopanion's own hidden TTS audio player from Windows SMTC media tracking. */
export function isIgnoredMediaSession(media: MediaPlaybackSnapshot | null | undefined): boolean {
  if (!media) return false;
  const title = (media.title ?? '').trim().toLowerCase();
  if (title && IGNORED_MEDIA_TITLES.has(title)) return true;
  const appId = (media.appId ?? '').trim().toLowerCase();
  if (appId && IGNORED_MEDIA_APP_IDS.some((id) => appId.includes(id))) return true;
  return false;
}

const SECRET_CLIPBOARD_RE = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|\b(?:sk|pk|ghp|gho|glpat|xox[baprs]|AKIA|AIza)[-_A-Za-z0-9]{16,}|(?:password|passwd|secret|api[_-]?key|access[_-]?token|bearer)\s*[:=]\s*\S{6,})/i;

const OTP_NOTIFICATION_RE = /(?:验证码|校验码|动态码|安全码|一次性密码|密码|口令|login\s*code|verification\s*code|security\s*code|auth\s*code|passcode|\b(?:otp|2fa|mfa|pin)\b|password\s*reset)/i;

/** Only redacts numeric tokens explicitly preceded by code/token cue words so normal years/ports/prices remain intact. */
const CONTEXTUAL_CODE_RE = /(\b(?:code|token|key|secret|auth)\s*[:=#]?\s*)(?:\d{4,8}|\d{3}\s+\d{3})\b/gi;

export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Extracts visible `<text>` nodes from a Windows Toast XML payload. */
export function parseToastXml(xml: string | null | undefined): { title: string; body: string } {
  if (!xml || typeof xml !== 'string') return { title: '', body: '' };
  const texts: string[] = [];
  const re = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const clean = decodeXmlEntities(m[1]!).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (clean) texts.push(clean);
  }
  if (texts.length === 0) return { title: '', body: '' };
  return {
    title: texts[0]!.slice(0, 120),
    body: texts.slice(1).join(' ').slice(0, 220),
  };
}

/** Returns null when notification text contains OTP/password cues, else strips code-prefixed numeric tokens. */
export function scrubNotificationText(title: string, body: string): { title: string; body: string } | null {
  const combined = `${title}\n${body}`;
  if (OTP_NOTIFICATION_RE.test(combined)) return null;
  return {
    title: title.replace(CONTEXTUAL_CODE_RE, '$1****').trim(),
    body: body.replace(CONTEXTUAL_CODE_RE, '$1****').trim(),
  };
}

/** Returns null for secret-looking clipboard strings; otherwise trims and caps at 300 chars. */
export function sanitizeClipboardText(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/\r\n?/g, '\n').trim();
  if (!trimmed) return null;
  if (SECRET_CLIPBOARD_RE.test(trimmed)) return null;
  const compact = trimmed.replace(/\s+/g, ' ');
  return compact.length > CLIPBOARD_MAX_CHARS ? `${compact.slice(0, CLIPBOARD_MAX_CHARS)}…` : compact;
}

export function filetimeToUnixMs(filetime: number | bigint | null | undefined): number {
  if (filetime === null || filetime === undefined) return 0;
  try {
    const bi = typeof filetime === 'bigint' ? filetime : BigInt(Math.trunc(Number(filetime)));
    if (bi <= 0n) return 0;
    return Number(bi / 10000n) - WINDOWS_EPOCH_OFFSET_MS;
  } catch {
    return 0;
  }
}

export function shortAppName(appId: string): string {
  if (!appId) return 'Unknown';
  const cleaned = appId.includes('!') ? appId.split('!')[0]! : appId;
  const parts = cleaned.split(/[\\/.]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]!.slice(0, 48) : cleaned.slice(0, 48);
}

/** Manages the single persistent PowerShell helper for SMTC media and Core Audio endpoint info. */
export class WinOsHelperClient {
  private child: ChildProcessByStdio<Writable, Readable, null> | null = null;
  private stdoutBuf = '';
  private desired = { media: false, audio: false };
  private lastPayload: OsHelperPayload = { media: null, audio: null };
  private restartTimestamps: number[] = [];
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private readonly scriptPath: string;
  private readonly platform: NodeJS.Platform;

  constructor(opts: { scriptPath?: string; platform?: NodeJS.Platform } = {}) {
    this.scriptPath = opts.scriptPath ?? DEFAULT_HELPER_SCRIPT;
    this.platform = opts.platform ?? process.platform;
  }

  getLatest(): OsHelperPayload {
    return {
      media: this.lastPayload.media ? { ...this.lastPayload.media } : null,
      audio: this.lastPayload.audio ? { ...this.lastPayload.audio } : null,
    };
  }

  isRunning(): boolean {
    return this.child !== null;
  }

  clearCache(): void {
    this.lastPayload = { media: null, audio: null };
  }

  sync(opts: { media: boolean; audio: boolean; privacyMode: boolean }): void {
    const wantMedia = !opts.privacyMode && opts.media;
    const wantAudio = !opts.privacyMode && opts.audio;
    const changed = wantMedia !== this.desired.media || wantAudio !== this.desired.audio;
    this.desired = { media: wantMedia, audio: wantAudio };

    if (!wantMedia && !wantAudio) {
      this.stopProcess();
      this.clearCache();
      return;
    }
    if (this.platform !== 'win32' || this.disposed) return;
    if (!wantMedia) this.lastPayload.media = null;
    if (!wantAudio) this.lastPayload.audio = null;

    if (this.child && changed) {
      this.stopProcess();
    }
    if (!this.child && !this.restartTimer) {
      this.spawnHelper();
    }
  }

  private spawnHelper(): void {
    if (this.disposed || this.platform !== 'win32') return;
    if (!this.desired.media && !this.desired.audio) return;
    if (!existsSync(this.scriptPath)) return;

    try {
      const child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy', 'Bypass',
          '-File', this.scriptPath,
          '-IntervalMs', '2000',
          '-EnableMedia', this.desired.media ? '1' : '0',
          '-EnableAudio', this.desired.audio ? '1' : '0',
        ],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
      );
      this.child = child;
      this.stdoutBuf = '';

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (this.child !== child) return;
        this.stdoutBuf += chunk;
        let idx: number;
        while ((idx = this.stdoutBuf.indexOf('\n')) >= 0) {
          const line = this.stdoutBuf.slice(0, idx).trim();
          this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as {
              media?: MediaPlaybackSnapshot | null;
              audio?: AudioEndpointSnapshot | null;
            };
            const parsedMedia: MediaPlaybackSnapshot | null = this.desired.media && parsed.media && typeof parsed.media.title === 'string'
              ? {
                  title: parsed.media.title.slice(0, 140),
                  artist: typeof parsed.media.artist === 'string' ? parsed.media.artist.slice(0, 120) : '',
                  album: typeof parsed.media.album === 'string' ? parsed.media.album.slice(0, 120) : '',
                  appId: typeof parsed.media.appId === 'string' ? parsed.media.appId.slice(0, 120) : '',
                  status: typeof parsed.media.status === 'string' ? parsed.media.status.slice(0, 32) : 'Unknown',
                }
              : null;
            this.lastPayload = {
              media: parsedMedia
                ? (isIgnoredMediaSession(parsedMedia) ? this.lastPayload.media : parsedMedia)
                : null,
              audio: this.desired.audio && parsed.audio && typeof parsed.audio.volumePct === 'number'
                ? {
                    volumePct: Math.max(0, Math.min(100, Math.round(parsed.audio.volumePct))),
                    muted: parsed.audio.muted === true,
                    deviceName: typeof parsed.audio.deviceName === 'string' ? parsed.audio.deviceName.slice(0, 100) : '',
                  }
                : null,
            };
          } catch { /* ignore malformed line */ }
        }
      });

      const onExit = () => {
        if (this.child !== child) return;
        this.child = null;
        this.stdoutBuf = '';
        this.lastPayload = { media: null, audio: null };
        if (this.disposed || (!this.desired.media && !this.desired.audio)) return;
        const now = Date.now();
        this.restartTimestamps = this.restartTimestamps.filter((t) => now - t < 60_000);
        if (this.restartTimestamps.length >= MAX_RESTARTS_PER_MIN) return;
        this.restartTimestamps.push(now);
        const delayMs = 3_000 * this.restartTimestamps.length;
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          this.spawnHelper();
        }, delayMs);
        this.restartTimer.unref?.();
      };
      child.once('exit', onExit);
      child.once('error', onExit);
    } catch {
      this.child = null;
    }
  }

  private stopProcess(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    this.child = null;
    this.stdoutBuf = '';
    if (!child) return;
    try { child.stdin.end(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
  }

  stop(): void {
    this.disposed = true;
    this.desired = { media: false, audio: false };
    this.stopProcess();
    this.clearCache();
  }

  resetForStart(): void {
    this.disposed = false;
  }
}

let cachedBatteryFn: (() => BatteryStatusSnapshot | null) | null | undefined;

/** Reads laptop battery status via `koffi` `kernel32.dll` `GetSystemPowerStatus`. Returns null on desktops. */
export function readBatteryStatus(): BatteryStatusSnapshot | null {
  if (process.platform !== 'win32') return null;
  if (cachedBatteryFn === undefined) {
    try {
      // Dynamic require via createRequire(import.meta.url) keeps non-Windows and test environments resilient
      const koffi = require('koffi') as typeof import('koffi');
      const SystemPowerStatus = koffi.struct('SYSTEM_POWER_STATUS', {
        ACLineStatus: 'uint8',
        BatteryFlag: 'uint8',
        BatteryLifePercent: 'uint8',
        SystemStatusFlag: 'uint8',
        BatteryLifeTime: 'uint32',
        BatteryFullLifeTime: 'uint32',
      });
      const kernel32 = koffi.load('kernel32.dll');
      const GetSystemPowerStatus = kernel32.func('int __stdcall GetSystemPowerStatus(_Out_ SYSTEM_POWER_STATUS *lpSystemPowerStatus)');
      cachedBatteryFn = () => {
        const out = {
          ACLineStatus: 255,
          BatteryFlag: 128,
          BatteryLifePercent: 255,
          SystemStatusFlag: 0,
          BatteryLifeTime: 0,
          BatteryFullLifeTime: 0,
        };
        if (!GetSystemPowerStatus(out)) return null;
        if ((out.BatteryFlag & 128) !== 0 || out.BatteryLifePercent === 255 || out.BatteryLifePercent > 100) {
          return null;
        }
        return {
          percent: out.BatteryLifePercent,
          charging: (out.BatteryFlag & 8) !== 0,
          onAc: out.ACLineStatus === 1,
        };
      };
    } catch {
      cachedBatteryFn = null;
    }
  }
  if (!cachedBatteryFn) return null;
  try {
    return cachedBatteryFn();
  } catch {
    return null;
  }
}

export function defaultWpnDbPath(): string {
  const local = process.env.LOCALAPPDATA ?? '';
  return local ? join(local, 'Microsoft', 'Windows', 'Notifications', 'wpndatabase.db') : '';
}

/**
 * Reads recent Windows Toast notifications read-only from `wpndatabase.db` using Node 22 `node:sqlite`.
 * Filters blocklisted apps, expired rows, and OTP/password messages.
 */
export async function readRecentNotifications(opts: {
  dbPath?: string;
  blocklist?: readonly string[];
  limit?: number;
  nowMs?: number;
  maxAgeMs?: number;
} = {}): Promise<ToastNotificationItem[]> {
  const dbPath = opts.dbPath ?? defaultWpnDbPath();
  if (!dbPath || !existsSync(dbPath)) return [];
  const limit = Math.max(1, Math.min(10, Math.round(opts.limit ?? 5)));
  const nowMs = opts.nowMs ?? Date.now();
  const blocklist = (opts.blocklist ?? []).map((b) => b.trim().toLowerCase()).filter(Boolean);

  let db: { prepare(sql: string): { all(...args: unknown[]): unknown[] }; close(): void } | null = null;
  try {
    const sqliteMod = await import('node:sqlite') as {
      DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
        prepare(sql: string): { all(...args: unknown[]): unknown[] };
        close(): void;
      };
    };
    db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(`
      SELECT n.Id AS id,
             n.Type AS type,
             n.Payload AS payload,
             CAST(n.ArrivalTime / 10000 AS INTEGER) AS arrivalFtMs,
             CAST(n.ExpiryTime / 10000 AS INTEGER) AS expiryFtMs,
             h.PrimaryId AS appId
      FROM Notification n
      LEFT JOIN NotificationHandler h ON n.HandlerId = h.RecordId
      WHERE n.Type = 'toast'
      ORDER BY n.ArrivalTime DESC
      LIMIT 30
    `).all() as Array<{
      id?: number;
      payload?: string | Uint8Array | null;
      arrivalFtMs?: number | bigint | null;
      expiryFtMs?: number | bigint | null;
      appId?: string | null;
    }>;

    const maxAgeMs = opts.maxAgeMs ?? (24 * 3600_000);
    const out: ToastNotificationItem[] = [];
    for (const row of rows) {
      const expiryRaw = Number(row.expiryFtMs ?? 0);
      const expiryMs = expiryRaw > 0 ? expiryRaw - WINDOWS_EPOCH_OFFSET_MS : 0;
      if (expiryMs > 0 && expiryMs < nowMs) continue;
      const arrivalRaw = Number(row.arrivalFtMs ?? 0);
      const arrivalMs = arrivalRaw > 0 ? arrivalRaw - WINDOWS_EPOCH_OFFSET_MS : 0;
      if (expiryMs === 0 && maxAgeMs > 0 && arrivalMs > 0 && nowMs - arrivalMs > maxAgeMs) continue;
      const appId = typeof row.appId === 'string' ? row.appId : '';
      const rawPayload = typeof row.payload === 'string'
        ? row.payload
        : row.payload instanceof Uint8Array
          ? Buffer.from(row.payload).toString('utf8')
          : '';
      const parsed = parseToastXml(rawPayload);
      if (!parsed.title && !parsed.body) continue;
      const matchHay = `${appId}\n${parsed.title}\n${parsed.body}`.toLowerCase();
      if (blocklist.some((b) => matchHay.includes(b))) continue;
      const scrubbed = scrubNotificationText(parsed.title, parsed.body);
      if (!scrubbed) continue;
      out.push({
        id: Number(row.id ?? 0),
        appId: shortAppName(appId),
        title: scrubbed.title,
        body: scrubbed.body,
        arrivalMs,
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

interface NativeClipboardApi {
  getSequence(): number;
  /** Returns string text, `null` when clipboard is empty/non-text, or `undefined` on transient lock error. */
  readText(): string | null | undefined;
}

let cachedClipboardApi: NativeClipboardApi | null | undefined;

/** Safely decodes a bounded UTF-16LE buffer locked by `GlobalLock` without dereferencing it as a `str16` pointer-to-pointer. */
export function decodeClipboardUtf16(
  koffi: Pick<typeof import('koffi'), 'decode'>,
  ptr: unknown,
  byteLength: number,
): string | null {
  if (!ptr || !Number.isFinite(byteLength) || byteLength < 2) return null;
  const maxChars = Math.min(Math.floor(byteLength / 2), CLIPBOARD_MAX_DECODE_CHARS);
  const decoded = koffi.decode(ptr, 'char16', maxChars);
  return typeof decoded === 'string' ? decoded : null;
}

function loadNativeClipboardApi(): NativeClipboardApi | null {
  if (process.platform !== 'win32') return null;
  if (cachedClipboardApi !== undefined) return cachedClipboardApi;
  try {
    const koffi = require('koffi') as typeof import('koffi');
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    const CF_UNICODETEXT = 13;
    const GetClipboardSequenceNumber = user32.func('uint32 __stdcall GetClipboardSequenceNumber()');
    const IsClipboardFormatAvailable = user32.func('int __stdcall IsClipboardFormatAvailable(uint32 format)');
    const OpenClipboard = user32.func('int __stdcall OpenClipboard(void *hWndNewOwner)');
    const CloseClipboard = user32.func('int __stdcall CloseClipboard()');
    const GetClipboardData = user32.func('void * __stdcall GetClipboardData(uint32 uFormat)');
    const GlobalLock = kernel32.func('void * __stdcall GlobalLock(void *hMem)');
    const GlobalUnlock = kernel32.func('int __stdcall GlobalUnlock(void *hMem)');
    const GlobalSize = kernel32.func('size_t __stdcall GlobalSize(void *hMem)');
    cachedClipboardApi = {
      getSequence: () => Number(GetClipboardSequenceNumber()),
      readText: () => {
        if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) return null;
        if (!OpenClipboard(null)) return undefined;
        try {
          const handle = GetClipboardData(CF_UNICODETEXT);
          if (!handle) return undefined;
          const ptr = GlobalLock(handle);
          if (!ptr) return undefined;
          try {
            return decodeClipboardUtf16(koffi, ptr, Number(GlobalSize(handle)));
          } finally {
            GlobalUnlock(handle);
          }
        } finally {
          CloseClipboard();
        }
      },
    };
  } catch {
    cachedClipboardApi = null;
  }
  return cachedClipboardApi;
}

/** RAM-only clipboard watcher checking sequence numbers before opening the clipboard. */
export class ClipboardWatcher {
  private lastSequence = -1;
  private seqDirty = false;
  private latest: ClipboardSnapshot | null = null;
  private readonly api: () => NativeClipboardApi | null;

  constructor(apiOverride?: NativeClipboardApi | null) {
    this.api = apiOverride === undefined ? loadNativeClipboardApi : () => apiOverride;
  }

  getLatest(): ClipboardSnapshot | null {
    return this.latest ? { ...this.latest } : null;
  }

  clear(): void {
    this.latest = null;
    this.lastSequence = -1;
    this.seqDirty = false;
  }

  poll(opts: { enabled: boolean; privacyMode: boolean; sensitiveForeground: boolean; nowMs?: number }): ClipboardSnapshot | null {
    if (!opts.enabled) {
      this.clear();
      return null;
    }
    const api = this.api();
    if (opts.privacyMode) {
      // Wipe cached snippet and advance lastSequence (keeping seqDirty if getSequence fails)
      // so text copied during privacy mode is never read on exit.
      this.latest = null;
      this.seqDirty = true;
      if (api) {
        try {
          this.lastSequence = api.getSequence();
          this.seqDirty = false;
        } catch { /* keep seqDirty true */ }
      }
      return null;
    }
    if (opts.sensitiveForeground) {
      // Advance lastSequence while sensitive (keeping seqDirty if api is unavailable or getSequence fails)
      // so secrets copied there are never read after leaving the window.
      this.seqDirty = true;
      if (api) {
        try {
          this.lastSequence = api.getSequence();
          this.seqDirty = false;
        } catch { /* keep seqDirty true */ }
      }
      return this.seqDirty ? null : this.getLatest();
    }
    if (!api) return this.seqDirty ? null : this.getLatest();
    try {
      const seq = api.getSequence();
      if (this.seqDirty) {
        this.lastSequence = seq;
        this.seqDirty = false;
        return this.getLatest();
      }
      if (seq === this.lastSequence) return this.getLatest();
      const raw = api.readText();
      // Transient OpenClipboard/GlobalLock failure: leave lastSequence and latest untouched so next poll retries.
      if (raw === undefined) return this.getLatest();
      this.lastSequence = seq;
      const safe = sanitizeClipboardText(raw);
      if (!safe) {
        this.latest = null;
        return null;
      }
      this.latest = { sequence: seq, text: safe, capturedAtMs: opts.nowMs ?? Date.now() };
      return this.getLatest();
    } catch {
      return this.seqDirty ? null : this.getLatest();
    }
  }
}
