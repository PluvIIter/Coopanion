/**
 * Lightweight, privacy-respecting desktop activity & anti-disturb sensors for the Proactive Engine.
 *
 * - Windows (`win32`): Win32 `user32.dll` / `kernel32.dll` / `shell32.dll` via `koffi` (zero process spawn).
 *   Uses BOTH `SHQueryUserNotificationState` (D3D fullscreen / presentation / busy) AND exact `WS_CAPTION`
 *   borderless-fullscreen monitor bounds check (`(style & WS_CAPTION) === WS_CAPTION`).
 * - macOS (`darwin`) & Linux (`linux`): non-blocking background cached refresh (never blocks event loop).
 *
 * Privacy invariant:
 * - `readForegroundSummary()` is called ONLY by `ProactiveEngine` when `privacyMode === false`.
 * - Never captures screenshots or keystrokes; reads only the active window title (max 80 chars).
 */
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export interface DesktopSensors {
  /** Returns a brief sanitized foreground window title (excluding desktop/own windows), or null. */
  readForegroundSummary(): string | null;
  /** Returns true when a fullscreen app/game/presentation covers the foreground monitor. */
  isFullscreenActive(): boolean;
  /** Returns milliseconds since the last OS keyboard/mouse input, or null if unavailable. */
  getSystemIdleMs(): number | null;
}

const DESKTOP_CLASSES = new Set([
  'Progman',
  'WorkerW',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'Windows.UI.Core.CoreWindow',
]);
const OWN_WINDOW_RE = /^(?:coopanion|desktop pet|electron)$/i;

interface Win32Api {
  GetForegroundWindow(): bigint | number;
  GetWindowTextW(hwnd: bigint | number, buf: Buffer, maxCount: number): number;
  GetWindowLongW(hwnd: bigint | number, index: number): number;
  GetClassNameW(hwnd: bigint | number, buf: Buffer, max: number): number;
  GetWindowRect(hwnd: bigint | number, rect: Buffer): number;
  MonitorFromWindow(hwnd: bigint | number, flags: number): bigint | number;
  GetMonitorInfoW(monitor: bigint | number, info: Buffer): number;
  GetLastInputInfo(plii: Buffer): number;
  GetTickCount(): number;
  SHQueryUserNotificationState?: (stateOut: Buffer) => number;
}

let cachedWin32: Win32Api | null | undefined;
let loggedLoadFailure = false;

function requireKoffi(): { load(lib: string): { func(sig: string): (...args: unknown[]) => unknown } } {
  try {
    return require('koffi') as { load(lib: string): { func(sig: string): (...args: unknown[]) => unknown } };
  } catch (rootErr) {
    // Fallback resolution via workspace package in case pnpm hasn't hoisted koffi into root
    try {
      const petEntry = require.resolve('cortico-world-desktop-pet');
      return createRequire(petEntry)('koffi') as { load(lib: string): { func(sig: string): (...args: unknown[]) => unknown } };
    } catch {
      throw rootErr;
    }
  }
}

function loadWin32(): Win32Api | null {
  if (cachedWin32 !== undefined) return cachedWin32;
  if (process.platform !== 'win32') {
    cachedWin32 = null;
    return null;
  }
  try {
    const koffi = requireKoffi();
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    let queryNotif: Win32Api['SHQueryUserNotificationState'];
    try {
      const shell32 = koffi.load('shell32.dll');
      queryNotif = shell32.func('int32_t __stdcall SHQueryUserNotificationState(void *pquns)') as Win32Api['SHQueryUserNotificationState'];
    } catch {
      queryNotif = undefined;
    }
    cachedWin32 = {
      GetForegroundWindow: user32.func('intptr_t __stdcall GetForegroundWindow()') as Win32Api['GetForegroundWindow'],
      GetWindowTextW: user32.func('int __stdcall GetWindowTextW(intptr_t hwnd, void *buf, int maxCount)') as Win32Api['GetWindowTextW'],
      GetWindowLongW: user32.func('int32_t __stdcall GetWindowLongW(intptr_t hwnd, int index)') as Win32Api['GetWindowLongW'],
      GetClassNameW: user32.func('int __stdcall GetClassNameW(intptr_t hwnd, void *buf, int max)') as Win32Api['GetClassNameW'],
      GetWindowRect: user32.func('int __stdcall GetWindowRect(intptr_t hwnd, void *rect)') as Win32Api['GetWindowRect'],
      MonitorFromWindow: user32.func('intptr_t __stdcall MonitorFromWindow(intptr_t hwnd, uint32_t flags)') as Win32Api['MonitorFromWindow'],
      GetMonitorInfoW: user32.func('int __stdcall GetMonitorInfoW(intptr_t monitor, void *info)') as Win32Api['GetMonitorInfoW'],
      GetLastInputInfo: user32.func('int __stdcall GetLastInputInfo(void *plii)') as Win32Api['GetLastInputInfo'],
      GetTickCount: kernel32.func('uint32_t __stdcall GetTickCount()') as Win32Api['GetTickCount'],
      SHQueryUserNotificationState: queryNotif,
    };
  } catch (err) {
    if (!loggedLoadFailure) {
      loggedLoadFailure = true;
      console.warn('[desktop-sensors] Win32 koffi load failed; foreground/fullscreen/idle sensors degraded:', err instanceof Error ? err.message : String(err));
    }
    cachedWin32 = null;
  }
  return cachedWin32;
}

