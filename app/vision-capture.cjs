/**
 * Electron main-process screen screenshot & rolling memory video ring-buffer controller.
 * - Single-frame screenshot via `desktopCapturer.getSources()` (fast, cross-platform, zero external binaries).
 * - Optional rolling video buffer via a single lazily-created hidden `BrowserWindow` (`vision-recorder.html`)
 *   running hardware-accelerated `MediaRecorder` + canvas JPEG keyframes strictly in RAM.
 *   Destroyed immediately whenever disabled or on app exit (zero background overhead when off).
 */
const { BrowserWindow, desktopCapturer, ipcMain } = require('electron');
const { join } = require('node:path');

function createVisionCapture() {
  let win = null;
  let winReady = false;
  let lastConfig = null;
  let state = { running: false, error: null };
  let clipSeq = 0;
  const pendingClips = new Map();

  const onClipReply = (_ev, payload) => {
    const entry = pendingClips.get(payload?.id);
    if (!entry) return;
    pendingClips.delete(payload.id);
    clearTimeout(entry.timer);
    entry.resolve(payload);
  };

  const onState = (_ev, next) => {
    state = { running: Boolean(next?.running), error: next?.error ?? null };
  };

  ipcMain.on('vision:clip-reply', onClipReply);
  ipcMain.on('vision:state', onState);

  async function pickPrimarySourceId() {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1, height: 1 },
    });
    return sources[0]?.id ?? null;
  }

  async function captureScreenshot(opts = {}) {
    try {
      const maxWidth = Math.max(320, Math.min(1920, Number(opts.maxWidth) || 1280));
      const maxHeight = Math.max(180, Math.min(1080, Number(opts.maxHeight) || 720));
      const quality = Math.max(40, Math.min(95, Number(opts.quality) || 75));
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: maxWidth, height: maxHeight },
      });
      const primary = sources[0];
      if (!primary || primary.thumbnail.isEmpty()) {
        return { ok: false, error: '未获取到桌面画面（请检查系统录屏权限）' };
      }
      const size = primary.thumbnail.getSize();
      const jpeg = primary.thumbnail.toJPEG(quality);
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

  function destroyRecorder() {
    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch { /* ignore */ }
    }
    win = null;
    winReady = false;
    state = { running: false, error: null };
    for (const [, entry] of pendingClips) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: '后台环形录屏已关闭' });
    }
    pendingClips.clear();
  }

  async function sendConfigToWindow(cfg) {
    if (!win || win.isDestroyed() || !winReady) return;
    const sourceId = await pickPrimarySourceId();
    if (!sourceId) {
      state = { running: false, error: '未找到可录制的屏幕源' };
      return;
    }
    if (!win || win.isDestroyed()) return;
    win.webContents.send('vision:config', { ...cfg, sourceId });
  }

  async function configureRecorder(cfg) {
    lastConfig = cfg ? { ...cfg } : null;
    if (!cfg || !cfg.enabled) {
      destroyRecorder();
      return { running: false };
    }
    if (!win || win.isDestroyed()) {
      winReady = false;
      win = new BrowserWindow({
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
      win.webContents.once('did-finish-load', () => {
        winReady = true;
        if (lastConfig?.enabled) void sendConfigToWindow(lastConfig);
      });
      win.on('closed', () => {
        win = null;
        winReady = false;
        state = { running: false, error: null };
      });
      void win.loadFile(join(__dirname, 'vision-recorder.html'));
    } else if (winReady) {
      await sendConfigToWindow(cfg);
    }
    return state;
  }

  function captureClip(opts = {}) {
    if (!win || win.isDestroyed() || !winReady || !lastConfig?.enabled) {
      return Promise.resolve({ ok: false, error: '后台环形录屏未开启或已暂停' });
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
          wantVideo: Boolean(opts.wantVideo),
          maxFrames: Number(opts.maxFrames) || 5,
        });
      } catch (err) {
        clearTimeout(timer);
        pendingClips.delete(id);
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  function dispose() {
    destroyRecorder();
    ipcMain.removeListener('vision:clip-reply', onClipReply);
    ipcMain.removeListener('vision:state', onState);
  }

  return {
    captureScreenshot,
    configureRecorder,
    captureClip,
    getState: () => ({ ...state }),
    dispose,
  };
}

module.exports = { createVisionCapture };
