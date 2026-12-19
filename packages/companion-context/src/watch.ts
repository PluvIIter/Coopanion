/**
 * Autonomous desktop event watch / subscription manager.
 *
 * Lets the LLM subscribe to deterministic local conditions (app opened/closed,
 * window focus/dwell, scene change, idle duration, user return) with strict guardrails:
 * - Zero LLM cost while waiting (100% deterministic in-memory evaluation)
 * - Mandatory TTL & active watch cap
 * - Sensitive-window and privacyMode blackout
 * - Separate `user_requested` vs `self_initiated` origins for transparent UI control
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { FileWriteQueue, readFileSafe } from 'companion-runtime';
import { parseBrowserTitle } from './browser.ts';
import { isSensitiveWindow } from './policy.ts';
import type {
  ActivityScene,
  CreateWatchInput,
  DesktopContextConfig,
  DesktopSensorEvent,
  DesktopWatch,
  DesktopWatchKind,
  DesktopWatchMatch,
  DesktopWatchOrigin,
  DesktopWatchTrigger,
  ForegroundWindowInfo,
} from './types.ts';

const VALID_KINDS = new Set<DesktopWatchKind>([
  'app_opened',
  'app_closed',
  'window_focus',
  'window_dwell',
  'scene_change',
  'idle_for',
  'user_return',
]);
const VALID_SCENES = new Set<ActivityScene>(['entertainment_game', 'deep_work', 'casual', 'away']);

function matchesWindowPatterns(
  info: { processName: string | null; title: string | null },
  match: DesktopWatchMatch,
): boolean {
  const procPat = match.processPattern?.trim().toLowerCase() ?? '';
  const titlePat = match.titlePattern?.trim().toLowerCase() ?? '';
  if (!procPat && !titlePat) return false;
  if (procPat) {
    const proc = (info.processName ?? '').toLowerCase();
    if (!proc.includes(procPat)) return false;
  }
  if (titlePat) {
    const parsed = parseBrowserTitle(info.processName, info.title);
    const hay = `${info.title ?? ''} ${parsed.pageTitle ?? ''}`.toLowerCase();
    if (!hay.includes(titlePat)) return false;
  }
  return true;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function sanitizeMatch(kind: DesktopWatchKind, raw: DesktopWatchMatch): DesktopWatchMatch {
  const out: DesktopWatchMatch = {};
  if (typeof raw.processPattern === 'string' && raw.processPattern.trim()) {
    out.processPattern = raw.processPattern.trim().slice(0, 80);
  }
  if (typeof raw.titlePattern === 'string' && raw.titlePattern.trim()) {
    out.titlePattern = raw.titlePattern.trim().slice(0, 80);
  }
  if (typeof raw.scene === 'string' && VALID_SCENES.has(raw.scene as ActivityScene)) {
    out.scene = raw.scene as ActivityScene;
  }
  if (typeof raw.fromScene === 'string' && VALID_SCENES.has(raw.fromScene as ActivityScene)) {
    out.fromScene = raw.fromScene as ActivityScene;
  }
  if (typeof raw.dwellSeconds === 'number' && Number.isFinite(raw.dwellSeconds) && raw.dwellSeconds >= 0) {
    out.dwellSeconds = Math.round(clamp(raw.dwellSeconds, 0, 7200));
  }

  if (kind === 'app_opened' || kind === 'app_closed' || kind === 'window_focus' || kind === 'window_dwell') {
    if (!out.processPattern && !out.titlePattern) {
      throw new Error(`订阅类型 "${kind}" 必须提供 processPattern 或 titlePattern`);
    }
  }
  if (kind === 'scene_change' && !out.scene) {
    throw new Error('订阅类型 "scene_change" 必须指定目标 scene');
  }
  return out;
}

export class WatchManager {
  private readonly filePath: string;
  private readonly writer = new FileWriteQueue();
  private watches: DesktopWatch[] = [];
  private loadBlocked = false;
  private readonly dwellStartMs = new Map<string, number>();
  private readonly idleFired = new Set<string>();
  private lastGlobalSelfTriggerAt = 0;
  private saveChain: Promise<void> = Promise.resolve();

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.filePath = join(dir, 'watches.json');
    if (existsSync(this.filePath)) {
      const read = readFileSafe(this.filePath);
      if (read.readError) {
        this.loadBlocked = true;
        console.warn(`[companion-context] refused to overwrite ${this.filePath} because startup read failed`);
      } else if (read.content !== null) {
        try {
          const parsed = JSON.parse(read.content) as { version?: number; watches?: DesktopWatch[] };
          if (Array.isArray(parsed?.watches)) {
            const now = Date.now();
            this.watches = parsed.watches.filter((w) =>
              w && typeof w.id === 'string' && VALID_KINDS.has(w.kind) && typeof w.expiresAt === 'number' && w.expiresAt > now
              && Boolean(w.match) && typeof w.match === 'object' && !Array.isArray(w.match),
            ).map((w) => ({
              ...w,
              cooldownSec: typeof w.cooldownSec === 'number' && Number.isFinite(w.cooldownSec) ? Math.max(5, Math.round(w.cooldownSec)) : 120,
              triggeredCount: typeof w.triggeredCount === 'number' && Number.isFinite(w.triggeredCount) && w.triggeredCount >= 0 ? Math.round(w.triggeredCount) : 0,
              lastTriggeredAt: typeof w.lastTriggeredAt === 'number' && Number.isFinite(w.lastTriggeredAt) ? w.lastTriggeredAt : null,
            }));
          } else {
            this.loadBlocked = true;
            console.warn(`[companion-context] refused to overwrite ${this.filePath} because top-level watches array is missing`);
          }
        } catch {
          this.loadBlocked = true;
          console.warn(`[companion-context] refused to overwrite ${this.filePath} because JSON parse failed`);
        }
      }
    }
  }

  isLoadBlocked(): boolean {
    return this.loadBlocked;
  }

  /** Clears volatile dwell/idle tracking without removing persisted watches. */
  resetTransientState(): void {
    this.dwellStartMs.clear();
    this.idleFired.clear();
  }

  private assertWritable(): void {
    if (this.loadBlocked) {
      throw new Error('事件订阅配置文件启动读取失败，已阻止覆盖以保护原有数据');
    }
  }

  private runSerializedSave<T>(op: () => { result: T; rollback: () => void }): Promise<T> {
    const run = this.saveChain.then(async () => {
      this.assertWritable();
      const mark = this.writer.markSeq();
      const { result, rollback } = op();
      try {
        await this.writer.flushStrictSince(mark);
        return result;
      } catch (err) {
        rollback();
        const rbMark = this.writer.markSeq();
        void this.writer.writeAtomic(this.filePath, `${JSON.stringify({ version: 1, watches: this.watches }, null, 2)}\n`).catch(() => {});
        await this.writer.flushStrictSince(rbMark).catch(() => {});
        throw err;
      }
    });
    this.saveChain = run.then(() => undefined, () => undefined);
    return run;
  }

  saveCreateWatch(input: CreateWatchInput, policy: DesktopContextConfig, nowMs = Date.now()): Promise<DesktopWatch> {
    return this.runSerializedSave(() => {
      const created = this.createWatch(input, policy, nowMs);
      return {
        result: created,
        rollback: () => {
          this.watches = this.watches.filter((w) => w.id !== created.id);
          this.dwellStartMs.delete(created.id);
          this.idleFired.delete(created.id);
        },
      };
    });
  }

  saveCancelWatch(id: string): Promise<boolean> {
    return this.runSerializedSave(() => {
      const existing = this.watches.find((w) => w.id === id);
      const snapshot = existing ? { ...existing, match: { ...existing.match } } : null;
      const prevDwell = this.dwellStartMs.get(id);
      const hadIdle = this.idleFired.has(id);
      const ok = this.cancelWatch(id);
      return {
        result: ok,
        rollback: () => {
          if (!snapshot) return;
          if (!this.watches.some((w) => w.id === snapshot.id)) {
            this.watches.push(snapshot);
            if (prevDwell !== undefined) this.dwellStartMs.set(snapshot.id, prevDwell);
            if (hadIdle) this.idleFired.add(snapshot.id);
          }
        },
      };
    });
  }

  saveClearAll(): Promise<number> {
    return this.runSerializedSave(() => {
      const cleared = this.watches.map((w) => ({ ...w, match: { ...w.match } }));
      const prevDwell = new Map(this.dwellStartMs);
      const prevIdle = new Set(this.idleFired);
      const count = this.clearAll();
      return {
        result: count,
        rollback: () => {
          for (const w of cleared) {
            if (!this.watches.some((cur) => cur.id === w.id)) {
              this.watches.push(w);
              const d = prevDwell.get(w.id);
              if (d !== undefined) this.dwellStartMs.set(w.id, d);
              if (prevIdle.has(w.id)) this.idleFired.add(w.id);
            }
          }
        },
      };
    });
  }

  private persist(): void {
    if (this.loadBlocked) return;
    void this.writer.writeAtomic(this.filePath, `${JSON.stringify({ version: 1, watches: this.watches }, null, 2)}\n`).catch(() => {});
  }

  pruneExpired(nowMs = Date.now()): number {
    const before = this.watches.length;
    this.watches = this.watches.filter((w) => {
      if (w.expiresAt <= nowMs) {
        this.dwellStartMs.delete(w.id);
        this.idleFired.delete(w.id);
        return false;
      }
      return true;
    });
    const removed = before - this.watches.length;
    if (removed > 0) this.persist();
    return removed;
  }

  listWatches(nowMs = Date.now()): DesktopWatch[] {
    this.pruneExpired(nowMs);
    return this.watches.map((w) => ({ ...w, match: { ...w.match } }));
  }

  createWatch(input: CreateWatchInput, policy: DesktopContextConfig, nowMs = Date.now()): DesktopWatch {
    this.assertWritable();
    if (!policy.enabled || !policy.watchesEnabled) {
      throw new Error('事件订阅功能已在设置中关闭');
    }
    if (!VALID_KINDS.has(input.kind)) {
      throw new Error(`不支持的订阅类型: ${String(input.kind)}`);
    }
    const origin: DesktopWatchOrigin = input.origin === 'user_requested' ? 'user_requested' : 'self_initiated';
    if (origin === 'self_initiated' && !policy.allowSelfInitiatedWatches) {
      throw new Error('已关闭 Coo 自主创建事件订阅（仅允许用户主动委托）');
    }
    const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 160) : '';
    if (!reason) {
      throw new Error('必须填写订阅原因 (reason)');
    }
    this.pruneExpired(nowMs);
    if (this.watches.length >= policy.maxActiveWatches) {
      throw new Error(`当前活跃订阅数量已达上限 (${policy.maxActiveWatches})，请先取消旧订阅`);
    }
    const match = sanitizeMatch(input.kind, input.match ?? {});
    const ttlHours = typeof input.ttlHours === 'number' && Number.isFinite(input.ttlHours)
      ? clamp(input.ttlHours, 0.1, 24)
      : clamp(policy.defaultWatchTtlHours, 1, 24);
    const cooldownSec = typeof input.cooldownSec === 'number' && Number.isFinite(input.cooldownSec)
      ? Math.round(clamp(input.cooldownSec, origin === 'user_requested' ? 5 : policy.watchCooldownSec, 86_400))
      : policy.watchCooldownSec;

    const watch: DesktopWatch = {
      id: `w_${randomUUID().slice(0, 8)}`,
      kind: input.kind,
      origin,
      match,
      reason,
      once: input.once !== false,
      attachScreenshot: input.attachScreenshot === true,
      cooldownSec,
      createdAt: nowMs,
      expiresAt: nowMs + Math.round(ttlHours * 3600_000),
      triggeredCount: 0,
      lastTriggeredAt: null,
    };
    this.watches.push(watch);
    this.persist();
    return { ...watch, match: { ...watch.match } };
  }

  cancelWatch(id: string): boolean {
    this.assertWritable();
    const idx = this.watches.findIndex((w) => w.id === id);
    if (idx < 0) return false;
    this.watches.splice(idx, 1);
    this.dwellStartMs.delete(id);
    this.idleFired.delete(id);
    this.persist();
    return true;
  }

  clearAll(): number {
    this.assertWritable();
    const count = this.watches.length;
    this.watches = [];
    this.dwellStartMs.clear();
    this.idleFired.clear();
    if (count > 0) this.persist();
    return count;
  }

  evaluate(input: {
    nowMs: number;
    windowInfo: ForegroundWindowInfo;
    scene: ActivityScene;
    prevScene: ActivityScene | null;
    idleMs: number | null;
    prevIdleMs: number | null;
    sensorEvents: readonly DesktopSensorEvent[];
    policy: DesktopContextConfig;
    /** Explicit upstream sensitivity flag (set when `windowInfo` was already scrubbed by caller). */
    fgSensitive?: boolean;
    /** Optional delivery-gate predicate; returning false keeps the watch armed instead of consuming/deleting it. */
    canTrigger?: (watch: DesktopWatch, scene: ActivityScene) => boolean;
  }): DesktopWatchTrigger[] {
    const { nowMs, windowInfo, scene, prevScene, idleMs, prevIdleMs, sensorEvents, policy, canTrigger } = input;
    this.pruneExpired(nowMs);
    if (!policy.enabled || !policy.watchesEnabled || policy.privacyMode) {
      this.dwellStartMs.clear();
      this.idleFired.clear();
      return [];
    }
    if (this.watches.length === 0) {
      return [];
    }

    const fgSensitive = input.fgSensitive === true || isSensitiveWindow(windowInfo, policy.sensitivePatterns) !== null;
    const triggers: DesktopWatchTrigger[] = [];
    const toRemove = new Set<string>();
    let mutated = false;

    for (const watch of this.watches) {
      const ownCooldownMs = Math.max(5, watch.cooldownSec) * 1000;
      const onCooldown = (watch.lastTriggeredAt !== null && nowMs - watch.lastTriggeredAt < ownCooldownMs)
        || (watch.origin === 'self_initiated' && this.lastGlobalSelfTriggerAt > 0 && nowMs - this.lastGlobalSelfTriggerAt < policy.watchCooldownSec * 1000);

      // Stateful kinds (`window_dwell`, `idle_for`) must still update/reset their tracking during cooldown;
      // stateless kinds can skip matching when onCooldown.
      let summary: string | null = null;
      if (watch.kind === 'app_opened' || watch.kind === 'app_closed') {
        if (onCooldown) continue;
        for (const ev of sensorEvents) {
          if (ev.kind !== watch.kind) continue;
          if (isSensitiveWindow({ processName: ev.processName, title: ev.title }, policy.sensitivePatterns)) continue;
          if (matchesWindowPatterns({ processName: ev.processName, title: ev.title }, watch.match)) {
            const label = [ev.processName, ev.title].filter(Boolean).join(' · ') || '目标应用';
            summary = watch.kind === 'app_opened' ? `检测到打开了：${label}` : `检测到关闭了：${label}`;
            break;
          }
        }
      } else if (watch.kind === 'window_focus') {
        if (onCooldown) continue;
        if (!fgSensitive) {
          for (const ev of sensorEvents) {
            if (ev.kind !== 'window_switched' && ev.kind !== 'title_changed') continue;
            if (isSensitiveWindow({ processName: ev.processName, title: ev.title }, policy.sensitivePatterns)) continue;
            if (matchesWindowPatterns({ processName: ev.processName, title: ev.title }, watch.match)) {
              const label = [ev.processName, ev.title].filter(Boolean).join(' · ') || '目标窗口';
              summary = `当前窗口切换到：${label}`;
              break;
            }
          }
        }
      } else if (watch.kind === 'window_dwell') {
        if (!fgSensitive && scene !== 'away' && matchesWindowPatterns(windowInfo, watch.match)) {
          const started = this.dwellStartMs.get(watch.id) ?? nowMs;
          if (!this.dwellStartMs.has(watch.id)) this.dwellStartMs.set(watch.id, started);
          const requiredMs = Math.max(5, watch.match.dwellSeconds ?? 60) * 1000;
          if (nowMs - started >= requiredMs) {
            const durLabel = requiredMs >= 60_000
              ? `${Math.round((nowMs - started) / 60_000)} 分钟`
              : `${Math.round((nowMs - started) / 1000)} 秒`;
            const label = [windowInfo.processName, windowInfo.title].filter(Boolean).join(' · ') || '目标窗口';
            summary = `在「${label}」持续停留了约 ${durLabel}`;
          }
        } else {
          this.dwellStartMs.delete(watch.id);
        }
      } else if (watch.kind === 'scene_change') {
        if (onCooldown) continue;
        if (
          !fgSensitive
          && prevScene !== null
          && scene !== prevScene
          && scene === watch.match.scene
          && (!watch.match.fromScene || prevScene === watch.match.fromScene)
        ) {
          summary = `桌面场景从「${prevScene}」切换到「${scene}」`;
        }
      } else if (watch.kind === 'idle_for') {
        const requiredMs = Math.max(30, watch.match.dwellSeconds ?? 300) * 1000;
        if (idleMs !== null && idleMs >= requiredMs) {
          if (!this.idleFired.has(watch.id)) {
            summary = `用户已连续 ${Math.round(idleMs / 60_000)} 分钟没有键鼠或手柄操作`;
          }
        } else if (idleMs !== null && idleMs < 15_000) {
          this.idleFired.delete(watch.id);
        }
      } else if (watch.kind === 'user_return') {
        if (onCooldown) continue;
        const requiredAwayMs = Math.max(60, watch.match.dwellSeconds ?? policy.afkMinutes * 60) * 1000;
        if (prevIdleMs !== null && prevIdleMs >= requiredAwayMs && idleMs !== null && idleMs < 15_000) {
          summary = `用户离开约 ${Math.round(prevIdleMs / 60_000)} 分钟后回到了电脑前`;
        }
      }

      if (!summary || onCooldown) continue;
      if (canTrigger && !canTrigger(watch, scene)) continue;
      if (watch.kind === 'window_dwell') this.dwellStartMs.delete(watch.id);
      if (watch.kind === 'idle_for') this.idleFired.add(watch.id);
      watch.triggeredCount += 1;
      watch.lastTriggeredAt = nowMs;
      if (watch.origin === 'self_initiated') this.lastGlobalSelfTriggerAt = nowMs;
      mutated = true;

      triggers.push({
        watch: { ...watch, match: { ...watch.match } },
        at: nowMs,
        summary,
        attachScreenshot: Boolean(watch.attachScreenshot && policy.watchAttachScreenshot && !fgSensitive),
        windowInfo: fgSensitive
          ? { title: null, processName: null, processPath: null, fullscreen: windowInfo.fullscreen, fullscreenKind: windowInfo.fullscreenKind }
          : { ...windowInfo },
        scene,
      });

      if (watch.once) toRemove.add(watch.id);
    }

    if (toRemove.size > 0) {
      for (const id of toRemove) {
        this.dwellStartMs.delete(id);
        this.idleFired.delete(id);
      }
      this.watches = this.watches.filter((w) => !toRemove.has(w.id));
    }
    if (mutated) this.persist();
    return triggers;
  }

  async flush(): Promise<void> {
    await this.writer.flush();
  }

  async flushStrict(): Promise<void> {
    await this.writer.flushStrict();
  }
}