function readUtf16(buf: Buffer, chars: number): string {
  if (chars <= 0) return '';
  return buf.subarray(0, chars * 2).toString('utf16le').split('\0')[0]?.trim() ?? '';
}

function execQuick(cmd: string, args: string[], timeout = 1200): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, encoding: 'utf8', maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) resolve(null);
      else resolve(stdout.trim());
    });
  });
}

function sanitizeTitle(raw: string | null): string | null {
  if (!raw) return null;
  const title = raw.replace(/\s+/g, ' ').trim();
  if (!title || OWN_WINDOW_RE.test(title)) return null;
  return title.length > 80 ? `${title.slice(0, 77)}...` : title;
}

/**
 * Non-blocking cached probe for macOS & Linux so sync sensor reads never stall the event loop.
 * Strictly separates `refreshFullscreen()` from `refreshForeground()` so `privacyMode === true`
 * NEVER queries foreground window titles or application names!
 */
function createUnixSensors(): DesktopSensors {
  let cachedIdleMs: number | null = null;
  let cachedTitle: string | null = null;
  let cachedFullscreen = false;
  let lastIdleAt = 0;
  let lastFgAt = 0;
  let lastFsAt = 0;
  let idlePending = false;
  let fgPending = false;
  let fsPending = false;
  const TTL_MS = 4_000;

  const refreshIdle = () => {
    if (idlePending || Date.now() - lastIdleAt < TTL_MS) return;
    idlePending = true;
    lastIdleAt = Date.now();
    const task = process.platform === 'darwin'
      ? execQuick('ioreg', ['-c', 'IOHIDSystem']).then((out) => {
          const m = out?.match(/"HIDIdleTime"\s*=\s*(\d+)/);
          return m ? Math.floor(Number(m[1]) / 1_000_000) : null;
        })
      : execQuick('xprintidle', []).then((out) => {
          const n = out ? Number(out) : NaN;
          return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
        });
    void task.then((v) => { cachedIdleMs = v; }).finally(() => { idlePending = false; });
  };

  /** Fullscreen-only probe: NEVER reads window titles or application names (safe under `privacyMode === true`). */
  const refreshFullscreen = () => {
    if (fsPending || Date.now() - lastFsAt < TTL_MS) return;
    fsPending = true;
    lastFsAt = Date.now();
    const task = process.platform === 'darwin'
      ? execQuick('osascript', [
          '-e',
          'try\ntell application "System Events" to return (value of attribute "AXFullScreen" of front window of (first application process whose frontmost is true)) as string\non error\nreturn "false"\nend try',
        ]).then((out) => {
          cachedFullscreen = out?.trim().toLowerCase() === 'true';
        })
      : execQuick('xprop', ['-root', '_NET_ACTIVE_WINDOW']).then(async (rootOut) => {
          const id = rootOut?.match(/0x[0-9a-fA-F]+/)?.[0];
          if (!id || id === '0x0') { cachedFullscreen = false; return; }
          const stateOut = await execQuick('xprop', ['-id', id, '_NET_WM_STATE']);
          cachedFullscreen = Boolean(stateOut && stateOut.includes('_NET_WM_STATE_FULLSCREEN'));
        });
    void task.finally(() => { fsPending = false; });
  };

  /** Foreground title probe: ONLY triggered when `readForegroundSummary()` is called (i.e. `privacyMode === false`). */
  const refreshForeground = () => {
    if (fgPending || Date.now() - lastFgAt < TTL_MS) return;
    fgPending = true;
    lastFgAt = Date.now();
    const task = process.platform === 'darwin'
      ? execQuick('osascript', [
          '-e',
          'tell application "System Events" to return name of (first application process whose frontmost is true)',
        ]).then((out) => {
          cachedTitle = sanitizeTitle(out);
        })
      : execQuick('xdotool', ['getactivewindow', 'getwindowname']).then((out) => {
          cachedTitle = sanitizeTitle(out);
        });
    void task.finally(() => { fgPending = false; });
  };

  return {
    readForegroundSummary(): string | null {
      refreshForeground();
      return cachedTitle;
    },
    isFullscreenActive(): boolean {
      refreshFullscreen();
      return cachedFullscreen;
    },
    getSystemIdleMs(): number | null {
      refreshIdle();
      return cachedIdleMs;
    },
  };
}

