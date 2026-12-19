/**
 * Preload bridge for the hidden rolling screen recorder window (`vision-recorder.html`).
 * Strictly scoped to screen-capture commands — no filesystem or Node access exposed to the renderer.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('visionRecorder', {
  onConfig: (cb) => {
    const handler = (_ev, cfg) => cb(cfg);
    ipcRenderer.on('vision:config', handler);
    return () => ipcRenderer.removeListener('vision:config', handler);
  },
  onCaptureClip: (cb) => {
    const handler = (_ev, req) => cb(req);
    ipcRenderer.on('vision:capture-clip', handler);
    return () => ipcRenderer.removeListener('vision:capture-clip', handler);
  },
  onBookmark: (cb) => {
    const handler = (_ev, req) => cb(req);
    ipcRenderer.on('vision:bookmark', handler);
    return () => ipcRenderer.removeListener('vision:bookmark', handler);
  },
  replyClip: (id, payload) => {
    ipcRenderer.send('vision:clip-reply', { ...payload, id });
  },
  reportState: (state) => {
    ipcRenderer.send('vision:state', state);
  },
});
