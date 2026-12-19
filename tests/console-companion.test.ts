// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Language } from 'cortico/core/language.ts';
import type { WebUiPanelContext, WebUiStreamHandle } from 'cortico/web/shared/client-panel.ts';
import type { MemoryWorkshopSnapshot } from 'companion-memory';
import type { ExpressionSnapshot } from 'companion-expression';
import type { TierPublicView } from 'companion-runtime';
import { Lifecycle } from '../console/base/lifecycle.ts';
import { createConsoleUi } from '../console/base/ui/index.ts';
import memoryBundle from '../core/webui/memory-client.ts';
import expressionBundle from '../core/webui/expression-client.ts';
import proactiveBundle from '../core/webui/proactive-client.ts';
import coopanionBundle from '../core/webui/client.ts';
import auxModelsBundle from '../core/webui/aux-models-client.ts';
import type { ProactiveStatusView } from '../core/webui/companion-brain/proactive-panel.ts';
import { COMPANION_STRINGS, companionText } from '../core/webui/companion-brain/strings.ts';
import { TIERS_STRINGS, tiersText } from '../core/webui/companion-brain/tiers-strings.ts';

const ALL_LANGUAGES: readonly Language[] = [
  'zh', 'en', 'zh-Hant', 'ja', 'ko', 'fr', 'de', 'es-419', 'pt-BR', 'it', 'ru',
];

function makeProactiveStatus(overrides: Partial<ProactiveStatusView> = {}): ProactiveStatusView {
  return {
    config: {
      enabled: true,
      intervalMinutes: 30,
      naturalRhythm: true,
      naturalRhythmMinMultiplier: 0.75,
      naturalRhythmMaxMultiplier: 1.3,
      recoveryBufferEnabled: true,
      recoveryBufferMinSeconds: 30,
      recoveryBufferMaxSeconds: 150,
      startupGreeting: true,
      breakReminder: true,
      breakMinutes: 90,
      breakResetAwayMinutes: 15,
      sceneAwareEnabled: true,
      gameCompanionEnabled: true,
      attachVisual: true,
      workQuietEnabled: true,
      aiSceneClassifierEnabled: false,
      transitionTriggersEnabled: true,
      intensityWindowSeconds: 30,
      intenseThresholdPct: 75,
      gameCooldownMultiplier: 0.5,
      gameMinIntervalMinutes: 8,
    },
    unansweredStreak: 0,
    effectiveCooldownMinutes: 30,
    recentOutreach: [],
    worldRunning: true,
    guardrails: { privacyMode: false, quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 8 },
    environmentAvailable: true,
    visionAvailable: true,
    effectiveAfk: { afkDeferEnabled: true, afkMinutes: 10 },
    effectiveSceneRuleCount: 1,
    ...overrides,
  };
}

function makeMemorySnapshot(worldRunning = true): MemoryWorkshopSnapshot & { worldRunning: boolean } {
  return {
    config: {
      enabled: true,
      powerfulMemory: true,
      passiveTurnRecall: true,
      extractEveryUserTurns: 4,
      synthesisMinFacts: 5,
      passiveCooldownTurns: 3,
    },
    stats: {
      journalCount: 10,
      activeFacts: 2,
      archivedFacts: 1,
      livePinned: 0,
      activeReflections: 0,
      activePersona: 0,
      openContradictions: 0,
      lastSynthesisAt: null,
      lastRebuttalScanAt: null,
      lastIntrospectionAt: null,
    },
    pinned: [],
    persona: [],
    reflections: [],
    facts: [],
    contradictions: [],
    worldRunning,
  };
}

function makeExpressionSnapshot(worldRunning = true): ExpressionSnapshot & { worldRunning: boolean } {
  return {
    config: {
      slopFilterEnabled: true,
      habitualRadarEnabled: true,
      behaviorNotesEnabled: true,
      directivesEnabled: true,
      disabledSlopRuleIds: [],
      customSlopRules: [],
    },
    directives: [],
    avoidPhrases: [],
    habitualRecords: [],
    habitualOverrides: [],
    behaviorNotes: [],
    lastBehaviorReviewAt: null,
    slopRules: [],
    slopStats: { builtinTotal: 64, customTotal: 0, activeTotal: 64 },
    worldRunning,
  };
}

function makeTierView(overrides: Partial<TierPublicView> = {}): TierPublicView {
  return {
    primary: { available: true, providerName: 'main', kind: 'chat', model: 'main-model' },
    memory: { mode: 'custom', baseUrl: 'https://old.example.com/v1', model: 'old-model', thinking: false, hasApiKey: false },
    recognition: { mode: 'inherit', baseUrl: '', model: '', thinking: false, hasApiKey: false },
    embedding: { enabled: false, baseUrl: '', model: '', dimensions: null, hasApiKey: false },
    ...overrides,
  };
}

interface PanelTestHarness {
  ctx: WebUiPanelContext;
  root: HTMLElement;
  lifecycle: Lifecycle;
  guards: Set<() => string | null>;
}

function createPanelContext(
  panelId: string,
  invokeImpl: (method: string, args: unknown[]) => Promise<unknown>,
  language: Language = 'zh',
): PanelTestHarness {
  const lifecycle = new Lifecycle();
  const root = document.createElement('div');
  document.body.append(root);
  const memoStore = new Map<string, unknown>();
  const memo = {
    get<T>(key: string, fallback: T): T {
      return memoStore.has(key) ? (memoStore.get(key) as T) : fallback;
    },
    set(key: string, value: unknown): void {
      memoStore.set(key, value);
    },
  };
  const ui = createConsoleUi({
    doc: document,
    overlayHost: document.body,
    signal: lifecycle.signal,
    memo,
  });
  const guards = new Set<() => string | null>();
  const ctx: WebUiPanelContext = {
    pageId: `world:${panelId}`,
    panelId,
    language,
    root,
    signal: lifecycle.signal,
    invoke: <T = unknown>(method: string, args: unknown[] = []): Promise<T> =>
      invokeImpl(method, args) as Promise<T>,
    invokeBinary: async () => new Blob(),
    pickPath: async () => null,
    setConfig: async () => 'ok',
    stream: (): WebUiStreamHandle => ({ send() {}, dispose() {}, open: false }),
    interval: (fn, ms) => lifecycle.interval(fn, ms),
    timeout: (fn, ms) => lifecycle.timeout(fn, ms),
    frame: () => ({ dispose() {} }),
    own: (d) => lifecycle.own(d),
    memo,
    guardLeave: (fn) => {
      guards.add(fn);
      return lifecycle.add(() => guards.delete(fn));
    },
    scope: {},
    mountSlot: async () => ({ dispose() {} }),
    ui,
    refresh: async () => {},
  };
  return { ctx, root, lifecycle, guards };
}

