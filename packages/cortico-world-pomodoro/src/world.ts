/**
 * Cortico World extension: `world:pomodoro`.
 *
 * - When `enabled === false`, `tools()` returns `[]`, timer stops, and any focus lock is released.
 * - During `focus` phase (when `lockDeepWorkOnFocus === true`), signals the optional `PomodoroFocusSink`
 *   so proactive hosts can pause outreach while focusing.
 * - On focus completion, releases the focus lock, records daily/weekly stats, and emits a
 *   `pomodoro.transition` event.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Language } from 'cortico/core/language.ts';
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { describeTools, type WorldContext, type WorldDefinition, type WorldDescribe, type WorldSection } from 'cortico/world.ts';
import { FileWriteQueue, readFileSafe } from 'companion-runtime';

export const POMODORO_WORLD_ID = 'pomodoro';

export type PomodoroPhase = 'idle' | 'focus' | 'short_break' | 'long_break' | 'paused';

export interface PomodoroConfig {
  enabled: boolean;
  focusMinutes: number;
  shortBreakMinutes: number;
  longBreakMinutes: number;
  roundsBeforeLongBreak: number;
  autoContinue: boolean;
  lockDeepWorkOnFocus: boolean;
  announceTransitions: boolean;
}

export interface PomodoroDailyStats {
  date: string;
  completedFocus: number;
  focusedMinutes: number;
}

export interface PomodoroStatusView {
  config: PomodoroConfig;
  phase: PomodoroPhase;
  pausedFrom: Exclude<PomodoroPhase, 'idle' | 'paused'> | null;
  task: string;
  remainingSeconds: number;
  totalSeconds: number;
  roundInCycle: number;
  today: PomodoroDailyStats;
  week: {
    completedFocus: number;
    focusedMinutes: number;
    days: PomodoroDailyStats[];
  };
}

/** Structural focus-lock sink (satisfied by `FocusSignalBus` in `companion-proactive`). */
export interface PomodoroFocusSink {
  setFocusLock(ownerId: string, locked: boolean, detail?: { label?: string; expiresAtMs?: number }): void;
  notifyBreakStarted(ownerId: string, label?: string): void;
}

export interface PomodoroWorldAssembly {
  deployDir?: string;
  focusBus?: PomodoroFocusSink;
  reloadPrefix?: () => Promise<void>;
  language?: () => Language;
  now?: () => number;
}

