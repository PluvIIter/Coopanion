/**
 * `perception` panel (感知与隐私):
 * Unified authorization surface for privacy boundaries, sensitive-window blocklist,
 * screen vision / rolling replay / snapshot archive, desktop context / watches, and OS sensors.
 */
import type { WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import { createHelpTipController, errText, makeNumberUnit, makeRowBuilder, outlineButton, runLocked } from '../ui-helpers.ts';
import { perceptionText } from './strings.ts';

interface DesktopStatusView {
  privacyMode: boolean;
  policy: {
    enabled: boolean;
    trackWindows: boolean;
    trackBrowserTitles: boolean;
    afkDeferEnabled: boolean;
    afkMinutes: number;
    afkVideoExtendEnabled?: boolean;
    afkVideoMinutes?: number;
    intensityWindowSeconds: number;
    intenseThresholdPct: number;
    watchesEnabled: boolean;
    allowSelfInitiatedWatches: boolean;
    sensitivePatterns: string[];
  };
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
  helperNeeded?: boolean;
  privacyMode: boolean;
  config: {
    enabled: boolean;
    mediaEnabled: boolean;
    hardwareEnabled: boolean;
    notificationsEnabled: boolean;
    clipboardEnabled: boolean;
    notificationBlocklist: string[];
  };
}

export const perceptionPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = perceptionText(language);
    const wrap = ui.h('div', 'companion-section-group companion-suite-scope companion-wide-inputs');
    const helpTip = createHelpTipController(ui, wrap, signal);
    const row = makeRowBuilder(ui, helpTip);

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
    let desktopPending = 0;
    const desktopMsgStates = new Map<HTMLElement, { pending: number; hadErr: boolean }>();
    const getDesktopMsgState = (el: HTMLElement) => {
      let st = desktopMsgStates.get(el);
      if (!st) {
        st = { pending: 0, hadErr: false };
        desktopMsgStates.set(el, st);
      }
      return st;
    };
    let desktopQueue: Promise<void> = Promise.resolve();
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
    privSheet.body.append(privBar, row(t.sensitiveLabel, sensStack, t.sensitiveHint || undefined, t.tips?.sensitive));

    /* ---------- 2. Screen Vision ---------- */
    const visSheet = ui.sheet({ title: t.visionTitle, desc: t.visionDesc });
    const screenVisSw = ui.checkbox(t.screenVisCheck, { onChange: (on) => void saveVision({ screenVisionEnabled: on }) });
    const rollingSw = ui.checkbox(t.rollingCheck, { onChange: (on) => void saveVision({ rollingVideoEnabled: on }) });
    const sysAudioSw = ui.checkbox(t.sysAudioCheck, { onChange: (on) => void saveVision({ captureSystemAudio: on }) });
    const archiveSw = ui.checkbox(t.archiveCheck, { onChange: (on) => void saveVision({ snapshotArchiveEnabled: on }) });
    const archiveInt = makeNumberUnit(ui, signal, { min: 10, max: 600, step: '1', unit: t.unitSec, ariaLabel: t.archiveIntLabel, onCommit: (v) => void saveVision({ snapshotIntervalSec: v }), onInvalid: showVisErr });
    const archiveMax = makeNumberUnit(ui, signal, { min: 10, max: 500, step: '1', unit: t.unitCount, ariaLabel: t.archiveMaxLabel, onCommit: (v) => void saveVision({ snapshotMaxCount: v }), onInvalid: showVisErr });
    const qualNum = makeNumberUnit(ui, signal, { min: 40, max: 95, step: '1', ariaLabel: t.qualityLabel, onCommit: (v) => void saveVision({ jpegQuality: v }), onInvalid: showVisErr });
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
    rollFold.body.append(
      row(t.sysAudioLabel, sysAudioSw.el, undefined, t.tips?.sysAudio),
      row(t.durationLabel, durNum.box, undefined, t.tips?.duration),
      row(t.retentionLabel, retNum.box, undefined, t.tips?.retention),
      row(t.fpsLabel, fpsNum.box, undefined, t.tips?.fps),
    );
    const visHint = ui.h('p', 'home-note', '');
    visSheet.body.append(
      row(t.screenVisLabel, screenVisSw.el, undefined, t.tips?.screenVis),
      row(t.rollingLabel, rollingSw.el, undefined, t.tips?.rolling),
      row(t.archiveLabel, archiveSw.el, undefined, t.tips?.archive),
      row(t.archiveIntLabel, archiveInt.box, undefined, t.tips?.archiveInt),
      row(t.archiveMaxLabel, archiveMax.box, undefined, t.tips?.archiveMax),
      row(t.qualityLabel, qualNum.box, undefined, t.tips?.quality),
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
    const afkVideoSw = ui.checkbox(t.afkVideoCheck, { onChange: (on) => void saveDesktop({ afkVideoExtendEnabled: on }) });
    afkVideoSw.el.querySelector('input')?.setAttribute('aria-label', `${t.afkVideoLabel} · ${t.afkVideoCheck}`);
    const afkVideoMinNum = makeNumberUnit(ui, signal, { min: 5, max: 180, step: '1', unit: t.unitMin, ariaLabel: `${t.afkVideoLabel} · ${t.afkVideoMinLabel}`, onCommit: (v) => void saveDesktop({ afkVideoMinutes: v }), onInvalid: showDcErr });
    const afkVideoMinWrap = ui.rowbar();
    afkVideoMinWrap.style.marginBottom = '0';
    afkVideoMinWrap.append(ui.h('span', 'companion-inline-label', t.afkVideoMinLabel), afkVideoMinNum.box);
    const afkVideoRow = ui.rowbar();
    afkVideoRow.append(afkVideoSw.el, afkVideoMinWrap);
    const intenseWinNum = makeNumberUnit(ui, signal, { min: 10, max: 120, step: '1', unit: t.unitSec, ariaLabel: t.intenseWinLabel, onCommit: (v) => void saveDesktop({ intensityWindowSeconds: v }), onInvalid: showDcErr });
    const intensePctNum = makeNumberUnit(ui, signal, { min: 35, max: 95, step: '1', unit: t.unitPct, ariaLabel: t.intensePctLabel, onCommit: (v) => void saveDesktop({ intenseThresholdPct: v }), onInvalid: showDcErr });

    const watchSw = ui.checkbox(t.watchesEnabledCheck, { onChange: (on) => void saveDesktop({ watchesEnabled: on }) });
    const watchSelfSw = ui.checkbox(t.watchesSelfCheck, { onChange: (on) => void saveDesktop({ allowSelfInitiatedWatches: on }) });
    const watchCheckGroup = ui.h('div', 'companion-checks');
    watchCheckGroup.append(watchSw.el, watchSelfSw.el);
    dcSheet.body.append(
      row(t.dcEnabledLabel, dcOnSw.el, undefined, t.tips?.dcEnabled),
      row(t.trackWinLabel, trackWinSw.el, undefined, t.tips?.trackWin),
      row(t.trackBrowserLabel, trackBrowserSw.el, undefined, t.tips?.trackBrowser),
      row(t.afkLabel, afkSw.el, undefined, t.tips?.afk),
      row(t.afkMinLabel, afkMinNum.box, undefined, t.tips?.afkMin),
      row(t.afkVideoLabel, afkVideoRow, undefined, t.tips?.afkVideo),
      row(t.intenseWinLabel, intenseWinNum.box, undefined, t.tips?.intenseWin),
      row(t.intensePctLabel, intensePctNum.box, undefined, t.tips?.intensePct),
      row(t.watchesTitle, watchCheckGroup, undefined, t.tips?.watches),
      dcMsg,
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
    osSheet.body.append(
      osPlatformBanner,
      osHelperBanner,
      row(t.osEnabledLabel, osOnSw.el, undefined, t.tips?.osEnabled),
      row(t.mediaLabel, mediaSw.el, undefined, t.tips?.media),
      row(t.hardwareLabel, hwSw.el, undefined, t.tips?.hardware),
      row(t.notifLabel, notifSw.el, undefined, t.tips?.notif),
      row(t.notifBlockLabel, notifStack, undefined, t.tips?.notifBlock),
      row(t.clipLabel, clipSw.el, undefined, t.tips?.clip),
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
      const videoOn = st.policy.afkVideoExtendEnabled !== false;
      afkVideoSw.setChecked(videoOn);
      afkVideoMinWrap.hidden = !videoOn;
      afkVideoMinNum.setValue(st.policy.afkVideoMinutes ?? 30);
      intenseWinNum.setValue(st.policy.intensityWindowSeconds);
      intensePctNum.setValue(st.policy.intenseThresholdPct);
      watchSw.setChecked(st.policy.watchesEnabled);
      watchSelfSw.setChecked(st.policy.allowSelfInitiatedWatches);
      if (!sensDirty && doc.activeElement !== sensArea) sensArea.value = st.policy.sensitivePatterns.join('\n');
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
      visHint.textContent = st.vision.recorderError || st.vision.pausedReason || '';
    };

    const applyOs = (st: OsStatusView) => {
      lastOs = st;
      const supported = st.platformSupported !== false;
      osPlatformBanner.hidden = supported;
      osHelperBanner.hidden = !supported || st.helperNeeded !== true || st.helperRunning !== false;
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
    };

    const saveDesktop = (patch: Record<string, unknown>, lock: Array<{ disabled: boolean }> = [], onSaved?: () => void, targetMsg: HTMLElement = dcMsg): Promise<void> => {
      const enqueue = (): Promise<void> => {
        const msgState = getDesktopMsgState(targetMsg);
        if (msgState.pending === 0) {
          msgState.hadErr = false;
          setMsg(targetMsg, t.saving, false);
        }
        msgState.pending += 1;
        desktopPending += 1;
        inFlight += 1;
        seq += 1;
        const task = desktopQueue.then(async () => {
          let shouldResync = false;
          try {
            if (signal.aborted) return;
            const next = await ctx.invoke<DesktopStatusView>('desktop:save', [patch]);
            if (signal.aborted) return;
            onSaved?.();
            seq += 1;
            lastDesktop = next;
            if (desktopPending === 1) applyDesktop(next);
            if (msgState.pending === 1 && !msgState.hadErr) setMsg(targetMsg, t.saved, false);
          } catch (e) {
            if (!signal.aborted) {
              msgState.hadErr = true;
              shouldResync = !lastDesktop;
              setMsg(targetMsg, t.saveFailed(errText(e)), true);
              if (desktopPending === 1 && lastDesktop) applyDesktop(lastDesktop);
            }
          } finally {
            msgState.pending = Math.max(0, msgState.pending - 1);
            desktopPending = Math.max(0, desktopPending - 1);
            inFlight = Math.max(0, inFlight - 1);
            if (shouldResync && inFlight === 0 && !lastDesktop && !signal.aborted) syncAll();
          }
        });
        desktopQueue = task.catch(() => {});
        return task;
      };
      return lock.length > 0 ? runLocked(ui, lock, enqueue) : enqueue();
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
    ctx.guardLeave(() => ((sensDirty || notifDirty) ? t.unsavedLeave : desktopPending > 0 ? t.savingLeave : null));
    syncAll();
    ctx.interval(() => { if (!doc.hidden) syncAll(); }, 10_000);
  },
};
