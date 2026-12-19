/**
 * Non-blocking serialized background job queue for memory/expression maintenance tasks.
 *
 * Guarantees:
 * - Concurrency = 1 (never starves foreground chat or causes concurrent file races).
 * - Deduplicates queued jobs by `key`, replacing the queued closure with the latest job.
 * - Cleanly aborts in-flight jobs and drains without deadlocking on app shutdown.
 */

export interface BackgroundJob {
  key: string;
  run: (signal: AbortSignal) => Promise<void>;
}

export class BackgroundQueue {
  private readonly pending: BackgroundJob[] = [];
  private readonly pendingByKey = new Map<string, BackgroundJob>();
  private running = false;
  private stopped = false;
  private activeAbort: AbortController | null = null;
  private drainWaiters: Array<() => void> = [];

  constructor(
    private readonly onError: (key: string, err: unknown) => void = (key, err) => {
      console.warn(`[companion-queue] job "${key}" failed:`, err instanceof Error ? err.message : err);
    },
    private readonly maxPending = 64,
  ) {}

  /** Enqueues a background job. Duplicate waiting `key` updates its runner to the latest closure. */
  enqueue(key: string, run: (signal: AbortSignal) => Promise<void>): boolean {
    if (this.stopped) return false;
    const existing = this.pendingByKey.get(key);
    if (existing) {
      existing.run = run;
      return false;
    }
    if (this.pending.length >= this.maxPending) return false;
    const job: BackgroundJob = { key, run };
    this.pending.push(job);
    this.pendingByKey.set(key, job);
    this.kick();
    return true;
  }

  get size(): number {
    return this.pending.length;
  }

  get isRunning(): boolean {
    return this.running;
  }

  private resolveDrained(): void {
    for (const resolve of this.drainWaiters.splice(0)) resolve();
  }

  private kick(): void {
    if (this.running) return;
    if (this.stopped) {
      this.resolveDrained();
      return;
    }
    const next = this.pending.shift();
    if (!next) {
      this.resolveDrained();
      return;
    }
    this.pendingByKey.delete(next.key);
    this.running = true;
    const ac = new AbortController();
    this.activeAbort = ac;
    void Promise.resolve()
      .then(() => (ac.signal.aborted ? undefined : next.run(ac.signal)))
      .catch((err) => {
        if (!ac.signal.aborted) {
          try { this.onError(next.key, err); } catch { /* isolate error handler */ }
        }
      })
      .finally(() => {
        this.activeAbort = null;
        this.running = false;
        this.kick();
      });
  }

  /** Waits for currently queued and running jobs to complete. */
  drain(): Promise<void> {
    if (!this.running && (this.stopped || this.pending.length === 0)) return Promise.resolve();
    return new Promise<void>((resolve) => { this.drainWaiters.push(resolve); });
  }

  /** Re-enables job acceptance after a prior `stop()` so a World can restart cleanly. */
  resume(): void {
    this.stopped = false;
  }

  /** Stops accepting new jobs, cancels the active job, and waits for cleanup. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.pending.length = 0;
    this.pendingByKey.clear();
    this.activeAbort?.abort();
    await this.drain();
  }
}
