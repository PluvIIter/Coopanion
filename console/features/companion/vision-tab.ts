/**
 * Tab: 屏幕视觉与录屏 (Read-only Screen Vision & RAM Rolling Video Buffer)
 */
import type { ScreenVisionConfig } from '../../../core/screen-vision.ts';
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';
import { badge, BRAIN_PAGE, errText, runLocked, type RowBuilder } from './shared.ts';

interface VisionStatusView {
  config: ScreenVisionConfig;
  recorderActive: boolean;
  recorderRunning?: boolean;
  recorderError?: string | null;
  pausedReason: string | null;
  modelAcceptsVideo: boolean;
  privacyMode: boolean;
}

function parseIntRange(raw: string, min: number, max: number, label: string): { ok: true; value: number } | { ok: false; error: string } {
  const s = raw.trim();
  if (!/^\d+$/.test(s)) return { ok: false, error: `${label}必须为整数` };
  const n = Number(s);
  if (n < min || n > max) return { ok: false, error: `${label}须在 ${min}–${max} 之间` };
  return { ok: true, value: n };
}

export interface VisionTabHandle {
  el: HTMLElement;
  sync(): Promise<void>;
}

export function buildVisionTab(ctx: PageContext, row: RowBuilder): VisionTabHandle {
  const { ui, signal } = ctx;
  const opts = { signal };
  const sheet = ui.sheet({
    title: '屏幕视觉与环形录屏',
    desc: '只读屏幕视觉（与键鼠操控权限完全解耦），支持按需截屏与内存环形录屏回放；自动避让密码管理器、网银支付与无痕浏览窗口。',
  });

  let lastStatus: VisionStatusView | null = null;
  let lastDigest = '';
  let inFlightActions = 0;
  let paramsDirty = false;

  const banner = ui.h('div', 'companion-banner');
  const detailLine = ui.h('div', 'companion-hint-line');
  const saveMsg = ui.msgline('');
  const testMsg = ui.msgline('');

  const callSave = async (
    patch: Partial<ScreenVisionConfig>,
    lockEls: Array<{ disabled: boolean }> = [],
    clearDirty = false,
  ): Promise<boolean> => {
    inFlightActions += 1;
    try {
      const next = await runLocked(ui, lockEls, () =>
        invokePanel<VisionStatusView>(BRAIN_PAGE, 'vision', 'save', [patch], opts),
      );
      if (signal.aborted) return false;
      if (clearDirty) paramsDirty = false;
      applyStatus(next, true);
      return true;
    } catch (err) {
      if (!signal.aborted) {
        const msg = `保存失败：${errText(err)}`;
        saveMsg.textContent = msg;
        ui.toast(msg, 'bad');
        if (lastStatus) applyStatus(lastStatus, true);
      }
      return false;
    } finally {
      inFlightActions = Math.max(0, inFlightActions - 1);
    }
  };

  /* ---------- Independent Switches ---------- */
  const visionSw = ui.checkbox('启用屏幕视觉感知（暴露只读 look_screen 工具，仅在需要看画面时按需截屏）', {
    onChange: (on) => void callSave({ screenVisionEnabled: on }),
  });
  const fgCtxSw = ui.checkbox('对话时轻量附带当前前台应用名与场景状态（无需每次口头报游戏名）', {
    onChange: (on) => void callSave({ foregroundContextEnabled: on }),
  });
  const videoSw = ui.checkbox('启用后台内存环形录屏（暴露 look_recent_video，零硬盘写入，离席自动暂停）', {
    onChange: (on) => void callSave({ rollingVideoEnabled: on }),
  });
  const proVisSw = ui.checkbox('游戏陪玩主动搭话时允许看一眼屏幕再开口', {
    onChange: (on) => void callSave({ proactiveAttachVisual: on }),
  });
  const switchBox = ui.h('div', 'companion-switchbox');
  switchBox.append(visionSw.el, fgCtxSw.el, videoSw.el, proVisSw.el);

  /* ---------- Parameters ---------- */
  const makeNum = (min: number, max: number) => {
    const el = ui.input({ type: 'number', onInput: () => { paramsDirty = true; } });
    el.min = String(min);
    el.max = String(max);
    el.step = '1';
    el.classList.add('companion-num-input');
    return el;
  };
  const durIn = makeNum(10, 30);
  const fpsIn = makeNum(1, 5);
  const widthIn = makeNum(640, 1920);
  const heightIn = makeNum(360, 1080);
  const qualIn = makeNum(40, 95);

  const saveParamsBtn = ui.button('保存画质与缓冲参数', {
    size: 'sm',
    variant: 'primary',
    onClick: () => {
      const rDur = parseIntRange(durIn.value, 10, 30, '缓冲时长');
      if (!rDur.ok) { saveMsg.textContent = rDur.error; return; }
      const rFps = parseIntRange(fpsIn.value, 1, 5, '录屏帧率');
      if (!rFps.ok) { saveMsg.textContent = rFps.error; return; }
      const rW = parseIntRange(widthIn.value, 640, 1920, '最大宽度');
      if (!rW.ok) { saveMsg.textContent = rW.error; return; }
      const rH = parseIntRange(heightIn.value, 360, 1080, '最大高度');
      if (!rH.ok) { saveMsg.textContent = rH.error; return; }
      const rQ = parseIntRange(qualIn.value, 40, 95, 'JPEG 质量');
      if (!rQ.ok) { saveMsg.textContent = rQ.error; return; }
      saveMsg.textContent = '';
      void callSave({
        videoDurationSec: rDur.value,
        videoFps: rFps.value,
        maxWidth: rW.value,
        maxHeight: rH.value,
        jpegQuality: rQ.value,
      }, [saveParamsBtn], true).then((ok) => {
        if (ok && !signal.aborted) {
          saveMsg.textContent = '已保存屏幕视觉与录屏参数。';
        }
      });
    },
  });

  const pRow1 = ui.h('div', 'companion-inline');
  pRow1.append(
    ui.h('span', null, '环形时长（秒）'), durIn,
    ui.h('span', null, '帧率（fps）'), fpsIn,
    ui.h('span', null, 'JPEG 质量'), qualIn,
  );
  const pRow2 = ui.h('div', 'companion-inline');
  pRow2.append(
    ui.h('span', null, '最大分辨率'), widthIn, ui.h('span', null, '×'), heightIn, saveParamsBtn,
  );
  const paramsBox = ui.h('div', 'companion-switchbox');
  paramsBox.append(pRow1, pRow2, saveMsg);

  /* ---------- Sensitive Window Keywords ---------- */
  const sensIn = ui.input({ placeholder: '额外敏感窗口关键词（如：企业内网、工资表）' });
  const sensAddBtn = ui.button('加入避让', {
    size: 'sm',
    onClick: () => {
      const kw = sensIn.value.trim();
      if (!kw) return;
      const next = [...(lastStatus?.config.sensitivePatterns ?? []), kw];
      void callSave({ sensitivePatterns: next }, [sensAddBtn, sensIn]).then((ok) => {
        if (ok && !signal.aborted) sensIn.value = '';
      });
    },
  });
  const sensAddRow = ui.h('div', 'companion-inline');
  sensAddRow.append(sensIn, sensAddBtn);
  const sensList = ui.h('div', 'companion-card-list');
  const sensBox = ui.h('div');
  sensBox.append(sensAddRow, sensList);

  /* ---------- Live Capture Tests ---------- */
  const shotBtn = ui.button('测试单帧截屏', {
    size: 'sm',
    onClick: () => {
      testMsg.textContent = '正在测试采集当前桌面截屏…';
      inFlightActions += 1;
      void runLocked(ui, [shotBtn, clipBtn], () =>
        invokePanel<{ ok: boolean; width?: number; height?: number; bytes?: number; error?: string }>(BRAIN_PAGE, 'vision', 'testShot', [], opts),
      ).then((r) => {
        if (signal.aborted) return;
        testMsg.textContent = r.ok
          ? `截屏成功：${r.width ?? '?'}×${r.height ?? '?'}，约 ${Math.round((r.bytes ?? 0) / 1024)} KB`
          : `截屏未完成：${r.error ?? '未知错误'}`;
      }).catch((err) => {
        if (!signal.aborted) testMsg.textContent = `测试失败：${errText(err)}`;
      }).finally(() => {
        inFlightActions = Math.max(0, inFlightActions - 1);
      });
    },
  });
  const clipBtn = ui.button('测试环形录屏回放', {
    size: 'sm',
    onClick: () => {
      testMsg.textContent = '正在读取内存环形录屏缓冲…';
      inFlightActions += 1;
      void runLocked(ui, [shotBtn, clipBtn], () =>
        invokePanel<{ ok: boolean; mode?: string; durationSec?: number; videoBytes?: number; frameCount?: number; error?: string }>(BRAIN_PAGE, 'vision', 'testClip', [], opts),
      ).then((r) => {
        if (signal.aborted) return;
        if (!r.ok) {
          testMsg.textContent = `读取失败：${r.error ?? '未知错误'}`;
        } else if (r.mode === 'video') {
          testMsg.textContent = `原生视频回放就绪：约 ${r.durationSec ?? '?'} 秒，${Math.round((r.videoBytes ?? 0) / 1024)} KB（直传模式）`;
        } else {
          testMsg.textContent = `关键帧回放就绪：已抽取 ${r.frameCount ?? 0} 张连续帧（当前模型自动降级模式）`;
        }
      }).catch((err) => {
        if (!signal.aborted) testMsg.textContent = `测试失败：${errText(err)}`;
      }).finally(() => {
        inFlightActions = Math.max(0, inFlightActions - 1);
      });
    },
  });
  const testBar = ui.h('div', 'companion-inline');
  testBar.append(shotBtn, clipBtn);
  const testBox = ui.h('div', 'companion-switchbox');
  testBox.append(testBar, testMsg);

  const statusBox = ui.h('div');
  statusBox.append(banner, detailLine);

  sheet.body.append(
    row('视觉与录屏状态', statusBox),
    row('功能开关', switchBox, '关闭「按需截屏」和「环形录屏」时，对应工具会从对话上下文中彻底移除，不消耗额外 Token。'),
    row('画质与缓冲参数', paramsBox, '推荐使用 15 秒 / 2 fps / 1280×720，兼顾动作连贯性与极低内存/Token 消耗。'),
    row('敏感窗口避让词', sensBox, '已内置 1Password / Bitwarden / 银行支付 / 无痕窗口自动避让，这里可额外补充。'),
    row('实时采集校验', testBox),
  );

  function renderSensitive(patterns: readonly string[]): void {
    sensList.replaceChildren();
    if (!patterns.length) {
      sensList.append(ui.placeholder('暂无额外避让词（内置密码管理器 / 支付 / 无痕窗口保护始终生效）'));
      return;
    }
    for (const pat of patterns) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      head.append(ui.h('div', 'companion-item-text', pat), badge(ui, '隐私避让', 'warn'));
      const delBtn = ui.button('删除', {
        size: 'sm',
        variant: 'danger',
        onClick: () => {
          const next = (lastStatus?.config.sensitivePatterns ?? []).filter((x) => x !== pat);
          void callSave({ sensitivePatterns: next }, [delBtn]);
        },
      });
      head.append(delBtn);
      item.append(head);
      sensList.append(item);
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

    if (!paramsDirty) {
      const active = ctx.root.ownerDocument.activeElement;
      if (active !== durIn) durIn.value = String(st.config.videoDurationSec);
      if (active !== fpsIn) fpsIn.value = String(st.config.videoFps);
      if (active !== widthIn) widthIn.value = String(st.config.maxWidth);
      if (active !== heightIn) heightIn.value = String(st.config.maxHeight);
      if (active !== qualIn) qualIn.value = String(st.config.jpegQuality);
    }

    const anyOn = st.config.screenVisionEnabled || st.config.rollingVideoEnabled;
    const hasErr = Boolean(st.config.rollingVideoEnabled && st.recorderError);
    banner.className = `companion-banner ${st.privacyMode || hasErr ? 'is-warn' : anyOn ? 'is-ok' : ''}`;
    if (st.privacyMode) {
      banner.textContent = '隐私模式已开启：截屏、环形录屏与前台标题上下文均已强制锁定静默。';
    } else if (hasErr) {
      banner.textContent = `按需截屏：${st.config.screenVisionEnabled ? '已开启' : '已关闭'} · 环形录屏异常（${st.recorderError}）`;
    } else {
      const recText = st.config.rollingVideoEnabled
        ? (st.recorderActive
            ? (st.recorderRunning === false
                ? `环形录屏启动中（${st.config.videoDurationSec}s @ ${st.config.videoFps}fps）`
                : `环形录屏运行中（${st.config.videoDurationSec}s @ ${st.config.videoFps}fps）`)
            : `环形录屏暂挂（${st.pausedReason ?? '等待就绪'}）`)
        : '环形录屏已关闭';
      banner.textContent = `按需截屏：${st.config.screenVisionEnabled ? '已开启' : '已关闭'} · ${recText}`;
    }
    detailLine.textContent = `当前主模型视频支持：${st.modelAcceptsVideo ? '原生视频直传（video/webm）' : '自动抽取 4–6 张关键帧降级（image/jpeg）'}`;
    renderSensitive(st.config.sensitivePatterns ?? []);
  }

  async function sync(): Promise<void> {
    if (inFlightActions > 0) return;
    try {
      const st = await invokePanel<VisionStatusView>(BRAIN_PAGE, 'vision', 'status', [], opts);
      if (!signal.aborted && inFlightActions === 0) applyStatus(st);
    } catch (err) {
      if (!signal.aborted) banner.textContent = `屏幕视觉状态加载失败：${errText(err)}`;
    }
  }

  return { el: sheet.el, sync };
}
