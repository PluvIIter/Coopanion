import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LANGUAGES } from 'cortico/core/language.ts';
import { nullLogger } from 'cortico/core/util.ts';
import type { EventEnvelope, ToolCallContext, WorldHost } from 'cortico/core/types.ts';
import { dryMountWorld } from 'cortico/extensions/dry-mount.ts';
import defaultDefinition, {
  POMODORO_TOOL_DECLS,
  POMODORO_WORLD_ID,
  PomodoroWorld,
  defaultPomodoroConfig,
  pomodoroWorldDefinition,
  type PomodoroGuardrailsSink,
} from '../src/index.ts';

function createRecordingHost(): { host: WorldHost; deferredTexts: string[] } {
  const deferredTexts: string[] = [];
  const host: WorldHost = {
    pushEvent: async (e): Promise<EventEnvelope> => {
      const { blobs: _blobs, ...rest } = e;
      return {
        ...rest,
        cursor: 1,
        origin: e.origin ?? 'internal',
        contextDelivery: 'deliver',
      };
    },
    pushDeferred: (e) => {
      const rendered = e.render();
      if (typeof rendered === 'string') {
        deferredTexts.push(rendered);
      } else if (rendered && typeof rendered === 'object' && 'text' in rendered && typeof rendered.text === 'string') {
        deferredTexts.push(rendered.text);
      }
    },
    store: {
      get: () => undefined,
      latestCursor: () => 0,
      range: () => [],
      around: () => [],
      grep: () => [],
    },
    drainPendingEvents: async () => [],
    modelFacts: { model: () => 'test', accepts: () => false, contextWindow: () => 128_000 },
    blob: () => null,
    reportUsage: () => {},
    log: nullLogger(),
  };
  return { host, deferredTexts };
}

function createFocusSink(): {
  sink: PomodoroGuardrailsSink;
  locks: Array<{ ownerId: string; locked: boolean; detail?: { label?: string; expiresAtMs?: number } }>;
  breaks: Array<{ ownerId: string; label?: string }>;
  currentLocked: () => boolean;
} {
  const locks: Array<{ ownerId: string; locked: boolean; detail?: { label?: string; expiresAtMs?: number } }> = [];
  const breaks: Array<{ ownerId: string; label?: string }> = [];
  let active = false;
  return {
    sink: {
      setTemporaryDnd(ownerId, locked, detail) {
        active = locked;
        locks.push({ ownerId, locked, detail });
      },
      notifyTemporaryDndEnded(ownerId, label) {
        active = false;
        breaks.push({ ownerId, label });
      },
    },
    locks,
    breaks,
    currentLocked: () => active,
  };
}

const toolCtx: ToolCallContext = { role: 'main', log: nullLogger() };

