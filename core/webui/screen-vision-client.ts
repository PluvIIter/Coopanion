/**
 * Native World panel for `world:screen-vision`.
 * Mounted directly under the World page and embedded into Settings.
 */
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type { ScreenVisionConfig } from '../screen-vision.ts';
import { errText, makeRow, pickText } from './panel-helpers.ts';
import { SCREEN_VISION_TEXT } from './screen-vision-strings.ts';

interface VisionStatusView {
  config: ScreenVisionConfig;
  worldRunning?: boolean;
  recorderActive: boolean;
  recorderRunning?: boolean;
  recorderError?: string | null;
  pausedReason: string | null;
  modelAcceptsVideo: boolean;
  privacyMode: boolean;
  sensitivePatternCount?: number;
  policyManagedExternally?: boolean;
}

const visionPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = pickText(ctx.language, SCREEN_VISION_TEXT);
    const row = makeRow(ui);

    const wrap = ui.h('div', 'companion-section-group companion-wide-inputs');
    const deactivatedCard = ui.sheet({
      title: t.worldDeactivated,
      desc: t.worldDeactivatedDesc,
    });
    const goWorldsBar = ui.rowbar();
    goWorldsBar.style.marginBottom = '0';
    goWorldsBar.append(ui.button(t.goToWorlds, {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        const win = doc.defaultView;
        if (win) win.location.hash = '#/world';
      },
    }));
    deactivatedCard.body.append(goWorldsBar);
    deactivatedCard.el.hidden = true;
    wrap.append(deactivatedCard.el);

    const sheet = ui.sheet({
      title: t.title,
      desc: t.desc,
    });
    const statusPill = ui.pill(t.pillLoading, 'off');
    sheet.el.querySelector(':scope > h3')?.append(statusPill);

    let lastStatus: VisionStatusView | null = null;
    let lastDigest = '';
    let inFlight = 0;
    let opSeq = 0;
    let syncInFlight = false;
    let syncSeq = 0;

    const openContextSettings = () => {
      const win = doc.defaultView;
      if (win) win.location.hash = '#/provider/world%3Adesktop-context';
    };

    const syncErrNote = ui.h('p', 'home-note bad');
    syncErrNote.hidden = true;
    const privacyText = ui.h('span', 'home-note bad', t.privacyNote);
    const privacyBar = ui.rowbar();
    privacyBar.style.marginBottom = '0';
    privacyBar.append(
      privacyText,
      ui.button(t.openContextSettings, { size: 'sm', onClick: openContextSettings }),
    );
    privacyBar.hidden = true;

    const callSave = async (
      patch: Partial<ScreenVisionConfig>,
      lockEls: Array<{ disabled: boolean }> = [],
    ): Promise<boolean> => {
      const seq = ++opSeq;
      inFlight += 1;
      const lock = ui.disable(...lockEls);
      try {
        const next = await ctx.invoke<VisionStatusView>('save', [patch]);
        if (signal.aborted) return false;
        syncErrNote.hidden = true;
        if (seq === opSeq) applyStatus(next, true);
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
      }
    };

    /* ---------- Core Toggles (pure capability switches; consumer attach policies live in their owning pages) ---------- */
    const toggleInputs: Array<{ disabled: boolean }> = [];
    const visionSw = ui.checkbox(t.swVision, {
      onChange: (on) => void callSave({ screenVisionEnabled: on }, toggleInputs),
    });
    const videoSw = ui.checkbox(t.swRollingVideo, {
      onChange: (on) => void callSave({ rollingVideoEnabled: on }, toggleInputs),
    });
    const videoHint = ui.h('p', 'home-note');
    toggleInputs.push(visionSw.input, videoSw.input);

    /* ---------- Live Capture Tests (wired to backend `testShot` & `testClip`) ---------- */
    const testMsg = ui.msgline('');
    const testShotBtn = ui.button(t.testShotBtn, {
      size: 'sm',
      onClick: () => {
        testMsg.classList.remove('bad');
        testMsg.textContent = t.testShotRunning;
        inFlight += 1;
        const lock = ui.disable(testShotBtn, testClipBtn);
        void ctx.invoke<{ ok: boolean; width?: number; height?: number; bytes?: number; error?: string }>('testShot')
          .then((r) => {
            if (signal.aborted) return;
            testMsg.classList.toggle('bad', !r.ok);
            testMsg.textContent = r.ok
              ? t.testShotOk(String(r.width ?? '?'), String(r.height ?? '?'), Math.round((r.bytes ?? 0) / 1024))
              : t.testShotFailed(r.error ?? t.unknownError);
          })
          .catch((err) => {
            if (!signal.aborted) {
              testMsg.classList.add('bad');
              testMsg.textContent = t.testShotErr(errText(err));
            }
          })
          .finally(() => {
            lock.dispose();
            inFlight = Math.max(0, inFlight - 1);
          });
      },
    });
    testShotBtn.classList.add('companion-btn-outline');

    const testClipBtn = ui.button(t.testClipBtn, {
      size: 'sm',
      onClick: () => {
        testMsg.classList.remove('bad');
        testMsg.textContent = t.testClipRunning;
        inFlight += 1;
        const lock = ui.disable(testShotBtn, testClipBtn);
        void ctx.invoke<{
          ok: boolean;
          mode?: 'video' | 'keyframes';
          durationSec?: number;
          videoBytes?: number;
          frameCount?: number;
          error?: string;
        }>('testClip')
          .then((r) => {
            if (signal.aborted) return;
            testMsg.classList.toggle('bad', !r.ok);
            if (!r.ok) {
              testMsg.textContent = t.testClipFailed(r.error ?? t.unknownError);
            } else if (r.mode === 'video') {
              testMsg.textContent = t.testClipVideoOk(String(r.durationSec ?? '?'), Math.round((r.videoBytes ?? 0) / 1024));
            } else {
              testMsg.textContent = t.testClipFramesOk(r.frameCount ?? 0, String(r.durationSec ?? '?'));
            }
          })
          .catch((err) => {
            if (!signal.aborted) {
              testMsg.classList.add('bad');
              testMsg.textContent = t.testClipErr(errText(err));
            }
          })
          .finally(() => {
            lock.dispose();
            inFlight = Math.max(0, inFlight - 1);
          });
      },
    });
    testClipBtn.classList.add('companion-btn-outline');
    const testBar = ui.rowbar();
    testBar.style.marginBottom = '0';
    testBar.append(testShotBtn, testClipBtn, testMsg);

    const verifyRow = row(t.rowVerify, testBar, t.rowVerifyHint);
    verifyRow.hidden = true;
    sheet.body.append(
      syncErrNote,
      privacyBar,
      row(t.rowOnDemand, visionSw.el, t.rowOnDemandHint),
      row(t.rowRollingVideo, videoSw.el, videoHint),
      verifyRow,
    );

    /* ---------- Advanced Settings & Sensitive Window Patterns ---------- */
    const advSheet = ui.foldSheet('screen-vision-advanced', {
      title: t.advTitle,
      desc: t.advDesc,
    });

    const makeIntRow = (
      label: string,
      key: keyof Pick<ScreenVisionConfig, 'videoDurationSec' | 'videoFps' | 'maxWidth' | 'maxHeight' | 'jpegQuality'>,
      min: number,
      max: number,
      unit: string,
    ) => {
      const inp = ui.input({ type: 'number' });
      inp.min = String(min);
      inp.max = String(max);
      inp.step = '1';
      inp.addEventListener('change', () => {
        const n = Math.round(Number(inp.value));
        if (inp.value === '' || !Number.isFinite(n) || n < min || n > max) {
          inp.value = inp.dataset.saved ?? '';
          ui.toast(t.rangeError(label, min, max), 'bad');
          return;
        }
        inp.value = String(n);
        if (inp.value === inp.dataset.saved) return;
        void callSave({ [key]: n }, [inp]).then((ok) => {
          if (!signal.aborted) {
            if (ok) inp.dataset.saved = String(n);
            else inp.value = inp.dataset.saved ?? '';
          }
        });
      }, { signal });
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); }, { signal });
      const box = ui.h('div', 'companion-rangebox');
      box.append(inp, ui.h('span', 'companion-rangeval', unit));
      return { el: row(label, box), inp };
    };

    const durRow = makeIntRow(t.labelDuration, 'videoDurationSec', 10, 30, t.unitSec);
    const fpsRow = makeIntRow(t.labelFps, 'videoFps', 1, 15, 'fps');
    const widthRow = makeIntRow(t.labelMaxWidth, 'maxWidth', 640, 1920, 'px');
    const heightRow = makeIntRow(t.labelMaxHeight, 'maxHeight', 360, 1080, 'px');
    const qualRow = makeIntRow(t.labelJpegQuality, 'jpegQuality', 40, 95, '%');

    const sensSummary = ui.h('span', 'home-note');
    const sensJumpBtn = ui.button(t.openContextSettings, {
      size: 'sm',
      onClick: openContextSettings,
    });
    sensJumpBtn.classList.add('companion-btn-outline');
    const sensBar = ui.rowbar();
    sensBar.style.marginBottom = '0';
    sensBar.append(sensSummary, sensJumpBtn);

    advSheet.body.append(
      durRow.el,
      fpsRow.el,
      widthRow.el,
      heightRow.el,
      qualRow.el,
      row(t.sensRowLabel, sensBar, t.sensRowHint),
    );

    wrap.append(sheet.el, advSheet.el);
    advSheet.el.hidden = true;
    ctx.root.appendChild(wrap);

    function applyStatus(st: VisionStatusView, force = false): void {
      const digest = JSON.stringify(st);
      if (!force && digest === lastDigest) return;
      lastDigest = digest;
      lastStatus = st;
      const worldStopped = st.worldRunning === false;
      deactivatedCard.el.hidden = !worldStopped;

      visionSw.setChecked(st.config.screenVisionEnabled);
      videoSw.setChecked(st.config.rollingVideoEnabled);
      const anyCap = st.config.screenVisionEnabled || st.config.rollingVideoEnabled;
      verifyRow.hidden = !anyCap;
      testShotBtn.hidden = !st.config.screenVisionEnabled;
      testClipBtn.hidden = !st.config.rollingVideoEnabled;
      durRow.el.hidden = !st.config.rollingVideoEnabled;
      fpsRow.el.hidden = !st.config.rollingVideoEnabled;
      advSheet.el.hidden = !anyCap;

      const active = doc.activeElement;
      const setNum = (inp: HTMLInputElement, val: number) => {
        inp.dataset.saved = String(val);
        if (active !== inp) inp.value = String(val);
      };
      setNum(durRow.inp, st.config.videoDurationSec);
      setNum(fpsRow.inp, st.config.videoFps);
      setNum(widthRow.inp, st.config.maxWidth);
      setNum(heightRow.inp, st.config.maxHeight);
      setNum(qualRow.inp, st.config.jpegQuality);

      privacyBar.hidden = !st.privacyMode;
      if (st.privacyMode) {
        privacyText.textContent = t.privacyNote;
      }

      if (worldStopped) {
        statusPill.textContent = t.worldDeactivated;
        statusPill.className = 'pill off';
      } else if (st.privacyMode) {
        statusPill.textContent = t.pillPrivacy;
        statusPill.className = 'pill off';
      } else if (st.config.rollingVideoEnabled && st.recorderError) {
        statusPill.textContent = t.pillRecError;
        statusPill.className = 'pill off';
      } else if (st.config.rollingVideoEnabled) {
        statusPill.textContent = st.recorderRunning === true
          ? t.pillRecording(st.config.videoDurationSec)
          : st.recorderActive ? t.pillRecStarting : t.pillRecPaused;
        statusPill.className = st.recorderRunning === true ? 'pill on' : 'pill';
      } else if (st.config.screenVisionEnabled) {
        statusPill.textContent = t.pillOnDemand;
        statusPill.className = 'pill on';
      } else {
        statusPill.textContent = t.pillOff;
        statusPill.className = 'pill off';
      }

      const modeDesc = st.modelAcceptsVideo ? t.videoNativeMode : t.videoKeyframesMode;
      if (st.config.rollingVideoEnabled && st.recorderError) {
        videoHint.className = 'home-note bad';
        videoHint.textContent = t.videoError(st.recorderError);
      } else if (st.config.rollingVideoEnabled && st.pausedReason) {
        videoHint.className = 'home-note';
        videoHint.textContent = t.videoPaused(st.pausedReason, modeDesc);
      } else {
        videoHint.className = 'home-note';
        videoHint.textContent = t.videoMemoryOnly(modeDesc);
      }

      const count = typeof st.sensitivePatternCount === 'number'
        ? st.sensitivePatternCount
        : (st.config.sensitivePatterns ?? []).length;
      sensSummary.textContent = t.sensUnifiedSummary(count);
    }

    const refresh = async () => {
      if (inFlight > 0 || syncInFlight) return;
      syncInFlight = true;
      const seq = opSeq;
      const mySync = ++syncSeq;
      try {
        const st = await ctx.invoke<VisionStatusView>('status');
        if (!signal.aborted && inFlight === 0 && seq === opSeq && mySync === syncSeq) {
          syncErrNote.hidden = true;
          applyStatus(st);
        }
      } catch (err) {
        if (!signal.aborted && inFlight === 0 && seq === opSeq && mySync === syncSeq) {
          lastDigest = '';
          statusPill.textContent = t.pillLoadFailed;
          statusPill.className = 'pill off';
          syncErrNote.hidden = false;
          syncErrNote.textContent = t.loadFailed(errText(err));
        }
      } finally {
        if (mySync === syncSeq) syncInFlight = false;
      }
    };

    void refresh();
    ctx.interval(() => { if (!doc.hidden) void refresh(); }, 4_000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    vision: visionPanel,
  },
};

export default bundle;