let activeLifecycles: Lifecycle[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  activeLifecycles = [];
  window.location.hash = '';
  if (typeof globalThis.ResizeObserver === 'undefined') {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
  }
});

afterEach(() => {
  for (const l of activeLifecycles) l.dispose();
  activeLifecycles = [];
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('memory, expression, proactive, coopanion, and aux-models panel bundles', () => {
  it('keeps each atomic World panel bundle separate', () => {
    expect(Object.keys(memoryBundle.panels).sort()).toEqual(['memory']);
    expect(Object.keys(expressionBundle.panels).sort()).toEqual(['expression']);
    expect(Object.keys(proactiveBundle.panels).sort()).toEqual(['proactive']);
    expect(Object.keys(coopanionBundle.panels).sort()).toEqual(['alarms']);
    expect(Object.keys(auxModelsBundle.panels).sort()).toEqual(['tiers']);
  });
});

describe('proactive panel', () => {
  it('shows unified AFK/scene policy summary, toggles transitionTriggersEnabled, and links to environment', async () => {
    const savePatches: Array<Record<string, unknown>> = [];
    let state = makeProactiveStatus({
      effectiveAfk: { afkDeferEnabled: true, afkMinutes: 12 },
      effectiveSceneRuleCount: 2,
    });

    const { ctx, root, lifecycle } = createPanelContext('proactive', async (method, args) => {
      if (method === 'status') return structuredClone(state);
      if (method === 'save') {
        const patch = (args?.[0] ?? {}) as Record<string, unknown>;
        savePatches.push(patch);
        state = { ...state, config: { ...state.config, ...patch } };
        return structuredClone(state);
      }
      return {};
    }, 'zh');
    activeLifecycles.push(lifecycle);

    const t = companionText('zh');
    proactiveBundle.panels.proactive!.mount(ctx);

    await vi.waitFor(() => {
      expect(root.textContent).toContain(t.proUnifiedPolicySummary(true, 12, 2));
    });
    const jumpBtn = [...root.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent === t.openDesktopContextBtn)!;
    jumpBtn.click();
    expect(window.location.hash).toBe('#/provider/world%3Aenvironment');

    const transRow = [...root.querySelectorAll<HTMLElement>('.companion-row')]
      .find((r) => r.textContent?.includes(t.proTransitionLabel))!;
    const transInput = transRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(transInput.checked).toBe(true);
    transInput.click();
    await vi.waitFor(() => expect(savePatches).toContainEqual({ transitionTriggersEnabled: false }));
  });

  it('shows deactivated notice and off pill instead of running pill when worldRunning is false', async () => {
    const { ctx, root, lifecycle } = createPanelContext('proactive', async (method) => {
      if (method === 'status') return makeProactiveStatus({ worldRunning: false });
      return {};
    }, 'zh');
    activeLifecycles.push(lifecycle);

    const t = companionText('zh');
    proactiveBundle.panels.proactive!.mount(ctx);

    await vi.waitFor(() => {
      const pill = root.querySelector('h3 .pill');
      expect(pill?.textContent).toBe(t.worldDeactivated);
    });

    const pill = root.querySelector('h3 .pill')!;
    expect(pill.className).toContain('off');
    expect(pill.className).not.toContain('on');

    const notice = root.querySelector<HTMLElement>('[data-companion-deactivated="true"]')!;
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toContain(t.proWorldDeactivatedDesc);
    const goBtn = [...notice.querySelectorAll('button')].find((b) => b.textContent === t.goToWorlds)!;
    goBtn.click();
    expect(window.location.hash).toBe('#/world');
  });

  it('hides attachVisual when visionAvailable is false or global privacyMode is active', async () => {
    const { ctx, root, lifecycle } = createPanelContext('proactive', async (method) => {
      if (method === 'status') return makeProactiveStatus({ visionAvailable: true, guardrails: { privacyMode: true, quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 8 } });
      return {};
    }, 'zh');
    activeLifecycles.push(lifecycle);

    const t = companionText('zh');
    proactiveBundle.panels.proactive!.mount(ctx);

    await vi.waitFor(() => {
      expect(root.textContent).toContain(t.proPrivacyActiveNote);
    });
    const attachRow = [...root.querySelectorAll<HTMLElement>('.companion-row')]
      .find((r) => r.textContent?.includes(t.proAttachVisualLabel))!;
    expect(attachRow.hidden).toBe(true);
    const privacyBanner = [...root.querySelectorAll<HTMLElement>('.home-note')]
      .find((el) => el.textContent === t.proPrivacyActiveNote)!;
    expect(privacyBanner.hidden).toBe(false);
  });

  it('hydrates and validates rhythm/recovery-buffer controls, toggles visibility, reconciles focused sibling on blur, and ignores stale save races', async () => {
    let state = makeProactiveStatus();
    const savePatches: Array<Record<string, unknown>> = [];
    let holdFirstRhythmSave = false;
    let resolveHeldSave!: (v: ProactiveStatusView) => void;

    const { ctx, root, lifecycle } = createPanelContext('proactive', async (method, args) => {
      if (method === 'status') return structuredClone(state);
      if (method === 'save') {
        const patch = (args?.[0] ?? {}) as Record<string, unknown>;
        savePatches.push(patch);
        const nextCfg = { ...state.config, ...patch };
        if (typeof patch.naturalRhythmMinMultiplier === 'number' && nextCfg.naturalRhythmMinMultiplier > nextCfg.naturalRhythmMaxMultiplier) {
          nextCfg.naturalRhythmMaxMultiplier = nextCfg.naturalRhythmMinMultiplier;
        }
        if (typeof patch.naturalRhythmMaxMultiplier === 'number' && nextCfg.naturalRhythmMaxMultiplier < nextCfg.naturalRhythmMinMultiplier) {
          nextCfg.naturalRhythmMinMultiplier = nextCfg.naturalRhythmMaxMultiplier;
        }
        const nextView = { ...state, config: nextCfg };
        if (holdFirstRhythmSave) {
          holdFirstRhythmSave = false;
          return new Promise<ProactiveStatusView>((resolve) => { resolveHeldSave = resolve; });
        }
        state = nextView;
        return structuredClone(state);
      }
      return {};
    }, 'zh');
    activeLifecycles.push(lifecycle);

    const t = companionText('zh');
    proactiveBundle.panels.proactive!.mount(ctx);

    const findRow = (label: string) =>
      [...root.querySelectorAll<HTMLElement>('.companion-row')].find((r) => r.textContent?.includes(label))!;

    await vi.waitFor(() => {
      const rhythmRow = findRow(t.proNaturalRhythmRangeLabel);
      const [minIn] = [...rhythmRow.querySelectorAll<HTMLInputElement>('input[type="number"]')];
      expect(minIn?.value).toBe('0.75');
    });

    const rhythmToggleRow = findRow(t.proNaturalRhythmLabel);
    const recoveryToggleRow = findRow(t.proRecoveryBufferLabel);
    const rhythmRangeRow = findRow(t.proNaturalRhythmRangeLabel);
    const recoveryRangeRow = findRow(t.proRecoveryBufferRangeLabel);

    const [rhythmMinIn, rhythmMaxIn] = [...rhythmRangeRow.querySelectorAll<HTMLInputElement>('input[type="number"]')];
    const [recMinIn, recMaxIn] = [...recoveryRangeRow.querySelectorAll<HTMLInputElement>('input[type="number"]')];

    expect([rhythmMinIn!.min, rhythmMinIn!.max, rhythmMinIn!.step]).toEqual(['0.3', '2.5', '0.05']);
    expect([rhythmMaxIn!.min, rhythmMaxIn!.max, rhythmMaxIn!.step]).toEqual(['0.3', '2.5', '0.05']);
    expect([recMinIn!.min, recMinIn!.max, recMinIn!.step]).toEqual(['0', '600', '1']);
    expect([recMaxIn!.min, recMaxIn!.max, recMaxIn!.step]).toEqual(['0', '600', '1']);
    expect(rhythmRangeRow.hidden).toBe(false);
    expect(recoveryRangeRow.hidden).toBe(false);

    // Out-of-range input rolls back without calling save
    const savesBefore = savePatches.length;
    rhythmMinIn!.value = '5';
    rhythmMinIn!.dispatchEvent(new Event('change'));
    expect(rhythmMinIn!.value).toBe('0.75');
    expect(savePatches.length).toBe(savesBefore);

    // Toggle recovery buffer off -> saves patch and hides recoveryRangeRow
    const recCheck = recoveryToggleRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    recCheck.checked = false;
    recCheck.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(recoveryRangeRow.hidden).toBe(true));
    expect(savePatches.at(-1)).toEqual({ recoveryBufferEnabled: false });

    // Toggle natural rhythm off -> saves patch and hides rhythmRangeRow, then back on
    const rhythmCheck = rhythmToggleRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    rhythmCheck.checked = false;
    rhythmCheck.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(rhythmRangeRow.hidden).toBe(true));
    rhythmCheck.checked = true;
    rhythmCheck.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(rhythmRangeRow.hidden).toBe(false));

    // Tab-focused sibling input reconciles to backend-adjusted max on blur
    rhythmMaxIn!.focus();
    rhythmMinIn!.value = '1.5';
    rhythmMinIn!.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(rhythmMaxIn!.dataset.saved).toBe('1.5'));
    expect(rhythmMaxIn!.value).toBe('1.3'); // untouched while focused
    rhythmMaxIn!.blur();
    expect(rhythmMaxIn!.value).toBe('1.5'); // reconciled on blur

    // Out-of-order stale save #1 (min=2.0) resolving AFTER save #2 (max=1.0) must NOT corrupt dataset.saved
    holdFirstRhythmSave = true;
    rhythmMinIn!.value = '2';
    rhythmMinIn!.dispatchEvent(new Event('change'));

    rhythmMaxIn!.value = '1';
    rhythmMaxIn!.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(rhythmMinIn!.dataset.saved).toBe('1'));

    // Now resolve stale save #1 (which returned min=2, max=2)
    resolveHeldSave({
      ...state,
      config: { ...state.config, naturalRhythmMinMultiplier: 2, naturalRhythmMaxMultiplier: 2 },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(rhythmMinIn!.dataset.saved).toBe('1');
    expect(rhythmMinIn!.value).toBe('1');

    // Entering '2' again must NOT be ignored as already saved
    const beforeReenter = savePatches.length;
    rhythmMinIn!.value = '2';
    rhythmMinIn!.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(savePatches.length).toBe(beforeReenter + 1));
    expect(savePatches.at(-1)).toEqual({ naturalRhythmMinMultiplier: 2 });
  });

  it('ticks live countdown every second, shows diagnostic breakdown, transitions smoothly at zero, and throttles edge re-sync', async () => {
    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    try {
      let statusCalls = 0;
      let failStatus = false;
      let failSave = false;
      let holdNextStatus = false;
      let resolveHeldStatus: ((v: ProactiveStatusView) => void) | null = null;
      let currentView = makeProactiveStatus({
        countdown: {
          kind: 'cooldown',
          remainingMs: 3_665_000, // 1:01:05
          cooldownRemainingMs: 3_665_000,
          effectiveCooldownMinutes: 62,
          recoveryRemainingMs: 0,
          backoffRemainingMs: 0,
          computedAtMs: Date.now(),
        },
        nextTickInMs: 42_000,
        lastTick: { at: '2026-12-19T08:00:00.000Z', ok: false, reasonCode: 'cooldown_active' },
      });

      const { ctx, root, lifecycle } = createPanelContext('proactive', async (method) => {
        if (method === 'status') {
          statusCalls += 1;
          if (holdNextStatus) {
            holdNextStatus = false;
            return new Promise<ProactiveStatusView>((resolve) => { resolveHeldStatus = resolve; });
          }
          if (failStatus) throw new Error('offline');
          return structuredClone(currentView);
        }
        if (method === 'save') {
          if (failSave) throw new Error('disk full');
          return structuredClone(currentView);
        }
        if (method === 'triggerNow') {
          return { ok: true, reasonCode: 'queued', text: '测试搭话' };
        }
        return {};
      }, 'zh');
      activeLifecycles.push(lifecycle);

      const t = companionText('zh');
      proactiveBundle.panels.proactive!.mount(ctx);

      const getCountdownCard = () =>
        [...root.querySelectorAll<HTMLElement>('.stat')].find((s) => s.textContent?.includes(t.proStatCountdown))!;
      const getCountdownVal = () => getCountdownCard().querySelector('.v')!.textContent ?? '';
      const getDetailNote = () =>
        [...root.querySelectorAll<HTMLElement>('p.home-note')].find((p) => p.textContent?.includes(t.proCycleTarget(currentView.countdown!.effectiveCooldownMinutes))) ?? null;

      await vi.advanceTimersByTimeAsync(0);
      expect(getCountdownVal()).toBe('1:01:05');
      expect(getDetailNote()?.hidden).toBe(false);
      expect(getDetailNote()?.textContent).toContain(t.proCountdownState.cooldown);
      expect(getDetailNote()?.textContent).toContain(t.proNextPollIn('00:42'));
      expect(getDetailNote()?.textContent).toContain(t.proReasons.cooldown_active);
      expect(getDetailNote()?.textContent).not.toContain(t.proMainCooldownReady);

      // 1-second local tick updates both headline countdown and next-poll clock without extra IPC
      const callsAfterInit = statusCalls;
      vi.advanceTimersByTime(1_000);
      expect(getCountdownVal()).toBe('1:01:04');
      expect(getDetailNote()?.textContent).toContain(t.proNextPollIn('00:41'));
      expect(statusCalls).toBe(callsAfterInit);

      // Failed callSave rollback MUST NOT rewind snapshotReceivedAtMs / live countdown
      failSave = true;
      vi.advanceTimersByTime(3_000); // now 4s elapsed -> 1:01:01
      expect(getCountdownVal()).toBe('1:01:01');
      const enabledCheck = root.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      enabledCheck.checked = false;
      enabledCheck.dispatchEvent(new Event('change'));
      await vi.advanceTimersByTimeAsync(0);
      expect(getCountdownVal()).toBe('1:01:01');
      failSave = false;

      // Away state shows deferred label + live main cooldown countdown -> ready
      currentView = makeProactiveStatus({
        countdown: {
          kind: 'away',
          remainingMs: 0,
          cooldownRemainingMs: 2_000,
          effectiveCooldownMinutes: 30,
          recoveryRemainingMs: 0,
          backoffRemainingMs: 0,
          computedAtMs: Date.now(),
        },
        nextTickInMs: 30_000,
        lastTick: { at: '2026-12-19T08:01:00.000Z', ok: false, reasonCode: 'user_away' },
      });
      await vi.advanceTimersByTimeAsync(6_000); // hits the 10s poll
      expect(getCountdownVal()).toBe(t.proCountdownShort.away);
      expect(getDetailNote()?.textContent).toContain(t.proMainCooldownLeft('00:02'));
      vi.advanceTimersByTime(2_000);
      expect(getDetailNote()?.textContent).toContain(t.proMainCooldownReady);

      // Recovery buffer expiring while backoff > cooldown transitions to backoff (NOT cooldown/ready)
      currentView = makeProactiveStatus({
        countdown: {
          kind: 'recovery_buffer',
          remainingMs: 2_000,
          cooldownRemainingMs: 20_000,
          effectiveCooldownMinutes: 30,
          recoveryRemainingMs: 2_000,
          backoffRemainingMs: 120_000,
          computedAtMs: Date.now(),
        },
        nextTickInMs: 45_000,
        lastTick: null,
      });
      await vi.advanceTimersByTimeAsync(8_000); // next 10s poll
      expect(getCountdownVal()).toBe('00:02');
      const callsBeforeEdge = statusCalls;
      vi.advanceTimersByTime(2_000);
      expect(getCountdownVal()).toBe('01:58');
      expect(getDetailNote()?.textContent).toContain(t.proCountdownState.backoff);
      expect(statusCalls).toBe(callsBeforeEdge + 1);
      // Advancing 1 more second within the 3s throttle does NOT spam another edge sync
      vi.advanceTimersByTime(1_000);
      expect(statusCalls).toBe(callsBeforeEdge + 1);

      // Startup backoff expiring while main cooldown > 0 transitions to ready (NOT main cooldown)
      currentView = makeProactiveStatus({
        countdown: {
          kind: 'backoff',
          remainingMs: 2_000,
          cooldownRemainingMs: 1_800_000,
          effectiveCooldownMinutes: 30,
          recoveryRemainingMs: 0,
          backoffRemainingMs: 2_000,
          computedAtMs: Date.now(),
        },
        nextTickInMs: 15_000,
        lastTick: null,
      });
      await vi.advanceTimersByTimeAsync(7_000);
      expect(getCountdownVal()).toBe('00:02');
      vi.advanceTimersByTime(2_000);
      expect(getCountdownVal()).toBe(t.proCountdownReadyTick('00:13'));
      expect(getDetailNote()?.textContent).toContain(t.proCountdownState.ready);

      // Ready with nextTickInMs === 0 displays short 'ready' label; non-finite numbers never render NaN
      currentView = makeProactiveStatus({
        countdown: {
          kind: 'ready',
          remainingMs: Number.NaN,
          cooldownRemainingMs: Number.POSITIVE_INFINITY,
          effectiveCooldownMinutes: 30,
          recoveryRemainingMs: 0,
          backoffRemainingMs: 0,
          computedAtMs: Date.now(),
        },
        nextTickInMs: 0,
        lastTick: null,
      });
      await vi.advanceTimersByTimeAsync(8_000);
      expect(getCountdownVal()).toBe(t.proCountdownShort.ready);
      expect(getDetailNote()?.textContent).not.toContain('NaN');
      expect(getDetailNote()?.textContent).not.toContain('Infinity');

      // visibilitychange triggers exactly ONE sync (no duplicate edge-sync + visibilitychange double-RPC)
      currentView = makeProactiveStatus({
        countdown: {
          kind: 'cooldown',
          remainingMs: 2_000,
          cooldownRemainingMs: 2_000,
          effectiveCooldownMinutes: 30,
          recoveryRemainingMs: 0,
          backoffRemainingMs: 0,
          computedAtMs: Date.now(),
        },
        nextTickInMs: 2_000,
        lastTick: null,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      hiddenSpy.mockReturnValue(true);
      vi.advanceTimersByTime(4_000); // timer hits zero while tab is hidden
      hiddenSpy.mockReturnValue(false);
      const callsBeforeVis = statusCalls;
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(statusCalls).toBe(callsBeforeVis + 1);

      // sync() failure clears live countdown, does NOT cause a 3s retry storm, and a failed save rollback preserves error state
      failStatus = true;
      await vi.advanceTimersByTimeAsync(6_000); // hits 10s poll -> fails
      expect(getCountdownVal()).toBe('—');
      expect(getDetailNote()).toBeNull();
      expect(root.querySelector('h3 .pill')?.textContent).toBe(t.statusReadFailed);
      expect(root.textContent).toContain(t.proLoadFailed('offline'));
      failSave = true;
      enabledCheck.checked = false;
      enabledCheck.dispatchEvent(new Event('change'));
      await vi.advanceTimersByTimeAsync(0);
      expect(enabledCheck.checked).toBe(true); // control rolled back
      expect(root.querySelector('h3 .pill')?.textContent).toBe(t.statusReadFailed); // error pill preserved
      expect(root.textContent).toContain(t.proLoadFailed('offline')); // load error preserved
      expect(getCountdownVal()).toBe('—'); // countdown stays cleared
      failSave = false;
      const callsAtErr = statusCalls;
      vi.advanceTimersByTime(8_000); // 8s < 10s poll -> zero extra retries despite expired countdown!
      expect(statusCalls).toBe(callsAtErr);
      failStatus = false;

      // testBtn (triggerNow -> sync(true)) supersedes a slow in-flight status sync and ignores its stale resolution
      const staleSnapshot = makeProactiveStatus({
        countdown: {
          kind: 'cooldown',
          remainingMs: 900_000, // 15:00 (stale)
          cooldownRemainingMs: 900_000,
          effectiveCooldownMinutes: 30,
          recoveryRemainingMs: 0,
          backoffRemainingMs: 0,
          computedAtMs: Date.now(),
        },
        nextTickInMs: 50_000,
        lastTick: null,
      });
      currentView = makeProactiveStatus({
        countdown: {
          kind: 'in_flight',
          remainingMs: 0,
          cooldownRemainingMs: 0,
          effectiveCooldownMinutes: 30,
          recoveryRemainingMs: 0,
          backoffRemainingMs: 0,
          computedAtMs: Date.now(),
        },
        nextTickInMs: 40_000,
        lastTick: null,
      });
      holdNextStatus = true;
      await vi.advanceTimersByTimeAsync(2_000); // triggers 10s poll which stays in flight
      expect(resolveHeldStatus).not.toBeNull();
      const testBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === t.proTestBtn)!;
      testBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(getCountdownVal()).toBe(t.proCountdownShort.in_flight);
      // Now resolve the older slow background sync -> MUST be ignored!
      resolveHeldStatus!(staleSnapshot);
      resolveHeldStatus = null;
      await vi.advanceTimersByTimeAsync(0);
      expect(getCountdownVal()).toBe(t.proCountdownShort.in_flight);

      // worldRunning: false with countdown present displays worldDeactivated and hides detail note
      currentView = makeProactiveStatus({
        worldRunning: false,
        countdown: {
          kind: 'cooldown',
          remainingMs: 60_000,
          cooldownRemainingMs: 60_000,
          effectiveCooldownMinutes: 30,
          recoveryRemainingMs: 0,
          backoffRemainingMs: 0,
          computedAtMs: Date.now(),
        },
        nextTickInMs: null,
        lastTick: null,
      });
      await vi.advanceTimersByTimeAsync(10_000); // hits next 10s poll
      expect(getCountdownVal()).toBe(t.worldDeactivated);
      expect(getDetailNote()).toBeNull();

      // Disabled state hides diagnostic detail cleanly
      currentView = makeProactiveStatus({
        worldRunning: true,
        config: { ...makeProactiveStatus().config, enabled: false },
        countdown: {
          kind: 'disabled',
          remainingMs: 0,
          cooldownRemainingMs: 0,
          effectiveCooldownMinutes: 30,
          recoveryRemainingMs: 0,
          backoffRemainingMs: 0,
          computedAtMs: Date.now(),
        },
        nextTickInMs: 40_000,
        lastTick: null,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(getCountdownVal()).toBe(t.proStatusOff);
      expect(getDetailNote()).toBeNull();
    } finally {
      hiddenSpy.mockRestore();
    }
  });
});

describe('tiers panel', () => {
  it('ignores a stale sync resolving after doSave so freshly saved values are not overwritten and tracks dirty guardLeave', async () => {
    let getCount = 0;
    let resolveStaleSync!: (v: TierPublicView) => void;
    const savedView = makeTierView({
      memory: { mode: 'custom', baseUrl: 'https://new.example.com/v1', model: 'new-model', thinking: true, hasApiKey: false },
    });

    const { ctx, root, lifecycle, guards } = createPanelContext('tiers', async (method) => {
      if (method === 'get') {
        getCount += 1;
        if (getCount === 1) return makeTierView();
        return new Promise<TierPublicView>((resolve) => { resolveStaleSync = resolve; });
      }
      if (method === 'save') return savedView;
      return {};
    }, 'zh');
    activeLifecycles.push(lifecycle);

    const t = tiersText('zh');
    auxModelsBundle.panels.tiers!.mount(ctx);

    // sheets[0] is overviewSheet; sheets[1] is memorySheet
    const memorySheet = root.querySelectorAll('.sheet')[1]!;
    const inputs = memorySheet.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])');
    const urlInput = inputs[0]!;
    const modelInput = inputs[1]!;
    const saveBtn = [...memorySheet.querySelectorAll('button')].find((b) => b.textContent === t.saveConfig)!;

    await vi.waitFor(() => {
      expect(urlInput.value).toBe('https://old.example.com/v1');
    });
    expect(modelInput.value).toBe('old-model');

    // Edit fields -> marks dirty and activates leave guard
    urlInput.value = 'https://new.example.com/v1';
    urlInput.dispatchEvent(new Event('input'));
    modelInput.value = 'new-model';
    modelInput.dispatchEvent(new Event('input'));
    expect([...guards].map((g) => g()).filter(Boolean)).toEqual([t.unsavedLeave]);

    // Trigger 10s background poll BEFORE saving (stays in-flight)
    vi.advanceTimersByTime(10_000);
    expect(getCount).toBe(2);

    // Save completes and clears dirty
    saveBtn.click();
    await vi.waitFor(() => {
      expect(saveBtn.hidden).toBe(true);
    });
    expect([...guards].map((g) => g()).filter(Boolean)).toEqual([]);
    expect(urlInput.value).toBe('https://new.example.com/v1');
    expect(modelInput.value).toBe('new-model');

    // Now the stale poll from BEFORE save resolves with old values
    resolveStaleSync(makeTierView());
    await Promise.resolve();
    await Promise.resolve();

    // Freshly saved values must remain intact
    expect(urlInput.value).toBe('https://new.example.com/v1');
    expect(modelInput.value).toBe('new-model');
  });
});

