/**
 * Debounced desktop activity timeline & privacy-safe daily habit digest.
 *
 * - Raw Alt+Tab switches shorter than `minDwellSec` are dropped (zero flicker noise).
 * - Sensitive windows and privacyMode immediately close the active session and record nothing.
 * - Only aggregated app/scene/hour statistics persist to `daily_stats.json` (last 14 days),
 *   never raw window title logs.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SerializedJsonStore } from 'companion-runtime';
import { parseBrowserTitle } from './browser.ts';
import { isSensitiveWindow } from './policy.ts';
import type {
  ActivityScene,
  ActivitySession,
  DailyHabitStats,
  DesktopContextConfig,
  ForegroundWindowInfo,
  InputIntensityLevel,
} from './types.ts';

const MAX_SESSIONS = 200;
const SESSION_RETENTION_MS = 6 * 3600_000;
const MAX_DAILY_DAYS = 14;
const PERSIST_DEBOUNCE_MS = 30_000;
const MIN_DIGEST_MINUTES = 15;

const SCENE_LABELS: Readonly<Record<ActivityScene, string>> = {
  deep_work: '专注',
  entertainment_game: '娱乐/游戏',
  casual: '日常',
  away: '离席',
};

interface PersistedDailyStatsFile {
  version: 1;
  lastDigestDate: string | null;
  days: Record<string, DailyHabitStats>;
}

function localDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatClockHM(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatRelativeAgeZh(ageMs: number): string {
  const sec = Math.max(0, Math.round(ageMs / 1000));
  if (sec < 10) return '刚刚';
  if (sec < 60) return `${sec}秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分钟前`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  if (hr < 6 && remMin > 0) return `${hr}小时${remMin}分钟前`;
  return `${hr}小时前`;
}

function formatClock(ms: number): string {
  return formatClockHM(ms);
}

function emptyDayStats(dateKey: string): DailyHabitStats {
  return {
    dateKey,
    totalTrackedSec: 0,
    sceneSec: { deep_work: 0, entertainment_game: 0, casual: 0, away: 0 },
    hourlyActiveMin: new Array<number>(24).fill(0),
    apps: {},
    firstActiveAt: null,
    lastActiveAt: null,
  };
}

function appLabelOf(processName: string | null, browserName: string | null): string {
  if (browserName) return browserName;
  if (!processName) return '桌面';
  return processName.replace(/\.exe$/i, '').trim() || processName;
}

function sessionKeyOf(proc: string | null, title: string | null, scene: ActivityScene): string {
  return `${(proc ?? '').toLowerCase()}||${(title ?? '').slice(0, 80)}||${scene}`;
}

export class ActivityTimeline {
  private readonly store: SerializedJsonStore<PersistedDailyStatsFile>;
  private readonly sessions: ActivitySession[] = [];
  private get persisted(): PersistedDailyStatsFile {
    return this.store.get();
  }
  private dirty = false;
  private lastPersistAt = 0;

  private active: {
    key: string;
    id: string;
    startedAt: number;
    lastSeenAt: number;
    lastStatsAt: number;
    processName: string | null;
    appLabel: string;
    title: string | null;
    browserPageTitle: string | null;
    scene: ActivityScene;
    intensity: InputIntensityLevel;
    sessionCountedDateKey: string | null;
  } | null = null;

  private pending: {
    key: string;
    firstSeenAt: number;
    processName: string | null;
    appLabel: string;
    title: string | null;
    browserPageTitle: string | null;
    scene: ActivityScene;
    intensity: InputIntensityLevel;
  } | null = null;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.store = new SerializedJsonStore<PersistedDailyStatsFile>({
      file: join(dir, 'daily_stats.json'),
      label: 'companion-context',
      createDefault: () => ({ version: 1, lastDigestDate: null, days: {} }),
      parse: (raw) => {
        const parsed = raw as Partial<PersistedDailyStatsFile>;
        if (!parsed.days || typeof parsed.days !== 'object' || Array.isArray(parsed.days)) {
          return { ok: false, error: 'top-level days map is missing or invalid' };
        }
        return {
          ok: true,
          value: {
            version: 1,
            lastDigestDate: typeof parsed.lastDigestDate === 'string' ? parsed.lastDigestDate : null,
            days: { ...parsed.days },
          },
        };
      },
      serialize: (s) => `${JSON.stringify(s, null, 2)}\n`,
    });
  }

  observe(sample: {
    nowMs: number;
    windowInfo: ForegroundWindowInfo;
    scene: ActivityScene;
    intensity: InputIntensityLevel;
    policy: DesktopContextConfig;
    /** Global Layer-0 privacy mode flag. */
    privacyMode?: boolean;
    /** Explicit upstream sensitivity flag (set when `windowInfo` was already scrubbed by caller). */
    sensitive?: boolean;
  }): void {
    const { nowMs, windowInfo, scene, intensity, policy } = sample;
    if (!policy.enabled || !policy.trackWindows || sample.privacyMode === true || sample.sensitive) {
      this.closeActive(nowMs);
      this.pending = null;
      return;
    }

    if (scene !== 'away' && isSensitiveWindow(windowInfo, policy.sensitivePatterns)) {
      this.closeActive(nowMs);
      this.pending = null;
      return;
    }

    if (this.active && !policy.trackBrowserTitles && this.active.browserPageTitle !== null) {
      this.active.title = null;
      this.active.browserPageTitle = null;
    }

    const proc = scene === 'away' ? null : (windowInfo.processName?.trim() || null);
    const rawTitle = scene === 'away' ? null : (windowInfo.title?.trim() || null);
    const browser = scene === 'away'
      ? { isBrowser: false, browserName: null, pageTitle: null }
      : parseBrowserTitle(proc, rawTitle);
    const keptTitle = browser.isBrowser && !policy.trackBrowserTitles ? null : rawTitle;
    const browserPageTitle = browser.isBrowser && policy.trackBrowserTitles ? browser.pageTitle : null;
    const appLabel = scene === 'away' ? '离席' : appLabelOf(proc, browser.browserName);
    const key = sessionKeyOf(proc, browserPageTitle ?? keptTitle, scene);

    if (this.active && this.active.key === key) {
      this.pending = null;
      this.accumulateStats(this.active, nowMs);
      this.active.lastSeenAt = nowMs;
      this.active.intensity = intensity;
      this.maybePersist(nowMs);
      return;
    }

    const dwellMs = Math.max(2, policy.minDwellSec) * 1000;
    if (!this.pending || this.pending.key !== key) {
      this.pending = {
        key,
        firstSeenAt: nowMs,
        processName: proc,
        appLabel,
        title: keptTitle,
        browserPageTitle,
        scene,
        intensity,
      };
      if (this.active) {
        this.accumulateStats(this.active, nowMs);
        this.active.lastSeenAt = nowMs;
      }
      return;
    }

    if (nowMs - this.pending.firstSeenAt < dwellMs) {
      return;
    }

    const next = this.pending;
    this.pending = null;
    this.closeActive(next.firstSeenAt);
    this.active = {
      key: next.key,
      id: `ses_${randomUUID().slice(0, 8)}`,
      startedAt: next.firstSeenAt,
      lastSeenAt: nowMs,
      lastStatsAt: next.firstSeenAt,
      processName: next.processName,
      appLabel: next.appLabel,
      title: next.title,
      browserPageTitle: next.browserPageTitle,
      scene: next.scene,
      intensity: next.intensity,
      sessionCountedDateKey: null,
    };
    this.accumulateStats(this.active, nowMs);
    this.pruneSessions(nowMs);
    this.maybePersist(nowMs);
  }

  /** Closes the currently active session immediately (used on stop / disable / privacy transition). */
  closeActiveNow(nowMs = Date.now()): void {
    this.closeActive(nowMs);
    this.pending = null;
  }

  private closeActive(endMs: number): void {
    if (!this.active) return;
    const cur = this.active;
    this.active = null;
    const endedAt = Math.max(cur.startedAt, endMs);
    this.accumulateStats(cur, endedAt);
    const durationSec = Math.round((endedAt - cur.startedAt) / 1000);
    if (durationSec < 2) return;
    const prev = this.sessions.at(-1);
    if (
      prev
      && prev.processName === cur.processName
      && prev.scene === cur.scene
      && (prev.browserPageTitle ?? prev.title) === (cur.browserPageTitle ?? cur.title)
      && cur.startedAt - prev.endedAt <= 15_000
    ) {
      prev.endedAt = endedAt;
      prev.durationSec = Math.round((prev.endedAt - prev.startedAt) / 1000);
      prev.intensity = cur.intensity;
    } else {
      this.sessions.push({
        id: cur.id,
        startedAt: cur.startedAt,
        endedAt,
        durationSec,
        processName: cur.processName,
        appLabel: cur.appLabel,
        title: cur.title,
        browserPageTitle: cur.browserPageTitle,
        scene: cur.scene,
        intensity: cur.intensity,
      });
    }
    this.pruneSessions(endedAt);
    this.dirty = true;
  }

  private accumulateStats(cur: NonNullable<ActivityTimeline['active']>, nowMs: number): void {
    const deltaMs = nowMs - cur.lastStatsAt;
    if (deltaMs <= 0) return;
    // Cap a single tick delta (e.g. after system sleep/suspend) to 2 minutes
    const clampedSec = Math.min(120, deltaMs / 1000);
    cur.lastStatsAt = nowMs;
    if (clampedSec < 0.2) return;

    const dateKey = localDateKey(nowMs);
    let day = this.persisted.days[dateKey];
    if (!day) {
      day = emptyDayStats(dateKey);
      this.persisted.days[dateKey] = day;
      this.pruneDays();
    }
    day.sceneSec[cur.scene] = (day.sceneSec[cur.scene] ?? 0) + clampedSec;
    if (cur.scene !== 'away') {
      day.totalTrackedSec += clampedSec;
      const hour = new Date(nowMs).getHours();
      day.hourlyActiveMin[hour] = (day.hourlyActiveMin[hour] ?? 0) + clampedSec / 60;
      const dayStart = new Date(nowMs);
      dayStart.setHours(0, 0, 0, 0);
      const firstCandidate = Math.max(cur.startedAt, dayStart.getTime());
      if (day.firstActiveAt === null || firstCandidate < day.firstActiveAt) {
        day.firstActiveAt = firstCandidate;
      }
      day.lastActiveAt = nowMs;
      const appKey = (cur.processName ?? cur.appLabel).toLowerCase();
      let appStat = day.apps[appKey];
      if (!appStat) {
        appStat = {
          appLabel: cur.appLabel,
          processName: cur.processName,
          scene: cur.scene,
          durationSec: 0,
          sessions: 0,
        };
        day.apps[appKey] = appStat;
      }
      if (cur.sessionCountedDateKey !== dateKey) {
        cur.sessionCountedDateKey = dateKey;
        appStat.sessions += 1;
      }
      appStat.durationSec += clampedSec;
      appStat.scene = cur.scene;
    }
    this.dirty = true;
  }

  private pruneSessions(nowMs: number): void {
    const cutoff = nowMs - SESSION_RETENTION_MS;
    while (this.sessions.length > 0 && this.sessions[0]!.endedAt < cutoff) {
      this.sessions.shift();
    }
    if (this.sessions.length > MAX_SESSIONS) {
      this.sessions.splice(0, this.sessions.length - MAX_SESSIONS);
    }
  }

  private pruneDays(): void {
    const keys = Object.keys(this.persisted.days).sort();
    while (keys.length > MAX_DAILY_DAYS) {
      const oldest = keys.shift();
      if (oldest) delete this.persisted.days[oldest];
    }
  }

  private maybePersist(nowMs: number): void {
    if (!this.dirty || this.store.isLoadBlocked()) return;
    if (nowMs - this.lastPersistAt < PERSIST_DEBOUNCE_MS) return;
    this.persistNow(nowMs);
  }

  private persistNow(nowMs = Date.now()): void {
    if (!this.dirty || this.store.isLoadBlocked()) return;
    this.dirty = false;
    this.lastPersistAt = nowMs;
    void this.store.enqueueSave().catch(() => {});
  }

  getRecentSessions(
    windowMinutes: number,
    maxEntries: number,
    nowMs = Date.now(),
    filter?: { sensitivePatterns?: readonly string[]; trackBrowserTitles?: boolean },
  ): ActivitySession[] {
    const cutoff = nowMs - Math.max(1, windowMinutes) * 60_000;
    const raw: ActivitySession[] = this.sessions
      .filter((s) => s.endedAt >= cutoff)
      .map((s) => ({ ...s }));
    if (this.active && this.active.lastSeenAt >= cutoff) {
      raw.push({
        id: this.active.id,
        startedAt: this.active.startedAt,
        endedAt: nowMs,
        durationSec: Math.max(0, Math.round((nowMs - this.active.startedAt) / 1000)),
        processName: this.active.processName,
        appLabel: this.active.appLabel,
        title: this.active.title,
        browserPageTitle: this.active.browserPageTitle,
        scene: this.active.scene,
        intensity: this.active.intensity,
        isActive: true,
      });
    }
    const patterns = filter?.sensitivePatterns;
    const keepBrowserTitle = filter?.trackBrowserTitles;
    const list: ActivitySession[] = [];
    for (const s of raw) {
      if (s.scene !== 'away' && patterns !== undefined) {
        if (
          isSensitiveWindow({ processName: s.processName, title: s.title }, patterns) !== null
          || (s.browserPageTitle && isSensitiveWindow({ processName: s.processName, title: s.browserPageTitle }, patterns) !== null)
        ) {
          continue;
        }
      }
      if (keepBrowserTitle === false && (s.browserPageTitle !== null || parseBrowserTitle(s.processName, s.title).isBrowser)) {
        list.push({ ...s, title: null, browserPageTitle: null });
      } else {
        list.push(s);
      }
    }
    const cap = Math.max(1, maxEntries);
    return list.length > cap ? list.slice(list.length - cap) : list;
  }

  formatRecentTimeline(opts: {
    windowMinutes: number;
    maxEntries: number;
    nowMs?: number;
    sensitivePatterns?: readonly string[];
    trackBrowserTitles?: boolean;
  }): string | null {
    const nowMs = opts.nowMs ?? Date.now();
    const sessions = this.getRecentSessions(opts.windowMinutes, opts.maxEntries, nowMs, {
      sensitivePatterns: opts.sensitivePatterns,
      trackBrowserTitles: opts.trackBrowserTitles,
    });
    if (sessions.length === 0) return null;
    const lines = sessions.map((s) => {
      const dur = s.durationSec >= 60 ? `${Math.max(1, Math.round(s.durationSec / 60))}分钟` : `${Math.max(1, s.durationSec)}秒`;
      const detailRaw = s.browserPageTitle
        ? `网页「${s.browserPageTitle.slice(0, 48)}」`
        : (s.title ? s.title.slice(0, 48) : '');
      const label = detailRaw ? `${s.appLabel} · ${detailRaw}` : s.appLabel;
      if (s.isActive) {
        return `- 当前（已持续${dur}）${label}（${SCENE_LABELS[s.scene]}）`;
      }
      const refMs = s.endedAt > s.startedAt ? s.endedAt : s.startedAt;
      const relAge = formatRelativeAgeZh(nowMs - refMs);
      return `- ${relAge} ${label}（${SCENE_LABELS[s.scene]}，持续${dur}）`;
    });
    return lines.join('\n');
  }

  getTodayStats(nowMs = Date.now()): DailyHabitStats | null {
    const day = this.persisted.days[localDateKey(nowMs)];
    return day ? structuredClone(day) : null;
  }

  getLastDigestDate(): string | null {
    return this.persisted.lastDigestDate;
  }

  getPendingHabitDigestDate(nowMs = Date.now()): string | null {
    const d = new Date(nowMs);
    d.setDate(d.getDate() - 1);
    const yesterdayKey = localDateKey(d.getTime());
    if (this.persisted.lastDigestDate && this.persisted.lastDigestDate >= yesterdayKey) return null;
    const day = this.persisted.days[yesterdayKey];
    if (!day || day.totalTrackedSec < MIN_DIGEST_MINUTES * 60) return null;
    return yesterdayKey;
  }

  markHabitDigestConsumed(dateKey: string): void {
    this.persisted.lastDigestDate = dateKey;
    this.dirty = true;
    this.persistNow();
  }

  buildDailyHabitDigest(dateKey: string): string | null {
    const day = this.persisted.days[dateKey];
    if (!day || day.totalTrackedSec < MIN_DIGEST_MINUTES * 60) return null;
    const totalMin = Math.round(day.totalTrackedSec / 60);
    const deepMin = Math.round((day.sceneSec.deep_work ?? 0) / 60);
    const gameMin = Math.round((day.sceneSec.entertainment_game ?? 0) / 60);
    const casualMin = Math.round((day.sceneSec.casual ?? 0) / 60);
    const topApps = Object.values(day.apps)
      .sort((a, b) => b.durationSec - a.durationSec)
      .slice(0, 5)
      .map((a) => `${a.appLabel} ${Math.max(1, Math.round(a.durationSec / 60))}分钟`);
    const span = day.firstActiveAt && day.lastActiveAt
      ? `${formatClock(day.firstActiveAt)}–${formatClock(day.lastActiveAt)}`
      : '未知';
    const peakHours = day.hourlyActiveMin
      .map((m, h) => ({ h, m }))
      .filter((x) => x.m >= 15)
      .sort((a, b) => b.m - a.m)
      .slice(0, 3)
      .map((x) => `${x.h}点`);
    const lines = [
      `[${dateKey} 桌面行为摘要]`,
      `- 活跃时段：${span}（合计活跃约 ${totalMin} 分钟）`,
      `- 场景分布：专注 ${deepMin} 分钟 / 娱乐与游戏 ${gameMin} 分钟 / 日常 ${casualMin} 分钟`,
      ...(topApps.length > 0 ? [`- 常用应用：${topApps.join('、')}`] : []),
      ...(peakHours.length > 0 ? [`- 高活跃小时：${peakHours.join('、')}`] : []),
    ];
    return lines.join('\n');
  }

  async flush(): Promise<void> {
    this.persistNow();
    await this.store.flush();
  }
}
