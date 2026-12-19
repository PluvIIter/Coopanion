/**
 * Unified console panel bundle for `world:environment` (`environment`),
 * built by `scripts/stage.ts` into `build/panels/environment/`.
 *
 * Organized into 4 tabs (`桌面感知`, `屏幕视觉`, `事件与实时`, `规则与屏蔽`) beneath a read-only
 * global guardrails bar linking to `#/pet`.
 */
import type {
  DesktopContextConfig,
  DesktopContextSnapshot,
  DesktopWatch,
  SceneAppRule,
  SceneRuleMode,
} from 'companion-context';
import type { CompanionGuardrailsSnapshot, PluginModelSlotsView } from 'companion-runtime';
import { createModelSlotRow } from './companion-brain/shared.ts';
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type { ScreenVisionConfig } from '../screen-vision.ts';
import type { SnapshotArchiveStats } from '../screen-snapshot-archive.ts';
import './companion-brain/styles.css';
import { ENVIRONMENT_TEXT } from './environment-strings.ts';
import { errText, makeRow, pickText } from './panel-helpers.ts';

export interface EnvironmentVisionStatus {
  config: ScreenVisionConfig;
  recorderActive: boolean;
  recorderRunning: boolean;
  recorderError: string | null;
  pausedReason: string | null;
  sensitivePatternCount: number;
  policyManagedExternally: boolean;
  modelAcceptsVideo: boolean;
}

export interface EnvironmentStatusView extends DesktopContextSnapshot {
  guardrails: CompanionGuardrailsSnapshot;
  vision: EnvironmentVisionStatus;
  snapshotArchive?: SnapshotArchiveStats | null;
  worldRunning: boolean;
  pendingHabitDate: string | null;
  lastDigestDate: string | null;
}

function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function openHash(doc: Document, hash: string): void {
  const win = doc.defaultView;
  if (win) win.location.hash = hash;
}

type EnvTab = 'sensing' | 'vision' | 'live' | 'rules';

