/**
 * Native World panel for `world:screen-vision` (屏幕视觉).
 * Mounted BOTH directly under 「世界 → 屏幕视觉」 AND embedded into 「习惯 → 屏幕视觉」
 * via `ctx.mountPanel('world:screen-vision', 'vision', box)` — single UI source of truth.
 */
import type { WebUi, WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type { ScreenVisionConfig } from '../screen-vision.ts';

interface VisionStatusView {
  config: ScreenVisionConfig;
  recorderActive: boolean;
  recorderRunning?: boolean;
  recorderError?: string | null;
  pausedReason: string | null;
  modelAcceptsVideo: boolean;
  privacyMode: boolean;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function makeRow(ui: WebUi) {
  return (label: string, control: HTMLElement, hint?: string | HTMLElement): HTMLElement => {
    const r = ui.h('div', 'companion-row');
    r.append(ui.h('div', 'companion-label', label));
    const ctrl = ui.h('div', 'companion-control');
    ctrl.append(control);
    if (typeof hint === 'string' && hint) ctrl.append(ui.h('p', 'home-note', hint));
    else if (hint && typeof hint !== 'string') ctrl.append(hint);
    r.append(ctrl);
    return r;
  };
}

const visionPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal } = ctx;
    const doc = ctx.root.ownerDocument;
    const row = makeRow(ui);

    const wrap = ui.h('div', 'companion-section-group companion-wide-inputs');
    const sheet = ui.sheet({
      title: '屏幕视觉',
      desc: '只读看屏与内存环形录屏，与「电脑操作」权限完全独立；自动避让密码管理器、网银与无痕窗口。',
    });
    const statusPill = ui.pill('读取中', 'off');
    sheet.el.querySelector(':scope > h3')?.append(statusPill);

    let lastStatus: VisionStatusView | null = null;
    let lastDigest = '';
    let inFlight = 0;
    let patternBusy = false;

    const syncErrNote = ui.h('p', 'home-note bad');
    syncErrNote.hidden = true;
    const privacyNote = ui.h('p', 'home-note bad');
    privacyNote.hidden = true;

    const callSave = async (
      patch: Partial<ScreenVisionConfig>,
      lockEls: Array<{ disabled: boolean }> = [],
    ): Promise<boolean> => {
      inFlight += 1;
      const lock = ui.disable(...lockEls);
      try {
        const next = await ctx.invoke<VisionStatusView>('save', [patch]);
        if (signal.aborted) return false;
        syncErrNote.hidden = true;
        applyStatus(next, true);
        return true;
      } catch (err) {
        if (!signal.aborted) {
          ui.toast(`保存失败：${errText(err)}`, 'bad');
          if (lastStatus) applyStatus(lastStatus, true);
        }
        return false;
      } finally {
        lock.dispose();
        inFlight = Math.max(0, inFlight - 1);
      }
    };

    /* ---------- Core Toggles (one setting per native companion-row) ---------- */
    const visionSw = ui.checkbox('允许按需截取当前屏幕', {
      onChange: (on) => void callSave({ screenVisionEnabled: on }),
    });
    const fgCtxSw = ui.checkbox('对话时附带当前前台应用与窗口标题', {
      onChange: (on) => void callSave({ foregroundContextEnabled: on }),
    });
    const videoSw = ui.checkbox('开启后台内存环形录屏', {
      onChange: (on) => void callSave({ rollingVideoEnabled: on }),
    });
    const videoHint = ui.h('p', 'home-note');
    const proVisSw = ui.checkbox('主动陪伴与游戏陪玩时允许附带画面', {
      onChange: (on) => void callSave({ proactiveAttachVisual: on }),
    });

    /* ---------- Live Capture Tests (wired to backend `testShot` & `testClip`) ---------- */
    const testMsg = ui.msgline('');
    const testShotBtn = ui.button('测试截屏', {
      size: 'sm',
      onClick: () => {
        testMsg.classList.remove('bad');
        testMsg.textContent = '正在截取当前屏幕…';
        inFlight += 1;
        const lock = ui.disable(testShotBtn, testClipBtn);
        void ctx.invoke<{ ok: boolean; width?: number; height?: number; bytes?: number; error?: string }>('testShot')
          .then((r) => {
            if (signal.aborted) return;
            testMsg.classList.toggle('bad', !r.ok);
            testMsg.textContent = r.ok
              ? `截屏成功（${r.width ?? '?'}×${r.height ?? '?'}，${Math.round((r.bytes ?? 0) / 1024)} KB）`
              : `截屏失败：${r.error ?? '未知错误'}`;
          })
          .catch((err) => {
            if (!signal.aborted) {
              testMsg.classList.add('bad');
              testMsg.textContent = `截屏测试失败：${errText(err)}`;
            }
          })
          .finally(() => {
            lock.dispose();
            inFlight = Math.max(0, inFlight - 1);
          });
      },
    });
    testShotBtn.classList.add('companion-btn-outline');

    const testClipBtn = ui.button('测试环形录屏', {
      size: 'sm',
      onClick: () => {
        testMsg.classList.remove('bad');
        testMsg.textContent = '正在读取环形录屏缓冲…';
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
              testMsg.textContent = `录屏读取失败：${r.error ?? '未知错误'}`;
            } else if (r.mode === 'video') {
              testMsg.textContent = `录屏成功（原生视频 ${r.durationSec ?? '?'}s，${Math.round((r.videoBytes ?? 0) / 1024)} KB）`;
            } else {
              testMsg.textContent = `录屏成功（已抽取 ${r.frameCount ?? 0} 张关键帧，覆盖 ${r.durationSec ?? '?'}s）`;
            }
          })
          .catch((err) => {
            if (!signal.aborted) {
              testMsg.classList.add('bad');
              testMsg.textContent = `录屏测试失败：${errText(err)}`;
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

    sheet.body.append(
      syncErrNote,
      privacyNote,
      row('按需截屏', visionSw.el, '向模型提供 look_screen 只读工具；关闭时不占用上下文。'),
      row('前台上下文', fgCtxSw.el, '让伴侣知道你正在玩什么游戏或看什么文档；敏感窗口自动隐去。'),
      row('环形录屏', videoSw.el, videoHint),
      row('主动带图', proVisSw.el, '关闭时仅你主动发问才会看屏。'),
      row('采集验证', testBar, '验证系统录屏权限与当前内存缓冲是否就绪。'),
    );

    /* ---------- Advanced Parameters & Sensitive Window Patterns ---------- */
    const advSheet = ui.foldSheet('screen-vision-advanced', {
      title: '录屏画质与敏感窗口避让',
      desc: '数值修改后按回车或移开焦点即自动保存；所有画面仅驻留内存，关闭即销毁。',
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
          ui.toast(`${label}须在 ${min}–${max} 之间`, 'bad');
          return;
        }
        inp.value = String(n);
        if (inp.value === inp.dataset.saved) return;
        void callSave({ [key]: n }).then((ok) => {
          if (ok && !signal.aborted) inp.dataset.saved = String(n);
        });
      }, { signal });
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); }, { signal });
      const box = ui.h('div', 'companion-rangebox');
      box.append(inp, ui.h('span', 'companion-rangeval', unit));
      return { el: row(label, box), inp };
    };

    const durRow = makeIntRow('保留时长', 'videoDurationSec', 10, 30, '秒');
    const fpsRow = makeIntRow('采样帧率', 'videoFps', 1, 5, 'fps');
    const widthRow = makeIntRow('最大宽度', 'maxWidth', 640, 1920, 'px');
    const heightRow = makeIntRow('最大高度', 'maxHeight', 360, 1080, 'px');
    const qualRow = makeIntRow('JPEG 画质', 'jpegQuality', 40, 95, '%');

    const sensIn = ui.input({ placeholder: '输入要避让的窗口关键词（如：工资表 / 机密）' });
    const sensChips = ui.h('div', 'companion-chip-list');

    const mutatePatterns = async (next: string[], clearInput = false) => {
      if (patternBusy) return;
      patternBusy = true;
      const allTagButtons = [...sensChips.querySelectorAll('button')];
      try {
        const ok = await callSave({ sensitivePatterns: next }, [sensAddBtn, sensIn, ...allTagButtons]);
        if (ok && clearInput && !signal.aborted) sensIn.value = '';
      } finally {
        patternBusy = false;
      }
    };

    const sensAddBtn = ui.button('添加', {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        const kw = sensIn.value.trim();
        if (!kw) return;
        const prev = lastStatus?.config.sensitivePatterns ?? [];
        if (prev.includes(kw)) { sensIn.value = ''; return; }
        void mutatePatterns([...prev, kw], true);
      },
    });
    sensIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') sensAddBtn.click(); }, { signal });
    const sensBar = ui.rowbar();
    sensIn.style.flex = '1 1 200px';
    sensBar.append(sensIn, sensAddBtn);
    const sensBox = ui.h('div');
    sensBox.append(sensBar, sensChips);

    advSheet.body.append(
      durRow.el,
      fpsRow.el,
      widthRow.el,
      heightRow.el,
      qualRow.el,
      row('自定义避让词', sensBox, '除内置密码/支付/无痕规则外，命中这些关键词时也会自动暂停截屏与录屏。'),
    );

    wrap.append(sheet.el, advSheet.el);
    ctx.root.appendChild(wrap);

    function renderSensitive(list: string[]): void {
      sensChips.replaceChildren();
      if (!list.length) {
        sensChips.append(ui.h('span', 'companion-empty-inline', '暂未添加自定义避让词（内置密码、网银与无痕规则已默认生效）'));
        return;
      }
      for (const pat of list) {
        const tag = ui.h('span', 'companion-tag');
        tag.append(ui.h('span', null, pat));
        const x = ui.h('button', 'companion-tag-x', '×');
        x.type = 'button';
        x.title = `删除「${pat}」`;
        x.addEventListener('click', () => {
          const next = (lastStatus?.config.sensitivePatterns ?? []).filter((p) => p !== pat);
          void mutatePatterns(next);
        }, { signal });
        tag.append(x);
        sensChips.append(tag);
      }
    }

    function applyStatus(st: VisionStatusView, force = false): void {
      const digest = JSON.stringify(st);
      if (!force && digest === lastDigest) return;
      lastDigest = digest;
      lastStatus = st;

      visionSw.setChecked(st.config.screenVisionEnabled);
      fgCtxSw.setChecked(st.config.foregroundContextEnabled);
      videoSw.setChecked(st.config.rollingVideoEnabled);
      proVisSw.setChecked(st.config.proactiveAttachVisual);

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

      privacyNote.hidden = !st.privacyMode;
      if (st.privacyMode) {
        privacyNote.textContent = '隐私模式已开启：截屏、环形录屏与前台窗口标题均已强制锁定静默。';
      }

      if (st.privacyMode) {
        statusPill.textContent = '隐私静默';
        statusPill.className = 'pill off';
      } else if (st.config.rollingVideoEnabled && st.recorderError) {
        statusPill.textContent = '录屏异常';
        statusPill.className = 'pill off';
      } else if (st.config.rollingVideoEnabled) {
        statusPill.textContent = st.recorderRunning === true
          ? `录屏中 ${st.config.videoDurationSec}s`
          : st.recorderActive ? '录屏启动中' : '录屏暂挂';
        statusPill.className = st.recorderRunning === true ? 'pill on' : 'pill';
      } else if (st.config.screenVisionEnabled) {
        statusPill.textContent = '按需截屏';
        statusPill.className = 'pill on';
      } else {
        statusPill.textContent = '已关闭';
        statusPill.className = 'pill off';
      }

      const modeDesc = st.modelAcceptsVideo ? '当前主模型支持原生视频直传（video/webm）' : '当前主模型自动抽取关键帧降级（image/jpeg）';
      if (st.config.rollingVideoEnabled && st.recorderError) {
        videoHint.className = 'home-note bad';
        videoHint.textContent = `环形录屏异常：${st.recorderError}`;
      } else if (st.config.rollingVideoEnabled && st.pausedReason) {
        videoHint.className = 'home-note';
        videoHint.textContent = `${st.pausedReason}；${modeDesc}。`;
      } else {
        videoHint.className = 'home-note';
        videoHint.textContent = `只驻留内存不写盘；${modeDesc}。`;
      }

      renderSensitive(st.config.sensitivePatterns ?? []);
    }

    const refresh = async () => {
      if (inFlight > 0) return;
      try {
        const st = await ctx.invoke<VisionStatusView>('status');
        if (!signal.aborted && inFlight === 0) {
          syncErrNote.hidden = true;
          applyStatus(st);
        }
      } catch (err) {
        if (!signal.aborted) {
          lastDigest = '';
          statusPill.textContent = '加载失败';
          statusPill.className = 'pill off';
          syncErrNote.hidden = false;
          syncErrNote.textContent = `读取屏幕视觉状态失败：${errText(err)}`;
        }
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
