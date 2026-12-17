/**
 * Lightweight, privacy-respecting desktop activity & anti-disturb sensors for the Proactive Engine.
 *
 * Uses Win32 `user32.dll` / `kernel32.dll` via `koffi` (already bundled with Coopanion) on Windows,
 * and degrades gracefully to `null` / `false` on other platforms or headless test environments.
 *
 * Privacy invariant:
 * - `readForegroundSummary()` is called ONLY by `ProactiveEngine` when `privacyMode === false`.
 * - Never captures screenshots or keystrokes; reads only the active window title (max 80 chars).
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export interface DesktopSensors {
  /** Returns a brief sanitized foreground window title (excluding desktop/own windows), or null. */
  readForegroundSummary(): string | null;
  /** Returns true when a borderless fullscreen app/game covers the foreground monitor. */
  isFullscreenActive(): boolean;
  /** Returns milliseconds since the last OS keyboard/mouse input, or null if unavailable. */
  getSystemIdleMs(): number | null;
}

const DESKTOP_CLASSES = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd']);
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
}

let cachedWin32: Win32Api | null | undefined;

function loadWin32(): Win32Api | null {
  if (cachedWin32 !== undefined) return cachedWin32;
  if (process.platform !== 'win32') {
    cachedWin32 = null;
    return null;
  }
  try {
    const koffi = require('koffi') as { load(lib: string): { func(sig: string): (...args: unknown[]) => unknown } };
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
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
    };
  } catch {
    cachedWin32 = null;
  }
  return cachedWin32;
}

function readUtf16(buf: Buffer, chars: number): string {
  if (chars <= 0) return '';
  return buf.subarray(0, chars * 2).toString('utf16le').split('\0')[0]?.trim() ?? '';
}

export function createDesktopSensors(): DesktopSensors {
  const GWL_STYLE = -16;
  const WS_CAPTION = 0x00c00000;
  const MONITOR_DEFAULTTONEAREST = 2;
  const MONITORINFO_BYTES = 40;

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
        const title = readUtf16(titleBuf, len).replace(/\s+/g, ' ').trim();
        if (!title || OWN_WINDOW_RE.test(title)) return null;
        return title.length > 80 ? `${title.slice(0, 77)}...` : title;
      } catch {
        return null;
      }
    },

    isFullscreenActive(): boolean {
      const api = loadWin32();
      if (!api) return false;
      try {
        const hwnd = api.GetForegroundWindow();
        if (!hwnd || BigInt(hwnd) === 0n) return false;
        // Fullscreen games/videos clear the window caption bar
        if ((api.GetWindowLongW(hwnd, GWL_STYLE) & WS_CAPTION) !== 0) return false;
        const clsBuf = Buffer.alloc(128);
        const clsLen = api.GetClassNameW(hwnd, clsBuf, 64);
        if (DESKTOP_CLASSES.has(readUtf16(clsBuf, clsLen))) return false;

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
