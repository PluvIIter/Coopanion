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
  let activeGenerationId = 0;
  let overflowedGen = -1;
  let playbackListener = typeof opts.onPlaybackState === 'function' ? opts.onPlaybackState : null;

  const emitPlayback = (playing, generationId = activeGenerationId, seq) => {
    const gen = Number.isFinite(Number(generationId)) ? Number(generationId) : activeGenerationId;
    const seqNum = typeof seq === 'number' && Number.isInteger(seq) && seq >= 0 ? seq : undefined;
    try {
      playbackListener?.({
        playing: Boolean(playing),
        generationId: gen,
        ...(seqNum !== undefined ? { seq: seqNum } : {}),
      });
    } catch { /* ignore */ }
  };

  const onPlaybackIpc = (ev, payload) => {
    if (!win || win.isDestroyed() || ev.sender !== win.webContents) return;
    const rawGen = payload?.generationId;
    if (typeof rawGen === 'number' && Number.isFinite(rawGen) && rawGen < activeGenerationId) return;
    const gen = typeof rawGen === 'number' && Number.isFinite(rawGen) ? rawGen : activeGenerationId;
    const seq = typeof payload?.seq === 'number' && Number.isInteger(payload.seq) && payload.seq >= 0
      ? payload.seq
      : undefined;
    emitPlayback(Boolean(payload?.playing), gen, seq);
  };
  ipcMain.on('tts:playback-state', onPlaybackIpc);

  function destroyWindow() {
    queued = [];
    overflowedGen = -1;
    const target = win;
    win = null;
    ready = false;
    emitPlayback(false, activeGenerationId);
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
        sandbox: true,
        backgroundThrottling: false,
        preload: join(__dirname, 'tts-player-preload.cjs'),
      },
    });
    win = w;
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (ev) => { ev.preventDefault(); });
    w.webContents.once('did-finish-load', () => {
      if (win !== w || disposed) return;
      ready = true;
      overflowedGen = -1;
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
    w.webContents.on('render-process-gone', (_ev, details) => {
      if (win !== w) return;
      console.warn(`[tts-player] renderer exited (${details?.reason || 'unknown'}); resetting hidden audio host`);
      destroyWindow();
    });
    w.on('closed', () => {
      if (win !== w) return;
      win = null;
      ready = false;
      queued = [];
      overflowedGen = -1;
      emitPlayback(false, activeGenerationId);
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
        if (gen === overflowedGen) return;
        // Drop superseded generations first; never shift seq:0/partSeq:0 of the active generation (would stall nextSeq)
        queued = queued.filter((m) => m.channel !== 'tts:chunk' || (Number(m.payload?.generationId) || 0) >= gen);
        if (queued.length >= 2048) {
          overflowedGen = gen;
          // Close the last open sentence ONCE so the player finishes cleanly instead of stalling
          for (let i = queued.length - 1; i >= 0; i--) {
            const last = queued[i];
            if (last && last.channel === 'tts:chunk') {
              if (last.payload?.final === false) {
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
              break;
            }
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
    const gen = Number(chunk?.generationId) || 0;
    if (gen < activeGenerationId) return;
    if (gen > activeGenerationId) activeGenerationId = gen;
    ensureWindow();
    send('tts:chunk', chunk);
  }

  function stop(generationId) {
    const gen = Number(generationId) || 0;
    if (gen > activeGenerationId) activeGenerationId = gen;
    queued = [];
    overflowedGen = -1;
    emitPlayback(false, activeGenerationId);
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
    activeGenerationId = 0;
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
