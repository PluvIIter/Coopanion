/**
 * Generic Host Capability adapters connecting Core & standalone World plugins to
 * Electron parent-process IPC (`app/tts-player.cjs`, `app/vision-capture.cjs`) and
 * the host network proxy (`core/system-proxy.ts`, `core/socks5.ts`).
 */
import type {
  HostAudioPlayer,
  HostNetworkProxy,
  HostRecorderStateEvent,
  HostRollingClipResult,
  HostScreenCapture,
  HostScreenshotResult,
} from 'companion-runtime';
import { createSocks5NodeAgents, isSocks5ProxyUrl } from './socks5.ts';
import { lookupSystemProxy } from './system-proxy.ts';

/** Electron parent-process IPC playback adapter implementing `HostAudioPlayer`. */
export function createElectronAudioPlayer(): HostAudioPlayer {
  const playbackListeners = new Set<(playing: boolean, generationId?: number, seq?: number) => void>();
  const onMessage = (msg: Record<string, unknown>) => {
    if (msg && typeof msg === 'object' && msg.type === 'companion:tts-playback') {
      const playing = Boolean(msg.playing);
      const gen = typeof msg.generationId === 'number' && Number.isFinite(msg.generationId)
        ? msg.generationId
        : undefined;
      const seq = typeof msg.seq === 'number' && Number.isInteger(msg.seq) && msg.seq >= 0
        ? msg.seq
        : undefined;
      for (const fn of playbackListeners) {
        try { fn(playing, gen, seq); } catch { /* ignore */ }
      }
    }
  };
  process.on('message', onMessage);

  return {
    enqueueChunk(chunk) {
      if (!process.send) return;
      try {
        process.send({ type: 'companion:tts-chunk', ...chunk });
      } catch { /* channel closing */ }
    },
    stop(generationId) {
      if (!process.send) return;
      try {
        process.send({ type: 'companion:tts-stop', generationId });
      } catch { /* channel closing */ }
    },
    release() {
      if (!process.send) return;
      try {
        process.send({ type: 'companion:tts-dispose' });
      } catch { /* channel closing */ }
    },
    onPlaybackState(listener) {
      playbackListeners.add(listener);
      return () => { playbackListeners.delete(listener); };
    },
    dispose() {
      process.off('message', onMessage);
      playbackListeners.clear();
      if (!process.send) return;
      try {
        process.send({ type: 'companion:tts-dispose' });
      } catch { /* channel closing */ }
    },
  };
}

