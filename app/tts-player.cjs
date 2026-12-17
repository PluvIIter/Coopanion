/**
 * Electron main-process hidden audio playback host for streaming TTS chunks (`tts-player.html`).
 * Lazily created on the first audio chunk and immediately destroyed on dispose/quit.
 */
const { BrowserWindow } = require('electron');
const { join } = require('node:path');

function createTtsPlayer() {
  let win = null;
  let ready = false;
  let queued = [];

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
    win.on('closed', () => {
      win = null;
      ready = false;
      queued = [];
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
    if (win && !win.isDestroyed() && ready) {
      win.webContents.send('tts:stop', { generationId });
    }
  }

  function dispose() {
    queued = [];
    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch { /* ignore */ }
    }
    win = null;
    ready = false;
  }

  return { enqueueChunk, stop, dispose };
}

module.exports = { createTtsPlayer };