describe('cortico-world-pomodoro', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const tempDir = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };

  it('runs start/pause/resume/extend/skip/stop lifecycle and signals PomodoroFocusSink', async () => {
    const dir = tempDir('pomo-lifecycle-');
    let now = new Date(2026, 11, 17, 14, 0, 0).getTime();
    const { sink, locks, breaks, currentLocked } = createFocusSink();
    const { host, deferredTexts } = createRecordingHost();

    const world = new PomodoroWorld({
      deployDir: dir,
      guardrails: sink,
      now: () => now,
    });
    await world.start(host);

    // Start 25m focus -> sets focus lock
    const started = world.startFocus(25, 'Design review');
    expect(started.phase).toBe('focus');
    expect(started.remainingSeconds).toBe(25 * 60);
    expect(started.task).toBe('Design review');
    expect(currentLocked()).toBe(true);
    expect(locks.at(-1)?.detail?.label).toContain('Design review');

    // Extend by 5 minutes while running
    const extended = world.extend(5);
    expect(extended.remainingSeconds).toBe(30 * 60);
    expect(extended.totalSeconds).toBe(30 * 60);

    // Pause releases lock; resume restores it
    now += 10 * 60_000;
    const paused = world.pause();
    expect(paused.phase).toBe('paused');
    expect(paused.pausedFrom).toBe('focus');
    expect(paused.remainingSeconds).toBe(20 * 60);
    expect(currentLocked()).toBe(false);

    // Extend while paused
    world.extend(5);
    expect(world.getStatus().remainingSeconds).toBe(25 * 60);

    const resumed = world.resume();
    expect(resumed.phase).toBe('focus');
    expect(currentLocked()).toBe(true);

    // Complete focus -> enters short_break, records daily stats, notifies sink & host
    now += 26 * 60_000;
    world.tick();
    const afterFocus = world.getStatus();
    expect(afterFocus.phase).toBe('short_break');
    expect(afterFocus.today.completedFocus).toBe(1);
    expect(afterFocus.today.focusedMinutes).toBe(35);
    expect(afterFocus.roundInCycle).toBe(1);
    expect(currentLocked()).toBe(false);
    expect(breaks).toHaveLength(1);
    expect(breaks[0]?.ownerId).toBe(POMODORO_WORLD_ID);
    expect(deferredTexts.some((t) => t.includes('Design review'))).toBe(true);

    // Skip break -> returns to idle without announcing
    const countBeforeSkip = deferredTexts.length;
    const skipped = world.skipPhase();
    expect(skipped.phase).toBe('idle');
    expect(deferredTexts).toHaveLength(countBeforeSkip);

    // Skip focus while paused -> does NOT credit stats
    world.startFocus(25, 'Unfinished');
    world.pause();
    world.skipPhase();
    expect(world.getStatus().phase).toBe('short_break');
    expect(world.getStatus().today.completedFocus).toBe(1);

    // Stop resets state and task
    const stopped = world.stopTimer();
    expect(stopped.phase).toBe('idle');
    expect(stopped.task).toBe('');
    expect(stopped.remainingSeconds).toBe(0);

    // Next day rollover keeps prior day in 7-day stats
    now += 24 * 3600_000;
    const nextDay = world.getStatus();
    expect(nextDay.today.completedFocus).toBe(0);
    expect(nextDay.week.completedFocus).toBe(1);
    expect(nextDay.week.focusedMinutes).toBe(35);

    await world.stop();
  });

  it('triggers long_break after roundsBeforeLongBreak and supports autoContinue', async () => {
    const dir = tempDir('pomo-longbreak-');
    let now = new Date(2026, 11, 17, 9, 0, 0).getTime();
    const world = new PomodoroWorld({ deployDir: dir, now: () => now });
    world.updateConfig({
      focusMinutes: 10,
      shortBreakMinutes: 2,
      longBreakMinutes: 12,
      roundsBeforeLongBreak: 2,
      autoContinue: true,
    });

    world.startFocus(10, 'Round 1');
    now += 11 * 60_000;
    world.tick();
    expect(world.getStatus().phase).toBe('short_break');
    expect(world.getStatus().roundInCycle).toBe(1);

    // Auto-continue starts round 2 after short break
    now += 3 * 60_000;
    world.tick();
    expect(world.getStatus().phase).toBe('focus');

    // Completing round 2 enters long_break and resets roundInCycle to 0
    now += 11 * 60_000;
    world.tick();
    const longSt = world.getStatus();
    expect(longSt.phase).toBe('long_break');
    expect(longSt.roundInCycle).toBe(0);
    expect(longSt.totalSeconds).toBe(12 * 60);

    await world.stop();
  });

  it('returns failed: true on invalid phase tool calls and handles valid tool calls', async () => {
    const dir = tempDir('pomo-tools-');
    let now = new Date(2026, 11, 17, 10, 0, 0).getTime();
    const world = new PomodoroWorld({ deployDir: dir, now: () => now });
    const tools = Object.fromEntries(world.tools().map((t) => [t.name, t]));
    expect(Object.keys(tools)).toEqual(POMODORO_TOOL_DECLS.map((d) => d.name));

    const pauseIdle = await tools.pomodoro_pause!.handler({}, toolCtx);
    const resumeIdle = await tools.pomodoro_resume!.handler({}, toolCtx);
    const extendIdle = await tools.pomodoro_extend!.handler({ minutes: 5 }, toolCtx);
    expect(typeof pauseIdle === 'object' && pauseIdle.failed).toBe(true);
    expect(typeof resumeIdle === 'object' && resumeIdle.failed).toBe(true);
    expect(typeof extendIdle === 'object' && extendIdle.failed).toBe(true);

    const startRes = await tools.pomodoro_start!.handler({ minutes: 15, task: 'Write tests' }, toolCtx);
    expect(typeof startRes === 'string' && startRes.includes('Write tests')).toBe(true);

    // Resume while already running fails
    const resumeRunning = await tools.pomodoro_resume!.handler({}, toolCtx);
    expect(typeof resumeRunning === 'object' && resumeRunning.failed).toBe(true);

    const pauseRes = await tools.pomodoro_pause!.handler({}, toolCtx);
    expect(typeof pauseRes === 'string' && pauseRes.includes('已暂停')).toBe(true);

    // Pause while already paused fails
    const pauseTwice = await tools.pomodoro_pause!.handler({}, toolCtx);
    expect(typeof pauseTwice === 'object' && pauseTwice.failed).toBe(true);

    const resumeRes = await tools.pomodoro_resume!.handler({}, toolCtx);
    expect(typeof resumeRes === 'string' && resumeRes.includes('专注中')).toBe(true);

    const stopRes = await tools.pomodoro_stop!.handler({}, toolCtx);
    expect(typeof stopRes === 'string' && stopRes.includes('空闲')).toBe(true);

    await world.stop();
  });

  it('pauses cleanly on OS sleep/hibernate wall-clock jump (> 5 min) without crediting asleep time', async () => {
    const dir = tempDir('pomo-sleep-');
    let now = new Date(2026, 11, 17, 11, 0, 0).getTime();
    const { sink, currentLocked } = createFocusSink();
    const world = new PomodoroWorld({ deployDir: dir, guardrails: sink, now: () => now });

    world.startFocus(25, 'Deep reading');
    expect(currentLocked()).toBe(true);

    now += 60_000;
    world.tick({ detectClockJump: true });
    expect(world.getStatus().phase).toBe('focus');

    // Simulate 40-minute laptop sleep
    now += 40 * 60_000;
    world.tick({ detectClockJump: true });

    const afterSleep = world.getStatus();
    expect(afterSleep.phase).toBe('paused');
    expect(afterSleep.pausedFrom).toBe('focus');
    expect(afterSleep.remainingSeconds).toBe(24 * 60);
    expect(afterSleep.today.completedFocus).toBe(0);
    expect(afterSleep.today.focusedMinutes).toBe(0);
    expect(currentLocked()).toBe(false);

    await world.stop();
  });

  it('localizes webUi across all 11 languages and syncs enabled with worldCtx', async () => {
    const dir = tempDir('pomo-webui-');
    const cfg = { enabled: true };
    let restarts = 0;
    const world = new PomodoroWorld(
      { deployDir: dir },
      {
        cfg,
        persist: (patch) => { Object.assign(cfg, patch); },
        restart: async () => { restarts += 1; },
      },
    );

    for (const lang of LANGUAGES) {
      const decl = world.webUi(lang);
      expect(decl.label).toBeTruthy();
      expect(decl.panels).toHaveLength(1);
      expect(decl.panels![0]!.id).toBe('pomodoro');
      expect(decl.panels![0]!.title).toBeTruthy();
    }
    expect(world.webUi('en').label).toBe('Pomodoro');
    expect(world.webUi('ja').label).toBe('ポモドーロ');
    expect(world.webUi('ru').label).toBe('Помодоро');

    await world.webUi('en').invoke!('pomodoro', 'save', [{ enabled: false }]);
    expect(cfg.enabled).toBe(false);
    expect(restarts).toBe(1);
    expect(world.tools()).toEqual([]);

    await world.stop();
  });

  it('exports a standalone default definition that passes Cortico dryMountWorld and persists under botDir', async () => {
    expect(defaultDefinition.id).toBe(POMODORO_WORLD_ID);
    expect(defaultDefinition.defaults()).toEqual({ enabled: false });
    expect(defaultPomodoroConfig().focusMinutes).toBe(25);

    const scratch = tempDir('pomo-dry-');
    const report = await dryMountWorld(defaultDefinition, {
      scratchDir: scratch,
      packageDir: fileURLToPath(new URL('../', import.meta.url)),
      hasWebUiClient: true,
    });
    expect(report.failures).toEqual([]);
    expect(report.warnings).toEqual([]);

    // Verify standalone factory resolves deployDir from WorldContext.botDir
    const botDir = tempDir('pomo-standalone-');
    const cfg = { enabled: true };
    const def = pomodoroWorldDefinition();
    const inst = def.create({
      id: POMODORO_WORLD_ID,
      cfg,
      timezone: 'UTC',
      botName: 'Test',
      botDir,
      packageDir: botDir,
      dataDir: botDir,
      repoRoot: botDir,
      secret: () => '',
      storeSecret: () => {},
      persist: (patch) => { Object.assign(cfg, patch); },
      restart: async () => {},
    });
    await inst.webUi!('en').invoke!('pomodoro', 'save', [{ focusMinutes: 30 }]);
    expect(existsSync(join(botDir, 'plugins', 'pomodoro.json'))).toBe(true);
    await inst.stop();
  });
});
