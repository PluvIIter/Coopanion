/**
 * Electron main-process screen screenshot & rolling memory video ring-buffer controller.
 * - Single-frame screenshot via `desktopCapturer.getSources()` targeting the active display (cursor monitor).
 * - Optional rolling video buffer via a single lazily-created hidden `BrowserWindow` (`vision-recorder.html`)
 *   running staggered dual `MediaRecorder` + canvas JPEG keyframes strictly in RAM.
 *   Follows active display changes cleanly while running, guards IPC senders, handles load failures,
 *   and destroys immediately whenever disabled, on Core exit, or on app quit (zero overhead when off).
 */
const { BrowserWindow, desktopCapturer, ipcMain, screen } = require('electron');
const { join } = require('node:path');

let winFgReader = null;
let winFgInitAttempted = false;
let lastExternalDisplayId = null;

/**
 * Returns the center point (physical screen px) of the active foreground window on Windows,
 * `{ self: true }` when Coopanion itself owns the foreground window, or `null` otherwise.
 */
function getWinForegroundCenterPx() {
  if (process.platform !== 'win32') return null;
  if (!winFgInitAttempted) {
    winFgInitAttempted = true;
    try {
      const koffi = require('koffi');
      const user32 = koffi.load('user32.dll');
      const GetForegroundWindow = user32.func('void *GetForegroundWindow()');
      const GetWindowRect = user32.func('bool GetWindowRect(void *hWnd, _Out_ uint8_t *lpRect)');
      const GetWindowThreadProcessId = user32.func('uint32 GetWindowThreadProcessId(void *hWnd, _Out_ uint8_t *lpdwProcessId)');
      const IsIconic = user32.func('bool IsIconic(void *hWnd)');
      const rect = Buffer.alloc(16);
      const pidBuf = Buffer.alloc(4);
      winFgReader = () => {
        const hwnd = GetForegroundWindow();
        if (!hwnd || IsIconic(hwnd)) return null;
        pidBuf.fill(0);
        GetWindowThreadProcessId(hwnd, pidBuf);
        if (pidBuf.readUInt32LE(0) === process.pid) return { self: true };
        if (!GetWindowRect(hwnd, rect)) return null;
        const left = rect.readInt32LE(0);
        const top = rect.readInt32LE(4);
        const right = rect.readInt32LE(8);
        const bottom = rect.readInt32LE(12);
        if (right <= left || bottom <= top) return null;
        return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) };
      };
    } catch {
      winFgReader = null;
    }
  }
  try {
    return winFgReader ? winFgReader() : null;
  } catch {
    return null;
  }
}

function getTargetDisplay(fallbackDisplayId = null) {
  try {
    const fg = getWinForegroundCenterPx();
    if (fg && !fg.self) {
      const dip = typeof screen.screenToDipPoint === 'function' ? screen.screenToDipPoint(fg) : fg;
      const d = screen.getDisplayNearestPoint(dip);
      if (d) {
        lastExternalDisplayId = String(d.id);
        return d;
      }
    }
    if (fg && fg.self) {
      const displays = typeof screen.getAllDisplays === 'function' ? screen.getAllDisplays() : [];
      const preferId = lastExternalDisplayId ?? fallbackDisplayId;
      if (preferId !== null && preferId !== undefined) {
        const remembered = displays.find((d) => String(d.id) === String(preferId));
        if (remembered) return remembered;
      }
      if (displays.length > 1) {
        const pt = screen.getCursorScreenPoint();
        const cursorDisp = screen.getDisplayNearestPoint(pt);
        const other = displays.find((d) => !cursorDisp || d.id !== cursorDisp.id);
        if (other) return other;
      }
      return screen.getPrimaryDisplay() || displays[0] || null;
    }
    const pt = screen.getCursorScreenPoint();
    return screen.getDisplayNearestPoint(pt) || screen.getPrimaryDisplay();
  } catch {
    return null;
  }
}

function pickActiveDisplaySource(sources, fallbackDisplayId = null) {
  if (!Array.isArray(sources) || sources.length === 0) return null;
  try {
    const target = getTargetDisplay(fallbackDisplayId);
    if (target) {
      const targetId = String(target.id);
      const matched = sources.find((s) => s.display_id && String(s.display_id) === targetId);
      if (matched) return matched;
      // Fallback when `display_id` is empty on X11/Wayland/virtual monitors: align by display index
      const displays = screen.getAllDisplays();
      const idx = displays.findIndex((d) => d.id === target.id);
      if (idx >= 0 && idx < sources.length) return sources[idx];
    }
  } catch { /* fall back to primary / first source */ }
  return sources[0] ?? null;
}

