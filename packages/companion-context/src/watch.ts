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
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SerializedJsonStore } from 'companion-runtime';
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

const MAX_DELAY_SECONDS = 600;
const STALE_PENDING_DELAY_MS = 5 * 60_000;

interface PendingDelayTrigger {
  fireAt: number;
  summary: string;
  eventWindowInfo?: { processName: string | null; title: string | null };
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.round(clamp(val, min, max));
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

interface PersistedWatchesFile {
  version: 1;
  watches: DesktopWatch[];
}

export class WatchManager {
  private readonly store: SerializedJsonStore<PersistedWatchesFile>;
  private get watches(): DesktopWatch[] {
    return this.store.get().watches;
  }
  private set watches(next: DesktopWatch[]) {
    this.store.get().watches = next;
  }
  private readonly dwellStartMs = new Map<string, number>();
  private readonly idleFired = new Set<string>();
  private readonly pendingDelays = new Map<string, PendingDelayTrigger>();
  private lastGlobalSelfTriggerAt = 0;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.store = new SerializedJsonStore<PersistedWatchesFile>({
      file: join(dir, 'watches.json'),
      label: 'companion-context',
      createDefault: () => ({ version: 1, watches: [] }),
      parse: (raw) => {
        const parsed = raw as { version?: number; watches?: DesktopWatch[] };
        if (!Array.isArray(parsed?.watches)) {
          return { ok: false, error: 'top-level watches array is missing' };
        }
        const now = Date.now();
        const watches = parsed.watches.filter((w) => {
          if (!w || typeof w.id !== 'string' || !VALID_KINDS.has(w.kind)) return false;
          if (!w.match || typeof w.match !== 'object' || Array.isArray(w.match)) return false;
          if (w.permanent === true && w.expiresAt === null) return true;
          return typeof w.expiresAt === 'number' && w.expiresAt > now;
        }).map((w) => {
          const permanent = w.permanent === true && w.expiresAt === null;
          const delaySeconds = clampInt(w.delaySeconds, 0, MAX_DELAY_SECONDS, 0);
          return {
            ...w,
            permanent,
            expiresAt: permanent ? null : (w.expiresAt as number),
            ...(delaySeconds > 0 ? { delaySeconds } : {}),
            cooldownSec: typeof w.cooldownSec === 'number' && Number.isFinite(w.cooldownSec) ? Math.max(5, Math.round(w.cooldownSec)) : 120,
            triggeredCount: typeof w.triggeredCount === 'number' && Number.isFinite(w.triggeredCount) && w.triggeredCount >= 0 ? Math.round(w.triggeredCount) : 0,
            lastTriggeredAt: typeof w.lastTriggeredAt === 'number' && Number.isFinite(w.lastTriggeredAt) ? w.lastTriggeredAt : null,
          };
        });
        return { ok: true, value: { version: 1, watches } };
      },
      serialize: (s) => `${JSON.stringify(s, null, 2)}\n`,
    });
  }

  isLoadBlocked(): boolean {
    return this.store.isLoadBlocked();
  }

  /** Clears volatile dwell/idle/delay tracking without removing persisted watches. */
  resetTransientState(): void {
    this.dwellStartMs.clear();
    this.idleFired.clear();
    this.pendingDelays.clear();
  }

  private assertWritable(): void {
    if (this.store.isLoadBlocked()) {
      throw new Error('事件订阅配置文件启动读取失败，已阻止覆盖以保护原有数据');
    }
  }

  saveCreateWatch(input: CreateWatchInput, policy: DesktopContextConfig, nowMs = Date.now()): Promise<DesktopWatch> {
    return this.store.transact((state) => {
      const created = this.createWatch(input, policy, nowMs, false);
      return {
        result: created,
        rollback: () => {
          state.watches = state.watches.filter((w) => w.id !== created.id);
          this.dwellStartMs.delete(created.id);
          this.idleFired.delete(created.id);
          this.pendingDelays.delete(created.id);
        },
      };
    });
  }

  saveCancelWatch(id: string): Promise<boolean> {
    return this.store.transact((state) => {
      const existing = state.watches.find((w) => w.id === id);
      const snapshot = existing ? { ...existing, match: { ...existing.match } } : null;
      const prevDwell = this.dwellStartMs.get(id);
      const hadIdle = this.idleFired.has(id);
      const prevDelay = this.pendingDelays.get(id);
      const ok = this.cancelWatch(id, false);
      return {
        result: ok,
        skipWrite: !ok,
        rollback: () => {
          if (!snapshot) return;
          if (!state.watches.some((w) => w.id === snapshot.id)) {
            state.watches.push(snapshot);
            if (prevDwell !== undefined) this.dwellStartMs.set(snapshot.id, prevDwell);
            if (hadIdle) this.idleFired.add(snapshot.id);
            if (prevDelay) this.pendingDelays.set(snapshot.id, prevDelay);
          }
        },
      };
    });
  }

