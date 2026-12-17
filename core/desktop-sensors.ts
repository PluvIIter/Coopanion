/**
 * Lightweight, privacy-respecting desktop activity, gamepad & scene sensors for the Proactive Engine.
 *
 * - Windows (`win32`): Win32 `user32.dll` / `kernel32.dll` / `shell32.dll` / `xinput1_4.dll` / `winmm.dll` via `koffi`
 *   (zero process spawn):
 *   - Keyboard & mouse idle via `GetLastInputInfo` + `GetTickCount`
 *   - Gamepad activity via `XInputGetState` (controllers 0–3) with `joyGetPosEx` DirectInput fallback
 *   - Sliding-window input intensity (`idle` | `low` | `medium` | `intense`) via a 1 Hz in-memory ring buffer
 *   - Exact fullscreen kind (`d3d_game` | `presentation` | `borderless` | `none`) via `SHQueryUserNotificationState` + monitor bounds
 *   - Foreground window title + executable name/path via `QueryFullProcessImageNameW` (ONLY when `includeTitle === true`)
 * - macOS (`darwin`) & Linux (`linux`): non-blocking background cached refresh (never blocks event loop).
 *
 * Privacy invariant:
 * - Window title and executable path are NEVER queried when `includeTitle === false` (`privacyMode === true`).
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename } from 'node:path';
import type {
  ForegroundWindowInfo,
  FullscreenKind,
  InputActivitySnapshot,
  InputIntensityLevel,
} from 'companion-proactive';

const require = createRequire(import.meta.url);

export interface DesktopSensors {
  /** Starts lightweight 1 Hz background input/gamepad intensity sampler (idempotent). */
  start(): void;
  /** Stops background sampler cleanly on shutdown. */
  stop(): void;
  /** Returns a brief sanitized foreground window title (excluding desktop/own windows), or null. */
  readForegroundSummary(): string | null;
  /** Returns structured foreground window info; strictly omits title/process when `includeTitle === false`. */
  readForegroundWindow(includeTitle: boolean): ForegroundWindowInfo;
  /** Returns true when a fullscreen app/game/presentation covers the foreground monitor. */
  isFullscreenActive(): boolean;
  /** Returns combined milliseconds since the last keyboard/mouse/gamepad input, or null if unavailable. */
  getSystemIdleMs(): number | null;
  /** Returns combined input activity snapshot (keyboard + mouse + gamepad + intensity within `windowSec`). */
  readInputActivity(windowSec?: number): InputActivitySnapshot;
}

const DESKTOP_CLASSES = new Set([
  'Progman',
  'WorkerW',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'Windows.UI.Core.CoreWindow',
]);
const OWN_WINDOW_RE = /^(?:coopanion|desktop pet|electron)$/i;
const GAMEPAD_ACTIVE_WINDOW_MS = 90_000;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const JOY_RETURNALL = 0x000000ff;

interface Win32Api {
  GetForegroundWindow(): bigint | number;
  GetWindowTextW(hwnd: bigint | number, buf: Buffer, maxCount: number): number;
  GetWindowLongW(hwnd: bigint | number, index: number): number;
  GetClassNameW(hwnd: bigint | number, buf: Buffer, max: number): number;
  GetWindowRect(hwnd: bigint | number, rect: Buffer): number;
  MonitorFromWindow(hwnd: bigint | number, flags: number): bigint | number;
  GetMonitorInfoW(monitor: bigint | number, info: Buffer): number;
  GetWindowThreadProcessId(hwnd: bigint | number, pidOut: Buffer): number;
  GetLastInputInfo(plii: Buffer): number;
  GetTickCount(): number;
  OpenProcess(access: number, inherit: number, pid: number): bigint | number;
  QueryFullProcessImageNameW(handle: bigint | number, flags: number, buf: Buffer, sizeInOut: Buffer): number;
  CloseHandle(handle: bigint | number): number;
  SHQueryUserNotificationState?: (stateOut: Buffer) => number;
  XInputGetState?: (userIndex: number, stateOut: Buffer) => number;
  joyGetPosEx?: (joyId: number, infoOut: Buffer) => number;
}

