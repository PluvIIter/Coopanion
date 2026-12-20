import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EventEnvelope, WorldHost } from 'cortico/core/types.ts';
import { CompanionEnvStore, type CompanionGuardrailsSnapshot, type HostGuardrails } from 'companion-runtime';
import type { DesktopSensorProvider, ForegroundWindowInfo } from 'companion-context';
import { CompanionWorld, DESKTOP_WATCH_EVENT_TYPE } from '../src/index.ts';

function makeHostGuardrails() {
  let privacy = false;
  let dnd: { active: boolean; ownerId?: string; label?: string; expiresAtMs?: number } = { active: false };
  const changeListeners = new Set<(snap: CompanionGuardrailsSnapshot) => void>();
  const dndEndedListeners = new Set<(ev: { ownerId: string; label?: string }) => void>();
  const snap = (): CompanionGuardrailsSnapshot => ({
    privacyMode: privacy,
    quietHoursEnabled: false,
    quietStartHour: 0,
    quietEndHour: 0,
  });
  const guardrails: HostGuardrails = {
    isPrivacyMode: () => privacy,
    isQuietHours: () => false,
    getSnapshot: snap,
    setTemporaryDnd(ownerId, active, detail) {
      dnd = active ? { active: true, ownerId, ...(detail?.label ? { label: detail.label } : {}), ...(detail?.expiresAtMs !== undefined ? { expiresAtMs: detail.expiresAtMs } : {}) } : { active: false };
      for (const fn of changeListeners) fn(snap());
    },
    notifyTemporaryDndEnded(ownerId, label) {
      dnd = { active: false };
      for (const fn of changeListeners) fn(snap());
      for (const fn of dndEndedListeners) fn({ ownerId, ...(label ? { label } : {}) });
    },
    getTemporaryDnd: () => dnd,
    onChange(fn) {
      changeListeners.add(fn);
      return () => { changeListeners.delete(fn); };
    },
    onTemporaryDndEnded(fn) {
      dndEndedListeners.add(fn);
      return () => { dndEndedListeners.delete(fn); };
    },
  };
  return {
    guardrails,
    setPrivacy(next: boolean) {
      privacy = next;
      for (const fn of changeListeners) fn(snap());
    },
  };
}

function makeFakeSensors(): DesktopSensorProvider {
  const fg: ForegroundWindowInfo = { title: 'VS Code', processName: 'Code.exe', processPath: null, fullscreen: false, fullscreenKind: 'none' };
  return {
    start: () => {},
    stop: () => {},
    readForegroundWindow: () => fg,
    readForegroundWindowFresh: async () => fg,
    readVisibleWindows: () => [fg],
    getSystemIdleMs: () => 1_000,
    isFullscreenActive: () => false,
    readInputActivity: (windowSec = 30) => ({
      idleMs: 1_000,
      keyboardMouseIdleMs: 1_000,
      gamepadIdleMs: null,
      gamepadActive: false,
      intensity: 'low',
      activeTicksInWindow: 2,
      windowSec,
    }),
  };
}

const fakeHost = {
  pushDeferred: () => {},
  modelFacts: { model: () => 'test-model', accepts: (m: string) => m.startsWith('image/'), contextWindow: () => 128_000 },
} as unknown as WorldHost;