describe('memory and expression panels', () => {
  it.each(['zh', 'en', 'ja'] as const)('memory panel renders cleanly in %s and respects worldRunning: false', async (lang) => {
    const invoked: string[] = [];
    const { ctx, root, lifecycle } = createPanelContext('memory', async (method) => {
      invoked.push(method);
      if (method === 'snapshot') return makeMemorySnapshot(false);
      if (method === 'gitHistory') {
        return {
          available: true,
          tags: [],
          commits: [{ hash: 'abc1234', fullHash: 'abc1234567', author: 'Coo', date: '2026-12-01T10:00:00Z', message: 'snapshot 1' }],
        };
      }
      return {};
    }, lang);
    activeLifecycles.push(lifecycle);

    const t = companionText(lang);
    memoryBundle.panels.memory!.mount(ctx);

    await vi.waitFor(() => {
      expect(root.querySelector('.pill')?.textContent).toBe(t.worldDeactivated);
    });
    expect(root.textContent).toContain(t.memTitle);
    const banner = root.querySelector<HTMLElement>('[data-companion-deactivated="true"]')!;
    expect(banner.hidden).toBe(false);
    expect(root.querySelectorAll('.pill.on').length).toBe(0);

    // Open Git Snapshots drawer via ctx.ui.drawer + ctx.invoke('gitHistory')
    const snapBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === t.snapshotsBtn)!;
    snapBtn.click();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('snapshot 1');
    });
    expect(invoked).toContain('gitHistory');
  });

  it.each(['zh', 'en', 'ja'] as const)('expression panel renders cleanly in %s and respects worldRunning: false', async (lang) => {
    const { ctx, root, lifecycle } = createPanelContext('expression', async (method) => {
      if (method === 'snapshot') return makeExpressionSnapshot(false);
      return {};
    }, lang);
    activeLifecycles.push(lifecycle);

    const t = companionText(lang);
    expressionBundle.panels.expression!.mount(ctx);

    await vi.waitFor(() => {
      expect(root.querySelector('.pill')?.textContent).toBe(t.worldDeactivated);
    });
    expect(root.textContent).toContain(t.exprTitle);
    const banner = root.querySelector<HTMLElement>('[data-companion-deactivated="true"]')!;
    expect(banner.hidden).toBe(false);
    expect(root.querySelectorAll('.pill.on').length).toBe(0);
  });

  it('memory panel switches 3 tabs, browse sub-layers, locks pre-hydration, and hides dependent settings', async () => {
    let snap = makeMemorySnapshot(true);
    let resolveInitial!: (v: MemoryWorkshopSnapshot & { worldRunning: boolean }) => void;
    const initial = new Promise<MemoryWorkshopSnapshot & { worldRunning: boolean }>((r) => { resolveInitial = r; });
    let firstSnap = true;
    const { ctx, root, lifecycle } = createPanelContext('memory', async (method, args = []) => {
      if (method === 'snapshot') {
        if (firstSnap) {
          firstSnap = false;
          return initial;
        }
        return snap;
      }
      if (method === 'action') {
        const action = (args[0] ?? {}) as { type?: string; patch?: Record<string, unknown> };
        if (action.type === 'setConfig' && action.patch) {
          snap = { ...snap, config: { ...snap.config, ...action.patch } };
        }
        return snap;
      }
      return {};
    }, 'zh');
    activeLifecycles.push(lifecycle);

    const t = companionText('zh');
    memoryBundle.panels.memory!.mount(ctx);

    const findSheet = (title: string) =>
      [...root.querySelectorAll<HTMLElement>('.sheet')].find((s) => s.querySelector('h3')?.textContent === title)!;
    const findRow = (label: string) =>
      [...root.querySelectorAll<HTMLElement>('.companion-row')].find(
        (r) => r.querySelector('.companion-label')?.textContent === label,
      )!;
    const findBtn = (label: string) =>
      [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)!;

    // Pre-hydration: controls disabled and dependent rows hidden to avoid flash
    const enabledCheck = findRow(t.memEnabledLabel).querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const tuningFold = findSheet(t.memTuningTitle);
    expect(enabledCheck.disabled).toBe(true);
    expect(findRow(t.memPowerfulLabel).hidden).toBe(true);
    expect(findRow(t.memPassiveLabel).hidden).toBe(true);
    expect(tuningFold.hidden).toBe(true);
    expect(findRow(t.memPassiveCoolLabel).hidden).toBe(true);

    resolveInitial(snap);
    await vi.waitFor(() => expect(root.querySelector('.pill')?.textContent).toBe(t.statusRunning));
    expect(enabledCheck.disabled).toBe(false);
    // Contradiction sheet hidden when empty
    expect(findSheet(t.memContraLabel).hidden).toBe(true);

    // Tab switching
    const browseSheet = root.querySelector<HTMLElement>('[data-companion-browse="true"]')!;
    expect(browseSheet.querySelector(':scope > h3')).toBeNull();
    const browsePane = browseSheet.parentElement!;
    const pinnedPane = findSheet(t.memPinnedLabel).parentElement!;
    const settingsPane = findSheet(t.memSettingsTitle).parentElement!;
    expect(browsePane.hidden).toBe(false);
    expect(pinnedPane.hidden).toBe(true);
    expect(settingsPane.hidden).toBe(true);

    // Sub-layer switching inside Browse + count note check
    const personaSearch = root.querySelector<HTMLInputElement>(`input[placeholder="${t.memPersonaSearchPlaceholder}"]`)!;
    const factSearch = root.querySelector<HTMLInputElement>(`input[placeholder="${t.memFactSearchPlaceholder}"]`)!;
    const personaPane = personaSearch.closest('.rowbar')!.parentElement!;
    const factPane = factSearch.closest('.rowbar')!.parentElement!;
    const reflPane = root.querySelector<HTMLElement>('.companion-subbar')!.nextElementSibling!.nextElementSibling as HTMLElement;
    const browseCountNote = root.querySelector<HTMLElement>('.companion-subbar .home-note')!;

    expect(personaPane.hidden).toBe(false);
    expect(reflPane.hidden).toBe(true);
    expect(factPane.hidden).toBe(true);
    expect(browseCountNote.textContent).toBe(t.memCount(0));

    findBtn(t.memSubRefl).click();
    expect(personaPane.hidden).toBe(true);
    expect(reflPane.hidden).toBe(false);
    expect(factPane.hidden).toBe(true);

    findBtn(t.memSubFacts).click();
    expect(personaPane.hidden).toBe(true);
    expect(reflPane.hidden).toBe(true);
    expect(factPane.hidden).toBe(false);
    expect(browseCountNote.textContent).toBe(t.memFactCountPartial(0, 2));

    // Pinned tab
    findBtn(t.memTabPinned).click();
    expect(browsePane.hidden).toBe(true);
    expect(pinnedPane.hidden).toBe(false);

    // Settings tab & conditional visibility
    findBtn(t.memTabSettings).click();
    expect(pinnedPane.hidden).toBe(true);
    expect(settingsPane.hidden).toBe(false);

    expect(findRow(t.memPowerfulLabel).hidden).toBe(false);
    expect(findRow(t.memPassiveLabel).hidden).toBe(false);
    expect(tuningFold.hidden).toBe(false);
    expect(findRow(t.memPassiveCoolLabel).hidden).toBe(false);

    // Turning off passiveTurnRecall hides passiveCoolRow
    const passiveCheck = findRow(t.memPassiveLabel).querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    passiveCheck.checked = false;
    passiveCheck.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(findRow(t.memPassiveCoolLabel).hidden).toBe(true));

    // Turning off enabled hides powerfulRow, passiveRow, and tuningSheet
    enabledCheck.checked = false;
    enabledCheck.dispatchEvent(new Event('change'));
    await vi.waitFor(() => {
      expect(findRow(t.memPowerfulLabel).hidden).toBe(true);
      expect(findRow(t.memPassiveLabel).hidden).toBe(true);
      expect(tuningFold.hidden).toBe(true);
    });
  });

  it('memory panel surfaces action error above tabs and clears both syncErrLine and statusLine on retry success', async () => {
    let snap = makeMemorySnapshot(true);
    let failNext = true;
    const { ctx, root, lifecycle } = createPanelContext('memory', async (method, args = []) => {
      if (method === 'snapshot') return snap;
      if (method === 'action') {
        if (failNext) {
          failNext = false;
          throw new Error('disk full');
        }
        const action = (args[0] ?? {}) as { type?: string; patch?: Record<string, unknown> };
        if (action.type === 'setConfig' && action.patch) {
          snap = { ...snap, config: { ...snap.config, ...action.patch } };
        }
        return snap;
      }
      return {};
    }, 'zh');
    activeLifecycles.push(lifecycle);

    const t = companionText('zh');
    memoryBundle.panels.memory!.mount(ctx);
    await vi.waitFor(() => expect(root.querySelector('.pill')?.textContent).toBe(t.statusRunning));

    const findRow = (label: string) =>
      [...root.querySelectorAll<HTMLElement>('.companion-row')].find(
        (r) => r.querySelector('.companion-label')?.textContent === label,
      )!;
    const findBtn = (label: string) =>
      [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)!;

    findBtn(t.memTabSettings).click();
    const enabledCheck = findRow(t.memEnabledLabel).querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const msgLines = [...root.querySelectorAll<HTMLElement>('.msgline')];
    const syncErrLine = msgLines[0]!;
    const statusLine = msgLines[1]!;

    // First toggle fails -> both syncErrLine (above tabs) and statusLine show error
    enabledCheck.checked = false;
    enabledCheck.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(syncErrLine.hidden).toBe(false));
    expect(syncErrLine.classList.contains('bad')).toBe(true);
    expect(syncErrLine.textContent).toContain('disk full');
    expect(statusLine.classList.contains('bad')).toBe(true);
    expect(statusLine.textContent).toContain('disk full');

    // Retry succeeds -> both syncErrLine and stale .bad on statusLine are cleared
    enabledCheck.checked = false;
    enabledCheck.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(syncErrLine.hidden).toBe(true));
    expect(syncErrLine.textContent).toBe('');
    expect(statusLine.classList.contains('bad')).toBe(false);
    expect(statusLine.textContent).toBe('');
  });

  it('memory panel does not let a stale maintenance completion overwrite a newer failed action error', async () => {
    const snap = makeMemorySnapshot(true);
    let resolveMaint!: (v: MemoryWorkshopSnapshot & { worldRunning: boolean }) => void;
    const maintPromise = new Promise<MemoryWorkshopSnapshot & { worldRunning: boolean }>((r) => { resolveMaint = r; });

    const { ctx, root, lifecycle } = createPanelContext('memory', async (method, args = []) => {
      if (method === 'snapshot') return snap;
      if (method === 'action') {
        const action = (args[0] ?? {}) as { type?: string };
        if (action.type === 'runMaintenanceNow') return maintPromise;
        throw new Error('newer failure');
      }
      return {};
    }, 'zh');
    activeLifecycles.push(lifecycle);

    const t = companionText('zh');
    memoryBundle.panels.memory!.mount(ctx);
    await vi.waitFor(() => expect(root.querySelector('.pill')?.textContent).toBe(t.statusRunning));

    const findBtn = (label: string) =>
      [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)!;
    const findRow = (label: string) =>
      [...root.querySelectorAll<HTMLElement>('.companion-row')].find(
        (r) => r.querySelector('.companion-label')?.textContent === label,
      )!;

    findBtn(t.memTabSettings).click();
    findBtn(t.memRunMaintBtn).click();

    const msgLines = [...root.querySelectorAll<HTMLElement>('.msgline')];
    const statusLine = msgLines[1]!;
    expect(statusLine.textContent).toBe(t.memRunningMaint);

    const enabledCheck = findRow(t.memEnabledLabel).querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    enabledCheck.checked = false;
    enabledCheck.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(statusLine.classList.contains('bad')).toBe(true));
    expect(statusLine.textContent).toContain('newer failure');

    const runMaintBtn = findBtn(t.memRunMaintBtn);
    resolveMaint(snap);
    await vi.waitFor(() => expect(runMaintBtn.disabled).toBe(false));
    await vi.advanceTimersByTimeAsync(0);
    expect(statusLine.classList.contains('bad')).toBe(true);
    expect(statusLine.textContent).toContain('newer failure');
    expect(statusLine.textContent).not.toBe(t.memDoneMaint);
  });

  it('memory panel clears stale running text when maintenance is superseded by a newer successful action', async () => {
    let snap = makeMemorySnapshot(true);
    let resolveMaint!: (v: MemoryWorkshopSnapshot & { worldRunning: boolean }) => void;
    const maintPromise = new Promise<MemoryWorkshopSnapshot & { worldRunning: boolean }>((r) => { resolveMaint = r; });

    const { ctx, root, lifecycle } = createPanelContext('memory', async (method, args = []) => {
      if (method === 'snapshot') return snap;
      if (method === 'action') {
        const action = (args[0] ?? {}) as { type?: string; patch?: Record<string, unknown> };
        if (action.type === 'runMaintenanceNow') return maintPromise;
        if (action.type === 'setConfig' && action.patch) {
          snap = { ...snap, config: { ...snap.config, ...action.patch } };
        }
        return snap;
      }
      return {};
    }, 'zh');
    activeLifecycles.push(lifecycle);

    const t = companionText('zh');
    memoryBundle.panels.memory!.mount(ctx);
    await vi.waitFor(() => expect(root.querySelector('.pill')?.textContent).toBe(t.statusRunning));

    const findBtn = (label: string) =>
      [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)!;
    const findRow = (label: string) =>
      [...root.querySelectorAll<HTMLElement>('.companion-row')].find(
        (r) => r.querySelector('.companion-label')?.textContent === label,
      )!;

    findBtn(t.memTabSettings).click();
    const runMaintBtn = findBtn(t.memRunMaintBtn);
    runMaintBtn.click();
    const statusLine = [...root.querySelectorAll<HTMLElement>('.msgline')][1]!;
    expect(statusLine.textContent).toBe(t.memRunningMaint);

    const enabledCheck = findRow(t.memEnabledLabel).querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    enabledCheck.checked = false;
    enabledCheck.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(findRow(t.memPowerfulLabel).hidden).toBe(true));

    resolveMaint(snap);
    await vi.waitFor(() => expect(runMaintBtn.disabled).toBe(false));
    await vi.advanceTimersByTimeAsync(0);
    expect(statusLine.classList.contains('bad')).toBe(false);
    expect(statusLine.textContent).toBe('');
  });

  it('memory panel displays contradiction alert card above tabs and re-hides after resolution', async () => {
    let snap = makeMemorySnapshot(true);
    snap.contradictions = [{
      id: 'c1',
      entity: 'partner',
      existingEntryId: 'p1',
      existingText: '喜欢早睡',
      candidateText: '经常熬夜',
      reason: '作息冲突',
      createdAt: '2026-12-01T10:00:00Z',
    }];
    const { ctx, root, lifecycle } = createPanelContext('memory', async (method, args = []) => {
      if (method === 'snapshot') return snap;
      if (method === 'action') {
        const action = (args[0] ?? {}) as { type?: string };
        if (action.type === 'resolveContradiction') {
          snap = { ...snap, contradictions: [] };
        }
        return snap;
      }
      return {};
    }, 'zh');
    activeLifecycles.push(lifecycle);

    const t = companionText('zh');
    memoryBundle.panels.memory!.mount(ctx);

    await vi.waitFor(() => expect(root.querySelector('.pill')?.textContent).toBe(t.statusRunning));
    const contraSheet = [...root.querySelectorAll<HTMLElement>('.sheet')].find(
      (s) => s.querySelector('h3')?.textContent === t.memContraLabel,
    )!;
    const tabBrowseBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === t.memTabBrowse,
    )!;
    expect(contraSheet.hidden).toBe(false);
    expect(contraSheet.classList.contains('companion-alert-sheet')).toBe(true);
    expect(contraSheet.compareDocumentPosition(tabBrowseBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(contraSheet.textContent).toContain('喜欢早睡');
    expect(contraSheet.textContent).toContain('经常熬夜');

    const keepOldBtn = [...contraSheet.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === t.memKeepOld,
    )!;
    keepOldBtn.click();
    await vi.waitFor(() => expect(contraSheet.hidden).toBe(true));
  });
});

