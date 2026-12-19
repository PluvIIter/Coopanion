/**
 * Centralized shutdown & pre-backup persistence flush registry.
 *
 * Modules register their async flush callbacks on creation/start and unregister
 * on stop/dispose, decoupling backup engines (e.g. WebDAV) from hard-coded lists
 * of sibling subsystems.
 */
export class FlushRegistry {
  private readonly flushers = new Map<symbol, { name: string; fn: () => Promise<void> | void }>();

  register(name: string, flusher: () => Promise<void> | void): () => void {
    const key = Symbol(name);
    this.flushers.set(key, { name, fn: flusher });
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      this.flushers.delete(key);
    };
  }

  size(): number {
    return this.flushers.size;
  }

  /** Runs all registered flushers concurrently, bounded by `timeoutMs`. Never throws. */
  async flushAll(timeoutMs = 5_000): Promise<void> {
    const entries = [...this.flushers.values()];
    if (entries.length === 0) return;

    const runAll = Promise.allSettled(
      entries.map(async (entry) => {
        try {
          await entry.fn();
        } catch (err) {
          console.warn(
            `[flush-registry] flusher "${entry.name}" failed:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }),
    ).then(() => {});

    if (!(timeoutMs > 0 && Number.isFinite(timeoutMs))) {
      await runAll;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        runAll,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            console.warn(`[flush-registry] flushAll timed out after ${timeoutMs} ms`);
            resolve();
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