export function createDesktopSensors(): DesktopSensors {
  if (process.platform !== 'win32') {
    return createUnixSensors();
  }

  const GWL_STYLE = -16;
  const WS_CAPTION = 0x00c00000;
  const MONITOR_DEFAULTTONEAREST = 2;
  const MONITORINFO_BYTES = 40;
  // QUNS_BUSY = 2, QUNS_RUNNING_D3D_FULL_SCREEN = 3, QUNS_PRESENTATION_MODE = 4
  const QUNS_FULLSCREEN_STATES = new Set([2, 3, 4]);

  return {
    readForegroundSummary(): string | null {
      const api = loadWin32();
      if (!api) return null;
      try {
        const hwnd = api.GetForegroundWindow();
        if (!hwnd || BigInt(hwnd) === 0n) return null;
        const clsBuf = Buffer.alloc(128);
        const clsLen = api.GetClassNameW(hwnd, clsBuf, 64);
        const cls = readUtf16(clsBuf, clsLen);
        if (DESKTOP_CLASSES.has(cls)) return null;

        const titleBuf = Buffer.alloc(512);
        const len = api.GetWindowTextW(hwnd, titleBuf, 256);
        return sanitizeTitle(readUtf16(titleBuf, len));
      } catch {
        return null;
      }
    },

    isFullscreenActive(): boolean {
      const api = loadWin32();
      if (!api) return false;
      try {
        // 1. OS notification state catches exclusive D3D fullscreen games & presentation mode directly
        if (api.SHQueryUserNotificationState) {
          const stateBuf = Buffer.alloc(4);
          const hr = api.SHQueryUserNotificationState(stateBuf);
          if (hr === 0 && QUNS_FULLSCREEN_STATES.has(stateBuf.readInt32LE(0))) {
            return true;
          }
        }
        // 2. Borderless fullscreen monitor coverage check (strict WS_CAPTION = WS_BORDER | WS_DLGFRAME)
        const hwnd = api.GetForegroundWindow();
        if (!hwnd || BigInt(hwnd) === 0n) return false;
        const clsBuf = Buffer.alloc(128);
        const clsLen = api.GetClassNameW(hwnd, clsBuf, 64);
        if (DESKTOP_CLASSES.has(readUtf16(clsBuf, clsLen))) return false;

        const style = api.GetWindowLongW(hwnd, GWL_STYLE);
        // Only reject standard captioned windows (both WS_BORDER and WS_DLGFRAME set); borderless fullscreen games may retain WS_BORDER
        if ((style & WS_CAPTION) === WS_CAPTION) return false;

        const monitor = api.MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if (!monitor || BigInt(monitor) === 0n) return false;
        const rect = Buffer.alloc(16);
        const info = Buffer.alloc(MONITORINFO_BYTES);
        info.writeUInt32LE(MONITORINFO_BYTES, 0);
        if (!api.GetWindowRect(hwnd, rect) || !api.GetMonitorInfoW(monitor, info)) return false;
        return rect.readInt32LE(0) <= info.readInt32LE(4)
          && rect.readInt32LE(4) <= info.readInt32LE(8)
          && rect.readInt32LE(8) >= info.readInt32LE(12)
          && rect.readInt32LE(12) >= info.readInt32LE(16);
      } catch {
        return false;
      }
    },

    getSystemIdleMs(): number | null {
      const api = loadWin32();
      if (!api) return null;
      try {
        const lii = Buffer.alloc(8);
        lii.writeUInt32LE(8, 0);
        if (!api.GetLastInputInfo(lii)) return null;
        const lastTick = lii.readUInt32LE(4);
        const nowTick = api.GetTickCount() >>> 0;
        return (nowTick - lastTick) >>> 0;
      } catch {
        return null;
      }
    },
  };
}