let cachedWin32: Win32Api | null | undefined;
let loggedLoadFailure = false;

function requireKoffi(): { load(lib: string): { func(sig: string): (...args: unknown[]) => unknown } } {
  try {
    return require('koffi') as { load(lib: string): { func(sig: string): (...args: unknown[]) => unknown } };
  } catch (rootErr) {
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
    // Opt into Per-Monitor V2 DPI awareness so GetWindowRect / GetMonitorInfoW return matching physical pixels on multi-DPI setups
    try {
      const setDpi = user32.func('int __stdcall SetProcessDpiAwarenessContext(intptr_t value)') as (ctx: number) => number;
      setDpi(-4); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
    } catch { /* ignore on older Windows builds or if already set */ }
    let queryNotif: Win32Api['SHQueryUserNotificationState'];
    try {
      const shell32 = koffi.load('shell32.dll');
      queryNotif = shell32.func('int32_t __stdcall SHQueryUserNotificationState(void *pquns)') as Win32Api['SHQueryUserNotificationState'];
    } catch {
      queryNotif = undefined;
    }
    let xinputGetState: Win32Api['XInputGetState'];
    for (const dll of ['xinput1_4.dll', 'xinput1_3.dll', 'xinput9_1_0.dll']) {
      try {
        const mod = koffi.load(dll);
        xinputGetState = mod.func('uint32_t __stdcall XInputGetState(uint32_t dwUserIndex, void *pState)') as Win32Api['XInputGetState'];
        break;
      } catch { /* try next XInput version */ }
    }
    let joyGetPosEx: Win32Api['joyGetPosEx'];
    try {
      const winmm = koffi.load('winmm.dll');
      joyGetPosEx = winmm.func('uint32_t __stdcall joyGetPosEx(uint32_t uJoyID, void *pji)') as Win32Api['joyGetPosEx'];
    } catch {
      joyGetPosEx = undefined;
    }

    cachedWin32 = {
      GetForegroundWindow: user32.func('intptr_t __stdcall GetForegroundWindow()') as Win32Api['GetForegroundWindow'],
      GetWindowTextW: user32.func('int __stdcall GetWindowTextW(intptr_t hwnd, void *buf, int maxCount)') as Win32Api['GetWindowTextW'],
      GetWindowLongW: user32.func('int32_t __stdcall GetWindowLongW(intptr_t hwnd, int index)') as Win32Api['GetWindowLongW'],
      GetClassNameW: user32.func('int __stdcall GetClassNameW(intptr_t hwnd, void *buf, int max)') as Win32Api['GetClassNameW'],
      GetWindowRect: user32.func('int __stdcall GetWindowRect(intptr_t hwnd, void *rect)') as Win32Api['GetWindowRect'],
      MonitorFromWindow: user32.func('intptr_t __stdcall MonitorFromWindow(intptr_t hwnd, uint32_t flags)') as Win32Api['MonitorFromWindow'],
      GetMonitorInfoW: user32.func('int __stdcall GetMonitorInfoW(intptr_t monitor, void *info)') as Win32Api['GetMonitorInfoW'],
      GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hwnd, void *lpdwProcessId)') as Win32Api['GetWindowThreadProcessId'],
      GetLastInputInfo: user32.func('int __stdcall GetLastInputInfo(void *plii)') as Win32Api['GetLastInputInfo'],
      GetTickCount: kernel32.func('uint32_t __stdcall GetTickCount()') as Win32Api['GetTickCount'],
      OpenProcess: kernel32.func('intptr_t __stdcall OpenProcess(uint32_t dwDesiredAccess, int bInheritHandle, uint32_t dwProcessId)') as Win32Api['OpenProcess'],
      QueryFullProcessImageNameW: kernel32.func('int __stdcall QueryFullProcessImageNameW(intptr_t hProcess, uint32_t dwFlags, void *lpExeName, void *lpdwSize)') as Win32Api['QueryFullProcessImageNameW'],
      CloseHandle: kernel32.func('int __stdcall CloseHandle(intptr_t hObject)') as Win32Api['CloseHandle'],
      SHQueryUserNotificationState: queryNotif,
      XInputGetState: xinputGetState,
      joyGetPosEx,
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

function computeIntensity(activeTicks: number, windowSec: number): InputIntensityLevel {
  const ratio = activeTicks / Math.max(1, windowSec);
  if (activeTicks === 0) return 'idle';
  if (ratio >= 0.65) return 'intense';
  if (ratio >= 0.25) return 'medium';
  return 'low';
}

/**
 * Non-blocking cached probe for macOS & Linux so sync sensor reads never stall the event loop.
 * Strictly separates `refreshFullscreen()` from `refreshForeground()` so `privacyMode === true`
 * NEVER queries foreground window titles or application names!
 */
function createUnixSensors(): DesktopSensors {
  let cachedIdleMs: number | null = null;
  let cachedTitle: string | null = null;
  let cachedProc: string | null = null;
  let cachedFullscreen = false;
  let lastIdleAt = 0;
  let lastFgAt = 0;
  let lastFsAt = 0;
  let idlePending = false;
  let fgPending = false;
  let fsPending = false;
  const TTL_MS = 3_500;
  const activeTimestamps: number[] = [];
  let timer: ReturnType<typeof setInterval> | null = null;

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
    void task.then((v) => {
      cachedIdleMs = v;
      if (v !== null && v < 4_500) {
        const now = Date.now();
        activeTimestamps.push(now);
        while (activeTimestamps.length > 0 && now - activeTimestamps[0]! > 120_000) activeTimestamps.shift();
      }
    }).finally(() => { idlePending = false; });
  };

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

  const refreshForeground = () => {
    if (fgPending || Date.now() - lastFgAt < TTL_MS) return;
    fgPending = true;
    lastFgAt = Date.now();
    const task = process.platform === 'darwin'
      ? execQuick('osascript', [
          '-e',
          'tell application "System Events"\nset p to first application process whose frontmost is true\nset n to name of p\ntry\nset t to name of front window of p\non error\nset t to ""\nend try\nreturn n & linefeed & t\nend tell',
        ]).then((out) => {
          const lines = (out ?? '').split(/\r?\n/);
          const proc = lines[0]?.trim() || null;
          const winTitle = lines[1]?.trim() || proc;
          cachedProc = proc && !OWN_WINDOW_RE.test(proc) ? proc : null;
          cachedTitle = sanitizeTitle(winTitle);
        })
      : Promise.all([
          execQuick('xdotool', ['getactivewindow', 'getwindowname']),
          execQuick('xdotool', ['getactivewindow', 'getwindowpid']),
        ]).then(async ([winName, pidOut]) => {
          cachedTitle = sanitizeTitle(winName);
          const pid = pidOut ? Number(pidOut.trim()) : NaN;
          if (Number.isInteger(pid) && pid > 0) {
            const comm = await readFile(`/proc/${pid}/comm`, 'utf8').then((s) => s.trim()).catch(() => '');
            cachedProc = comm && !OWN_WINDOW_RE.test(comm) ? comm : null;
          } else {
            cachedProc = null;
          }
        });
    void task.finally(() => { fgPending = false; });
  };

  return {
    start() {
      if (timer) return;
      refreshIdle();
      timer = setInterval(refreshIdle, 4_000);
      timer.unref();
    },
    stop() {
      if (timer) { clearInterval(timer); timer = null; }
    },
    readForegroundSummary(): string | null {
      refreshForeground();
      return cachedTitle;
    },
    readForegroundWindow(includeTitle: boolean): ForegroundWindowInfo {
      refreshFullscreen();
      if (includeTitle) refreshForeground();
      return {
        title: includeTitle ? cachedTitle : null,
        processName: includeTitle ? cachedProc : null,
        processPath: null,
        fullscreen: cachedFullscreen,
        fullscreenKind: cachedFullscreen ? 'borderless' : 'none',
      };
    },
    isFullscreenActive(): boolean {
      refreshFullscreen();
      return cachedFullscreen;
    },
    getSystemIdleMs(): number | null {
      refreshIdle();
      return cachedIdleMs;
    },
    readInputActivity(windowSec = 30): InputActivitySnapshot {
      refreshIdle();
      const clampedSec = Math.max(10, Math.min(120, Math.round(windowSec)));
      const cutoff = Date.now() - clampedSec * 1000;
      const ticks = activeTimestamps.filter((t) => t >= cutoff).length;
      return {
        idleMs: cachedIdleMs,
        keyboardMouseIdleMs: cachedIdleMs,
        gamepadIdleMs: null,
        gamepadActive: false,
        intensity: computeIntensity(ticks * 4, clampedSec),
        activeTicksInWindow: ticks,
        windowSec: clampedSec,
      };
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
  const QUNS_BUSY = 2;
  const QUNS_D3D_FULLSCREEN = 3;
  const QUNS_PRESENTATION = 4;

  // Gamepad tracking state (XInput packet numbers + DirectInput fallback hash)
  const lastXInputPackets = new Map<number, number>();
  const lastJoySignatures = new Map<number, string>();
  let lastGamepadActivityAt = 0;

  // 1 Hz sliding activity bucket timestamps (epoch ms, kept up to 120s)
  const activeSeconds: number[] = [];
  let lastSampledBucket = 0;
  let samplerTimer: ReturnType<typeof setInterval> | null = null;

  const readKbMouseIdleMs = (api: Win32Api): number | null => {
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
  };

  const recordActiveSecond = (nowMs: number) => {
    const bucket = Math.floor(nowMs / 1000);
    if (bucket === lastSampledBucket) return;
    lastSampledBucket = bucket;
    activeSeconds.push(nowMs);
    while (activeSeconds.length > 0 && nowMs - activeSeconds[0]! > 120_000) {
      activeSeconds.shift();
    }
  };

  const pollGamepads = (api: Win32Api, nowMs: number): boolean => {
    let sawChange = false;

    // 1. XInput (Xbox / Steam Input / DS4Windows controllers 0..3)
    if (api.XInputGetState) {
      const stateBuf = Buffer.alloc(16);
      for (let i = 0; i < 4; i++) {
        try {
          if (api.XInputGetState(i, stateBuf) === 0) {
            const packet = stateBuf.readUInt32LE(0);
            const prev = lastXInputPackets.get(i);
            if (prev !== undefined && prev !== packet) {
              sawChange = true;
            }
            lastXInputPackets.set(i, packet);
          } else {
            lastXInputPackets.delete(i);
          }
        } catch { /* ignore individual slot errors */ }
      }
    }

    // 2. DirectInput / legacy winmm `joyGetPosEx` (always polled so signatures stay current and never spike on release)
    if (api.joyGetPosEx) {
      // Center deadzone (±4096 around 32768) + centered quantization prevents ±1 LSB resting ADC noise from resetting AFK
      const quantAxis = (raw: number): number => (Math.abs(raw - 32768) < 4096 ? 16 : ((raw + 1024) >>> 11));
      const joyBuf = Buffer.alloc(52);
      for (let i = 0; i < 4; i++) {
        try {
          joyBuf.fill(0);
          joyBuf.writeUInt32LE(52, 0); // dwSize
          joyBuf.writeUInt32LE(JOY_RETURNALL, 4); // dwFlags
          if (api.joyGetPosEx(i, joyBuf) === 0) {
            const x = quantAxis(joyBuf.readUInt32LE(8));
            const y = quantAxis(joyBuf.readUInt32LE(12));
            const z = quantAxis(joyBuf.readUInt32LE(16));
            const r = quantAxis(joyBuf.readUInt32LE(20));
            const u = quantAxis(joyBuf.readUInt32LE(24));
            const v = quantAxis(joyBuf.readUInt32LE(28));
            const buttons = joyBuf.readUInt32LE(32);
            const pov = joyBuf.readUInt32LE(40);
            const sig = `${x}:${y}:${z}:${r}:${u}:${v}:${buttons}:${pov}`;
            const prev = lastJoySignatures.get(i);
            if (prev !== undefined && prev !== sig) {
              sawChange = true;
            }
            lastJoySignatures.set(i, sig);
          } else {
            lastJoySignatures.delete(i);
          }
        } catch { /* ignore */ }
      }
    }

    if (sawChange) {
      lastGamepadActivityAt = nowMs;
      recordActiveSecond(nowMs);
    }
    return sawChange;
  };

  const sampleOnce = () => {
    const api = loadWin32();
    if (!api) return;
    const nowMs = Date.now();
    const kbIdle = readKbMouseIdleMs(api);
    const padMoved = pollGamepads(api, nowMs);
    const padRecent = lastGamepadActivityAt > 0 && nowMs - lastGamepadActivityAt < 1200;
    if ((kbIdle !== null && kbIdle < 1200) || padMoved || padRecent) {
      recordActiveSecond(nowMs);
    }
  };

  const detectFullscreenKind = (api: Win32Api, hwnd: bigint | number): FullscreenKind => {
    if (api.SHQueryUserNotificationState) {
      const stateBuf = Buffer.alloc(4);
      const hr = api.SHQueryUserNotificationState(stateBuf);
      if (hr === 0) {
        const st = stateBuf.readInt32LE(0);
        if (st === QUNS_D3D_FULLSCREEN) return 'd3d_game';
        if (st === QUNS_PRESENTATION) return 'presentation';
        if (st === QUNS_BUSY) return 'borderless';
      }
    }
    if (!hwnd || BigInt(hwnd) === 0n) return 'none';
    const clsBuf = Buffer.alloc(128);
    const clsLen = api.GetClassNameW(hwnd, clsBuf, 64);
    if (DESKTOP_CLASSES.has(readUtf16(clsBuf, clsLen))) return 'none';

    const style = api.GetWindowLongW(hwnd, GWL_STYLE);
    if ((style & WS_CAPTION) === WS_CAPTION) return 'none';

    const monitor = api.MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    if (!monitor || BigInt(monitor) === 0n) return 'none';
    const rect = Buffer.alloc(16);
    const info = Buffer.alloc(MONITORINFO_BYTES);
    info.writeUInt32LE(MONITORINFO_BYTES, 0);
    if (!api.GetWindowRect(hwnd, rect) || !api.GetMonitorInfoW(monitor, info)) return 'none';
    const covers = rect.readInt32LE(0) <= info.readInt32LE(4)
      && rect.readInt32LE(4) <= info.readInt32LE(8)
      && rect.readInt32LE(8) >= info.readInt32LE(12)
      && rect.readInt32LE(12) >= info.readInt32LE(16);
    return covers ? 'borderless' : 'none';
  };

  const readProcessPath = (api: Win32Api, hwnd: bigint | number): { processName: string | null; processPath: string | null } => {
    try {
      const pidBuf = Buffer.alloc(4);
      api.GetWindowThreadProcessId(hwnd, pidBuf);
      const pid = pidBuf.readUInt32LE(0);
      if (!pid) return { processName: null, processPath: null };
      const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
      if (!handle || BigInt(handle) === 0n) return { processName: null, processPath: null };
      try {
        const pathBuf = Buffer.alloc(1024);
        const sizeBuf = Buffer.alloc(4);
        sizeBuf.writeUInt32LE(512, 0);
        if (!api.QueryFullProcessImageNameW(handle, 0, pathBuf, sizeBuf)) {
          return { processName: null, processPath: null };
        }
        const chars = sizeBuf.readUInt32LE(0);
        const fullPath = readUtf16(pathBuf, chars);
        if (!fullPath) return { processName: null, processPath: null };
        const exe = basename(fullPath);
        if (OWN_WINDOW_RE.test(exe.replace(/\.exe$/i, ''))) {
          return { processName: null, processPath: null };
        }
        return { processName: exe || null, processPath: fullPath };
      } finally {
        api.CloseHandle(handle);
      }
    } catch {
      return { processName: null, processPath: null };
    }
  };

  const readInputActivity = (windowSec = 30): InputActivitySnapshot => {
    const api = loadWin32();
    const clampedSec = Math.max(10, Math.min(120, Math.round(windowSec)));
    if (!api) {
      return {
        idleMs: null,
        keyboardMouseIdleMs: null,
        gamepadIdleMs: null,
        gamepadActive: false,
        intensity: 'idle',
        activeTicksInWindow: 0,
        windowSec: clampedSec,
      };
    }
    const nowMs = Date.now();
    const kbIdle = readKbMouseIdleMs(api);
    pollGamepads(api, nowMs);
    const gamepadIdleMs = lastGamepadActivityAt > 0 ? Math.max(0, nowMs - lastGamepadActivityAt) : null;
    const gamepadActive = gamepadIdleMs !== null && gamepadIdleMs <= GAMEPAD_ACTIVE_WINDOW_MS;
    const idleMs = kbIdle === null
      ? gamepadIdleMs
      : (gamepadIdleMs === null ? kbIdle : Math.min(kbIdle, gamepadIdleMs));
    const cutoff = nowMs - clampedSec * 1000;
    const ticks = activeSeconds.filter((t) => t >= cutoff).length;
    return {
      idleMs,
      keyboardMouseIdleMs: kbIdle,
      gamepadIdleMs,
      gamepadActive,
      intensity: computeIntensity(ticks, clampedSec),
      activeTicksInWindow: ticks,
      windowSec: clampedSec,
    };
  };

  return {
    start() {
      if (samplerTimer) return;
      sampleOnce();
      samplerTimer = setInterval(sampleOnce, 1_000);
      samplerTimer.unref();
    },
    stop() {
      if (samplerTimer) {
        clearInterval(samplerTimer);
        samplerTimer = null;
      }
    },
    readForegroundSummary(): string | null {
      return this.readForegroundWindow(true).title;
    },
    readForegroundWindow(includeTitle: boolean): ForegroundWindowInfo {
      const api = loadWin32();
      if (!api) {
        return { title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' };
      }
      try {
        const hwnd = api.GetForegroundWindow();
        const fsKind = detectFullscreenKind(api, hwnd);
        const fullscreen = fsKind !== 'none';
        if (!includeTitle || !hwnd || BigInt(hwnd) === 0n) {
          return { title: null, processName: null, processPath: null, fullscreen, fullscreenKind: fsKind };
        }
        const clsBuf = Buffer.alloc(128);
        const clsLen = api.GetClassNameW(hwnd, clsBuf, 64);
        if (DESKTOP_CLASSES.has(readUtf16(clsBuf, clsLen))) {
          return { title: null, processName: null, processPath: null, fullscreen, fullscreenKind: fsKind };
        }
        const titleBuf = Buffer.alloc(512);
        const len = api.GetWindowTextW(hwnd, titleBuf, 256);
        const title = sanitizeTitle(readUtf16(titleBuf, len));
        const { processName, processPath } = readProcessPath(api, hwnd);
        return { title, processName, processPath, fullscreen, fullscreenKind: fsKind };
      } catch {
        return { title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' };
      }
    },
    isFullscreenActive(): boolean {
      const api = loadWin32();
      if (!api) return false;
      try {
        const hwnd = api.GetForegroundWindow();
        return detectFullscreenKind(api, hwnd) !== 'none';
      } catch {
        return false;
      }
    },
    getSystemIdleMs(): number | null {
      return readInputActivity(30).idleMs;
    },
    readInputActivity,
  };
}
