/**
 * Electron main-process hidden audio playback host for streaming TTS chunks (`tts-player.html`).
 * Lazily created on the first audio chunk and immediately destroyed on dispose/quit.
 * Reports playback active/idle state back to Core via `onPlaybackState`.
 */
const { BrowserWindow, ipcMain } = require('electron');
const { join } = require('node:path');

function createTtsPlayer(opts = {}) {
  let win = null;
  let ready = false;
  let queued = [];
  let playbackListener = typeof opts.onPlaybackState === 'function' ? opts.onPlaybackState : null;

  const emitPlayback = (playing) => {
    try { playbackListener?.({ playing: Boolean(playing) }); } catch { /* ignore */ }
  };

  const onPlaybackIpc = (_ev, payload) => {
    emitPlayback(Boolean(payload?.playing));
  };
  ipcMain.on('tts:playback-state', onPlaybackIpc);

  function ensureWindow() {
    if (win && !win.isDestroyed()) return;
    ready = false;
    win = new BrowserWindow({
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
    win.webContents.once('did-finish-load', () => {
      ready = true;
      for (const msg of queued.splice(0)) {
        if (win && !win.isDestroyed()) win.webContents.send(msg.channel, msg.payload);
      }
    });
    win.webContents.on('render-process-gone', () => {
      emitPlayback(false);
    });
    win.on('closed', () => {
      win = null;
      ready = false;
      queued = [];
      emitPlayback(false);
    });
    void win.loadFile(join(__dirname, 'tts-player.html'));
  }

  function send(channel, payload) {
    if (!win || win.isDestroyed()) return;
    if (!ready) {
      queued.push({ channel, payload });
      if (queued.length > 32) queued.shift();
      return;
    }
    win.webContents.send(channel, payload);
  }

  function enqueueChunk(chunk) {
    ensureWindow();
    send('tts:chunk', chunk);
  }

  function stop(generationId) {
    queued = [];
    emitPlayback(false);
    if (win && !win.isDestroyed() && ready) {
      win.webContents.send('tts:stop', { generationId });
    }
  }

  function setOnPlaybackState(fn) {
    playbackListener = typeof fn === 'function' ? fn : null;
  }

  function dispose() {
    queued = [];
    emitPlayback(false);
    ipcMain.removeListener('tts:playback-state', onPlaybackIpc);
    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch { /* ignore */ }
    }
    win = null;
    ready = false;
  }

  return { enqueueChunk, stop, setOnPlaybackState, dispose };
}

module.exports = { createTtsPlayer };