function createVisionCapture(opts = {}) {
  let win = null;
  let winReady = false;
  let disposed = false;
  let lastConfig = null;
  let activeSourceId = null;
  let activeDisplayId = null;
  let pendingDisplayId = null;
  let pendingDisplayHits = 0;
  let displayFollowTimer = null;
  let displaySwitchInFlight = false;
  let configSeq = 0;
  let activeHostSeq = 0;
  let state = { running: false, error: null };
  let clipSeq = 0;
  const pendingClips = new Map();
  let stateListener = typeof opts.onStateChange === 'function' ? opts.onStateChange : null;

  const setState = (next) => {
    const normalized = { running: Boolean(next?.running), error: next?.error ? String(next.error) : null };
    if (normalized.running === state.running && normalized.error === state.error) return;
    state = normalized;
    try { stateListener?.({ ...state }); } catch { /* ignore listener failure */ }
  };

  const onClipReply = (ev, payload) => {
    if (!win || win.isDestroyed() || ev.sender !== win.webContents) return;
    const entry = pendingClips.get(payload?.id);
    if (!entry) return;
    pendingClips.delete(payload.id);
    clearTimeout(entry.timer);
    const { id: _internalId, ...result } = payload;
    entry.resolve(result);
  };

  const onState = (ev, next) => {
    if (!win || win.isDestroyed() || ev.sender !== win.webContents) return;
    if (typeof next?.hostSeq === 'number' && next.hostSeq !== activeHostSeq) return;
    if (!next?.running && next?.error) {
      destroyRecorder(String(next.error));
      return;
    }
    setState(next);
  };

  ipcMain.on('vision:clip-reply', onClipReply);
  ipcMain.on('vision:state', onState);

  async function pickActiveSource() {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 0, height: 0 },
    });
    const picked = pickActiveDisplaySource(sources, activeDisplayId);
    if (!picked) return { sourceId: null, displayId: null };
    const displayId = picked.display_id ? String(picked.display_id) : getCursorDisplayId();
    return { sourceId: picked.id ?? null, displayId };
  }

  async function captureScreenshot(reqOpts = {}) {
    if (disposed) return { ok: false, error: '截屏服务已关闭' };
    try {
      const maxWidth = Math.max(320, Math.min(1920, Number(reqOpts.maxWidth) || 1280));
      const maxHeight = Math.max(180, Math.min(1080, Number(reqOpts.maxHeight) || 720));
      const quality = Math.max(40, Math.min(95, Number(reqOpts.quality) || 75));
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: maxWidth, height: maxHeight },
      });
      const picked = pickActiveDisplaySource(sources, activeDisplayId);
      if (!picked || picked.thumbnail.isEmpty()) {
        return { ok: false, error: '未获取到桌面画面（请检查系统录屏权限）' };
      }
      const size = picked.thumbnail.getSize();
      const jpeg = picked.thumbnail.toJPEG(quality);
      const out = {
        ok: true,
        jpegBase64: jpeg.toString('base64'),
        width: size.width,
        height: size.height,
      };
      if (reqOpts.includeLumaGrid) {
        try {
          const small = picked.thumbnail.resize({ width: 16, height: 9, quality: 'good' });
          const bmp = small.toBitmap();
          const pxCount = 16 * 9;
          if (bmp && bmp.length >= pxCount * 4) {
            const grid = Buffer.allocUnsafe(pxCount);
            for (let i = 0; i < pxCount; i += 1) {
              const off = i * 4;
              const b = bmp[off];
              const g = bmp[off + 1];
              const r = bmp[off + 2];
              grid[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
            }
            out.lumaGridBase64 = grid.toString('base64');
          }
        } catch { /* luma grid is best-effort */ }
      }
      return out;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  function getCursorDisplayId() {
    const d = getTargetDisplay(activeDisplayId);
    return d ? String(d.id) : null;
  }

  function clearDisplayFollowTimer() {
    if (displayFollowTimer) {
      clearInterval(displayFollowTimer);
      displayFollowTimer = null;
    }
    pendingDisplayId = null;
    pendingDisplayHits = 0;
    displaySwitchInFlight = false;
  }

  function destroyRecorder(error = null) {
    ++configSeq;
    activeHostSeq = configSeq;
    clearDisplayFollowTimer();
    const target = win;
    win = null;
    winReady = false;
    activeSourceId = null;
    activeDisplayId = null;
    setState({ running: false, error });
    if (target && !target.isDestroyed()) {
      try { target.destroy(); } catch { /* ignore */ }
    }
    for (const [, entry] of pendingClips) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: error || '后台环形录屏已关闭' });
    }
    pendingClips.clear();
  }

  function ensureDisplayFollowTimer() {
    if (displayFollowTimer) return;
    // Only active while rolling video is ON; switches recorder cleanly after sustained multi-monitor focus change
    displayFollowTimer = setInterval(() => {
      if (disposed || !win || win.isDestroyed() || !winReady || !lastConfig?.enabled) {
        clearDisplayFollowTimer();
        return;
      }
      // Skip desktopCapturer enumeration completely on single-monitor setups or while a clip capture is in flight
      let displays;
      try { displays = screen.getAllDisplays(); } catch { return; }
      if (!Array.isArray(displays) || displays.length <= 1 || pendingClips.size > 0) {
        pendingDisplayId = null;
        pendingDisplayHits = 0;
        return;
      }
      const curDisplayId = getCursorDisplayId();
      if (!curDisplayId || curDisplayId === activeDisplayId) {
        pendingDisplayId = null;
        pendingDisplayHits = 0;
        return;
      }
      // Debounce across 2 consecutive ticks (10s) so brief cursor crossings never flush the 15s RAM ring buffer
      if (curDisplayId === pendingDisplayId) {
        pendingDisplayHits += 1;
      } else {
        pendingDisplayId = curDisplayId;
        pendingDisplayHits = 1;
      }
      if (pendingDisplayHits < 2 || displaySwitchInFlight) return;
      const seq = configSeq;
      const targetDisplayId = curDisplayId;
      displaySwitchInFlight = true;
      void pickActiveSource().then(({ sourceId: nextId, displayId: nextDisplayId }) => {
        if (disposed || seq !== configSeq || !win || win.isDestroyed() || !winReady || !lastConfig?.enabled) return;
        if (pendingClips.size > 0) return;
        const currentCursorDisplay = getCursorDisplayId();
        pendingDisplayId = null;
        pendingDisplayHits = 0;
        if (currentCursorDisplay && currentCursorDisplay !== targetDisplayId) return;
        if (nextId && nextId !== activeSourceId) {
          const prevHostSeq = activeHostSeq;
          const nextHostSeq = ++configSeq;
          activeHostSeq = nextHostSeq;
          try {
            win.webContents.send('vision:config', { ...lastConfig, sourceId: nextId, hostSeq: nextHostSeq });
            activeDisplayId = nextDisplayId ?? targetDisplayId;
            activeSourceId = nextId;
          } catch (err) {
            if (activeHostSeq === nextHostSeq) activeHostSeq = prevHostSeq;
            console.warn('[vision-capture] display-follow config send failed:', err instanceof Error ? err.message : String(err));
          }
        } else if (nextId && nextId === activeSourceId) {
          activeDisplayId = targetDisplayId;
        }
      }).catch((err) => {
        console.warn('[vision-capture] display-follow source switch failed:', err instanceof Error ? err.message : String(err));
      }).finally(() => {
        displaySwitchInFlight = false;
      });
    }, 5_000);
    if (typeof displayFollowTimer.unref === 'function') displayFollowTimer.unref();
  }

  async function sendConfigToWindow(cfg, seq) {
    if (disposed || !win || win.isDestroyed() || !winReady || seq !== configSeq) return;
    let picked = { sourceId: null, displayId: null };
    try {
      picked = await pickActiveSource();
    } catch (err) {
      if (!disposed && seq === configSeq && win && !win.isDestroyed()) {
        destroyRecorder(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (disposed || seq !== configSeq || !win || win.isDestroyed() || !winReady) return;
    if (!picked.sourceId) {
      destroyRecorder('未找到可录制的屏幕源');
      return;
    }
    const prevHostSeq = activeHostSeq;
    activeHostSeq = seq;
    pendingDisplayId = null;
    pendingDisplayHits = 0;
    try {
      win.webContents.send('vision:config', { ...cfg, sourceId: picked.sourceId, hostSeq: seq });
      activeSourceId = picked.sourceId;
      activeDisplayId = picked.displayId ?? getCursorDisplayId();
      ensureDisplayFollowTimer();
    } catch (err) {
      if (activeHostSeq === seq) activeHostSeq = prevHostSeq;
      if (!disposed && seq === configSeq && win && !win.isDestroyed()) {
        destroyRecorder(err instanceof Error ? err.message : String(err));
      }
    }
  }

  async function configureRecorder(cfg) {
    const seq = ++configSeq;
    lastConfig = cfg ? { ...cfg } : null;
    if (disposed || !cfg || !cfg.enabled) {
      destroyRecorder(null);
      return { running: false, error: null };
    }
    // Clear any prior failure error so a repeated identical failure always transitions `null -> err` and notifies Core
    if (state.error !== null) {
      setState({ running: state.running, error: null });
    }
    if (!win || win.isDestroyed()) {
      winReady = false;
      const w = new BrowserWindow({
        width: 320,
        height: 180,
        show: false,
        skipTaskbar: true,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
          preload: join(__dirname, 'vision-recorder-preload.cjs'),
        },
      });
      win = w;
      w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      w.webContents.on('will-navigate', (ev) => { ev.preventDefault(); });
      w.webContents.once('did-finish-load', () => {
        if (win !== w || disposed) return;
        winReady = true;
        if (lastConfig?.enabled) void sendConfigToWindow(lastConfig, configSeq);
      });
      w.webContents.on('did-fail-load', (_ev, code, desc) => {
        if (win !== w) return;
        destroyRecorder(`录屏后台页面加载失败（${code}: ${desc}）`);
      });
      w.webContents.on('render-process-gone', (_ev, details) => {
        if (win !== w) return;
        destroyRecorder(`录屏后台进程异常退出（${details?.reason || 'unknown'}）`);
      });
      w.on('closed', () => {
        if (win !== w) return;
        ++configSeq;
        activeHostSeq = configSeq;
        clearDisplayFollowTimer();
        win = null;
        winReady = false;
        activeSourceId = null;
        activeDisplayId = null;
        const closeErr = state.error || (!disposed && lastConfig?.enabled ? '后台环形录屏窗口意外关闭' : null);
        for (const [, entry] of pendingClips) {
          clearTimeout(entry.timer);
          entry.resolve({ ok: false, error: closeErr || '后台环形录屏窗口已关闭' });
        }
        pendingClips.clear();
        if (state.running || closeErr) setState({ running: false, error: closeErr });
      });
      void w.loadFile(join(__dirname, 'vision-recorder.html')).catch(() => {
        // Guard against ERR_ABORTED / Object destroyed when closed mid-load
        if (win === w && !disposed) destroyRecorder('录屏后台页面未能完成加载');
      });
    } else if (winReady) {
      await sendConfigToWindow(cfg, seq);
    }
    return { ...state };
  }

  function captureClip(reqOpts = {}) {
    if (disposed || !win || win.isDestroyed() || !winReady || !lastConfig?.enabled) {
      return Promise.resolve({ ok: false, error: state.error || '后台环形录屏未开启或已暂停' });
    }
    if (state.error || !state.running) {
      return Promise.resolve({ ok: false, error: state.error || '后台环形录屏尚未就绪，请稍候重试' });
    }
    return new Promise((resolve) => {
      const id = ++clipSeq;
      const timer = setTimeout(() => {
        pendingClips.delete(id);
        resolve({ ok: false, error: '读取环形录屏缓冲超时（录屏窗口未响应）' });
      }, 8_000);
      pendingClips.set(id, { resolve, timer });
      try {
        win.webContents.send('vision:capture-clip', {
          id,
          wantVideo: Boolean(reqOpts.wantVideo),
          maxFrames: Number(reqOpts.maxFrames) || 5,
          ...(typeof reqOpts.targetEndAt === 'number' && Number.isFinite(reqOpts.targetEndAt)
            ? { targetEndAt: reqOpts.targetEndAt }
            : {}),
          ...(typeof reqOpts.bookmarkId === 'string' && reqOpts.bookmarkId
            ? { bookmarkId: reqOpts.bookmarkId }
            : {}),
          ...(reqOpts.latestOnly ? { latestOnly: true } : {}),
          ...(reqOpts.omitJpeg ? { omitJpeg: true } : {}),
          ...(reqOpts.thumb ? { thumb: true } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        pendingClips.delete(id);
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  function bookmark(reqOpts = {}) {
    if (disposed || !win || win.isDestroyed() || !winReady || !lastConfig?.enabled) return false;
    try {
      win.webContents.send('vision:bookmark', {
        action: reqOpts.action === 'clear' ? 'clear' : 'pin',
        ...(typeof reqOpts.id === 'string' && reqOpts.id ? { id: reqOpts.id } : {}),
        ...(typeof reqOpts.anchorAt === 'number' && Number.isFinite(reqOpts.anchorAt) ? { anchorAt: reqOpts.anchorAt } : {}),
        ...(typeof reqOpts.ttlMs === 'number' && Number.isFinite(reqOpts.ttlMs) ? { ttlMs: reqOpts.ttlMs } : {}),
      });
      return true;
    } catch {
      return false;
    }
  }

  function setOnStateChange(fn) {
    stateListener = typeof fn === 'function' ? fn : null;
  }

  function dispose() {
    disposed = true;
    ++configSeq;
    destroyRecorder(null);
    ipcMain.removeListener('vision:clip-reply', onClipReply);
    ipcMain.removeListener('vision:state', onState);
  }

  return {
    captureScreenshot,
    configureRecorder,
    captureClip,
    bookmark,
    setOnStateChange,
    getState: () => ({ ...state }),
    dispose,
  };
}

module.exports = { createVisionCapture };