  saveClearAll(): Promise<number> {
    return this.store.transact((state) => {
      const cleared = state.watches.map((w) => ({ ...w, match: { ...w.match } }));
      const prevDwell = new Map(this.dwellStartMs);
      const prevIdle = new Set(this.idleFired);
      const prevDelays = new Map(this.pendingDelays);
      const count = this.clearAll(false);
      return {
        result: count,
        skipWrite: count === 0,
        rollback: () => {
          for (const w of cleared) {
            if (!state.watches.some((cur) => cur.id === w.id)) {
              state.watches.push(w);
              const d = prevDwell.get(w.id);
              if (d !== undefined) this.dwellStartMs.set(w.id, d);
              if (prevIdle.has(w.id)) this.idleFired.add(w.id);
              const pd = prevDelays.get(w.id);
              if (pd) this.pendingDelays.set(w.id, pd);
            }
          }
        },
      };
    });
  }

  private persist(): void {
    if (this.store.isLoadBlocked()) return;
    void this.store.enqueueSave().catch(() => {});
  }

  pruneExpired(nowMs = Date.now()): number {
    const before = this.watches.length;
    this.watches = this.watches.filter((w) => {
      if (w.permanent === true || w.expiresAt === null) return true;
      if (w.expiresAt <= nowMs) {
        this.dwellStartMs.delete(w.id);
        this.idleFired.delete(w.id);
        this.pendingDelays.delete(w.id);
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

  createWatch(input: CreateWatchInput, policy: DesktopContextConfig, nowMs = Date.now(), persist = true): DesktopWatch {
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
    const permanent = input.permanent === true;
    if (permanent) {
      if (policy.maxPermanentWatches <= 0) {
        throw new Error('已关闭长期/永久事件订阅（长期订阅上限为 0）');
      }
      const permCount = this.watches.filter((w) => w.permanent === true || w.expiresAt === null).length;
      if (permCount >= policy.maxPermanentWatches) {
        throw new Error(`当前长期订阅数量已达上限 (${policy.maxPermanentWatches})，请先取消旧订阅`);
      }
    } else {
      const tempCount = this.watches.filter((w) => w.permanent !== true && w.expiresAt !== null).length;
      if (tempCount >= policy.maxActiveWatches) {
        throw new Error(`当前活跃临时订阅数量已达上限 (${policy.maxActiveWatches})，请先取消旧订阅`);
      }
    }
    const match = sanitizeMatch(input.kind, input.match ?? {});
    const ttlHours = typeof input.ttlHours === 'number' && Number.isFinite(input.ttlHours)
      ? clamp(input.ttlHours, 0.1, 24)
      : clamp(policy.defaultWatchTtlHours, 1, 24);
    const delaySeconds = clampInt(input.delaySeconds, 0, MAX_DELAY_SECONDS, 0);
    const cooldownSec = typeof input.cooldownSec === 'number' && Number.isFinite(input.cooldownSec)
      ? Math.round(clamp(input.cooldownSec, origin === 'user_requested' ? 5 : policy.watchCooldownSec, 86_400))
      : policy.watchCooldownSec;

    const watch: DesktopWatch = {
      id: `w_${randomUUID().slice(0, 8)}`,
      kind: input.kind,
      origin,
      match,
      reason,
      once: typeof input.once === 'boolean' ? input.once : !permanent,
      permanent,
      ...(delaySeconds > 0 ? { delaySeconds } : {}),
      attachScreenshot: input.attachScreenshot === true,
      cooldownSec,
      createdAt: nowMs,
      expiresAt: permanent ? null : nowMs + Math.round(ttlHours * 3600_000),
      triggeredCount: 0,
      lastTriggeredAt: null,
    };
    this.watches.push(watch);
    if (persist) this.persist();
    return { ...watch, match: { ...watch.match } };
  }

  cancelWatch(id: string, persist = true): boolean {
    this.assertWritable();
    const idx = this.watches.findIndex((w) => w.id === id);
    if (idx < 0) return false;
    this.watches.splice(idx, 1);
    this.dwellStartMs.delete(id);
    this.idleFired.delete(id);
    this.pendingDelays.delete(id);
    if (persist) this.persist();
    return true;
  }

  clearAll(persist = true): number {
    this.assertWritable();
    const count = this.watches.length;
    this.watches = [];
    this.dwellStartMs.clear();
    this.idleFired.clear();
    this.pendingDelays.clear();
    if (persist && count > 0) this.persist();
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
    /** Global Layer-0 privacy mode flag. */
    privacyMode?: boolean;
    /** Explicit upstream sensitivity flag (set when `windowInfo` was already scrubbed by caller). */
    fgSensitive?: boolean;
    /** Optional delivery-gate predicate; returning false keeps the watch armed instead of consuming/deleting it. */
    canTrigger?: (watch: DesktopWatch, scene: ActivityScene) => boolean;
  }): DesktopWatchTrigger[] {
    const { nowMs, windowInfo, scene, prevScene, idleMs, prevIdleMs, sensorEvents, policy, canTrigger } = input;
    this.pruneExpired(nowMs);
    if (!policy.enabled || !policy.watchesEnabled || input.privacyMode === true) {
      this.dwellStartMs.clear();
      this.idleFired.clear();
      this.pendingDelays.clear();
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

      const pending = this.pendingDelays.get(watch.id);
      if (pending) {
        if (watch.kind === 'idle_for' && idleMs !== null && idleMs < 15_000) {
          this.pendingDelays.delete(watch.id);
          this.idleFired.delete(watch.id);
          continue;
        }
        if (watch.origin === 'self_initiated' && !policy.allowSelfInitiatedWatches) {
          this.pendingDelays.delete(watch.id);
          continue;
        }
        if (nowMs < pending.fireAt) continue;
        if (nowMs - pending.fireAt > STALE_PENDING_DELAY_MS) {
          this.pendingDelays.delete(watch.id);
          continue;
        }
        if (pending.eventWindowInfo && isSensitiveWindow(pending.eventWindowInfo, policy.sensitivePatterns) !== null) {
          this.pendingDelays.delete(watch.id);
          continue;
        }
        if (fgSensitive || onCooldown) continue;
        if (canTrigger && !canTrigger(watch, scene)) continue;
        this.pendingDelays.delete(watch.id);
        watch.triggeredCount += 1;
        watch.lastTriggeredAt = nowMs;
        if (watch.origin === 'self_initiated') this.lastGlobalSelfTriggerAt = nowMs;
        mutated = true;

        triggers.push({
          watch: { ...watch, match: { ...watch.match } },
          at: nowMs,
          summary: pending.summary,
          attachScreenshot: Boolean(watch.attachScreenshot && policy.watchAttachScreenshot),
          windowInfo: { ...windowInfo },
          ...(pending.eventWindowInfo ? { eventWindowInfo: pending.eventWindowInfo } : {}),
          scene,
        });

        if (watch.once) toRemove.add(watch.id);
        continue;
      }

      // Stateful kinds (`window_dwell`, `idle_for`) must still update/reset their tracking during cooldown;
      // stateless kinds can skip matching when onCooldown.
      let summary: string | null = null;
      let eventWindowInfo: { processName: string | null; title: string | null } | undefined;
      if (watch.kind === 'app_opened' || watch.kind === 'app_closed') {
        if (onCooldown) continue;
        for (const ev of sensorEvents) {
          if (ev.kind !== watch.kind) continue;
          if (isSensitiveWindow({ processName: ev.processName, title: ev.title }, policy.sensitivePatterns)) continue;
          if (matchesWindowPatterns({ processName: ev.processName, title: ev.title }, watch.match)) {
            const label = [ev.processName, ev.title].filter(Boolean).join(' · ') || '目标应用';
            summary = watch.kind === 'app_opened' ? `检测到打开了：${label}` : `检测到关闭了：${label}`;
            eventWindowInfo = { processName: ev.processName ?? null, title: ev.title ?? null };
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
              eventWindowInfo = { processName: ev.processName ?? null, title: ev.title ?? null };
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
            eventWindowInfo = { processName: windowInfo.processName ?? null, title: windowInfo.title ?? null };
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
      if (fgSensitive) continue;
      const delaySec = clampInt(watch.delaySeconds, 0, MAX_DELAY_SECONDS, 0);
      if (delaySec > 0) {
        if (watch.kind === 'window_dwell') this.dwellStartMs.delete(watch.id);
        if (watch.kind === 'idle_for') this.idleFired.add(watch.id);
        this.pendingDelays.set(watch.id, {
          fireAt: nowMs + delaySec * 1000,
          summary,
          ...(eventWindowInfo ? { eventWindowInfo } : {}),
        });
        continue;
      }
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
        ...(eventWindowInfo ? { eventWindowInfo } : {}),
        scene,
      });

      if (watch.once) toRemove.add(watch.id);
    }

    if (toRemove.size > 0) {
      for (const id of toRemove) {
        this.dwellStartMs.delete(id);
        this.idleFired.delete(id);
        this.pendingDelays.delete(id);
      }
      this.watches = this.watches.filter((w) => !toRemove.has(w.id));
    }
    if (mutated) this.persist();
    return triggers;
  }

  async flush(): Promise<void> {
    await this.store.flush();
  }

  async flushStrict(): Promise<void> {
    await this.store.flushStrict();
  }
}
