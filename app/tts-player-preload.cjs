/** Preload bridge for the hidden gapless TTS audio player window (`tts-player.html`). */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ttsPlayer', {
  onChunk: (cb) => {
    const fn = (_ev, chunk) => cb(chunk);
    ipcRenderer.on('tts:chunk', fn);
    return () => ipcRenderer.removeListener('tts:chunk', fn);
  },
  onStop: (cb) => {
    const fn = (_ev, payload) => cb(payload);
    ipcRenderer.on('tts:stop', fn);
    return () => ipcRenderer.removeListener('tts:stop', fn);
  },
  reportPlayback: (playing) => {
    ipcRenderer.send('tts:playback-state', { playing: Boolean(playing) });
  },
});
