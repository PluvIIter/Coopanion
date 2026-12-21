// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LANGUAGES, type Language } from 'cortico/core/language.ts';
import type { DecisionLogEntry, ModelPoolPublicView } from 'companion-runtime';
import { defaultProactiveConfig } from 'companion-proactive';
import { defaultDesktopContextConfig } from 'companion-context';
import { panelText } from '../core/webui/strings.ts';
import { companionText } from '../packages/cortico-world-companion/src/webui/companion/strings.ts';
import { perceptionText } from '../packages/cortico-world-companion/src/webui/perception/strings.ts';
import { brainText } from '../packages/cortico-world-companion/src/webui/brain/strings.ts';
import { debugText } from '../packages/cortico-world-companion/src/webui/debug/strings.ts';
import { COMPANION_STRINGS } from '../packages/cortico-world-expression/src/webui/strings.ts';

interface PanelLike {
  mount(ctx: Record<string, unknown>): void | Promise<void>;
}

interface BundleLike {
  panels: Record<string, PanelLike>;
}

async function loadBrowserModule<T>(relPath: string): Promise<T> {
  const url = new URL(relPath, import.meta.url).href;
  return await import(/* @vite-ignore */ url) as T;
}

let createConsoleUi!: (deps: {
  doc: Document;
  overlayHost: HTMLElement;
  signal: AbortSignal;
  memo: { get<T>(k: string, fallback: T): T; set(k: string, v: unknown): void };
}) => unknown;
let companionBundle!: BundleLike;
let expressionBundle!: BundleLike;
let coopanionBundle!: BundleLike;

beforeAll(async () => {
  const uiMod = await loadBrowserModule<{ createConsoleUi: typeof createConsoleUi }>('../console/base/ui/index.ts');
  createConsoleUi = uiMod.createConsoleUi;
  companionBundle = (await loadBrowserModule<{ default: BundleLike }>('../packages/cortico-world-companion/src/webui/client.ts')).default;
  expressionBundle = (await loadBrowserModule<{ default: BundleLike }>('../packages/cortico-world-expression/src/webui/client.ts')).default;
  coopanionBundle = (await loadBrowserModule<{ default: BundleLike }>('../core/webui/client.ts')).default;
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.replaceChildren();
  window.location.hash = '';
  vi.unstubAllGlobals();
});

function mountPanel(
  panel: PanelLike,
  opts: { language?: Language; invoke: (method: string, args?: unknown[]) => Promise<unknown> },
) {
  const ac = new AbortController();
  const root = document.createElement('div');
  const overlayHost = document.createElement('div');
  document.body.append(root, overlayHost);
  const leaveGuards: Array<() => string | null> = [];
  const timers: Array<ReturnType<typeof setInterval>> = [];
  const memoMap = new Map<string, unknown>();
  const ui = createConsoleUi({
    doc: document,
    overlayHost,
    signal: ac.signal,
    memo: {
      get: <T>(k: string, fallback: T) => (memoMap.has(k) ? (memoMap.get(k) as T) : fallback),
      set: (k: string, v: unknown) => { memoMap.set(k, v); },
    },
  });
  void panel.mount({
    root,
    ui,
    signal: ac.signal,
    language: opts.language ?? 'zh',
    pageId: 'world:companion',
    panelId: 'companion',
    invoke: opts.invoke,
    interval: (fn: () => void, ms: number) => {
      const t = setInterval(fn, ms);
      timers.push(t);
      return t;
    },
    guardLeave: (fn: () => string | null) => { leaveGuards.push(fn); },
    refreshHost: () => {},
  });
  const unmount = () => {
    ac.abort();
    timers.forEach(clearInterval);
    root.remove();
    overlayHost.remove();
  };
  cleanups.push(unmount);
  return { root, leaveGuards, unmount };
}

function sampleCompanionStatus(decisionModelReady = false) {
  const cfg = defaultProactiveConfig();
  return {
    worldRunning: true,
    guardrails: { privacyMode: false, quietHoursEnabled: false, quietStartHour: 23, quietEndHour: 8 },
    temporaryDnd: { active: false },
    decisionModelReady,
    activeDecisionProfileName: decisionModelReady ? 'Gemini Decision' : null,
    visionAvailable: true,
    screenshotAvailable: true,
    rollingVideoEnabled: false,
    proactive: {
      config: cfg,
      activeDriver: decisionModelReady ? 'decision' : 'rule',
      effectiveCooldownMinutes: 45,
      budget: { usedLastHour: 3, limit: 180, modelReady: decisionModelReady, visualAvailable: true, activeDriver: decisionModelReady ? 'decision' : 'rule' },
      recentOutreach: [],
      recentReactions: [],
      lastDecisionEval: null,
    },
    routerConfig: {
      version: 2,
      enabled: true,
      chatVisualPolicy: 'decision_auto',
      touchVisualPolicy: 'decision_auto',
      watchVisualPolicy: 'decision_auto',
      contextOverride: 'decision_auto',
      manualBlocks: ['desktop.foreground', 'os.media'],
      contextBlockThreshold: 0.55,
    },
    sceneRules: [],
  };
}

function samplePoolView(active = false): ModelPoolPublicView {
  return {
    primary: { available: true, model: 'primary-m', kind: 'coo', providerName: 'main', hasGeminiKey: true },
    primaryThinking: false,
    activeDecisionProfileId: active ? 'p-1' : null,
    activeDecisionReady: active,
    loadBlocked: false,
    profiles: [
      {
        id: 'p-1',
        name: 'Main Decision',
        capability: 'decision',
        protocol: 'gemini',
        enabled: true,
        baseUrl: 'https://example.com/v1beta',
        model: 'decision-2',
        imageResolution: 'low',
        reusePrimaryGeminiKey: true,
        hasApiKey: true,
        active,
      },
    ],
  };
}