export function defaultPomodoroConfig(): PomodoroConfig {
  return {
    enabled: true,
    focusMinutes: 25,
    shortBreakMinutes: 5,
    longBreakMinutes: 15,
    roundsBeforeLongBreak: 4,
    autoContinue: false,
    lockDeepWorkOnFocus: true,
    announceTransitions: true,
  };
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function localDayKey(ms: number): string {
  return new Intl.DateTimeFormat('en-CA').format(new Date(ms));
}

export const POMODORO_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  {
    name: 'pomodoro_start',
    tags: ['act'],
    description: 'Start a Pomodoro focus session (locks deep-work do-not-disturb while focusing). Call when the user asks to start a focus timer or pomodoro.',
    parameters: {
      type: 'object',
      properties: {
        minutes: { type: 'integer', minimum: 5, maximum: 120, description: 'Optional custom focus duration in minutes.' },
        task: { type: 'string', description: 'Optional brief focus goal or task label.' },
      },
      required: [],
    },
  },
  {
    name: 'pomodoro_pause',
    tags: ['act'],
    description: 'Pause the currently running Pomodoro timer and temporarily release the focus lock.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'pomodoro_resume',
    tags: ['act'],
    description: 'Resume a paused Pomodoro timer.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'pomodoro_extend',
    tags: ['act'],
    description: 'Extend the current Pomodoro timer by the specified number of minutes.',
    parameters: {
      type: 'object',
      properties: {
        minutes: { type: 'integer', minimum: 1, maximum: 60, description: 'Minutes to add (e.g. 5).' },
      },
      required: ['minutes'],
    },
  },
  {
    name: 'pomodoro_stop',
    tags: ['act'],
    description: 'Stop and reset the active Pomodoro timer, releasing any focus lock.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'pomodoro_status',
    tags: ['read'],
    description: 'Check current Pomodoro phase, remaining time, and today\'s completed focus rounds.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
];

interface PersistedPomodoro {
  config: PomodoroConfig;
  today: PomodoroDailyStats;
  recentDays?: PomodoroDailyStats[];
}

export class PomodoroWorld implements World {
  readonly id = POMODORO_WORLD_ID;
  private readonly stateFile: string;
  private readonly writer = new FileWriteQueue();
  private readonly focusBus: PomodoroFocusSink | null;
  private readonly reloadPrefix: () => Promise<void>;
  private readonly now: () => number;
  private host: WorldHost | null = null;
  private config: PomodoroConfig;
  private today: PomodoroDailyStats;
  private recentDays: PomodoroDailyStats[];

  private phase: PomodoroPhase = 'idle';
  private pausedFrom: Exclude<PomodoroPhase, 'idle' | 'paused'> | null = null;
  private task = '';
  private targetEndsAt = 0;
  private totalDurationMs = 0;
  private pausedRemainingMs = 0;
  private roundInCycle = 0;
  private lastTickAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    assembly: PomodoroWorldAssembly = {},
    private readonly worldCtx?: Pick<WorldContext<WorldSection>, 'cfg' | 'persist' | 'restart'>
      & Partial<Pick<WorldContext<WorldSection>, 'botDir' | 'dataDir'>>,
  ) {
    this.focusBus = assembly.focusBus ?? null;
    this.reloadPrefix = assembly.reloadPrefix ?? (async () => {});
    this.now = assembly.now ?? Date.now;
    const deployDir = assembly.deployDir || worldCtx?.botDir || worldCtx?.dataDir || process.cwd();
    const dir = join(deployDir, 'plugins');
    mkdirSync(dir, { recursive: true });
    this.stateFile = join(dir, 'pomodoro.json');
    const loaded = this.loadPersisted();
    this.config = loaded.config;
    this.today = loaded.today;
    this.recentDays = loaded.recentDays ?? [];
  }

  private isEnabled(): boolean {
    return this.worldCtx ? this.worldCtx.cfg.enabled : this.config.enabled;
  }

  private pruneRecentDays(days: PomodoroDailyStats[], nowMs = this.now()): PomodoroDailyStats[] {
    const todayKey = localDayKey(nowMs);
    const cutoffKey = localDayKey(nowMs - 6 * 86_400_000);
    const byDate = new Map<string, PomodoroDailyStats>();
    for (const d of days) {
      if (!d || typeof d.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d.date)) continue;
      if (d.date < cutoffKey || d.date > todayKey) continue;
      byDate.set(d.date, {
        date: d.date,
        completedFocus: Math.max(0, Math.round(Number(d.completedFocus) || 0)),
        focusedMinutes: Math.max(0, Math.round(Number(d.focusedMinutes) || 0)),
      });
    }
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-7);
  }

  private loadPersisted(): PersistedPomodoro {
    const def = defaultPomodoroConfig();
    const nowMs = this.now();
    const todayKey = localDayKey(nowMs);
    const emptyToday: PomodoroDailyStats = { date: todayKey, completedFocus: 0, focusedMinutes: 0 };
    try {
      const res = readFileSafe(this.stateFile);
      if (res.readError) throw res.readError;
      if (!res.exists || res.content === null) return { config: def, today: emptyToday, recentDays: [] };
      const parsed = JSON.parse(res.content) as Partial<PersistedPomodoro>;
      const priorDays = Array.isArray(parsed.recentDays) ? parsed.recentDays : [];
      if (parsed.today && parsed.today.date && parsed.today.completedFocus > 0) {
        priorDays.push(parsed.today);
      }
      const recentDays = this.pruneRecentDays(priorDays, nowMs);
      const todayFromHistory = recentDays.find((d) => d.date === todayKey);
      const today = parsed.today && parsed.today.date === todayKey
        ? {
          date: todayKey,
          completedFocus: Math.max(0, Math.round(Number(parsed.today.completedFocus) || 0)),
          focusedMinutes: Math.max(0, Math.round(Number(parsed.today.focusedMinutes) || 0)),
        }
        : (todayFromHistory ? { ...todayFromHistory } : emptyToday);
      const pc = parsed.config;
      return {
        config: {
          enabled: typeof pc?.enabled === 'boolean' ? pc.enabled : def.enabled,
          focusMinutes: clampInt(pc?.focusMinutes, 5, 120, def.focusMinutes),
          shortBreakMinutes: clampInt(pc?.shortBreakMinutes, 1, 30, def.shortBreakMinutes),
          longBreakMinutes: clampInt(pc?.longBreakMinutes, 5, 60, def.longBreakMinutes),
          roundsBeforeLongBreak: clampInt(pc?.roundsBeforeLongBreak, 2, 8, def.roundsBeforeLongBreak),
          autoContinue: typeof pc?.autoContinue === 'boolean' ? pc.autoContinue : def.autoContinue,
          lockDeepWorkOnFocus: typeof pc?.lockDeepWorkOnFocus === 'boolean' ? pc.lockDeepWorkOnFocus : def.lockDeepWorkOnFocus,
          announceTransitions: typeof pc?.announceTransitions === 'boolean' ? pc.announceTransitions : def.announceTransitions,
        },
        today,
        recentDays,
      };
    } catch (err) {
      console.warn('[pomodoro] failed to load plugins/pomodoro.json; using defaults:', err instanceof Error ? err.message : String(err));
      return { config: def, today: emptyToday, recentDays: [] };
    }
  }

  private persist(): void {
    const merged = this.pruneRecentDays([...this.recentDays.filter((d) => d.date !== this.today.date), this.today]);
    this.recentDays = merged;
    const cfgPayload = this.worldCtx
      ? (({ enabled: _omit, ...rest }) => rest)(this.config)
      : this.config;
    const data = { config: cfgPayload, today: this.today, recentDays: merged };
    void this.writer.writeAtomic(this.stateFile, `${JSON.stringify(data, null, 2)}\n`).catch((err) => {
      console.warn('[pomodoro] failed to write plugins/pomodoro.json:', err instanceof Error ? err.message : String(err));
    });
  }

  private ensureToday(): void {
    const nowMs = this.now();
    const key = localDayKey(nowMs);
    if (this.today.date !== key) {
      if (this.today.completedFocus > 0 || this.today.focusedMinutes > 0) {
        this.recentDays = this.pruneRecentDays([...this.recentDays.filter((d) => d.date !== this.today.date), { ...this.today }], nowMs);
      } else {
        this.recentDays = this.pruneRecentDays(this.recentDays, nowMs);
      }
      this.today = { date: key, completedFocus: 0, focusedMinutes: 0 };
    }
  }

  private syncFocusLock(): void {
    if (this.isEnabled() && this.config.lockDeepWorkOnFocus && this.phase === 'focus') {
      const label = this.task ? `番茄专注中：${this.task}` : '番茄时钟专注中';
      this.focusBus?.setFocusLock(POMODORO_WORLD_ID, true, { label, expiresAtMs: this.targetEndsAt + 60_000 });
    } else {
      this.focusBus?.setFocusLock(POMODORO_WORLD_ID, false);
    }
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick({ detectClockJump: true }), 1_000);
    this.timer.unref();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Exposed for deterministic unit tests as well as the 1s interval timer. */
  tick(opts?: { detectClockJump?: boolean }): void {
    if (this.phase !== 'focus' && this.phase !== 'short_break' && this.phase !== 'long_break') {
      this.clearTimer();
      return;
    }
    const nowMs = this.now();
    // Pause on large wall-clock jumps (> 5 min, e.g. OS sleep/hibernate) instead of crediting asleep time
    if (opts?.detectClockJump && this.lastTickAt > 0 && nowMs - this.lastTickAt > 5 * 60_000) {
      this.pausedFrom = this.phase;
      this.pausedRemainingMs = Math.max(1_000, this.targetEndsAt - this.lastTickAt);
      this.phase = 'paused';
      this.lastTickAt = 0;
      this.clearTimer();
      this.syncFocusLock();
      return;
    }
    this.lastTickAt = nowMs;
    if (nowMs < this.targetEndsAt) return;
    this.completeCurrentPhase();
  }

  private completeCurrentPhase(skipped = false): void {
    const finished = this.phase;
    if (finished === 'focus') {
      this.ensureToday();
      const mins = Math.max(1, Math.round(this.totalDurationMs / 60_000));
      let isLong = false;
      if (!skipped) {
        this.today.completedFocus += 1;
        this.today.focusedMinutes += mins;
        this.roundInCycle += 1;
        isLong = this.roundInCycle >= this.config.roundsBeforeLongBreak;
        if (isLong) this.roundInCycle = 0;
      }
      const nextPhase: 'short_break' | 'long_break' = isLong ? 'long_break' : 'short_break';
      const breakMins = isLong ? this.config.longBreakMinutes : this.config.shortBreakMinutes;
      const nowMs = this.now();
      this.phase = nextPhase;
      this.totalDurationMs = breakMins * 60_000;
      this.targetEndsAt = nowMs + this.totalDurationMs;
      this.lastTickAt = nowMs;
      this.ensureTimer();
      this.syncFocusLock();
      this.persist();
      if (!skipped) {
        this.focusBus?.notifyBreakStarted(POMODORO_WORLD_ID, `${isLong ? '长休息' : '短休息'}（${breakMins} 分钟）`);
        this.announce(
          `[番茄时钟] 一轮 ${mins} 分钟的专注${this.task ? `（「${this.task}」）` : ''}已经完成啦！今日已累计完成 ${this.today.completedFocus} 个番茄。现在进入 ${breakMins} 分钟${isLong ? '长休息' : '短休息'}，请用温暖轻松的语气夸夸对方并提醒起身喝口水、放松眼睛。`,
        );
      }
      return;
    }

    if (finished === 'short_break' || finished === 'long_break') {
      if (this.config.autoContinue && !skipped) {
        this.startFocus(this.config.focusMinutes, this.task);
        this.announce(`[番茄时钟] 休息结束，已自动开启下一轮 ${this.config.focusMinutes} 分钟专注。轻声提醒一声即可，不要打扰对方进入状态。`);
      } else {
        this.phase = 'idle';
        this.pausedFrom = null;
        this.targetEndsAt = 0;
        this.totalDurationMs = 0;
        this.clearTimer();
        this.syncFocusLock();
        if (!skipped) {
          this.announce('[番茄时钟] 休息时间结束啦。可以轻声问一句要不要继续下一轮专注，语气温和随意。');
        }
      }
    }
  }

  private announce(text: string): void {
    if (!this.config.announceTransitions || !this.host) return;
    this.host.pushDeferred({
      type: 'pomodoro.transition',
      origin: 'internal',
      render: () => text,
    }, { trigger: 'flush' });
  }

  startFocus(minutes?: number, task?: string): PomodoroStatusView {
    if (!this.isEnabled()) throw new Error('番茄时钟扩展已关闭');
    const mins = clampInt(minutes, 5, 120, this.config.focusMinutes);
    const nowMs = this.now();
    this.phase = 'focus';
    this.pausedFrom = null;
    this.task = typeof task === 'string' ? task.trim().slice(0, 80) : '';
    this.totalDurationMs = mins * 60_000;
    this.targetEndsAt = nowMs + this.totalDurationMs;
    this.pausedRemainingMs = 0;
    this.lastTickAt = nowMs;
    this.ensureTimer();
    this.syncFocusLock();
    return this.getStatus();
  }

  pause(): PomodoroStatusView {
    if (this.phase !== 'focus' && this.phase !== 'short_break' && this.phase !== 'long_break') {
      return this.getStatus();
    }
    this.pausedFrom = this.phase;
    this.pausedRemainingMs = Math.max(1_000, this.targetEndsAt - this.now());
    this.phase = 'paused';
    this.lastTickAt = 0;
    this.clearTimer();
    this.syncFocusLock();
    return this.getStatus();
  }

  resume(): PomodoroStatusView {
    if (this.phase !== 'paused' || !this.pausedFrom) return this.getStatus();
    const nowMs = this.now();
    this.phase = this.pausedFrom;
    this.pausedFrom = null;
    this.targetEndsAt = nowMs + Math.max(1_000, this.pausedRemainingMs);
    this.pausedRemainingMs = 0;
    this.lastTickAt = nowMs;
    this.ensureTimer();
    this.syncFocusLock();
    return this.getStatus();
  }

  extend(minutes: number): PomodoroStatusView {
    const addMs = clampInt(minutes, 1, 60, 5) * 60_000;
    if (this.phase === 'paused') {
      this.pausedRemainingMs += addMs;
      this.totalDurationMs += addMs;
    } else if (this.phase !== 'idle') {
      this.targetEndsAt += addMs;
      this.totalDurationMs += addMs;
      this.syncFocusLock();
    }
    return this.getStatus();
  }

  skipPhase(): PomodoroStatusView {
    if (this.phase === 'idle') return this.getStatus();
    if (this.phase === 'paused' && this.pausedFrom) {
      this.phase = this.pausedFrom;
      this.pausedFrom = null;
    }
    this.pausedRemainingMs = 0;
    this.targetEndsAt = this.now();
    this.completeCurrentPhase(true);
    return this.getStatus();
  }

  stopTimer(): PomodoroStatusView {
    this.phase = 'idle';
    this.pausedFrom = null;
    this.task = '';
    this.targetEndsAt = 0;
    this.totalDurationMs = 0;
    this.pausedRemainingMs = 0;
    this.lastTickAt = 0;
    this.clearTimer();
    this.syncFocusLock();
    return this.getStatus();
  }

  getStatus(): PomodoroStatusView {
    this.ensureToday();
    const remMs = this.phase === 'paused'
      ? this.pausedRemainingMs
      : (this.phase === 'idle' ? 0 : Math.max(0, this.targetEndsAt - this.now()));
    const days = this.pruneRecentDays([...this.recentDays.filter((d) => d.date !== this.today.date), { ...this.today }]);
    const weekCompleted = days.reduce((sum, d) => sum + d.completedFocus, 0);
    const weekMinutes = days.reduce((sum, d) => sum + d.focusedMinutes, 0);
    return {
      config: { ...this.config, enabled: this.isEnabled() },
      phase: this.phase,
      pausedFrom: this.pausedFrom,
      task: this.task,
      remainingSeconds: Math.ceil(remMs / 1000),
      totalSeconds: Math.round(this.totalDurationMs / 1000),
      roundInCycle: this.roundInCycle,
      today: { ...this.today },
      week: {
        completedFocus: weekCompleted,
        focusedMinutes: weekMinutes,
        days,
      },
    };
  }

  updateConfig(
    patch: Partial<PomodoroConfig>,
    opts?: { deferWorldPersist?: boolean },
  ): { status: PomodoroStatusView; toolsChanged: boolean; pendingWorldEnabled?: boolean } {
    const prevEnabled = this.isEnabled();
    this.config = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : this.isEnabled(),
      focusMinutes: clampInt(patch.focusMinutes, 5, 120, this.config.focusMinutes),
      shortBreakMinutes: clampInt(patch.shortBreakMinutes, 1, 30, this.config.shortBreakMinutes),
      longBreakMinutes: clampInt(patch.longBreakMinutes, 5, 60, this.config.longBreakMinutes),
      roundsBeforeLongBreak: clampInt(patch.roundsBeforeLongBreak, 2, 8, this.config.roundsBeforeLongBreak),
      autoContinue: typeof patch.autoContinue === 'boolean' ? patch.autoContinue : this.config.autoContinue,
      lockDeepWorkOnFocus: typeof patch.lockDeepWorkOnFocus === 'boolean' ? patch.lockDeepWorkOnFocus : this.config.lockDeepWorkOnFocus,
      announceTransitions: typeof patch.announceTransitions === 'boolean' ? patch.announceTransitions : this.config.announceTransitions,
    };
    let pendingWorldEnabled: boolean | undefined;
    if (typeof patch.enabled === 'boolean' && this.worldCtx && patch.enabled !== this.worldCtx.cfg.enabled) {
      if (opts?.deferWorldPersist) {
        pendingWorldEnabled = patch.enabled;
      } else {
        this.worldCtx.persist({ enabled: patch.enabled });
      }
    }
    const nextEnabled = pendingWorldEnabled !== undefined ? pendingWorldEnabled : this.isEnabled();
    if (!opts?.deferWorldPersist) {
      if (!nextEnabled) this.stopTimer();
      else this.syncFocusLock();
    }
    this.persist();
    return { status: this.getStatus(), toolsChanged: prevEnabled !== nextEnabled, pendingWorldEnabled };
  }

  private formatStatusText(): string {
    const st = this.getStatus();
    const m = Math.floor(st.remainingSeconds / 60);
    const s = st.remainingSeconds % 60;
    const clock = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    const phaseLabel = st.phase === 'focus' ? '专注中' : st.phase === 'short_break' ? '短休息' : st.phase === 'long_break' ? '长休息' : st.phase === 'paused' ? '已暂停' : '空闲';
    return `番茄时钟状态：${phaseLabel}${st.phase !== 'idle' ? `（剩余 ${clock}${st.task ? `，目标：${st.task}` : ''}）` : ''}；今日已完成 ${st.today.completedFocus} 个番茄（累计专注 ${st.today.focusedMinutes} 分钟）。`;
  }

  envPromptVars(): Record<string, string> {
    return {};
  }

  tools(): ToolDef[] {
    if (!this.isEnabled()) return [];
    const handlers: Record<string, ToolDef['handler']> = {
      pomodoro_start: async (args) => {
        const mins = typeof args.minutes === 'number' ? args.minutes : undefined;
        const task = typeof args.task === 'string' ? args.task : undefined;
        this.startFocus(mins, task);
        return this.formatStatusText();
      },
      pomodoro_pause: async () => {
        if (this.phase !== 'focus' && this.phase !== 'short_break' && this.phase !== 'long_break') {
          return { text: '当前没有运行中的番茄计时，无法暂停。', failed: true };
        }
        this.pause();
        return this.formatStatusText();
      },
      pomodoro_resume: async () => {
        if (this.phase !== 'paused' || !this.pausedFrom) {
          return { text: '当前番茄时钟未处于暂停状态，无法继续。', failed: true };
        }
        this.resume();
        return this.formatStatusText();
      },
      pomodoro_extend: async (args) => {
        if (this.phase === 'idle') {
          return { text: '当前番茄时钟处于空闲状态，请先开启计时再延长。', failed: true };
        }
        const mins = typeof args.minutes === 'number' ? args.minutes : 5;
        this.extend(mins);
        return this.formatStatusText();
      },
      pomodoro_stop: async () => { this.stopTimer(); return this.formatStatusText(); },
      pomodoro_status: async () => this.formatStatusText(),
    };
    return POMODORO_TOOL_DECLS.map((decl) => ({ ...decl, handler: handlers[decl.name]! }));
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const ui = POMODORO_UI_TEXT[language] ?? POMODORO_UI_TEXT.en;
    return {
      label: ui.label,
      panels: [{ id: 'pomodoro', title: ui.title, getMethods: ['status'] }],
      invoke: async (panel, method, args) => {
        if (panel !== 'pomodoro') throw new Error(`no panel ${panel}`);
        if (method === 'status') return this.getStatus();
        if (method === 'save') {
          const prevConfig = { ...this.config };
          const { toolsChanged, pendingWorldEnabled } = this.updateConfig(
            (args[0] ?? {}) as Partial<PomodoroConfig>,
            { deferWorldPersist: true },
          );
          try {
            await this.writer.flushStrict();
          } catch (err) {
            this.config = prevConfig;
            throw err;
          }
          const nextEnabled = pendingWorldEnabled !== undefined ? pendingWorldEnabled : this.isEnabled();
          if (!nextEnabled) this.stopTimer();
          else this.syncFocusLock();
          if (pendingWorldEnabled !== undefined && this.worldCtx) {
            this.worldCtx.persist({ enabled: pendingWorldEnabled });
          }
          if (toolsChanged) {
            if (this.worldCtx) await this.worldCtx.restart();
            else await this.reloadPrefix();
          }
          return this.getStatus();
        }
        if (method === 'start') {
          const arg = (args[0] ?? {}) as { minutes?: number; task?: string };
          return this.startFocus(arg.minutes, arg.task);
        }
        if (method === 'pause') return this.pause();
        if (method === 'resume') return this.resume();
        if (method === 'stop') return this.stopTimer();
        if (method === 'skip') return this.skipPhase();
        if (method === 'extend') return this.extend(Number(args[0]) || 5);
        throw new Error(`no method ${method}`);
      },
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
  }

  async stop(): Promise<void> {
    this.clearTimer();
    this.focusBus?.setFocusLock(POMODORO_WORLD_ID, false);
    this.host = null;
    await this.writer.flush();
  }
}