describe('cortico-world-companion unified 3-panel World', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('exposes 3 panels (companion, perception, brain), supports timestamped dialogue ring, and routes watch screenshots', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-companion-suite-'));
    dirs.push(dir);
    const { guardrails, setPrivacy } = makeHostGuardrails();
    let shots = 0;

    const world = new CompanionWorld({
      deployDir: dir,
      envStore: new CompanionEnvStore(dir),
      guardrails,
      sensors: makeFakeSensors(),
      readPrimaryProvider: () => null,
      screenCapture: {
        captureScreenshot: async () => {
          shots += 1;
          return { ok: true, jpegBase64: Buffer.from('img').toString('base64'), width: 100, height: 100 };
        },
        configureRecorder: () => {},
        captureClip: async () => ({ ok: false }),
        dispose: () => {},
      },
      reloadPrefix: async () => {},
    });

    await world.start(fakeHost);

    const envTemplate = readFileSync(fileURLToPath(new URL('../src/companion-env.md', import.meta.url)), 'utf8');
    const vars = world.envPromptVars()!;
    expect(vars).not.toBeNull();
    for (const match of envTemplate.matchAll(/\{\{([^}]+)\}\}/g)) {
      expect(Object.prototype.hasOwnProperty.call(vars, match[1]!.trim())).toBe(true);
    }

    guardrails.setTemporaryDnd('pomodoro', true, { label: '番茄专注中' });
    const webUi = world.webUi('zh');
    expect(webUi.panels?.map((p) => p.id)).toEqual(['companion', 'perception', 'brain', 'debug']);

    const compStatus = await webUi.invoke!('companion', 'status', []) as {
      temporaryDnd: { active: boolean; label?: string };
      proactive: { activeDriver: string };
    };
    expect(compStatus.temporaryDnd).toMatchObject({ active: true, label: '番茄专注中' });
    expect(compStatus.proactive.activeDriver).toBe('rule');
    expect(await webUi.invoke!('perception', 'desktop:status', [])).toBeTruthy();
    expect(await webUi.invoke!('perception', 'os:status', [])).toBeTruthy();
    expect(await webUi.invoke!('perception', 'vision:status', [])).toBeTruthy();
    expect(await webUi.invoke!('brain', 'get', [])).toBeTruthy();
    await expect(webUi.invoke!('brain', 'getDecisionLogs', [])).rejects.toThrow(/no method/);
    expect(await webUi.invoke!('debug', 'getDecisionLogs', [])).toEqual([]);
    const dbgSnap = await webUi.invoke!('debug', 'snapshot', []) as {
      worldRunning: boolean;
      proactive: { activeDriver: string };
      desktop: { running: boolean };
      vision: { running: boolean };
      os: { worldRunning: boolean };
    };
    expect(dbgSnap.worldRunning).toBe(true);
    expect(dbgSnap.proactive.activeDriver).toBe('rule');
    expect(dbgSnap.desktop.running).toBe(true);
    expect(dbgSnap.vision.running).toBe(true);
    expect(dbgSnap.os.worldRunning).toBe(true);
    expect(world.desktop.formatForegroundBlock()).toContain('番茄专注中');

    // Configure watch screenshot to fixed policy and enable screen vision
    await webUi.invoke!('companion', 'saveRouter', [{ watchVisualPolicy: 'screenshot' }]);
    await webUi.invoke!('perception', 'vision:save', [{ screenVisionEnabled: true }]);
    const injected: Array<{ kind?: string; blobCount: number }> = [];
    const watchEv: EventEnvelope = {
      cursor: 1,
      source: 'companion',
      type: DESKTOP_WATCH_EVENT_TYPE,
      origin: 'internal',
      ts: new Date().toISOString(),
      text: 'watch fired',
      meta: { attachScreenshot: true },
      contextDelivery: 'deliver',
    };
    await world.handleDelivery([watchEv], (_text, kind, blobs) => {
      injected.push({ kind, blobCount: blobs?.length ?? 0 });
    });
    expect(shots).toBe(1);
    expect(injected).toContainEqual({ kind: 'context_visual', blobCount: 1 });

    // Dialogue ring keeps up to 24 timestamped lines and hides them under privacy mode
    for (let i = 0; i < 20; i += 1) {
      world.onAfterSpeak(`line ${i}`, true);
    }
    expect(world.readRecentDialogue(18, 5000).length).toBe(18);
    expect(world.readRecentDialogue(18, 5000)[0]).toMatch(/^\[.+ago\] Coo:/);
    // User-origin replies must NOT mutate proactive outreach history or unansweredStreak
    expect(world.proactive.engine.antiRepeat.getRecent(5)).toHaveLength(0);
    expect(world.proactive.engine.getStatus().unansweredStreak).toBe(0);

    // Changing unrelated desktop policy must NOT wipe pulse cache; changing sensitivePatterns MUST wipe it
    let clearCalls = 0;
    const origClear = world.visionController.clearVisualPulse.bind(world.visionController);
    world.visionController.clearVisualPulse = () => { clearCalls += 1; origClear(); };
    await webUi.invoke!('perception', 'desktop:save', [{ afkMinutes: 7 }]);
    expect(clearCalls).toBe(0);
    await webUi.invoke!('perception', 'desktop:save', [{ sensitivePatterns: ['secret-vault'] }]);
    expect(clearCalls).toBe(1);

    // Record proactive outreach and ensure privacy mode redacts recentOutreach & skips rawForeground in debug:snapshot
    world.proactive.engine.recordPendingProactiveTopic('test-privacy-topic', 60_000);
    world.onAfterSpeak('proactive remark', false);
    const openSnap = await webUi.invoke!('debug', 'snapshot', []) as {
      proactive: { recentOutreach: unknown[] };
    };
    expect(openSnap.proactive.recentOutreach.length).toBe(1);

    setPrivacy(true);
    expect(world.envPromptVars()).toBeNull();
    expect(world.readRecentDialogue(18)).toEqual([]);
    expect(await webUi.invoke!('debug', 'getDecisionLogs', [])).toEqual([]);
    const privSnap = await webUi.invoke!('debug', 'snapshot', []) as {
      proactive: {
        recentOutreach: unknown[];
        recentReactions: unknown[];
        flags: { pendingTransition: unknown; pendingProactiveTurn: unknown };
        triggerBus: { pending: unknown };
      };
      desktop: { rawForeground: unknown; todayStats: unknown; watches: unknown[]; input: { idleMs: number | null } };
      recentDialogue: unknown[];
    };
    expect(privSnap.proactive.recentOutreach).toEqual([]);
    expect(privSnap.proactive.recentReactions).toEqual([]);
    expect(privSnap.proactive.flags.pendingTransition).toBeNull();
    expect(privSnap.proactive.flags.pendingProactiveTurn).toBeNull();
    expect(privSnap.proactive.triggerBus.pending).toBeNull();
    expect(privSnap.desktop.rawForeground).toBeNull();
    expect(privSnap.desktop.todayStats).toBeNull();
    expect(privSnap.desktop.watches).toEqual([]);
    expect(privSnap.desktop.input.idleMs).toBeNull();
    expect(privSnap.recentDialogue).toEqual([]);
    const privCompStatus = await webUi.invoke!('companion', 'status', []) as {
      proactive: { recentOutreach: unknown[]; recentReactions: unknown[]; lastDecisionEval: unknown };
    };
    expect(privCompStatus.proactive.recentOutreach).toEqual([]);
    expect(privCompStatus.proactive.recentReactions).toEqual([]);
    expect(privCompStatus.proactive.lastDecisionEval).toBeNull();

    await world.stop();
  });

  it('keeps isUserBusy false during active keyboard/mouse input and true only during main loop run or voice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-busy-'));
    const envStore = new CompanionEnvStore(dir);
    const { guardrails } = makeHostGuardrails();
    let voiceActive = false;
    const world = new CompanionWorld({
      deployDir: dir,
      envStore,
      guardrails,
      sensors: makeFakeSensors(), // idleMs = 1000 (< 5000)
      readPrimaryProvider: () => null,
      isVoiceActive: () => voiceActive,
    });
    await world.start(fakeHost);
    const bus = (world as unknown as { bus: { isUserBusy: () => boolean } }).bus;
    expect(bus.isUserBusy()).toBe(false);

    world.onRunPhase({ state: 'running', trigger: 'test' } as unknown as Parameters<typeof world.onRunPhase>[0]);
    expect(bus.isUserBusy()).toBe(true);
    world.onRunPhase({ state: 'idle' } as unknown as Parameters<typeof world.onRunPhase>[0]);
    expect(bus.isUserBusy()).toBe(false);

    voiceActive = true;
    expect(bus.isUserBusy()).toBe(true);

    await world.stop();
    rmSync(dir, { recursive: true, force: true });
  });
});
