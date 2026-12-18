/**
 * Electron main-process hidden audio playback host for streaming TTS chunks (`tts-player.html`).
 * Lazily created on the first audio chunk, reset cleanly on Core exit/restart without losing
 * the singleton IPC playback listener, and permanently disposed on Electron app quit.
 */
const { BrowserWindow, ipcMain } = require('electron');
const { join } = require('node:path');

function createTtsPlayer(opts = {}) {
  let win = null;
  let ready = false;
  let disposed = false;
  let queued = [];
  let playbackListener = typeof opts.onPlaybackState === 'function' ? opts.onPlaybackState : null;

  const emitPlayback = (playing) => {
    try { playbackListener?.({ playing: Boolean(playing) }); } catch { /* ignore */ }
  };

  const onPlaybackIpc = (ev, payload) => {
    if (!win || win.isDestroyed() || ev.sender !== win.webContents) return;
    emitPlayback(Boolean(payload?.playing));
  };
  ipcMain.on('tts:playback-state', onPlaybackIpc);

  function destroyWindow() {
    queued = [];
    const target = win;
    win = null;
    ready = false;
    emitPlayback(false);
    if (target && !target.isDestroyed()) {
      try { target.destroy(); } catch { /* ignore */ }
    }
  }

  function ensureWindow() {
    if (disposed) return;
    if (win && !win.isDestroyed()) return;
    ready = false;
    const w = new BrowserWindow({
      width: 120,
      height: 80,
      show: false,
      skipTaskbar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        preload: join(__dirname, 'tts-player-preload.cjs'),
      },
    });
    win = w;
    w.webContents.once('did-finish-load', () => {
      if (win !== w || disposed) return;
      ready = true;
      for (const msg of queued.splice(0)) {
        if (win === w && !w.isDestroyed()) {
          try { w.webContents.send(msg.channel, msg.payload); } catch { /* ignore */ }
        }
      }
    });
    w.webContents.on('did-fail-load', () => {
      if (win !== w) return;
      destroyWindow();
    });
    w.webContents.on('render-process-gone', () => {
      if (win !== w) return;
      destroyWindow();
    });
    w.on('closed', () => {
      if (win !== w) return;
      win = null;
      ready = false;
      queued = [];
      emitPlayback(false);
    });
    void w.loadFile(join(__dirname, 'tts-player.html')).catch(() => {
      if (win === w) destroyWindow();
    });
  }

  function send(channel, payload) {
    if (disposed || !win || win.isDestroyed()) return;
    if (!ready) {
      if (channel === 'tts:chunk') {
        const gen = Number(payload?.generationId) || 0;
        // Drop superseded generations first; never shift seq:0/partSeq:0 of the active generation (would stall nextSeq)
        queued = queued.filter((m) => m.channel !== 'tts:chunk' || (Number(m.payload?.generationId) || 0) >= gen);
        if (queued.length >= 2048) {
          // If the last queued sentence is still open (`final: false`), close it cleanly once so the player never stalls
          const last = queued[queued.length - 1];
          if (last && last.channel === 'tts:chunk' && last.payload?.final === false) {
            queued.push({
              channel: 'tts:chunk',
              payload: {
                ...last.payload,
                partSeq: (Number(last.payload.partSeq) || 0) + 1,
                final: true,
                audioBase64: '',
              },
            });
          }
          return;
        }
      }
      queued.push({ channel, payload });
      return;
    }
    try {
      win.webContents.send(channel, payload);
    } catch {
      destroyWindow();
    }
  }

  function enqueueChunk(chunk) {
    if (disposed) return;
    ensureWindow();
    send('tts:chunk', chunk);
  }

  function stop(generationId) {
    queued = [];
    emitPlayback(false);
    if (win && !win.isDestroyed()) {
      if (ready) {
        try { win.webContents.send('tts:stop', { generationId }); } catch { destroyWindow(); }
      } else {
        queued.push({ channel: 'tts:stop', payload: { generationId } });
      }
    }
  }

  /** Resets playback window on Core exit/restart so generationId starts fresh at 0 while keeping the IPC listener alive. */
  function reset() {
    destroyWindow();
  }

  function setOnPlaybackState(fn) {
    playbackListener = typeof fn === 'function' ? fn : null;
  }

  function dispose() {
    disposed = true;
    destroyWindow();
    ipcMain.removeListener('tts:playback-state', onPlaybackIpc);
  }

  return { enqueueChunk, stop, reset, setOnPlaybackState, dispose };
}

module.exports = { createTtsPlayer };