const POMODORO_UI_TEXT: Readonly<Record<Language, { label: string; title: string }>> = {
  zh: { label: '番茄时钟', title: '番茄时钟' },
  'zh-Hant': { label: '番茄鐘', title: '番茄鐘' },
  en: { label: 'Pomodoro', title: 'Pomodoro' },
  ja: { label: 'ポモドーロ', title: 'ポモドーロ' },
  ko: { label: '뽀모도로', title: '뽀모도로' },
  fr: { label: 'Pomodoro', title: 'Pomodoro' },
  de: { label: 'Pomodoro', title: 'Pomodoro' },
  'es-419': { label: 'Pomodoro', title: 'Pomodoro' },
  'pt-BR': { label: 'Pomodoro', title: 'Pomodoro' },
  it: { label: 'Pomodoro', title: 'Pomodoro' },
  ru: { label: 'Помодоро', title: 'Помодоро' },
};

const DESCRIBE: WorldDescribe = {
  tools: describeTools(POMODORO_TOOL_DECLS, {
    pomodoro_start: { zh: '开启一轮番茄专注计时（专注期自动锁定深度工作免打扰）。', en: 'Start a Pomodoro focus timer.' },
    pomodoro_pause: { zh: '暂停当前番茄计时并临时解除免打扰锁。', en: 'Pause the active Pomodoro timer.' },
    pomodoro_resume: { zh: '继续暂停中的番茄计时。', en: 'Resume a paused Pomodoro timer.' },
    pomodoro_extend: { zh: '为当前番茄计时延长指定分钟数。', en: 'Extend the active Pomodoro timer.' },
    pomodoro_stop: { zh: '停止并重置当前番茄计时。', en: 'Stop and reset the Pomodoro timer.' },
    pomodoro_status: { zh: '查询当前番茄时钟状态与今日完成统计。', en: 'Check Pomodoro status and daily stats.' },
  }),
  events: [
    {
      type: 'pomodoro.transition',
      description: { zh: '番茄专注完成或休息结束时的温和切换提示。', en: 'Pomodoro phase transition notification.' },
      trigger: 'flush',
    },
  ],
};

export function pomodoroWorldDefinition(assembly: PomodoroWorldAssembly = {}): WorldDefinition<WorldSection> {
  return {
    id: POMODORO_WORLD_ID,
    get label() { return (POMODORO_UI_TEXT[assembly.language?.() ?? 'zh'] ?? POMODORO_UI_TEXT.zh).label; },
    defaults: () => ({ enabled: false }),
    create: (ctx) => new PomodoroWorld(assembly, ctx),
    describe: DESCRIBE,
  };
}
