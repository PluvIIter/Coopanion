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
  reportPlayback: (playing, generationId, seq) => {
    const gen = Number(generationId);
    const seqNum = typeof seq === 'number' && Number.isInteger(seq) && seq >= 0 ? seq : undefined;
    ipcRenderer.send('tts:playback-state', {
      playing: Boolean(playing),
      ...(Number.isFinite(gen) ? { generationId: gen } : {}),
      ...(seqNum !== undefined ? { seq: seqNum } : {}),
    });
  },
});