/** Electron parent-process IPC screen capture & rolling video adapter implementing `HostScreenCapture`. */
export function createElectronScreenCapture(): HostScreenCapture {
  let seq = 0;
  let disposed = false;
  const pendingShot = new Map<number, { resolve: (r: HostScreenshotResult) => void; timer: ReturnType<typeof setTimeout> }>();
  const pendingClip = new Map<number, { resolve: (r: HostRollingClipResult) => void; timer: ReturnType<typeof setTimeout> }>();
  const stateListeners = new Set<(state: HostRecorderStateEvent) => void>();

  const onMessage = (msg: Record<string, unknown>) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'companion:vision-state') {
      const ev: HostRecorderStateEvent = {
        running: Boolean(msg.running),
        error: typeof msg.error === 'string' && msg.error.trim() ? msg.error.trim() : null,
      };
      for (const fn of stateListeners) {
        try { fn(ev); } catch { /* ignore */ }
      }
      return;
    }
    const id = typeof msg.id === 'number' ? msg.id : -1;
    if (msg.type === 'companion:vision-screenshot' && pendingShot.has(id)) {
      const entry = pendingShot.get(id)!;
      pendingShot.delete(id);
      clearTimeout(entry.timer);
      entry.resolve({
        ok: Boolean(msg.ok),
        jpegBase64: typeof msg.jpegBase64 === 'string' ? msg.jpegBase64 : undefined,
        width: typeof msg.width === 'number' ? msg.width : undefined,
        height: typeof msg.height === 'number' ? msg.height : undefined,
        lumaGridBase64: typeof msg.lumaGridBase64 === 'string' ? msg.lumaGridBase64 : undefined,
        error: typeof msg.error === 'string' ? msg.error : undefined,
      });
    } else if (msg.type === 'companion:vision-clip' && pendingClip.has(id)) {
      const entry = pendingClip.get(id)!;
      pendingClip.delete(id);
      clearTimeout(entry.timer);
      entry.resolve({
        ok: Boolean(msg.ok),
        videoBase64: typeof msg.videoBase64 === 'string' ? msg.videoBase64 : undefined,
        videoMime: typeof msg.videoMime === 'string' ? msg.videoMime : undefined,
        durationSec: typeof msg.durationSec === 'number' ? msg.durationSec : undefined,
        clipStartAt: typeof msg.clipStartAt === 'number' ? msg.clipStartAt : undefined,
        clipEndAt: typeof msg.clipEndAt === 'number' ? msg.clipEndAt : undefined,
        historySpanSec: typeof msg.historySpanSec === 'number' ? msg.historySpanSec : undefined,
        frames: Array.isArray(msg.frames) ? (msg.frames as Array<{ jpegBase64: string; offsetSec: number }>) : undefined,
        error: typeof msg.error === 'string' ? msg.error : undefined,
      });
    }
  };

  process.on('message', onMessage);

  return {
    captureScreenshot(opts) {
      if (disposed || !process.send) {
        return Promise.resolve({ ok: false, error: '当前运行在无桌面宿主模式下，无法采集屏幕画面' });
      }
      return new Promise((resolve) => {
        const id = ++seq;
        const timer = setTimeout(() => {
          pendingShot.delete(id);
          resolve({ ok: false, error: '截屏超时，请重试' });
        }, 8_000);
        pendingShot.set(id, { resolve, timer });
        try {
          process.send!({ type: 'companion:vision-screenshot', id, ...opts });
        } catch (err) {
          clearTimeout(timer);
          pendingShot.delete(id);
          resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      });
    },

    configureRecorder(cfg) {
      if (disposed || !process.send) return;
      try {
        process.send({ type: 'companion:vision-recorder', config: cfg });
      } catch { /* channel closing */ }
    },

    captureClip(opts) {
      if (disposed || !process.send) {
        return Promise.resolve({ ok: false, error: '当前运行在无桌面宿主模式下，无法读取环形录屏' });
      }
      return new Promise((resolve) => {
        const id = ++seq;
        const timer = setTimeout(() => {
          pendingClip.delete(id);
          resolve({ ok: false, error: '读取环形录屏缓冲超时（宿主进程未响应）' });
        }, 10_000);
        pendingClip.set(id, { resolve, timer });
        try {
          process.send!({ type: 'companion:vision-clip', id, ...opts });
        } catch (err) {
          clearTimeout(timer);
          pendingClip.delete(id);
          resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      });
    },

    pinBookmark(opts) {
      if (disposed || !process.send) return;
      try {
        process.send({ type: 'companion:vision-bookmark', action: 'pin', ...opts });
      } catch { /* channel closing */ }
    },

    clearBookmark(id) {
      if (disposed || !process.send) return;
      try {
        process.send({ type: 'companion:vision-bookmark', action: 'clear', ...(id ? { id } : {}) });
      } catch { /* channel closing */ }
    },

    onStateChange(listener) {
      stateListeners.add(listener);
      return () => { stateListeners.delete(listener); };
    },

    dispose() {
      disposed = true;
      process.off('message', onMessage);
      stateListeners.clear();
      for (const [, e] of pendingShot) { clearTimeout(e.timer); e.resolve({ ok: false, error: '已关闭' }); }
      for (const [, e] of pendingClip) { clearTimeout(e.timer); e.resolve({ ok: false, error: '已关闭' }); }
      pendingShot.clear();
      pendingClip.clear();
    },
  };
}

/** Host proxy adapter wrapping system/manual proxy lookup and SOCKS5 Node agents. */
export function createHostNetworkProxy(): HostNetworkProxy {
  return {
    lookupProxy: (origin) => lookupSystemProxy(origin),
    isSocks5ProxyUrl: (url) => isSocks5ProxyUrl(url),
    createSocks5NodeAgents: (proxyUrl) => createSocks5NodeAgents(proxyUrl),
  };
}
