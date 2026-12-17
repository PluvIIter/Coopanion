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

function pickActiveDisplaySource(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return null;
  try {
    const pt = screen.getCursorScreenPoint();
    const target = screen.getDisplayNearestPoint(pt) || screen.getPrimaryDisplay();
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
  let configSeq = 0;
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
    entry.resolve(payload);
  };

  const onState = (ev, next) => {
    if (!win || win.isDestroyed() || ev.sender !== win.webContents) return;
    if (!next?.running && next?.error) {
      destroyRecorder(String(next.error));
      return;
    }
    setState(next);
  };

  ipcMain.on('vision:clip-reply', onClipReply);
  ipcMain.on('vision:state', onState);

  async function pickActiveSourceId() {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1, height: 1 },
    });
    return pickActiveDisplaySource(sources)?.id ?? null;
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
      const picked = pickActiveDisplaySource(sources);
      if (!picked || picked.thumbnail.isEmpty()) {
        return { ok: false, error: '未获取到桌面画面（请检查系统录屏权限）' };
      }
      const size = picked.thumbnail.getSize();
      const jpeg = picked.thumbnail.toJPEG(quality);
      return {
        ok: true,
        jpegBase64: jpeg.toString('base64'),
        width: size.width,
        height: size.height,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  function getCursorDisplayId() {
    try {
      const pt = screen.getCursorScreenPoint();
      const d = screen.getDisplayNearestPoint(pt) || screen.getPrimaryDisplay();
      return d ? String(d.id) : null;
    } catch {
      return null;
    }
  }

  function clearDisplayFollowTimer() {
    if (displayFollowTimer) {
      clearInterval(displayFollowTimer);
      displayFollowTimer = null;
    }
    pendingDisplayId = null;
    pendingDisplayHits = 0;
  }

  function destroyRecorder(error = null) {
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
      if (pendingDisplayHits < 2) return;
      const seq = configSeq;
      const targetDisplayId = curDisplayId;
      void pickActiveSourceId().then((nextId) => {
        if (disposed || seq !== configSeq || !win || win.isDestroyed() || !winReady || !lastConfig?.enabled) return;
        if (pendingClips.size > 0) return;
        activeDisplayId = targetDisplayId;
        pendingDisplayId = null;
        pendingDisplayHits = 0;
        if (nextId && nextId !== activeSourceId) {
          activeSourceId = nextId;
          try { win.webContents.send('vision:config', { ...lastConfig, sourceId: nextId }); } catch { /* ignore */ }
        }
      }).catch((err) => {
        console.warn('[vision-capture] display-follow source switch failed:', err instanceof Error ? err.message : String(err));
      });
    }, 5_000);
    if (typeof displayFollowTimer.unref === 'function') displayFollowTimer.unref();
  }

  async function sendConfigToWindow(cfg, seq) {
    if (disposed || !win || win.isDestroyed() || !winReady || seq !== configSeq) return;
    let sourceId = null;
    try {
      sourceId = await pickActiveSourceId();
    } catch (err) {
      if (seq === configSeq) destroyRecorder(err instanceof Error ? err.message : String(err));
      return;
    }
    if (disposed || seq !== configSeq || !win || win.isDestroyed() || !winReady) return;
    if (!sourceId) {
      destroyRecorder('未找到可录制的屏幕源');
      return;
    }
    activeSourceId = sourceId;
    activeDisplayId = getCursorDisplayId();
    pendingDisplayId = null;
    pendingDisplayHits = 0;
    try {
      win.webContents.send('vision:config', { ...cfg, sourceId });
      ensureDisplayFollowTimer();
    } catch (err) {
      if (seq === configSeq) destroyRecorder(err instanceof Error ? err.message : String(err));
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
          backgroundThrottling: false,
          preload: join(__dirname, 'vision-recorder-preload.cjs'),
        },
      });
      win = w;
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
        clearDisplayFollowTimer();
        win = null;
        winReady = false;
        activeSourceId = null;
        activeDisplayId = null;
        if (state.running) setState({ running: false, error: state.error });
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
        resolve({ ok: false, error: '读取环形录屏缓冲超时' });
      }, 8_000);
      pendingClips.set(id, { resolve, timer });
      try {
        win.webContents.send('vision:capture-clip', {
          id,
          wantVideo: Boolean(reqOpts.wantVideo),
          maxFrames: Number(reqOpts.maxFrames) || 5,
        });
      } catch (err) {
        clearTimeout(timer);
        pendingClips.delete(id);
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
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
    setOnStateChange,
    getState: () => ({ ...state }),
    dispose,
  };
}

module.exports = { createVisionCapture };