describe('11-language i18n sanity', () => {
  it('resolves non-empty panel labels in all 11 languages', () => {
    for (const lang of ALL_LANGUAGES) {
      const comp = COMPANION_STRINGS[lang];
      const tiers = TIERS_STRINGS[lang];
      expect(comp.memTitle.trim().length, `memTitle missing for ${lang}`).toBeGreaterThan(0);
      expect(comp.exprTitle.trim().length, `exprTitle missing for ${lang}`).toBeGreaterThan(0);
      expect(comp.proTitle.trim().length, `proTitle missing for ${lang}`).toBeGreaterThan(0);
      expect(comp.proStatCountdown.trim().length, `proStatCountdown missing for ${lang}`).toBeGreaterThan(0);
      expect(comp.proMainCooldownReady.trim().length, `proMainCooldownReady missing for ${lang}`).toBeGreaterThan(0);
      for (const [k, v] of Object.entries(comp.proCountdownShort)) {
        expect(v.trim().length, `proCountdownShort.${k} missing for ${lang}`).toBeGreaterThan(0);
      }
      for (const [k, v] of Object.entries(comp.proCountdownState)) {
        expect(v.trim().length, `proCountdownState.${k} missing for ${lang}`).toBeGreaterThan(0);
      }
      expect(comp.snapshotsBtn.trim().length, `snapshotsBtn missing for ${lang}`).toBeGreaterThan(0);
      expect(tiers.title.trim().length, `tiers title missing for ${lang}`).toBeGreaterThan(0);
      expect(tiers.memoryTitle.trim().length, `tiers memoryTitle missing for ${lang}`).toBeGreaterThan(0);
      expect(tiers.recognitionTitle.trim().length, `tiers recognitionTitle missing for ${lang}`).toBeGreaterThan(0);
      expect(tiers.embTitle.trim().length, `tiers embTitle missing for ${lang}`).toBeGreaterThan(0);
    }
  });
});