export const environmentPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = pickText(language, ENVIRONMENT_TEXT);
    const row = makeRow(ui);

    const wrap = ui.h('div', 'companion-section-group companion-wide-inputs');

    /* ---------- Deactivated notice ---------- */
    const deactivatedCard = ui.sheet({
      title: t.worldDeactivated,
      desc: t.worldDeactivatedDesc,
    });
    const goWorldsBar = ui.rowbar();
    goWorldsBar.style.marginBottom = '0';
    goWorldsBar.append(ui.button(t.goToWorlds, {
      size: 'sm',
      variant: 'primary',
      onClick: () => openHash(doc, '#/world'),
    }));
    deactivatedCard.body.append(goWorldsBar);
    deactivatedCard.el.hidden = true;
    wrap.append(deactivatedCard.el);

    /* ---------- Shared concurrency guard ---------- */
    let lastStatus: EnvironmentStatusView | null = null;
    let lastDigest = '';
    let hydrated = false;
    let inFlight = 0;
    let opSeq = 0;
    let syncInFlight = false;
    let syncSeq = 0;
    let activeTab: EnvTab = 'sensing';
    let lastTestKind: 'shot' | 'clip' | null = null;
    const busyCounts = new Map<string, number>();

    const isBusy = (key: string) => (busyCounts.get(key) ?? 0) > 0;

    const syncActionDisabledStates = (st: EnvironmentStatusView) => {
      const privacy = st.guardrails.privacyMode;
      const archCount = st.snapshotArchive?.count ?? 0;
      const sensBusy = isBusy('sens');
      clearSnapsBtn.disabled = archCount === 0 || isBusy('clearSnaps');
      clearWatchesBtn.disabled = st.watches.length === 0 || isBusy('clearWatches');
      testShotBtn.disabled = !st.worldRunning || privacy || !st.policy.enabled || !st.vision.config.screenVisionEnabled || isBusy('testShot');
      testClipBtn.disabled = !st.worldRunning || privacy || !st.policy.enabled || !st.vision.config.rollingVideoEnabled || isBusy('testClip');
      sensAddBtn.disabled = sensBusy;
      sensInp.disabled = sensBusy;
      for (const btn of sensList.querySelectorAll<HTMLButtonElement>('.companion-tag-x')) {
        btn.disabled = sensBusy;
      }
    };

    const syncErrNote = ui.msgline('', true);
    syncErrNote.hidden = true;

    const callRpc = async <T>(
      fn: () => Promise<T>,
      lockEls: Array<{ disabled: boolean }> = [],
      onOk?: (res: T) => void,
      busyKey?: string,
    ): Promise<boolean> => {
      const seq = ++opSeq;
      inFlight += 1;
      if (busyKey) busyCounts.set(busyKey, (busyCounts.get(busyKey) ?? 0) + 1);
      const lock = ui.disable(...lockEls);
      try {
        const res = await fn();
        if (signal.aborted) return false;
        if (seq === opSeq) onOk?.(res);
        return true;
      } catch (err) {
        if (!signal.aborted) {
          ui.toast(t.saveFailed(errText(err)), 'bad');
          if (seq === opSeq && lastStatus) applyStatus(lastStatus, true);
        }
        return false;
      } finally {
        lock.dispose();
        inFlight = Math.max(0, inFlight - 1);
        if (busyKey) {
          const next = (busyCounts.get(busyKey) ?? 1) - 1;
          if (next <= 0) busyCounts.delete(busyKey);
          else busyCounts.set(busyKey, next);
        }
        if (lastStatus && !signal.aborted) syncActionDisabledStates(lastStatus);
      }
    };

    const applyFreshStatus = (next: EnvironmentStatusView, force = false) => {
      syncErrNote.hidden = true;
      syncErrNote.textContent = '';
      applyStatus(next, force);
    };

    const callSavePolicy = (
      patch: Partial<DesktopContextConfig>,
      lockEls: Array<{ disabled: boolean }> = [],
      busyKey?: string,
    ) =>
      callRpc<EnvironmentStatusView>(
        () => ctx.invoke<EnvironmentStatusView>('savePolicy', [patch]),
        lockEls,
        (next) => applyFreshStatus(next, true),
        busyKey,
      );

    const callSaveVision = (patch: Partial<ScreenVisionConfig>, lockEls: Array<{ disabled: boolean }> = []) =>
      callRpc<EnvironmentStatusView>(
        () => ctx.invoke<EnvironmentStatusView>('saveVision', [patch]),
        lockEls,
        (next) => applyFreshStatus(next, true),
      );

    const makeNumInput = (min: number, max: number, unit: string, onCommit: (val: number, el: HTMLInputElement) => void) => {
      const inp = ui.input({ type: 'number' });
      inp.min = String(min);
      inp.max = String(max);
      inp.step = '1';
      inp.addEventListener('change', () => {
        const n = Math.round(Number(inp.value));
        if (inp.value === '' || !Number.isFinite(n) || n < min || n > max) {
          inp.value = inp.dataset.saved ?? String(min);
          return;
        }
        inp.value = String(n);
        if (inp.value !== inp.dataset.saved) onCommit(n, inp);
      }, { signal });
      const box = ui.h('div', 'companion-rangebox');
      box.append(inp, ui.h('span', 'companion-rangeval', unit));
      return { inp, box };
    };

    /* ---------- Compact Global Guardrails Banner ---------- */
    const guardrailsBar = ui.rowbar();
    guardrailsBar.classList.add('companion-guardrails-bar');
    const guardPrivacyPill = ui.pill(t.guardrailsPrivacyOff, 'off');
    const guardQuietPill = ui.pill(t.guardrailsQuietOff, 'off');
    const goHabitsBtn = ui.button(t.goToHabits, {
      size: 'sm',
      onClick: () => openHash(doc, '#/pet'),
    });
    goHabitsBtn.classList.add('companion-btn-outline');
    guardrailsBar.append(
      ui.h('span', 'companion-label', t.guardrailsTitle),
      guardPrivacyPill,
      guardQuietPill,
      ui.h('span', 'grow'),
      goHabitsBtn,
    );
    /* ---------- 4-Tab Primary Switcher ---------- */
    const tabBar = ui.segmented([
      { value: 'sensing', label: t.tabSensing },
      { value: 'vision', label: t.tabVision },
      { value: 'live', label: t.tabLive },
      { value: 'rules', label: t.tabRules },
    ], {
      value: activeTab,
      onSelect: (val) => {
        activeTab = val as EnvTab;
        syncTabs();
      },
    });
    tabBar.el.classList.add('companion-page-tabs');
    wrap.append(tabBar.el, guardrailsBar, syncErrNote);

    const tabSensingWrap = ui.h('div', 'companion-section-group');
    const tabVisionWrap = ui.h('div', 'companion-section-group');
    const tabLiveWrap = ui.h('div', 'companion-section-group');
    const tabRulesWrap = ui.h('div', 'companion-section-group');
    wrap.append(tabSensingWrap, tabVisionWrap, tabLiveWrap, tabRulesWrap);

    const syncTabs = () => {
      tabSensingWrap.hidden = activeTab !== 'sensing';
      tabVisionWrap.hidden = activeTab !== 'vision';
      tabLiveWrap.hidden = activeTab !== 'live';
      tabRulesWrap.hidden = activeTab !== 'rules';
    };
    syncTabs();

    /* ==================== TAB 1: Desktop Sensing ==================== */
    const sensingSheet = ui.sheet({ title: t.sensingTitle });
    const statusPill = ui.pill(t.statusLoading, 'off');
    sensingSheet.el.querySelector(':scope > h3')?.append(statusPill);

    const enabledSw = ui.checkbox(t.enabledCheck, { onChange: (on) => void callSavePolicy({ enabled: on }, [enabledSw.input]) });
    const trackWinSw = ui.checkbox(t.trackWindowsCheck, { onChange: (on) => void callSavePolicy({ trackWindows: on }, [trackWinSw.input]) });
    const trackBrowserSw = ui.checkbox(t.trackBrowserCheck, { onChange: (on) => void callSavePolicy({ trackBrowserTitles: on }, [trackBrowserSw.input]) });
    const fgInjSw = ui.checkbox(t.fgInjectionCheck, { onChange: (on) => void callSavePolicy({ foregroundInjection: on }, [fgInjSw.input]) });
    const touchVisSw = ui.checkbox(t.touchVisualCheck, { onChange: (on) => void callSavePolicy({ touchAttachVisual: on }, [touchVisSw.input]) });
    const habitSumSw = ui.checkbox(t.habitSummaryCheck, { onChange: (on) => void callSavePolicy({ habitSummaryEnabled: on }, [habitSumSw.input]) });
    const afkDeferSw = ui.checkbox(t.afkDeferCheck, { onChange: (on) => void callSavePolicy({ afkDeferEnabled: on }, [afkDeferSw.input]) });

    const minDwell = makeNumInput(2, 30, t.secondsUnit, (v, el) => void callSavePolicy({ minDwellSec: v }, [el]));
    const tlWindow = makeNumInput(5, 120, t.minutesUnit, (v, el) => void callSavePolicy({ timelineWindowMinutes: v }, [el]));
    const maxEntries = makeNumInput(3, 30, t.entriesUnit, (v, el) => void callSavePolicy({ maxTimelineEntries: v }, [el]));
    const afkMin = makeNumInput(1, 60, t.minutesUnit, (v, el) => void callSavePolicy({ afkMinutes: v }, [el]));

    const enabledRow = row(t.enabledLabel, enabledSw.el);
    const trackWinRow = row(t.trackWindowsLabel, trackWinSw.el);
    const trackBrowserRow = row(t.trackBrowserLabel, trackBrowserSw.el);
    const fgInjRow = row(t.fgInjectionLabel, fgInjSw.el, t.fgInjectionHint);
    const touchVisRow = row(t.touchVisualLabel, touchVisSw.el, t.touchVisualHint);
    const habitSumRow = row(t.habitSummaryLabel, habitSumSw.el, t.habitSummaryHint);
    const afkDeferRow = row(t.afkDeferLabel, afkDeferSw.el);
    const afkMinRow = row(t.afkMinutesLabel, afkMin.box);
    trackWinRow.hidden = true;
    trackBrowserRow.hidden = true;
    fgInjRow.hidden = true;
    touchVisRow.hidden = true;
    habitSumRow.hidden = true;
    afkDeferRow.hidden = true;
    afkMinRow.hidden = true;

    sensingSheet.body.append(
      enabledRow,
      trackWinRow,
      trackBrowserRow,
      fgInjRow,
      touchVisRow,
      habitSumRow,
      afkDeferRow,
      afkMinRow,
    );
    tabSensingWrap.append(sensingSheet.el);

    const sensingAdvSheet = ui.foldSheet('env-sensing-advanced', { title: t.sensingAdvTitle });
    sensingAdvSheet.el.hidden = true;
    sensingAdvSheet.body.append(
      row(t.minDwellLabel, minDwell.box),
      row(t.timelineWindowLabel, tlWindow.box),
      row(t.maxEntriesLabel, maxEntries.box),
    );
    tabSensingWrap.append(sensingAdvSheet.el);

    /* ==================== TAB 2: Screen Vision ==================== */
    const visionSheet = ui.sheet({ title: t.visionTitle });
    const visionSensingOffNote = ui.h('p', 'home-note bad', t.visionSensingOffNote);
    visionSensingOffNote.hidden = true;
    const screenVisionSw = ui.checkbox(t.screenVisionCheck, { onChange: (on) => void callSaveVision({ screenVisionEnabled: on }, [screenVisionSw.input]) });
    const rollingVideoSw = ui.checkbox(t.rollingVideoCheck, { onChange: (on) => void callSaveVision({ rollingVideoEnabled: on }, [rollingVideoSw.input]) });
    const snapArchiveSw = ui.checkbox(t.snapshotArchiveCheck, { onChange: (on) => void callSaveVision({ snapshotArchiveEnabled: on }, [snapArchiveSw.input]) });
    const vidDur = makeNumInput(10, 30, t.secondsUnit, (v, el) => void callSaveVision({ videoDurationSec: v }, [el]));
    const vidRet = makeNumInput(30, 180, t.secondsUnit, (v, el) => void callSaveVision({ videoRetentionSec: v }, [el]));
    const vidFps = makeNumInput(1, 15, t.fpsUnit, (v, el) => void callSaveVision({ videoFps: v }, [el]));
    const jpgQual = makeNumInput(40, 95, '%', (v, el) => void callSaveVision({ jpegQuality: v }, [el]));
    const snapInterval = makeNumInput(10, 600, t.secondsUnit, (v, el) => void callSaveVision({ snapshotIntervalSec: v }, [el]));
    const snapMax = makeNumInput(10, 500, t.imagesUnit, (v, el) => void callSaveVision({ snapshotMaxCount: v }, [el]));
    const snapStatsText = ui.h('span', 'home-note', t.snapshotArchiveEmpty);
    const clearSnapsBtn = ui.button(t.clearSnapshotsBtn, {
      size: 'sm',
      onClick: () => {
        void ui.confirm({ title: t.clearSnapshotsBtn, body: t.clearSnapshotsConfirm }).then((ok) => {
          if (!ok) return;
          void callRpc<EnvironmentStatusView>(
            () => ctx.invoke<EnvironmentStatusView>('clearSnapshots', []),
            [clearSnapsBtn],
            (next) => applyFreshStatus(next, true),
            'clearSnaps',
          );
        });
      },
    });
    clearSnapsBtn.disabled = true;
    const snapStatsBar = ui.rowbar();
    snapStatsBar.style.marginBottom = '0';
    snapStatsBar.append(snapStatsText, clearSnapsBtn);
    const recorderStateText = ui.h('span', 'home-note', t.recorderIdle);
    const videoCapNote = ui.h('p', 'home-note', t.videoCapabilityKeyframes);
    const testResultLine = ui.msgline('');
    testResultLine.hidden = true;

    const testShotBtn = ui.button(t.testShotBtn, {
      size: 'sm',
      onClick: () => {
        void callRpc(
          () => ctx.invoke<{ ok: boolean; width?: number; height?: number; bytes: number; error?: string }>('testShot', []),
          [testShotBtn],
          (r) => {
            lastTestKind = 'shot';
            testResultLine.hidden = false;
            testResultLine.textContent = r.ok
              ? t.testShotOk(r.width ?? 0, r.height ?? 0, Math.round(r.bytes / 1024))
              : t.testFail(r.error ?? 'unknown');
          },
          'testShot',
        );
      },
    });
    const testClipBtn = ui.button(t.testClipBtn, {
      size: 'sm',
      onClick: () => {
        void callRpc(
          () => ctx.invoke<{ ok: boolean; mode?: string; durationSec?: number; videoBytes: number; frameCount: number; error?: string }>('testClip', []),
          [testClipBtn],
          (r) => {
            lastTestKind = 'clip';
            testResultLine.hidden = false;
            if (!r.ok) testResultLine.textContent = t.testFail(r.error ?? 'unknown');
            else if (r.mode === 'video') testResultLine.textContent = t.testClipVideoOk(r.durationSec ?? 0, Math.round(r.videoBytes / 1024));
            else testResultLine.textContent = t.testClipFramesOk(r.frameCount, r.durationSec ?? 0);
          },
          'testClip',
        );
      },
    });
    const testBar = ui.rowbar();
    testBar.style.marginBottom = '0';
    testBar.append(testShotBtn, testClipBtn);
    testShotBtn.disabled = true;
    testClipBtn.disabled = true;
    const visionTestBox = ui.h('div');
    visionTestBox.append(testBar, testResultLine);

    const recorderStateRow = row(t.recorderStateLabel, recorderStateText);
    const snapStatsRow = row(t.snapshotArchiveCountLabel, snapStatsBar);
    const visionTestRow = row(t.visionTestLabel, visionTestBox);
    recorderStateRow.hidden = true;
    snapStatsRow.hidden = true;

    const isZh = language === 'zh' || language === 'zh-Hant';
    const smartVisualAttachSw = ui.checkbox(t.smartVisualAttachCheck, {
      onChange: (on) => void callSavePolicy({ smartVisualAttachEnabled: on }, [smartVisualAttachSw.input]),
    });
    const smartVisualAttachRow = row(t.smartVisualAttachLabel, smartVisualAttachSw.el, t.smartVisualAttachHint);
    const visualAttachSlotRow = createModelSlotRow(ctx, {
      slot: 'environment.visualAttach',
      capability: 'decision',
      label: isZh ? '对话附图决策模型' : 'Visual attach model',
      onBound: (next) => { lastSlotsView = next; slotSyncSeq += 1; },
    });
    let lastSlotsView: PluginModelSlotsView | null = null;
    let slotSyncSeq = 0;
    const syncVisualAttachVisibility = () => {
      const st = lastStatus;
      const visionOn = Boolean(st && (st.vision.config.screenVisionEnabled || st.vision.config.rollingVideoEnabled));
      smartVisualAttachRow.hidden = !visionOn;
      visualAttachSlotRow.refresh(lastSlotsView);
      if (!st || !visionOn || !st.policy.smartVisualAttachEnabled) {
        visualAttachSlotRow.el.hidden = true;
      }
    };
    const syncModelSlots = () => {
      const mySeq = ++slotSyncSeq;
      void ctx.invoke<PluginModelSlotsView | null>('modelSlots').then((view) => {
        if (signal.aborted || mySeq !== slotSyncSeq) return;
        lastSlotsView = view;
        syncVisualAttachVisibility();
      }).catch(() => {
        if (signal.aborted || mySeq !== slotSyncSeq) return;
        lastSlotsView = null;
        syncVisualAttachVisibility();
      });
    };

    visionSheet.body.append(
      visionSensingOffNote,
      row(t.screenVisionLabel, screenVisionSw.el),
      row(t.rollingVideoLabel, rollingVideoSw.el, videoCapNote),
      recorderStateRow,
      row(t.snapshotArchiveLabel, snapArchiveSw.el),
      snapStatsRow,
      smartVisualAttachRow,
      visualAttachSlotRow.el,
      visionTestRow,
    );
    tabVisionWrap.append(visionSheet.el);

    const visionAdvSheet = ui.foldSheet('env-vision-advanced', { title: t.visionAdvTitle });
    visionAdvSheet.el.hidden = true;
    const jpgQualRow = row(t.jpegQualityLabel, jpgQual.box);
    const vidDurRow = row(t.videoDurationLabel, vidDur.box);
    const vidRetRow = row(t.videoRetentionLabel, vidRet.box);
    const vidFpsRow = row(t.videoFpsLabel, vidFps.box);
    const snapIntervalRow = row(t.snapshotIntervalLabel, snapInterval.box);
    const snapMaxRow = row(t.snapshotMaxCountLabel, snapMax.box);
    vidDurRow.hidden = true;
    vidRetRow.hidden = true;
    vidFpsRow.hidden = true;
    snapIntervalRow.hidden = true;
    snapMaxRow.hidden = true;
    visionAdvSheet.body.append(
      jpgQualRow,
      vidDurRow,
      vidRetRow,
      vidFpsRow,
      snapIntervalRow,
      snapMaxRow,
    );
    tabVisionWrap.append(visionAdvSheet.el);

    /* ==================== TAB 3: Live & Watches ==================== */
    const liveSheet = ui.sheet({ title: t.liveTitle, desc: t.liveDesc });
    liveSheet.el.classList.add('companion-overview-sheet');
    const statSceneVal = ui.h('span', null, '—');
    const statAppVal = ui.h('span', null, '—');
    const statWatchesVal = ui.h('span', null, '0');
    const statTodayVal = ui.h('span', null, '0m');
    liveSheet.body.append(ui.statgrid([
      { k: t.statScene, v: statSceneVal, accent: true },
      { k: t.statApp, v: statAppVal },
      { k: t.statWatches, v: statWatchesVal },
      { k: t.statToday, v: statTodayVal },
    ]));
    tabLiveWrap.append(liveSheet.el);

    const watchesSheet = ui.sheet({ title: t.watchesTitle, desc: t.watchesDesc });
    const watchesEnabledSw = ui.checkbox(t.watchesEnabledCheck, { onChange: (on) => void callSavePolicy({ watchesEnabled: on }, [watchesEnabledSw.input]) });
    const selfWatchesSw = ui.checkbox(t.selfWatchesCheck, { onChange: (on) => void callSavePolicy({ allowSelfInitiatedWatches: on }, [selfWatchesSw.input]) });
    const watchShotSw = ui.checkbox(t.watchShotCheck, { onChange: (on) => void callSavePolicy({ watchAttachScreenshot: on }, [watchShotSw.input]) });
    const maxWatches = makeNumInput(1, 16, t.entriesUnit, (v, el) => void callSavePolicy({ maxActiveWatches: v }, [el]));
    const maxPermWatches = makeNumInput(0, 20, t.entriesUnit, (v, el) => void callSavePolicy({ maxPermanentWatches: v }, [el]));
    const defaultTtl = makeNumInput(1, 24, t.hoursUnit, (v, el) => void callSavePolicy({ defaultWatchTtlHours: v }, [el]));
    const watchCd = makeNumInput(15, 1800, t.secondsUnit, (v, el) => void callSavePolicy({ watchCooldownSec: v }, [el]));

    const watchesEnabledRow = row(t.watchesEnabledLabel, watchesEnabledSw.el);
    const selfWatchesRow = row(t.selfWatchesLabel, selfWatchesSw.el, t.selfWatchesHint);
    const watchShotRow = row(t.watchShotLabel, watchShotSw.el);
    selfWatchesRow.hidden = true;
    watchShotRow.hidden = true;

    const clearWatchesBtn = ui.button(t.clearWatchesBtn, {
      size: 'sm',
      onClick: () => {
        void ui.confirm({ title: t.clearWatchesBtn, body: t.clearWatchesConfirm }).then((ok) => {
          if (!ok) return;
          void callRpc<EnvironmentStatusView>(
            () => ctx.invoke<EnvironmentStatusView>('clearWatches', []),
            [clearWatchesBtn],
            (next) => applyFreshStatus(next, true),
            'clearWatches',
          );
        });
      },
    });
    clearWatchesBtn.disabled = true;
    const watchesActiveCount = ui.h('span', 'home-note', `0 ${t.entriesUnit}`);
    const watchesListHead = ui.h('div', 'companion-list-head');
    const watchesListTitleWrap = ui.h('div', 'companion-sheet-title');
    watchesListTitleWrap.append(ui.h('span', 'companion-label', t.watchesActiveHeading), watchesActiveCount);
    watchesListHead.append(watchesListTitleWrap, clearWatchesBtn);
    const watchesList = ui.h('div', 'companion-card-list');
    watchesSheet.body.append(
      watchesEnabledRow,
      selfWatchesRow,
      watchShotRow,
      watchesListHead,
      watchesList,
    );
    tabLiveWrap.append(watchesSheet.el);

    const watchesAdvSheet = ui.foldSheet('env-watches-advanced', { title: t.watchesAdvTitle });
    watchesAdvSheet.el.hidden = true;
    watchesAdvSheet.body.append(
      row(t.maxWatchesLabel, maxWatches.box),
      row(t.maxPermanentWatchesLabel, maxPermWatches.box),
      row(t.defaultTtlLabel, defaultTtl.box),
      row(t.watchCooldownLabel, watchCd.box),
    );
    tabLiveWrap.append(watchesAdvSheet.el);

    const tlSheet = ui.foldSheet('env-recent-timeline', { title: t.timelineTitle, defaultOpen: true });
    const tlList = ui.h('div', 'companion-card-list');
    tlSheet.body.append(tlList);
    tabLiveWrap.append(tlSheet.el);

    /* ==================== TAB 4: Rules & Blocklist ==================== */
    const sensitiveSheet = ui.sheet({ title: t.sensitiveTitle, desc: t.sensitiveDesc });
    const sensInp = ui.input({ placeholder: t.sensitivePlaceholder });
    const sensAddBtn = ui.button(t.addBtn, {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        const kw = sensInp.value.trim();
        if (!kw || !lastStatus) return;
        const next = [...new Set([...lastStatus.policy.sensitivePatterns, kw])];
        const lockEls = [sensInp, sensAddBtn, ...sensList.querySelectorAll<HTMLButtonElement>('.companion-tag-x')];
        void callSavePolicy({ sensitivePatterns: next }, lockEls, 'sens').then((ok) => {
          if (ok) sensInp.value = '';
        });
      },
    });
    sensAddBtn.disabled = true;
    const sensAddBar = ui.rowbar();
    sensAddBar.append(sensInp, sensAddBtn);
    const sensList = ui.h('div', 'companion-chip-list');
    sensList.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      const btn = target?.closest<HTMLButtonElement>('.companion-tag-x');
      if (!btn || btn.disabled || !lastStatus) return;
      const kw = btn.dataset.pattern;
      if (kw === undefined) return;
      const lockEls = [...sensList.querySelectorAll<HTMLButtonElement>('.companion-tag-x'), sensInp, sensAddBtn];
      void callSavePolicy(
        { sensitivePatterns: lastStatus.policy.sensitivePatterns.filter((x) => x !== kw) },
        lockEls,
        'sens',
      );
    }, { signal });
    sensitiveSheet.body.append(sensAddBar, sensList);
    tabRulesWrap.append(sensitiveSheet.el);

    const rulesSheet = ui.sheet({ title: t.rulesTitle, desc: t.rulesDesc });
    const rulePatInp = ui.input({ placeholder: t.rulePatternPlaceholder });
    const ruleModeSel = ui.select({
      options: [
        { value: 'entertainment_game', label: t.modeGame },
        { value: 'deep_work', label: t.modeWork },
        { value: 'casual', label: t.modeCasual },
        { value: 'ignore', label: t.modeIgnore },
      ],
    });
    const ruleAddBtn = ui.button(t.addBtn, {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        const pattern = rulePatInp.value.trim();
        if (!pattern || !lastStatus) return;
        const mode = ruleModeSel.value as SceneRuleMode;
        const newRule: SceneAppRule = { id: `r_${Date.now().toString(36)}`, pattern, mode };
        void callSavePolicy({ sceneRules: [...lastStatus.policy.sceneRules, newRule] }, [rulePatInp, ruleModeSel, ruleAddBtn]).then((ok) => {
          if (ok) rulePatInp.value = '';
        });
      },
    });
    ruleAddBtn.disabled = true;
    const ruleAddBar = ui.rowbar();
    ruleAddBar.append(rulePatInp, ruleModeSel, ruleAddBtn);
    const ruleList = ui.h('div', 'companion-card-list');
    rulesSheet.body.append(ruleAddBar, ruleList);
    tabRulesWrap.append(rulesSheet.el);

    /* ---------- Render helpers ---------- */
    const sceneLabel = (scene: string) => (
      scene === 'entertainment_game' ? t.sceneGame
        : scene === 'deep_work' ? t.sceneWork
          : scene === 'away' ? t.sceneAway
            : t.sceneCasual
    );
    const modeLabel = (mode: SceneRuleMode) => (
      mode === 'entertainment_game' ? t.modeGame
        : mode === 'deep_work' ? t.modeWork
          : mode === 'ignore' ? t.modeIgnore
            : t.modeCasual
    );

    const syncNum = (inp: HTMLInputElement, val: number) => {
      inp.dataset.saved = String(val);
      if (doc.activeElement !== inp) inp.value = String(val);
    };

    const renderWatchItem = (w: DesktopWatch) => {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      const tags = [
        w.origin === 'user_requested' ? t.watchOriginUser : t.watchOriginSelf,
        w.once ? t.watchOnce : t.watchRepeat,
        ...((w.delaySeconds ?? 0) > 0 ? [t.watchDelayBadge(w.delaySeconds!)] : []),
        ...(w.attachScreenshot ? [t.watchShotBadge] : []),
      ];
      head.append(ui.h('strong', null, `${w.kind} · ${tags.join(' / ')}`));
      const ttlText = w.permanent || w.expiresAt === null
        ? t.watchPermanent
        : t.watchExpiresIn(Math.max(0, Math.round((w.expiresAt - Date.now()) / 60_000)));
      head.append(ui.h('span', 'home-note', `${ttlText} · ${t.watchFired(w.triggeredCount)}`));
      const cancelBtn = ui.button(t.cancelWatchBtn, {
        size: 'sm',
        onClick: () => void callRpc<EnvironmentStatusView>(
          () => ctx.invoke<EnvironmentStatusView>('cancelWatch', [w.id]),
          [cancelBtn],
          (next) => applyFreshStatus(next, true),
        ),
      });
      head.append(cancelBtn);
      item.append(head, ui.h('div', 'home-note', w.reason));
      return item;
    };

    const applyStatus = (st: EnvironmentStatusView, force = false) => {
      const lastSess = st.recentSessions.at(-1);
      const digest = JSON.stringify([
        st.worldRunning,
        st.guardrails,
        st.policy,
        st.vision,
        st.snapshotArchive,
        st.scene,
        st.watches,
        st.recentSessions.length,
        lastSess?.id,
        lastSess?.durationSec,
        lastSess?.title,
        lastSess?.browserPageTitle,
        st.todayStats?.totalTrackedSec,
      ]);
      lastStatus = st;
      if (!force && digest === lastDigest) return;
      lastDigest = digest;
      if (!hydrated) {
        hydrated = true;
        setHydratedControlsEnabled(true);
      }

      deactivatedCard.el.hidden = st.worldRunning;
      const privacy = st.guardrails.privacyMode;
      guardPrivacyPill.textContent = privacy ? t.guardrailsPrivacyOn : t.guardrailsPrivacyOff;
      guardPrivacyPill.className = `pill ${privacy ? 'bad' : 'off'}`;
      const quietDisabled = !st.guardrails.quietHoursEnabled || st.guardrails.quietStartHour === st.guardrails.quietEndHour;
      guardQuietPill.textContent = quietDisabled
        ? t.guardrailsQuietOff
        : t.guardrailsQuietHours(st.guardrails.quietStartHour, st.guardrails.quietEndHour);
      guardQuietPill.className = `pill ${quietDisabled ? 'off' : 'ok'}`;

      if (!st.worldRunning) {
        statusPill.textContent = t.statusOff;
        statusPill.className = 'pill off';
      } else if (privacy) {
        statusPill.textContent = t.statusPrivacy;
        statusPill.className = 'pill bad';
      } else if (st.policy.enabled) {
        statusPill.textContent = t.statusOn;
        statusPill.className = 'pill ok';
      } else {
        statusPill.textContent = t.statusOff;
        statusPill.className = 'pill off';
      }

      const p = st.policy;
      enabledSw.setChecked(p.enabled);
      trackWinSw.setChecked(p.trackWindows);
      trackBrowserSw.setChecked(p.trackBrowserTitles);
      fgInjSw.setChecked(p.foregroundInjection);
      touchVisSw.setChecked(p.touchAttachVisual);
      habitSumSw.setChecked(p.habitSummaryEnabled);
      afkDeferSw.setChecked(p.afkDeferEnabled);
      syncNum(minDwell.inp, p.minDwellSec);
      syncNum(tlWindow.inp, p.timelineWindowMinutes);
      syncNum(maxEntries.inp, p.maxTimelineEntries);
      syncNum(afkMin.inp, p.afkMinutes);

      trackWinRow.hidden = !p.enabled;
      trackBrowserRow.hidden = !p.enabled || !p.trackWindows;
      fgInjRow.hidden = !p.enabled;
      touchVisRow.hidden = !p.enabled;
      habitSumRow.hidden = !p.enabled;
      afkDeferRow.hidden = !p.enabled;
      afkMinRow.hidden = !p.enabled || !p.afkDeferEnabled;
      sensingAdvSheet.el.hidden = !p.enabled || !p.trackWindows;

      const v = st.vision;
      visionSensingOffNote.hidden = p.enabled;
      screenVisionSw.setChecked(v.config.screenVisionEnabled);
      rollingVideoSw.setChecked(v.config.rollingVideoEnabled);
      snapArchiveSw.setChecked(v.config.snapshotArchiveEnabled);
      smartVisualAttachSw.setChecked(p.smartVisualAttachEnabled);
      syncVisualAttachVisibility();
      syncNum(vidDur.inp, v.config.videoDurationSec);
      syncNum(vidRet.inp, v.config.videoRetentionSec);
      syncNum(vidFps.inp, v.config.videoFps);
      syncNum(jpgQual.inp, v.config.jpegQuality);
      syncNum(snapInterval.inp, v.config.snapshotIntervalSec);
      syncNum(snapMax.inp, v.config.snapshotMaxCount);
      const arch = st.snapshotArchive;
      const archCount = arch?.count ?? 0;
      snapStatsText.textContent = archCount > 0
        ? t.snapshotArchiveStats(archCount, ((arch?.totalBytes ?? 0) / (1024 * 1024)).toFixed(1))
        : t.snapshotArchiveEmpty;
      recorderStateRow.hidden = !v.config.rollingVideoEnabled && !v.recorderError && !v.recorderRunning && !v.pausedReason;
      snapStatsRow.hidden = !v.config.snapshotArchiveEnabled && archCount === 0;
      testClipBtn.hidden = !v.config.rollingVideoEnabled;
      if (
        !st.worldRunning
        || !p.enabled
        || privacy
        || (lastTestKind === 'clip' && !v.config.rollingVideoEnabled)
        || (lastTestKind === 'shot' && !v.config.screenVisionEnabled)
      ) {
        lastTestKind = null;
        testResultLine.hidden = true;
        testResultLine.textContent = '';
      }
      vidDurRow.hidden = !v.config.rollingVideoEnabled;
      vidRetRow.hidden = !v.config.rollingVideoEnabled;
      vidFpsRow.hidden = !v.config.rollingVideoEnabled;
      snapIntervalRow.hidden = !v.config.snapshotArchiveEnabled;
      snapMaxRow.hidden = !v.config.snapshotArchiveEnabled;
      visionAdvSheet.el.hidden = !v.config.screenVisionEnabled && !v.config.rollingVideoEnabled && !v.config.snapshotArchiveEnabled;
      ruleAddBtn.disabled = false;
      videoCapNote.textContent = v.modelAcceptsVideo ? t.videoCapabilityNative : t.videoCapabilityKeyframes;
      if (v.recorderError) recorderStateText.textContent = t.recorderError(v.recorderError);
      else if (v.pausedReason) recorderStateText.textContent = t.recorderPaused(v.pausedReason);
      else if (v.recorderRunning) recorderStateText.textContent = t.recorderRunning;
      else recorderStateText.textContent = t.recorderIdle;

      sensList.replaceChildren(...(p.sensitivePatterns.length
        ? p.sensitivePatterns.map((kw) => {
          const tag = ui.h('span', 'companion-tag');
          const rm = ui.h('button', 'companion-tag-x', '×');
          rm.type = 'button';
          rm.dataset.pattern = kw;
          rm.setAttribute('aria-label', t.removeBtn);
          rm.title = t.removeBtn;
          tag.append(ui.h('span', null, kw), rm);
          return tag;
        })
        : [ui.h('div', 'companion-empty-inline', t.sensitiveEmpty)]));

      ruleList.replaceChildren(...(p.sceneRules.length
        ? p.sceneRules.map((rule) => {
          const item = ui.h('div', 'companion-item-row companion-item-head');
          const left = ui.h('div', 'companion-item-inline');
          left.append(ui.h('span', 'companion-item-title', rule.pattern), ui.chip(modeLabel(rule.mode)));
          const rm = ui.button(t.removeBtn, {
            size: 'sm',
            onClick: () => void callSavePolicy({ sceneRules: p.sceneRules.filter((r) => r.id !== rule.id) }, [rm]),
          });
          item.append(left, rm);
          return item;
        })
        : [ui.h('div', 'companion-empty-inline', t.ruleEmpty)]));

      statSceneVal.textContent = sceneLabel(st.scene.scene);
      statAppVal.textContent = st.scene.processName || st.scene.title || '—';
      statWatchesVal.textContent = String(st.watches.length);
      const todayMin = Math.round((st.todayStats?.totalTrackedSec ?? 0) / 60);
      statTodayVal.textContent = `${todayMin} ${t.minutesUnit}`;

      watchesEnabledSw.setChecked(p.watchesEnabled);
      selfWatchesSw.setChecked(p.allowSelfInitiatedWatches);
      watchShotSw.setChecked(p.watchAttachScreenshot);
      syncNum(maxWatches.inp, p.maxActiveWatches);
      syncNum(maxPermWatches.inp, p.maxPermanentWatches);
      syncNum(defaultTtl.inp, p.defaultWatchTtlHours);
      syncNum(watchCd.inp, p.watchCooldownSec);
      selfWatchesRow.hidden = !p.watchesEnabled;
      watchShotRow.hidden = !p.watchesEnabled;
      watchesAdvSheet.el.hidden = !p.watchesEnabled;
      watchesActiveCount.textContent = `${st.watches.length} ${t.entriesUnit}`;
      watchesList.replaceChildren(...(st.watches.length
        ? st.watches.map(renderWatchItem)
        : [ui.h('div', 'companion-empty-inline', t.watchesEmpty)]));
      syncActionDisabledStates(st);

      const sessions = st.recentSessions.slice(-12).reverse();
      tlSheet.note.textContent = `${sessions.length} ${t.entriesUnit}`;
      tlList.replaceChildren(...(sessions.length
        ? sessions.map((s) => {
          const line = ui.h('div', 'companion-item-row');
          const detail = s.browserPageTitle || s.title || '';
          const dur = s.durationSec >= 60 ? `${Math.round(s.durationSec / 60)} ${t.minutesUnit}` : `${s.durationSec} ${t.secondsUnit}`;
          line.textContent = `${formatClock(s.startedAt)} · ${s.appLabel}${detail ? ` · ${detail}` : ''}（${sceneLabel(s.scene)}，${dur}）`;
          return line;
        })
        : [ui.h('div', 'companion-empty-inline', t.timelineEmpty)]));
    };

    const hydratedControls: Array<{ disabled: boolean }> = [
      enabledSw.input, trackWinSw.input, trackBrowserSw.input, fgInjSw.input, touchVisSw.input, habitSumSw.input, afkDeferSw.input,
      minDwell.inp, tlWindow.inp, maxEntries.inp, afkMin.inp,
      screenVisionSw.input, rollingVideoSw.input, snapArchiveSw.input, smartVisualAttachSw.input, vidDur.inp, vidRet.inp, vidFps.inp, jpgQual.inp, snapInterval.inp, snapMax.inp,
      watchesEnabledSw.input, selfWatchesSw.input, watchShotSw.input, maxWatches.inp, maxPermWatches.inp, defaultTtl.inp, watchCd.inp,
    ];
    const setHydratedControlsEnabled = (enabled: boolean) => {
      for (const el of hydratedControls) el.disabled = !enabled;
    };
    setHydratedControlsEnabled(false);

    const refresh = async (skipWhenHidden = false) => {
      if (skipWhenHidden && doc.hidden) return;
      if (syncInFlight || inFlight > 0 || signal.aborted) return;
      syncInFlight = true;
      const mySeq = ++syncSeq;
      const syncAt = opSeq;
      try {
        const st = await ctx.invoke<EnvironmentStatusView>('status', []);
        if (signal.aborted || mySeq !== syncSeq || syncAt !== opSeq || inFlight > 0) return;
        applyFreshStatus(st);
      } catch (err) {
        if (!signal.aborted && mySeq === syncSeq && syncAt === opSeq) {
          syncErrNote.hidden = false;
          syncErrNote.textContent = t.syncFailed(errText(err));
        }
      } finally {
        syncInFlight = false;
      }
    };

    ctx.root.append(wrap);
    void refresh(false);
    syncModelSlots();
    ctx.interval(() => { void refresh(true); if (!doc.hidden) syncModelSlots(); }, 3_000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    environment: environmentPanel,
  },
};

export default bundle;
