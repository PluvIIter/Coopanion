/**
 * `perception` panel (感知与隐私):
 * Unified authorization surface for privacy boundaries, sensitive-window blocklist,
 * screen vision / rolling replay / snapshot archive, desktop context / watches, and OS sensors.
 */
import type { WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import { emptyInline, errText, makeNumberUnit, makeRowBuilder, outlineButton, runLocked } from '../ui-helpers.ts';
import { perceptionText } from './strings.ts';

interface DesktopStatusView {
  privacyMode: boolean;
  policy: {
    enabled: boolean;
    trackWindows: boolean;
    trackBrowserTitles: boolean;
    afkDeferEnabled: boolean;
    afkMinutes: number;
    watchesEnabled: boolean;
    allowSelfInitiatedWatches: boolean;
    watchAttachScreenshot: boolean;
    sensitivePatterns: string[];
  };
  watches: Array<{ id: string; kind: string; reason: string; triggeredCount: number }>;
}

interface VisionStatusView {
  vision: {
    config: {
      screenVisionEnabled: boolean;
      rollingVideoEnabled: boolean;
      snapshotArchiveEnabled: boolean;
      snapshotIntervalSec: number;
      snapshotMaxCount: number;
      videoDurationSec: number;
      videoRetentionSec: number;
      videoFps: number;
      jpegQuality: number;
      captureSystemAudio?: boolean;
    };
    pausedReason: string | null;
    recorderError: string | null;
  };
  snapshots?: { count: number; totalBytes: number };
}

interface OsStatusView {
  platformSupported?: boolean;
  helperRunning?: boolean;
  privacyMode: boolean;
  config: {
    enabled: boolean;
    mediaEnabled: boolean;
    hardwareEnabled: boolean;
    notificationsEnabled: boolean;
    clipboardEnabled: boolean;
    notificationBlocklist: string[];
  };
  media: { title?: string; artist?: string } | null;
  audio: { volumePct?: number; muted?: boolean } | null;
  battery: { percent?: number } | null;
  clipboardPreview: string | null;
  notificationCount: number;
}

export const perceptionPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = perceptionText(language);
    const row = makeRowBuilder(ui);
    const wrap = ui.h('div', 'companion-section-group companion-suite-scope companion-wide-inputs');

    const privMsg = ui.msgline('');
    const visMsg = ui.msgline('');
    const dcMsg = ui.msgline('');
    const osMsg = ui.msgline('');
    const setMsg = (el: HTMLElement, msg: string, bad: boolean) => {
      el.classList.toggle('bad', bad);
      el.textContent = msg;
    };
    const showPrivErr = (msg: string) => setMsg(privMsg, msg, true);
    const showPrivOk = (msg: string) => setMsg(privMsg, msg, false);
    const showVisErr = (msg: string) => setMsg(visMsg, msg, true);
    const showVisOk = (msg: string) => setMsg(visMsg, msg, false);
    const showDcErr = (msg: string) => setMsg(dcMsg, msg, true);
    const showDcOk = (msg: string) => setMsg(dcMsg, msg, false);
    const showOsErr = (msg: string) => setMsg(osMsg, msg, true);
    const showOsOk = (msg: string) => setMsg(osMsg, msg, false);

    /* ---------- 1. Privacy & Sensitive Blocklist ---------- */
    const privSheet = ui.sheet({ title: t.privacyTitle, desc: t.privacyDesc });
    const privBar = ui.rowbar();
    privBar.classList.add('companion-guardrails-bar');
    const privPill = ui.pill(t.privacyOff, 'off');
    const habitsBtn = outlineButton(ui, t.habitsBtn, () => {
      if (doc.defaultView) doc.defaultView.location.hash = '#/pet';
    });
    privBar.append(privPill, ui.h('span', 'grow'), habitsBtn);

    let sensDirty = false;
    let sensEditRev = 0;
    let notifDirty = false;
    let notifEditRev = 0;
    let inFlight = 0;
    let seq = 0;
    let desktopMutSeq = 0;
    let visionMutSeq = 0;
    let osMutSeq = 0;
    let lastDesktop: DesktopStatusView | null = null;
    let lastVision: VisionStatusView | null = null;
    let lastOs: OsStatusView | null = null;

    const sensArea = ui.textarea({ rows: 3, placeholder: 'keepass\n1password\nbank', onInput: () => { sensDirty = true; sensEditRev += 1; } });
    const sensSaveBtn = outlineButton(ui, t.sensitiveSaveBtn, () => {
      const startRev = sensEditRev;
      const patterns = sensArea.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      void saveDesktop({ sensitivePatterns: patterns }, [sensSaveBtn], () => { if (sensEditRev === startRev) sensDirty = false; }, privMsg);
    });
    const sensStack = ui.h('div', 'companion-textarea-stack');
    const sensBar = ui.rowbar();
    sensBar.append(sensSaveBtn, privMsg);
    sensStack.append(sensArea, sensBar);
    privSheet.body.append(privBar, row(t.sensitiveLabel, sensStack, t.sensitiveHint));

    /* ---------- 2. Screen Vision ---------- */
    const visSheet = ui.sheet({ title: t.visionTitle, desc: t.visionDesc });
    const screenVisSw = ui.checkbox(t.screenVisCheck, { onChange: (on) => void saveVision({ screenVisionEnabled: on }) });
    const rollingSw = ui.checkbox(t.rollingCheck, { onChange: (on) => void saveVision({ rollingVideoEnabled: on }) });
    const sysAudioSw = ui.checkbox(t.sysAudioCheck, { onChange: (on) => void saveVision({ captureSystemAudio: on }) });
    const archiveSw = ui.checkbox(t.archiveCheck, { onChange: (on) => void saveVision({ snapshotArchiveEnabled: on }) });
    const archiveInt = makeNumberUnit(ui, signal, { min: 10, max: 600, step: '1', unit: t.unitSec, ariaLabel: t.archiveIntLabel, onCommit: (v) => void saveVision({ snapshotIntervalSec: v }), onInvalid: showVisErr });
    const archiveMax = makeNumberUnit(ui, signal, { min: 10, max: 500, step: '1', unit: t.unitCount, ariaLabel: t.archiveMaxLabel, onCommit: (v) => void saveVision({ snapshotMaxCount: v }), onInvalid: showVisErr });
    const archiveStatsLine = ui.h('p', 'home-note', '—');
    const clearSnapBtn = outlineButton(ui, t.archiveClearBtn, () => {
      inFlight += 1;
      seq += 1;
      const myMut = ++visionMutSeq;
      showVisOk(t.saving);
      void runLocked(ui, [clearSnapBtn], () => ctx.invoke<VisionStatusView>('vision:clearSnapshots', []))
        .then((next) => {
          if (signal.aborted) return;
          seq += 1;
          if (myMut === visionMutSeq) { applyVision(next); showVisOk(t.saved); }
        })
        .catch((e) => { if (!signal.aborted && myMut === visionMutSeq) showVisErr(t.saveFailed(errText(e))); })
        .finally(() => { inFlight = Math.max(0, inFlight - 1); });
    });
    const testVisMsg = ui.msgline('');
    const testShotBtn = outlineButton(ui, t.testShotBtn, () => {
      void runLocked(ui, [testShotBtn], () => ctx.invoke<{ ok: boolean; width?: number; height?: number; error?: string }>('vision:testShot', []))
        .then((r) => {
          if (signal.aborted) return;
          testVisMsg.classList.toggle('bad', !r.ok);
          testVisMsg.textContent = r.ok ? t.testShotOk(r.width ?? '?', r.height ?? '?') : (r.error ?? t.testFailed);
        }).catch((e) => { if (!signal.aborted) { testVisMsg.classList.add('bad'); testVisMsg.textContent = errText(e); } });
    });
    const testClipBtn = outlineButton(ui, t.testClipBtn, () => {
      void runLocked(ui, [testClipBtn], () => ctx.invoke<{ ok: boolean; mode?: string; frameCount?: number; durationSec?: number; error?: string }>('vision:testClip', []))
        .then((r) => {
          if (signal.aborted) return;
          testVisMsg.classList.toggle('bad', !r.ok);
          if (!r.ok) {
            testVisMsg.textContent = r.error ?? t.testFailed;
          } else if (r.mode === 'video') {
            testVisMsg.textContent = t.testClipVideoOk(r.durationSec ?? 0);
          } else {
            testVisMsg.textContent = t.testClipOk(r.mode ?? '', r.frameCount ?? 0);
          }
        }).catch((e) => { if (!signal.aborted) { testVisMsg.classList.add('bad'); testVisMsg.textContent = errText(e); } });
    });
    const visActBar = ui.rowbar();
    visActBar.style.marginBottom = '0';
    visActBar.append(testShotBtn, testClipBtn, clearSnapBtn, visMsg, testVisMsg);

    const rollFold = ui.foldSheet('perception-rolling-adv', { title: t.rollingAdvTitle });
    const durNum = makeNumberUnit(ui, signal, { min: 10, max: 30, step: '1', unit: t.unitSec, ariaLabel: t.durationLabel, onCommit: (v) => void saveVision({ videoDurationSec: v }), onInvalid: showVisErr });
    const retNum = makeNumberUnit(ui, signal, { min: 30, max: 180, step: '1', unit: t.unitSec, ariaLabel: t.retentionLabel, onCommit: (v) => void saveVision({ videoRetentionSec: v }), onInvalid: showVisErr });
    const fpsNum = makeNumberUnit(ui, signal, { min: 1, max: 15, step: '1', ariaLabel: t.fpsLabel, onCommit: (v) => void saveVision({ videoFps: v }), onInvalid: showVisErr });
    const qualNum = makeNumberUnit(ui, signal, { min: 40, max: 95, step: '1', ariaLabel: t.qualityLabel, onCommit: (v) => void saveVision({ jpegQuality: v }), onInvalid: showVisErr });
    rollFold.body.append(
      row(t.sysAudioLabel, sysAudioSw.el),
      row(t.durationLabel, durNum.box),
      row(t.retentionLabel, retNum.box),
      row(t.fpsLabel, fpsNum.box),
      row(t.qualityLabel, qualNum.box),
    );
    const visHint = ui.h('p', 'home-note', '');
    visSheet.body.append(
      row(t.screenVisLabel, screenVisSw.el),
      row(t.rollingLabel, rollingSw.el),
      row(t.archiveLabel, archiveSw.el, archiveStatsLine),
      row(t.archiveIntLabel, archiveInt.box),
      row(t.archiveMaxLabel, archiveMax.box),
      visActBar,
      visHint,
      rollFold.el,
    );

    /* ---------- 3. Desktop Context & Watches ---------- */
    const dcSheet = ui.sheet({ title: t.desktopTitle, desc: t.desktopDesc });
    const dcOnSw = ui.checkbox(t.dcEnabledCheck, { onChange: (on) => void saveDesktop({ enabled: on }) });
    const trackWinSw = ui.checkbox(t.trackWinCheck, { onChange: (on) => void saveDesktop({ trackWindows: on }) });
    const trackBrowserSw = ui.checkbox(t.trackBrowserCheck, { onChange: (on) => void saveDesktop({ trackBrowserTitles: on }) });
    const afkSw = ui.checkbox(t.afkCheck, { onChange: (on) => void saveDesktop({ afkDeferEnabled: on }) });
    const afkMinNum = makeNumberUnit(ui, signal, { min: 1, max: 60, step: '1', unit: t.unitMin, ariaLabel: t.afkMinLabel, onCommit: (v) => void saveDesktop({ afkMinutes: v }), onInvalid: showDcErr });

    const watchSw = ui.checkbox(t.watchesEnabledCheck, { onChange: (on) => void saveDesktop({ watchesEnabled: on }) });
    const watchSelfSw = ui.checkbox(t.watchesSelfCheck, { onChange: (on) => void saveDesktop({ allowSelfInitiatedWatches: on }) });
    const watchShotSw = ui.checkbox(t.watchesShotCheck, { onChange: (on) => void saveDesktop({ watchAttachScreenshot: on }) });
    const watchCheckGroup = ui.h('div', 'companion-checks');
    watchCheckGroup.append(watchSw.el, watchSelfSw.el, watchShotSw.el);
    const watchesList = ui.h('div', 'companion-card-list');
    const clearWatchesBtn = outlineButton(ui, t.watchesClearBtn, () => {
      inFlight += 1;
      seq += 1;
      const myMut = ++desktopMutSeq;
      showDcOk(t.saving);
      void runLocked(ui, [clearWatchesBtn], () => ctx.invoke<DesktopStatusView>('desktop:clearWatches', []))
        .then((next) => {
          if (signal.aborted) return;
          seq += 1;
          if (myMut === desktopMutSeq) { applyDesktop(next); showDcOk(t.saved); }
        })
        .catch((e) => { if (!signal.aborted && myMut === desktopMutSeq) showDcErr(t.saveFailed(errText(e))); })
        .finally(() => { inFlight = Math.max(0, inFlight - 1); });
    });
    const watchBar = ui.rowbar();
    watchBar.style.marginBottom = '0';
    watchBar.append(clearWatchesBtn, dcMsg);
    dcSheet.body.append(
      row(t.dcEnabledLabel, dcOnSw.el),
      row(t.trackWinLabel, trackWinSw.el),
      row(t.trackBrowserLabel, trackBrowserSw.el),
      row(t.afkLabel, afkSw.el),
      row(t.afkMinLabel, afkMinNum.box),
      row(t.watchesTitle, watchCheckGroup),
      watchesList,
      watchBar,
    );

    /* ---------- 4. OS Sensors ---------- */
    const osSheet = ui.sheet({ title: t.osTitle, desc: t.osDesc });
    const osPlatformBanner = ui.h('div', 'companion-banner-note', t.osUnsupportedNote);
    osPlatformBanner.hidden = true;
    const osHelperBanner = ui.h('div', 'companion-banner-note bad', t.osHelperDownNote);
    osHelperBanner.hidden = true;
    const osOnSw = ui.checkbox(t.osEnabledCheck, { onChange: (on) => void saveOs({ enabled: on }) });
    const mediaSw = ui.checkbox(t.mediaCheck, { onChange: (on) => void saveOs({ mediaEnabled: on }) });
    const hwSw = ui.checkbox(t.hardwareCheck, { onChange: (on) => void saveOs({ hardwareEnabled: on }) });
    const notifSw = ui.checkbox(t.notifCheck, { onChange: (on) => void saveOs({ notificationsEnabled: on }) });
    const notifArea = ui.textarea({ rows: 3, onInput: () => { notifDirty = true; notifEditRev += 1; } });
    const notifSaveBtn = outlineButton(ui, t.notifBlockSaveBtn, () => {
      const startRev = notifEditRev;
      const list = notifArea.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      void saveOs({ notificationBlocklist: list }, [notifSaveBtn], () => { if (notifEditRev === startRev) notifDirty = false; });
    });
    const notifStack = ui.h('div', 'companion-textarea-stack');
    const notifBar = ui.rowbar();
    notifBar.append(notifSaveBtn, osMsg);
    notifStack.append(notifArea, notifBar);
    const clipSw = ui.checkbox(t.clipCheck, { onChange: (on) => void saveOs({ clipboardEnabled: on }) });
    const osReadout = ui.h('div', 'companion-kv-status', '—');
    osSheet.body.append(
      osPlatformBanner,
      osHelperBanner,
      row(t.osEnabledLabel, osOnSw.el),
      row(t.mediaLabel, mediaSw.el),
      row(t.hardwareLabel, hwSw.el),
      row(t.notifLabel, notifSw.el),
      row(t.notifBlockLabel, notifStack),
      row(t.clipLabel, clipSw.el),
      osReadout,
    );

    const applyDesktop = (st: DesktopStatusView) => {
      lastDesktop = st;
      privPill.textContent = st.privacyMode ? t.privacyOn : t.privacyOff;
      privPill.className = `pill ${st.privacyMode ? 'companion-pill-bad' : 'off'}`;
      dcOnSw.setChecked(st.policy.enabled);
      trackWinSw.setChecked(st.policy.trackWindows);
      trackBrowserSw.setChecked(st.policy.trackBrowserTitles);
      afkSw.setChecked(st.policy.afkDeferEnabled);
      afkMinNum.setValue(st.policy.afkMinutes);
      watchSw.setChecked(st.policy.watchesEnabled);
      watchSelfSw.setChecked(st.policy.allowSelfInitiatedWatches);
      watchShotSw.setChecked(st.policy.watchAttachScreenshot);
      if (!sensDirty && doc.activeElement !== sensArea) sensArea.value = st.policy.sensitivePatterns.join('\n');

      watchesList.replaceChildren();
      if (st.watches.length === 0) {
        watchesList.append(emptyInline(ui, t.watchesEmpty));
      } else {
        for (const w of st.watches) {
          const card = ui.h('div', 'companion-item-card');
          const bar = ui.rowbar();
          bar.style.marginBottom = '0';
          const cancelBtn = outlineButton(ui, t.cancelBtn, () => {
            inFlight += 1;
            seq += 1;
            const myMut = ++desktopMutSeq;
            showDcOk(t.saving);
            void runLocked(ui, [cancelBtn], () => ctx.invoke<DesktopStatusView>('desktop:cancelWatch', [w.id]))
              .then((next) => {
                if (signal.aborted) return;
                seq += 1;
                if (myMut === desktopMutSeq) {
                  applyDesktop(next);
                  showDcOk(t.saved);
                }
              })
              .catch((e) => {
                if (!signal.aborted && myMut === desktopMutSeq) showDcErr(t.saveFailed(errText(e)));
              })
              .finally(() => { inFlight = Math.max(0, inFlight - 1); });
          });
          bar.append(
            ui.h('span', null, `[${w.kind}] ${w.reason} (${w.triggeredCount}×)`),
            ui.h('span', 'grow'),
            cancelBtn,
          );
          card.append(bar);
          watchesList.append(card);
        }
      }
    };

    const applyVision = (st: VisionStatusView) => {
      lastVision = st;
      const c = st.vision.config;
      screenVisSw.setChecked(c.screenVisionEnabled);
      rollingSw.setChecked(c.rollingVideoEnabled);
      sysAudioSw.setChecked(c.captureSystemAudio === true);
      archiveSw.setChecked(c.snapshotArchiveEnabled);
      archiveInt.setValue(c.snapshotIntervalSec);
      archiveMax.setValue(c.snapshotMaxCount);
      durNum.setValue(c.videoDurationSec);
      retNum.setValue(c.videoRetentionSec);
      fpsNum.setValue(c.videoFps);
      qualNum.setValue(c.jpegQuality);
      const count = st.snapshots?.count ?? 0;
      const mb = ((st.snapshots?.totalBytes ?? 0) / (1024 * 1024)).toFixed(2);
      archiveStatsLine.textContent = t.archiveStats(count, mb);
      visHint.textContent = st.vision.recorderError || st.vision.pausedReason || '';
    };

    const applyOs = (st: OsStatusView) => {
      lastOs = st;
      const supported = st.platformSupported !== false;
      osPlatformBanner.hidden = supported;
      osHelperBanner.hidden = !supported || !st.config.enabled || st.privacyMode || st.helperRunning !== false;
      osOnSw.setChecked(st.config.enabled);
      mediaSw.setChecked(st.config.mediaEnabled);
      hwSw.setChecked(st.config.hardwareEnabled);
      notifSw.setChecked(st.config.notificationsEnabled);
      clipSw.setChecked(st.config.clipboardEnabled);
      for (const sw of [osOnSw, mediaSw, hwSw, notifSw, clipSw]) {
        const input = sw.el.querySelector('input');
        if (input) input.disabled = !supported;
      }
      notifArea.disabled = !supported;
      notifSaveBtn.disabled = !supported;
      if (!notifDirty && doc.activeElement !== notifArea) notifArea.value = st.config.notificationBlocklist.join('\n');
      const parts = [
        st.media?.title ? `${st.media.title}` : '—',
        st.audio?.volumePct !== undefined ? (st.audio.muted ? t.mutedLabel : `${st.audio.volumePct}%`) : '',
        st.battery?.percent !== undefined ? `${st.battery.percent}%` : '',
        t.notifTag(st.notificationCount),
        st.clipboardPreview ? t.clipTag(st.clipboardPreview.slice(0, 24)) : '',
      ].filter(Boolean);
      osReadout.textContent = t.liveStatus(parts);
    };

    const saveDesktop = async (patch: Record<string, unknown>, lock: Array<{ disabled: boolean }> = [], onSaved?: () => void, targetMsg: HTMLElement = dcMsg) => {
      inFlight += 1;
      seq += 1;
      const myMut = ++desktopMutSeq;
      setMsg(targetMsg, t.saving, false);
      try {
        const fn = () => ctx.invoke<DesktopStatusView>('desktop:save', [patch]);
        const next = lock.length > 0 ? await runLocked(ui, lock, fn) : await fn();
        if (signal.aborted) return;
        onSaved?.();
        seq += 1;
        lastDesktop = next;
        if (myMut === desktopMutSeq) { applyDesktop(next); setMsg(targetMsg, t.saved, false); }
      } catch (e) {
        if (!signal.aborted && myMut === desktopMutSeq) {
          setMsg(targetMsg, t.saveFailed(errText(e)), true);
          if (lastDesktop) applyDesktop(lastDesktop);
        }
      } finally { inFlight = Math.max(0, inFlight - 1); }
    };

    const saveVision = async (patch: Record<string, unknown>) => {
      inFlight += 1;
      seq += 1;
      const myMut = ++visionMutSeq;
      showVisOk(t.saving);
      try {
        const next = await ctx.invoke<VisionStatusView>('vision:save', [patch]);
        if (signal.aborted) return;
        seq += 1;
        lastVision = next;
        if (myMut === visionMutSeq) { applyVision(next); showVisOk(t.saved); }
      } catch (e) {
        if (!signal.aborted && myMut === visionMutSeq) {
          showVisErr(t.saveFailed(errText(e)));
          if (lastVision) applyVision(lastVision);
        }
      } finally { inFlight = Math.max(0, inFlight - 1); }
    };

    const saveOs = async (patch: Record<string, unknown>, lock: Array<{ disabled: boolean }> = [], onSaved?: () => void) => {
      inFlight += 1;
      seq += 1;
      const myMut = ++osMutSeq;
      showOsOk(t.saving);
      try {
        const fn = () => ctx.invoke<OsStatusView>('os:save', [patch]);
        const next = lock.length > 0 ? await runLocked(ui, lock, fn) : await fn();
        if (signal.aborted) return;
        onSaved?.();
        seq += 1;
        lastOs = next;
        if (myMut === osMutSeq) { applyOs(next); showOsOk(t.saved); }
      } catch (e) {
        if (!signal.aborted && myMut === osMutSeq) {
          showOsErr(t.saveFailed(errText(e)));
          if (lastOs) applyOs(lastOs);
        }
      } finally { inFlight = Math.max(0, inFlight - 1); }
    };

    const syncAll = () => {
      if (inFlight > 0) return;
      const mySeq = ++seq;
      void Promise.all([
        ctx.invoke<DesktopStatusView>('desktop:status', []),
        ctx.invoke<VisionStatusView>('vision:status', []),
        ctx.invoke<OsStatusView>('os:status', []),
      ]).then(([d, v, o]) => {
        if (signal.aborted || mySeq !== seq) return;
        applyDesktop(d);
        applyVision(v);
        applyOs(o);
      }).catch((e) => {
        if (!signal.aborted && mySeq === seq) showPrivErr(t.loadFailed(errText(e)));
      });
    };

    wrap.append(privSheet.el, visSheet.el, dcSheet.el, osSheet.el);
    ctx.root.append(wrap);
    ctx.guardLeave(() => ((sensDirty || notifDirty) ? t.unsavedLeave : null));
    syncAll();
    ctx.interval(() => { if (!doc.hidden) syncAll(); }, 10_000);
  },
};