describe('cortico-world-companion 4-panel WebUI bundle', () => {
  it('exports exactly companion, perception, brain, and debug panels', () => {
    expect(Object.keys(companionBundle.panels)).toEqual(['companion', 'perception', 'brain', 'debug']);
    expect(Object.keys(expressionBundle.panels)).toEqual(['expression']);
    expect(Object.keys(coopanionBundle.panels)).toEqual(['alarms']);
  });

  it('shows red no-model banner when auto-routing is enabled without a Decision Model and toggles Advanced mode', async () => {
    let status = sampleCompanionStatus(false);
    const { root } = mountPanel(companionBundle.panels.companion, {
      language: 'zh',
      invoke: async (method, args) => {
        if (method === 'status') return status;
        if (method === 'saveProactive') {
          const patch = args?.[0] as { uiAdvancedMode?: boolean };
          if (typeof patch?.uiAdvancedMode === 'boolean') {
            status = { ...status, proactive: { ...status.proactive, config: { ...status.proactive.config, uiAdvancedMode: patch.uiAdvancedMode } } };
          }
          return status;
        }
        return status;
      },
    });
    const t = companionText('zh');
    await vi.waitFor(() => expect(root.textContent).toContain(t.driverRule));
    const warn = root.querySelector('.companion-banner-note.bad') as HTMLElement;
    expect(warn.hidden).toBe(false);
    expect(warn.textContent).toContain(t.noModelWarn);

    // Jump button routes to brain panel
    const goBtn = warn.querySelector('button')!;
    goBtn.click();
    expect(window.location.hash).toBe('#/provider/world%3Acompanion/brain');

    expect(root.textContent).toContain(t.ctxManual);
    expect(root.textContent).toContain(t.ctxNone);
    expect(root.textContent).toContain(t.blkForeground);
    expect(root.textContent).toContain(t.blkClipboard);
    // Toggle advanced mode reveals detailed tuning sheet
    const advCheckbox = [...root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find((el) => el.closest('label')?.textContent?.includes(t.advancedModeCheck))!;
    advCheckbox.click();
    await vi.waitFor(() => expect(root.textContent).toContain(t.decSectionTitle));
    expect(root.textContent).toContain(t.ruleSectionTitle);
  });

  it('commits personaHint on blur/Enter without duplicate saves, avoids wiping pre-load focus, and toggles silence decay controls', async () => {
    let status = sampleCompanionStatus(true);
    status = {
      ...status,
      proactive: {
        ...status.proactive,
        config: {
          ...status.proactive.config,
          decision: { ...status.proactive.config.decision, personaHint: '默认偏好' },
        },
      },
    };
    let resolveInitialStatus!: (v: typeof status) => void;
    let firstStatus = true;
    let failNextSave = false;
    const savedPatches: Array<Record<string, unknown>> = [];
    const { root } = mountPanel(companionBundle.panels.companion, {
      language: 'zh',
      invoke: async (method, args) => {
        if (method === 'status') {
          if (firstStatus) {
            firstStatus = false;
            return await new Promise<typeof status>((r) => { resolveInitialStatus = r; });
          }
          return status;
        }
        if (method === 'saveProactive') {
          if (failNextSave) {
            failNextSave = false;
            throw new Error('disk full');
          }
          const patch = (args?.[0] ?? {}) as {
            uiAdvancedMode?: boolean;
            decision?: Partial<typeof status.proactive.config.decision>;
          };
          savedPatches.push(patch as Record<string, unknown>);
          status = {
            ...status,
            proactive: {
              ...status.proactive,
              config: {
                ...status.proactive.config,
                ...(typeof patch.uiAdvancedMode === 'boolean' ? { uiAdvancedMode: patch.uiAdvancedMode } : {}),
                decision: {
                  ...status.proactive.config.decision,
                  ...(patch.decision ?? {}),
                },
              },
            },
          };
          return status;
        }
        return status;
      },
    });
    const t = companionText('zh');
    const hintInput = root.querySelector<HTMLInputElement>(`input[aria-label="${t.personaHintLabel}"]`)!;
    // Focusing before initial status resolves and blurring without typing must NOT wipe the saved hint
    hintInput.focus();
    resolveInitialStatus(status);
    await vi.waitFor(() => expect(root.textContent).toContain(t.driverDecision));
    hintInput.blur();
    expect(savedPatches).toHaveLength(0);
    expect(hintInput.value).toBe('默认偏好');

    hintInput.focus();
    hintInput.value = '  毒舌爱吐槽   爱点评  ';
    hintInput.dispatchEvent(new Event('input', { bubbles: true }));
    // IME composition Enter must not blur/save prematurely
    hintInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    expect(savedPatches).toHaveLength(0);
    hintInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false, bubbles: true }));
    await vi.waitFor(() => {
      expect(savedPatches).toEqual([{ decision: { personaHint: '毒舌爱吐槽 爱点评' } }]);
    });
    // Blur again with unchanged value must not emit a duplicate save
    hintInput.focus();
    hintInput.blur();
    expect(savedPatches).toHaveLength(1);

    // Failed save rolls back lastSavedPersonaHint and input value
    failNextSave = true;
    hintInput.focus();
    hintInput.value = '将被回滚';
    hintInput.dispatchEvent(new Event('input', { bubbles: true }));
    hintInput.blur();
    await vi.waitFor(() => expect(hintInput.value).toBe('毒舌爱吐槽 爱点评'));

    // Queued failing saves before initial status resolves execute FIFO, roll back to '', and trigger resync
    let status2 = sampleCompanionStatus(true);
    let rejectPending!: (err: Error) => void;
    let statusCalls2 = 0;
    const pendingSaves: Array<(err: Error) => void> = [];
    const saved2: Array<Record<string, unknown>> = [];
    const { root: root2 } = mountPanel(companionBundle.panels.companion, {
      language: 'zh',
      invoke: async (method, args) => {
        if (method === 'status') {
          statusCalls2 += 1;
          if (statusCalls2 === 1) return await new Promise<typeof status2>((_r, rej) => { rejectPending = rej; });
          return await new Promise<typeof status2>(() => {});
        }
        if (method === 'saveProactive') {
          saved2.push((args?.[0] ?? {}) as Record<string, unknown>);
          return await new Promise<typeof status2>((_r, rej) => { pendingSaves.push(rej); });
        }
        return status2;
      },
    });
    const t2 = companionText('zh');
    const hint2 = root2.querySelector<HTMLInputElement>(`input[aria-label="${t2.personaHintLabel}"]`)!;
    hint2.focus();
    hint2.value = 'B';
    hint2.dispatchEvent(new Event('input', { bubbles: true }));
    hint2.blur();
    hint2.focus();
    hint2.value = 'C';
    hint2.dispatchEvent(new Event('input', { bubbles: true }));
    hint2.blur();
    await vi.waitFor(() => expect(saved2).toHaveLength(1));
    expect(pendingSaves).toHaveLength(1);
    pendingSaves[0]!(new Error('offline 1'));
    await vi.waitFor(() => expect(saved2).toHaveLength(2));
    pendingSaves[1]!(new Error('offline 2'));
    await vi.waitFor(() => {
      expect(hint2.value).toBe('');
      expect(statusCalls2).toBe(2);
    });
    rejectPending(new Error('offline'));
    await Promise.resolve();
    await Promise.resolve();
    expect(hint2.value).toBe('');
    expect(root2.textContent).toContain('offline 2');

    // Failing personaHint save followed by succeeding checkbox runs FIFO, keeps error visible, and reverts hint
    let status3 = sampleCompanionStatus(true);
    let rejectHint3!: (err: Error) => void;
    let resolveMicro3!: (v: typeof status3) => void;
    const order3: string[] = [];
    const { root: root3 } = mountPanel(companionBundle.panels.companion, {
      language: 'zh',
      invoke: async (method, args) => {
        if (method === 'status') return status3;
        if (method === 'saveProactive') {
          const patch = (args?.[0] ?? {}) as { allowMicroReactions?: boolean; decision?: { personaHint?: string } };
          if (patch.decision?.personaHint !== undefined) {
            order3.push('hint');
            return await new Promise<typeof status3>((_r, rej) => { rejectHint3 = rej; });
          }
          if (typeof patch.allowMicroReactions === 'boolean') {
            order3.push('micro');
            status3 = { ...status3, proactive: { ...status3.proactive, config: { ...status3.proactive.config, allowMicroReactions: patch.allowMicroReactions } } };
            return await new Promise<typeof status3>((res) => { resolveMicro3 = res; });
          }
        }
        return status3;
      },
    });
    const t3 = companionText('zh');
    await vi.waitFor(() => expect(root3.textContent).toContain(t3.driverDecision));
    const hint3 = root3.querySelector<HTMLInputElement>(`input[aria-label="${t3.personaHintLabel}"]`)!;
    hint3.focus();
    hint3.value = '将被回滚的编辑';
    hint3.dispatchEvent(new Event('input', { bubbles: true }));
    hint3.blur();
    const microCb3 = [...root3.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find((el) => el.closest('label')?.textContent?.includes(t3.microCheck))!;
    microCb3.click();
    await vi.waitFor(() => expect(order3).toEqual(['hint']));
    rejectHint3(new Error('hint write failed'));
    await vi.waitFor(() => expect(order3).toEqual(['hint', 'micro']));
    resolveMicro3(status3);
    await vi.waitFor(() => {
      expect(hint3.value).toBe('');
      expect(root3.textContent).toContain('hint write failed');
      expect(root3.textContent).not.toContain(t3.saved);
    });

    // Succeeding personaHint save followed by failing checkbox runs FIFO and preserves persisted personaHint
    let status4 = sampleCompanionStatus(true);
    let resolveHint4!: () => void;
    let rejectMicro4!: (err: Error) => void;
    const { root: root4, leaveGuards: guards4 } = mountPanel(companionBundle.panels.companion, {
      language: 'zh',
      invoke: async (method, args) => {
        if (method === 'status') return status4;
        if (method === 'saveProactive') {
          const patch = (args?.[0] ?? {}) as { allowMicroReactions?: boolean; decision?: { personaHint?: string } };
          if (patch.decision?.personaHint !== undefined) {
            status4 = {
              ...status4,
              proactive: {
                ...status4.proactive,
                config: {
                  ...status4.proactive.config,
                  decision: { ...status4.proactive.config.decision, personaHint: patch.decision.personaHint },
                },
              },
            };
            const snap = status4;
            return await new Promise<typeof status4>((res) => { resolveHint4 = () => res(snap); });
          }
          if (typeof patch.allowMicroReactions === 'boolean') {
            return await new Promise<typeof status4>((_r, rej) => { rejectMicro4 = rej; });
          }
        }
        return status4;
      },
    });
    const t4 = companionText('zh');
    await vi.waitFor(() => expect(root4.textContent).toContain(t4.driverDecision));
    const hint4 = root4.querySelector<HTMLInputElement>(`input[aria-label="${t4.personaHintLabel}"]`)!;
    hint4.focus();
    hint4.value = '   ';
    hint4.dispatchEvent(new Event('input', { bubbles: true }));
    expect(guards4.every((g) => g() === null)).toBe(true);
    hint4.value = '已持久化';
    hint4.dispatchEvent(new Event('input', { bubbles: true }));
    // guardLeave is pure/read-only and blocks leaving while personaHint is dirty without dispatching a save
    expect(guards4.some((g) => g() === t4.unsavedLeave)).toBe(true);
    expect(resolveHint4).toBeUndefined();
    hint4.blur();
    // guardLeave also blocks leaving while personaHint / queued FIFO saves are still in flight
    expect(guards4.some((g) => g() === t4.unsavedLeave)).toBe(true);
    const microCb4 = [...root4.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find((el) => el.closest('label')?.textContent?.includes(t4.microCheck))!;
    microCb4.click();
    await vi.waitFor(() => expect(resolveHint4).toBeTypeOf('function'));
    resolveHint4();
    await vi.waitFor(() => expect(rejectMicro4).toBeTypeOf('function'));
    rejectMicro4(new Error('micro failed'));
    await vi.waitFor(() => expect(root4.textContent).toContain('micro failed'));
    expect(hint4.value).toBe('已持久化');
    expect(guards4.every((g) => g() === null)).toBe(true);

    // Succeeding 'B' followed by failing 'C' runs FIFO and rolls back cleanly to 'B'
    let status5 = sampleCompanionStatus(true);
    const calls5: Array<{ val: string; resolve: () => void; reject: (err: Error) => void }> = [];
    const { root: root5 } = mountPanel(companionBundle.panels.companion, {
      language: 'zh',
      invoke: async (method, args) => {
        if (method === 'status') return status5;
        if (method === 'saveProactive') {
          const patch = (args?.[0] ?? {}) as { decision?: { personaHint?: string } };
          const val = patch.decision?.personaHint ?? '';
          return await new Promise<typeof status5>((res, rej) => {
            calls5.push({
              val,
              resolve: () => {
                status5 = {
                  ...status5,
                  proactive: {
                    ...status5.proactive,
                    config: {
                      ...status5.proactive.config,
                      decision: { ...status5.proactive.config.decision, personaHint: val },
                    },
                  },
                };
                res(status5);
              },
              reject: rej,
            });
          });
        }
        return status5;
      },
    });
    const t5 = companionText('zh');
    await vi.waitFor(() => expect(root5.textContent).toContain(t5.driverDecision));
    const hint5 = root5.querySelector<HTMLInputElement>(`input[aria-label="${t5.personaHintLabel}"]`)!;
    for (const v of ['B', 'C']) {
      hint5.focus();
      hint5.value = v;
      hint5.dispatchEvent(new Event('input', { bubbles: true }));
      hint5.blur();
    }
    await vi.waitFor(() => expect(calls5).toHaveLength(1));
    calls5[0]!.resolve();
    await vi.waitFor(() => expect(calls5).toHaveLength(2));
    calls5[1]!.reject(new Error('C failed'));
    await vi.waitFor(() => expect(hint5.value).toBe('B'));

    // Enable Advanced mode and verify silence decay controls save patches and hide numeric fields when unchecked
    const defaults = defaultProactiveConfig().decision;
    const advCheckbox = [...root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find((el) => el.closest('label')?.textContent?.includes(t.advancedModeCheck))!;
    advCheckbox.click();
    await vi.waitFor(() => expect(root.textContent).toContain(t.silenceDecayLabel));

    const startInput = root.querySelector<HTMLInputElement>(`input[aria-label="${t.silenceDecayLabel} · ${t.silenceDecayStartLabel}"]`)!;
    const maxInput = root.querySelector<HTMLInputElement>(`input[aria-label="${t.silenceDecayLabel} · ${t.silenceDecayMaxLabel}"]`)!;
    expect(startInput.value).toBe(String(defaults.silenceDecayStartMinutes));
    expect(maxInput.value).toBe(String(defaults.silenceDecayMax));
    expect(maxInput.step).toBe('0.01');

    startInput.value = '6';
    startInput.dispatchEvent(new Event('change', { bubbles: true }));
    maxInput.value = '0.35';
    maxInput.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(savedPatches).toContainEqual({ decision: { silenceDecayStartMinutes: 6 } });
      expect(savedPatches).toContainEqual({ decision: { silenceDecayMax: 0.35 } });
    });

    const decayRow = startInput.closest('.companion-row')!;
    const decayCheckbox = decayRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    decayCheckbox.click();
    await vi.waitFor(() => {
      expect(savedPatches).toContainEqual({ decision: { silenceDecayEnabled: false } });
      expect(startInput.closest<HTMLElement>('.rowbar')?.hidden).toBe(true);
    });

    // Clearing personaHint saves empty string; >240 emoji code points show real count and truncate cleanly
    hintInput.focus();
    hintInput.value = '🔥'.repeat(250);
    hintInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(hintInput.parentElement?.textContent).toContain('250 / 240');
    expect(hintInput.parentElement?.querySelector('.is-over')).toBeTruthy();
    hintInput.blur();
    await vi.waitFor(() => {
      expect(hintInput.value).toBe('🔥'.repeat(240));
      expect(hintInput.parentElement?.textContent).toContain('240 / 240');
      expect(hintInput.parentElement?.querySelector('.is-over')).toBeNull();
      expect(savedPatches).toContainEqual({ decision: { personaHint: '🔥'.repeat(240) } });
    });
    hintInput.focus();
    hintInput.value = '   ';
    hintInput.dispatchEvent(new Event('input', { bubbles: true }));
    hintInput.blur();
    await vi.waitFor(() => {
      expect(hintInput.value).toBe('');
      expect(savedPatches).toContainEqual({ decision: { personaHint: '' } });
    });
  });

  it('renders perception panel and guards unsaved sensitive blocklist edits from background poll overwrite', async () => {
    let desktopStatus = {
      privacyMode: false,
      policy: {
        enabled: true,
        trackWindows: true,
        trackBrowserTitles: true,
        afkDeferEnabled: true,
        afkMinutes: 3,
        intensityWindowSeconds: 15,
        intenseThresholdPct: 75,
        watchesEnabled: true,
        allowSelfInitiatedWatches: false,
        sensitivePatterns: ['keepass'],
      },
    };
    const { root, leaveGuards } = mountPanel(companionBundle.panels.perception, {
      language: 'zh',
      invoke: async (method) => {
        if (method === 'desktop:status') return desktopStatus;
        if (method === 'vision:status') return {
          vision: {
            config: {
              screenVisionEnabled: true, rollingVideoEnabled: false, snapshotArchiveEnabled: false,
              snapshotIntervalSec: 60, snapshotMaxCount: 120, videoDurationSec: 15, videoRetentionSec: 60, videoFps: 2, jpegQuality: 75,
            },
            pausedReason: null,
            recorderError: null,
          },
          snapshots: { count: 0, totalBytes: 0 },
        };
        if (method === 'os:status') return {
          privacyMode: false,
          helperNeeded: false,
          helperRunning: false,
          config: { enabled: true, mediaEnabled: true, hardwareEnabled: true, notificationsEnabled: false, clipboardEnabled: false, notificationBlocklist: [] },
        };
        return desktopStatus;
      },
    });
    const t = perceptionText('zh');
    await vi.waitFor(() => expect(root.textContent).toContain(t.visionTitle));
    // osHelperBanner stays hidden when helperNeeded is false even if helperRunning is false
    const banners = [...root.querySelectorAll<HTMLElement>('.companion-banner-note.bad')];
    expect(banners.every((b) => b.hidden)).toBe(true);
    const sensArea = root.querySelector('textarea')!;
    sensArea.value = 'keepass\nmybank';
    sensArea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(leaveGuards.some((g) => g() !== null)).toBe(true);
  });

  it('renders video AFK controls in perception panel with defaults, concurrent FIFO saves, cross-sheet messages, and hides limit when unchecked', async () => {
    const dcDefaults = defaultDesktopContextConfig();
    let desktopStatus = {
      privacyMode: false,
      policy: {
        enabled: true,
        trackWindows: true,
        trackBrowserTitles: true,
        afkDeferEnabled: true,
        afkMinutes: dcDefaults.afkMinutes,
        afkVideoExtendEnabled: dcDefaults.afkVideoExtendEnabled,
        afkVideoMinutes: dcDefaults.afkVideoMinutes,
        intensityWindowSeconds: dcDefaults.intensityWindowSeconds,
        intenseThresholdPct: dcDefaults.intenseThresholdPct,
        watchesEnabled: true,
        allowSelfInitiatedWatches: false,
        sensitivePatterns: [],
      },
    };
    const savedPatches: Array<Record<string, unknown>> = [];
    const deferredSaves: Array<{ patch: Record<string, unknown>; resolve: () => void }> = [];
    let activeSaves = 0;
    let maxActiveSaves = 0;
    const { root, leaveGuards } = mountPanel(companionBundle.panels.perception, {
      language: 'zh',
      invoke: async (method, args) => {
        if (method === 'desktop:status') return desktopStatus;
        if (method === 'desktop:save') {
          const patch = (args?.[0] ?? {}) as Partial<typeof desktopStatus.policy>;
          savedPatches.push(patch as Record<string, unknown>);
          activeSaves += 1;
          maxActiveSaves = Math.max(maxActiveSaves, activeSaves);
          await new Promise<void>((resolve) => {
            deferredSaves.push({ patch: patch as Record<string, unknown>, resolve });
          });
          activeSaves -= 1;
          desktopStatus = { ...desktopStatus, policy: { ...desktopStatus.policy, ...patch } };
          return desktopStatus;
        }
        if (method === 'vision:status') return {
          vision: {
            config: {
              screenVisionEnabled: true, rollingVideoEnabled: false, snapshotArchiveEnabled: false,
              snapshotIntervalSec: 60, snapshotMaxCount: 120, videoDurationSec: 15, videoRetentionSec: 60, videoFps: 2, jpegQuality: 75,
            },
            pausedReason: null,
            recorderError: null,
          },
          snapshots: { count: 0, totalBytes: 0 },
        };
        if (method === 'os:status') return {
          privacyMode: false,
          helperNeeded: false,
          helperRunning: false,
          config: { enabled: true, mediaEnabled: true, hardwareEnabled: true, notificationsEnabled: false, clipboardEnabled: false, notificationBlocklist: [] },
        };
        return desktopStatus;
      },
    });
    const t = perceptionText('zh');
    await vi.waitFor(() => expect(root.textContent).toContain(t.afkVideoLabel));
    const videoSw = root.querySelector<HTMLInputElement>(`input[aria-label="${t.afkVideoLabel} · ${t.afkVideoCheck}"]`)!;
    const videoMin = root.querySelector<HTMLInputElement>(`input[aria-label="${t.afkVideoLabel} · ${t.afkVideoMinLabel}"]`)!;
    const sensArea = root.querySelector('textarea')!;
    const sensSaveBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === t.sensitiveSaveBtn)!;
    const privMsgEl = sensSaveBtn.parentElement!.querySelector<HTMLElement>('.msgline')!;
    const dcSheetEl = [...root.firstElementChild!.children].find((el) => el.contains(videoSw))!;
    const dcMsgEl = dcSheetEl.querySelector<HTMLElement>('.msgline')!;
    await vi.waitFor(() => {
      expect(videoSw.checked).toBe(dcDefaults.afkVideoExtendEnabled);
      expect(videoMin.value).toBe(String(dcDefaults.afkVideoMinutes));
    });

    // Enqueue 3 overlapping saves across privMsg (sensSaveBtn) and dcMsg (videoMin + videoSw)
    sensArea.value = 'vault';
    sensArea.dispatchEvent(new Event('input', { bubbles: true }));
    sensSaveBtn.click();
    videoMin.value = '45';
    videoMin.dispatchEvent(new Event('change', { bubbles: true }));
    videoSw.click();

    await vi.waitFor(() => expect(deferredSaves).toHaveLength(1));
    expect(maxActiveSaves).toBe(1);
    expect(leaveGuards.some((g) => g() === t.unsavedLeave)).toBe(true);
    expect(privMsgEl.textContent).toBe(t.saving);
    expect(dcMsgEl.textContent).toBe(t.saving);
    expect(videoSw.checked).toBe(false);

    // Resolving save 1 (privMsg) clears sensDirty; leaveGuard switches to savingLeave while dcMsg saves stay in flight
    deferredSaves[0]!.resolve();
    await vi.waitFor(() => {
      expect(privMsgEl.textContent).toBe(t.saved);
      expect(deferredSaves).toHaveLength(2);
    });
    expect(maxActiveSaves).toBe(1);
    expect(dcMsgEl.textContent).toBe(t.saving);
    expect(leaveGuards.some((g) => g() === t.savingLeave)).toBe(true);

    // Resolving intermediate save 2 must NOT flicker queued videoSw back to true
    deferredSaves[1]!.resolve();
    await vi.waitFor(() => expect(deferredSaves).toHaveLength(3));
    expect(maxActiveSaves).toBe(1);
    expect(videoSw.checked).toBe(false);
    expect(dcMsgEl.textContent).toBe(t.saving);

    // Resolving final save 3 drains queue, settles dcMsg, hides videoMin wrap, clears leaveGuard
    deferredSaves[2]!.resolve();
    await vi.waitFor(() => {
      expect(savedPatches).toEqual([
        { sensitivePatterns: ['vault'] },
        { afkVideoMinutes: 45 },
        { afkVideoExtendEnabled: false },
      ]);
      expect(dcMsgEl.textContent).toBe(t.saved);
      expect(videoMin.closest<HTMLElement>('.rowbar')?.hidden).toBe(true);
      expect(leaveGuards.every((g) => g() === null)).toBe(true);
    });
  });

  it('rolls back desktop controls and keeps error sticky across overlapping saves on the same sheet, and skips queued saves after unmount', async () => {
    const dcDefaults = defaultDesktopContextConfig();
    const desktopStatus = {
      privacyMode: false,
      policy: {
        enabled: true,
        trackWindows: true,
        trackBrowserTitles: true,
        afkDeferEnabled: true,
        afkMinutes: dcDefaults.afkMinutes,
        afkVideoExtendEnabled: true,
        afkVideoMinutes: 30,
        intensityWindowSeconds: dcDefaults.intensityWindowSeconds,
        intenseThresholdPct: dcDefaults.intenseThresholdPct,
        watchesEnabled: true,
        allowSelfInitiatedWatches: false,
        sensitivePatterns: [],
      },
    };
    const queue: Array<{ patch: Record<string, unknown>; resolve: () => void; reject: (e: Error) => void }> = [];
    const { root, unmount } = mountPanel(companionBundle.panels.perception, {
      language: 'zh',
      invoke: async (method, args) => {
        if (method === 'desktop:status') return desktopStatus;
        if (method === 'desktop:save') {
          const patch = (args?.[0] ?? {}) as Record<string, unknown>;
          await new Promise<void>((resolve, reject) => queue.push({ patch, resolve, reject }));
          return { ...desktopStatus, policy: { ...desktopStatus.policy, ...patch } };
        }
        if (method === 'vision:status') return {
          vision: {
            config: {
              screenVisionEnabled: true, rollingVideoEnabled: false, snapshotArchiveEnabled: false,
              snapshotIntervalSec: 60, snapshotMaxCount: 120, videoDurationSec: 15, videoRetentionSec: 60, videoFps: 2, jpegQuality: 75,
            },
            pausedReason: null,
            recorderError: null,
          },
          snapshots: { count: 0, totalBytes: 0 },
        };
        if (method === 'os:status') return {
          privacyMode: false,
          helperNeeded: false,
          helperRunning: false,
          config: { enabled: true, mediaEnabled: true, hardwareEnabled: true, notificationsEnabled: false, clipboardEnabled: false, notificationBlocklist: [] },
        };
        return desktopStatus;
      },
    });
    const t = perceptionText('zh');
    await vi.waitFor(() => expect(root.textContent).toContain(t.afkVideoLabel));
    const videoSw = root.querySelector<HTMLInputElement>(`input[aria-label="${t.afkVideoLabel} · ${t.afkVideoCheck}"]`)!;
    const videoMin = root.querySelector<HTMLInputElement>(`input[aria-label="${t.afkVideoLabel} · ${t.afkVideoMinLabel}"]`)!;
    const dcSheetEl = [...root.firstElementChild!.children].find((el) => el.contains(videoSw))!;
    const dcMsgEl = dcSheetEl.querySelector<HTMLElement>('.msgline')!;
    await vi.waitFor(() => expect(videoMin.value).toBe('30'));

    // First save fails, second overlapping save on dcMsg succeeds: error stays sticky (not overwritten by t.saved)
    videoMin.value = '45';
    videoMin.dispatchEvent(new Event('change', { bubbles: true }));
    videoSw.click();
    await vi.waitFor(() => expect(queue).toHaveLength(1));
    queue[0]!.reject(new Error('disk full'));
    await vi.waitFor(() => expect(queue).toHaveLength(2));
    expect(dcMsgEl.classList.contains('bad')).toBe(true);
    expect(dcMsgEl.textContent).toContain('disk full');
    queue[1]!.resolve();
    await vi.waitFor(() => expect(videoMin.value).toBe('30'));
    expect(dcMsgEl.classList.contains('bad')).toBe(true);
    expect(dcMsgEl.textContent).toContain('disk full');

    // Queued save after unmount (signal.aborted) must NOT call desktop:save
    videoMin.value = '60';
    videoMin.dispatchEvent(new Event('change', { bubbles: true }));
    videoSw.click();
    await vi.waitFor(() => expect(queue).toHaveLength(3));
    unmount();
    queue[2]!.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(queue).toHaveLength(3);
  });

  it('renders brain panel with single active Decision Model (no logs section)', async () => {
    let pool = samplePoolView(false);
    const { root } = mountPanel(companionBundle.panels.brain, {
      language: 'zh',
      invoke: async (method) => {
        if (method === 'get') return pool;
        if (method === 'setActiveProfile') { pool = samplePoolView(true); return pool; }
        throw new Error(`unexpected ${method}`);
      },
    });
    const t = brainText('zh');
    await vi.waitFor(() => expect(root.textContent).toContain(t.activeMissing));
    expect(root.textContent).not.toContain('辅助模型');
    expect(root.textContent).not.toContain('主对话模型');
    expect(root.querySelector('.companion-log-summary')).toBeNull();

    // Activate profile
    const setActBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === t.setActiveBtn)!;
    setActBtn.click();
    await vi.waitFor(() => expect(root.textContent).toContain(t.activeBadge));
  });

  it('renders debug panel with live snapshot, watches cancel, and expandable decision call logs', async () => {
    const sampleLog: DecisionLogEntry = {
      id: 'dl-1',
      at: '2026-12-20T07:00:00.000Z',
      ts: Date.now(),
      source: 'proactive',
      triggerReason: 'visual_spike',
      outcome: 'react_only',
      reason: 'react_passed',
      stage: 'decision_api',
      model: 'decision-2',
      latencyMs: 245,
      imageCount: 4,
      longFrameCount: 2,
      shortFrameCount: 2,
      inputSummary: 'foreground=Game.exe',
      routeSelected: { petMove: 'jump_active_window', petVibe: 'curious' },
    };
    const makeSnap = (watches: Array<{ id: string; kind: string; origin: string; reason: string; triggeredCount: number }>) => ({
      nowMs: Date.now(),
      worldRunning: true,
      mainLoopBusy: false,
      voiceActive: false,
      canDeliverProactive: true,
      guardrails: { privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 },
      quietHoursActive: false,
      temporaryDnd: { active: false },
      petState: { quietActive: false },
      decisionModel: { ready: true, activeProfileName: 'Main Decision', activeProfileId: 'p-1', breaker: { open: false, remainingMs: 0 } },
      proactive: {
        nowMs: Date.now(),
        enabled: true,
        activeDriver: 'decision',
        driverMode: 'auto',
        activityPreset: 'lively',
        currentScene: { scene: 'entertainment_game', reason: 'game_rule', source: 'user_rule', processName: 'Game.exe', title: 'Boss Arena' },
        countdown: { effectiveCooldownMinutes: 5 },
        budget: { usedLastHour: 4, limit: 240, modelReady: true, visualAvailable: true },
        flags: {
          inFlight: false, pendingQueued: false, pendingProactiveTurn: null, pendingTransition: null,
          startupGreeted: true, startupGreetingAttempted: true, inHotChatWindow: false,
        },
        timers: {
          sinceLastMs: 12000, lastUserActivityAt: Date.now() - 12000, lastRealChatAt: Date.now() - 60000,
          lastProactiveAt: 0, lastBreakAttemptAt: 0, lastMicroReactionAt: 0, minSilenceRemainingMs: 3000,
          microReactionCooldownRemainingMs: 0, nextGameHeartbeatInMs: 18000, nextNormalHeartbeatInMs: null,
          continuousActiveMs: 120000, breakTargetMs: 5400000, awayAccumMs: 0, backoffRemainingMs: 0,
        },
        triggerBus: { pending: null, lastDispatchedAt: Date.now() - 5000, lastHeartbeatAt: Date.now() - 12000 },
        lastDecisionEval: null,
        recentOutreach: [{ text: '刚才打得真漂亮', topicKey: 'decision:1', deliveredAt: '2026-12-20T07:00:00.000Z' }],
        recentReactions: [],
      },
      desktop: {
        running: true, privacyMode: false,
        rawForeground: { processName: 'Game.exe', title: 'Boss Arena', fullscreen: true },
        sanitizedForeground: { processName: 'Game.exe', title: 'Boss Arena', fullscreen: true },
        sensitiveHit: null,
        browser: { isBrowser: false, browserName: null, pageTitle: null },
        input: { idleMs: 500, keyboardMouseIdleMs: 500, gamepadActive: true, intensity: 'intense', activeTicksInWindow: 12, windowSec: 15, intenseThresholdPct: 75 },
        burstPauseState: { wasIntense: true, pauseSince: 0, burstPauseFired: false },
        timelineText: '- 10:00 Game.exe',
        watches,
      },
      vision: {
        running: true, screenshotAvailable: true, rollingVideoEnabled: true, snapshotArchiveEnabled: true, acceptsVideo: true,
        snapshots: { count: 3, totalBytes: 1024 * 1024 },
        stats: { pulseRingCount: 2, macroRingCount: 1, lastVisualDelta: 0.123, lastPulseAt: Date.now(), recorderRunning: true, recorderError: null, pausedReason: null },
      },
      os: {
        worldRunning: true, platformSupported: true, privacyMode: false, helperRunning: true, helperNeeded: true,
        media: { title: 'BGM', artist: 'Composer', status: 'Playing' },
        audio: { volumePct: 60, muted: false, deviceName: 'Speakers' },
        battery: null, clipboardPreview: null, notificationCount: 1,
        recentNotifications: [{ at: Date.now(), appId: 'Chat', title: 'Ping', body: 'Hello' }],
      },
      recentDialogue: [{ role: 'assistant', text: 'hello from coo', at: Date.now() }],
    });
    let watches = [{ id: 'w-1', kind: 'app_opened', origin: 'self_initiated', reason: 'watch boss', triggeredCount: 1 }];
    let cancelledId = '';
    const { root } = mountPanel(companionBundle.panels.debug, {
      language: 'zh',
      invoke: async (method, args) => {
        if (method === 'snapshot') return makeSnap(watches);
        if (method === 'getDecisionLogs') return [sampleLog];
        if (method === 'clearDecisionLogs') return [];
        if (method === 'cancelWatch') { cancelledId = String(args?.[0] ?? ''); watches = []; return makeSnap(watches); }
        throw new Error(`unexpected ${method}`);
      },
    });
    const t = debugText('zh');
    await vi.waitFor(() => expect(root.textContent).toContain('visual_spike → react_passed'));
    expect(root.textContent).toContain('hello from coo');
    expect(root.textContent).toContain('watch boss');
    expect(root.textContent).toContain('刚才打得真漂亮');

    // Expand log details
    const sumBtn = root.querySelector<HTMLButtonElement>('.companion-log-summary')!;
    sumBtn.click();
    const detail = root.querySelector<HTMLElement>('.companion-log-detail')!;
    expect(detail.hidden).toBe(false);
    expect(detail.textContent).toContain('jump_active_window');
    expect(detail.textContent).toContain('dual_frames(long=2, short=2)');

    // Cancel active watch
    const cancelBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === t.cancelWatchBtn)!;
    cancelBtn.click();
    await vi.waitFor(() => {
      expect(cancelledId).toBe('w-1');
      expect(root.textContent).toContain(t.watchesEmpty);
    });
  });

  it('disables mutations when brain pool is loadBlocked', async () => {
    const blockedPool: ModelPoolPublicView = {
      ...samplePoolView(true),
      loadBlocked: true,
    };
    const { root } = mountPanel(companionBundle.panels.brain, {
      language: 'zh',
      invoke: async (method) => {
        if (method === 'get') return blockedPool;
        throw new Error(`unexpected ${method}`);
      },
    });
    const t = brainText('zh');
    await vi.waitFor(() => expect(root.textContent).toContain(t.loadBlockedWarn));
    const addBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(t.addBtn))!;
    expect(addBtn.disabled).toBe(true);
    const delBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === t.deleteBtn)!;
    expect(delBtn.disabled).toBe(true);
  });

  it('resolves non-empty distinct strings across all 11 languages for all 4 panels', () => {
    for (const lang of LANGUAGES) {
      expect(panelText(lang).title).toBeTruthy();
      expect(companionText(lang).proactiveTitle).toBeTruthy();
      expect(companionText(lang).unsavedLeave).toBeTruthy();
      expect(perceptionText(lang).privacyTitle).toBeTruthy();
      expect(perceptionText(lang).unsavedLeave).toBeTruthy();
      expect(brainText(lang).decisionTitle).toBeTruthy();
      expect(brainText(lang).clearKeyCheck).toBeTruthy();
      expect(debugText(lang).triggerTitle).toBeTruthy();
      expect(debugText(lang).logsTitle).toBeTruthy();
      expect(COMPANION_STRINGS[lang].memTitle).toBeTruthy();
      if (lang !== 'en') {
        expect(companionText(lang).noModelWarn).not.toBe(companionText('en').noModelWarn);
        expect(perceptionText(lang).privacyDesc).not.toBe(perceptionText('en').privacyDesc);
        expect(debugText(lang).triggerTitle).not.toBe(debugText('en').triggerTitle);
      }
      if (lang !== 'zh') {
        expect(companionText(lang).proactiveTitle).not.toBe(companionText('zh').proactiveTitle);
        expect(perceptionText(lang).privacyTitle).not.toBe(perceptionText('zh').privacyTitle);
        expect(brainText(lang).decisionTitle).not.toBe(brainText('zh').decisionTitle);
        expect(debugText(lang).triggerTitle).not.toBe(debugText('zh').triggerTitle);
      }
    }
  });
});
