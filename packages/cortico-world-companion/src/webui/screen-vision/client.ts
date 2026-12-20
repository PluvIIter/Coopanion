/**
 * Browser-only panel bundle for `cortico-world-screen-vision`.
 */
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type { ScreenVisionConfigShape } from '../../vision/screen-vision-module.ts';
import { SCREEN_VISION_TEXT } from './strings.ts';

interface StatusView {
  worldRunning: boolean;
  privacyMode: boolean;
  vision: { config: ScreenVisionConfigShape; recorderActive?: boolean; pausedReason?: string | null; recorderError?: string | null };
  snapshots: { count: number; totalBytes: number } | null;
}

export const screenVisionPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = SCREEN_VISION_TEXT[language ?? 'zh'] ?? SCREEN_VISION_TEXT.en;
    const wrap = ui.h('div', 'companion-section-group');
    let saving = 0;
    let seq = 0;

    const sheet = ui.sheet({ title: t.title, desc: t.desc });
    const privacyNote = ui.h('p', 'home-note', t.privacyNote);
    privacyNote.hidden = true;
    const msg = ui.msgline('');

    const shotSw = ui.checkbox(t.shotCheck, { onChange: (on) => void save({ screenVisionEnabled: on }) });
    const vidSw = ui.checkbox(t.videoCheck, { onChange: (on) => void save({ rollingVideoEnabled: on }) });
    const archSw = ui.checkbox(t.archiveCheck, { onChange: (on) => void save({ snapshotArchiveEnabled: on }) });

    const mkNum = (label: string, onCommit: (n: number) => void) => {
      const inp = ui.input({ type: 'number', value: '' });
      inp.style.width = '110px';
      inp.addEventListener('change', () => {
        const n = Number(inp.value);
        if (Number.isFinite(n)) onCommit(n);
      }, { signal });
      const row = ui.h('div', 'field-row');
      row.append(ui.h('label', null, label), inp);
      return { row, inp };
    };

    const dur = mkNum(t.durLabel, (n) => void save({ videoDurationSec: n }));
    const ret = mkNum(t.retLabel, (n) => void save({ videoRetentionSec: n }));
    const fps = mkNum(t.fpsLabel, (n) => void save({ videoFps: n }));
    const iv = mkNum(t.intervalLabel, (n) => void save({ snapshotIntervalSec: n }));
    const maxC = mkNum(t.maxCountLabel, (n) => void save({ snapshotMaxCount: n }));

    const testShotBtn = ui.button(t.testShotBtn, {
      size: 'sm',
      onClick: () => {
        msg.classList.remove('bad');
        void ctx.invoke<{ ok: boolean; width?: number; height?: number; error?: string }>('testShot', [])
          .then((r) => {
            if (signal.aborted) return;
            msg.classList.toggle('bad', !r.ok);
            msg.textContent = r.ok ? `OK (${r.width}×${r.height})` : (r.error ?? 'failed');
          })
          .catch((e) => {
            if (!signal.aborted) { msg.classList.add('bad'); msg.textContent = e instanceof Error ? e.message : String(e); }
          });
      },
    });
    const testClipBtn = ui.button(t.testClipBtn, {
      size: 'sm',
      onClick: () => {
        msg.classList.remove('bad');
        void ctx.invoke<{ ok: boolean; mode?: string; durationSec?: number; frameCount?: number; error?: string }>('testClip', [])
          .then((r) => {
            if (signal.aborted) return;
            msg.classList.toggle('bad', !r.ok);
            msg.textContent = r.ok ? `OK (${r.mode}, ${r.durationSec ?? '?'}s, ${r.frameCount ?? 0}f)` : (r.error ?? 'failed');
          })
          .catch((e) => {
            if (!signal.aborted) { msg.classList.add('bad'); msg.textContent = e instanceof Error ? e.message : String(e); }
          });
      },
    });
    const clearBtn = ui.button(t.clearBtn, {
      size: 'sm',
      variant: 'danger',
      onClick: () => {
        const mySeq = ++seq;
        void ctx.invoke<StatusView>('clearSnapshots', [])
          .then((st) => { if (!signal.aborted && mySeq === seq) apply(st); })
          .catch((e) => {
            if (!signal.aborted) { msg.classList.add('bad'); msg.textContent = e instanceof Error ? e.message : String(e); }
          });
      },
    });

    const actBar = ui.rowbar();
    actBar.style.marginBottom = '0';
    actBar.append(testShotBtn, testClipBtn, clearBtn, msg);

    const sensArea = doc.createElement('textarea');
    sensArea.rows = 3;
    sensArea.style.width = '100%';
    const sensSaveBtn = ui.button(t.saveSensitiveBtn, {
      size: 'sm',
      onClick: () => {
        const patterns = sensArea.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        void save({ sensitivePatterns: patterns });
      },
    });
    const sensRow = ui.h('div', 'field-row');
    const sensBox = ui.h('div');
    sensBox.append(sensArea, sensSaveBtn);
    sensRow.append(ui.h('label', null, t.sensitiveLabel), sensBox);

    const shotRow = ui.h('div', 'field-row'); shotRow.append(ui.h('label', null, t.shotLabel), shotSw.el);
    const vidRow = ui.h('div', 'field-row'); vidRow.append(ui.h('label', null, t.videoLabel), vidSw.el);
    const archRow = ui.h('div', 'field-row'); archRow.append(ui.h('label', null, t.archiveLabel), archSw.el);

    sheet.body.append(privacyNote, shotRow, vidRow, dur.row, ret.row, fps.row, archRow, iv.row, maxC.row, sensRow, actBar);
    wrap.append(sheet.el);
    ctx.root.append(wrap);

    const apply = (st: StatusView) => {
      const c = st.vision.config;
      privacyNote.hidden = !st.privacyMode;
      shotSw.setChecked(c.screenVisionEnabled);
      vidSw.setChecked(c.rollingVideoEnabled);
      archSw.setChecked(c.snapshotArchiveEnabled);
      dur.row.hidden = !c.rollingVideoEnabled;
      ret.row.hidden = !c.rollingVideoEnabled;
      fps.row.hidden = !c.rollingVideoEnabled;
      iv.row.hidden = !c.snapshotArchiveEnabled;
      maxC.row.hidden = !c.snapshotArchiveEnabled;
      if (doc.activeElement !== dur.inp) dur.inp.value = String(c.videoDurationSec);
      if (doc.activeElement !== ret.inp) ret.inp.value = String(c.videoRetentionSec);
      if (doc.activeElement !== fps.inp) fps.inp.value = String(c.videoFps);
      if (doc.activeElement !== iv.inp) iv.inp.value = String(c.snapshotIntervalSec);
      if (doc.activeElement !== maxC.inp) maxC.inp.value = String(c.snapshotMaxCount);
      if (doc.activeElement !== sensArea) sensArea.value = c.sensitivePatterns.join('\n');
    };

    const save = async (patch: Partial<ScreenVisionConfigShape>) => {
      saving += 1;
      const mySeq = ++seq;
      msg.classList.remove('bad');
      msg.textContent = t.saving;
      try {
        const next = await ctx.invoke<StatusView>('save', [patch]);
        if (signal.aborted || mySeq !== seq) return;
        msg.textContent = t.saved;
        apply(next);
      } catch (e) {
        if (!signal.aborted && mySeq === seq) {
          msg.classList.add('bad');
          msg.textContent = e instanceof Error ? e.message : String(e);
        }
      } finally {
        saving = Math.max(0, saving - 1);
      }
    };

    const sync = () => {
      if (saving > 0) return;
      const mySeq = ++seq;
      void ctx.invoke<StatusView>('status', []).then((st) => {
        if (signal.aborted || mySeq !== seq) return;
        apply(st);
      }).catch(() => {});
    };

    sync();
    ctx.interval(() => { if (!doc.hidden) sync(); }, 5_000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    'screen-vision': screenVisionPanel,
  },
};

export default bundle;
