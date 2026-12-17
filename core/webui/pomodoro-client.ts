/**
 * Console panel bundle for `world:pomodoro`, built by `scripts/stage.ts` into `build/panels/pomodoro/`.
 */
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';

const PHASE_LABELS: Record<string, string> = {
  idle: '空闲待机',
  focus: '专注中',
  short_break: '短休息',
  long_break: '长休息',
  paused: '已暂停',
};

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

const pomodoroPanel: WebUiPanel = {
  mount(ctx) {
    const card = ctx.ui.sheet({
      title: '番茄时钟',
      desc: '可插拔专注计时插件：专注期通过 FocusSignalBus 自动进入深度工作免打扰，结束后温和提醒休息。',
    });
    const summary = ctx.ui.msgline('正在加载番茄时钟状态…');
    const bar = ctx.ui.h('div', 'companion-panel-jump');
    bar.style.display = 'flex';
    bar.style.alignItems = 'center';
    bar.style.justifyContent = 'space-between';
    bar.style.gap = '12px';
    bar.style.flexWrap = 'wrap';
    bar.style.marginTop = '10px';
    const goBtn = ctx.ui.button('打开「情感与记忆」插件页', {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        const win = ctx.root.ownerDocument.defaultView;
        if (win) win.location.hash = '#/companion';
      },
    });
    bar.append(summary, goBtn);
    card.body.append(bar);
    ctx.root.appendChild(card.el);

    const refresh = async () => {
      try {
        const st = await ctx.invoke<{
          config?: { enabled?: boolean };
          phase?: string;
          remainingSeconds?: number;
          today?: { completedFocus?: number; focusedMinutes?: number };
          week?: { completedFocus?: number; focusedMinutes?: number };
        }>('status');
        if (ctx.signal.aborted) return;
        const on = st?.config?.enabled ? '已开启' : '已关闭';
        const phase = PHASE_LABELS[st?.phase ?? 'idle'] ?? '空闲';
        const clk = st?.phase && st.phase !== 'idle' ? ` (${fmtClock(st.remainingSeconds ?? 0)})` : '';
        summary.textContent = `状态：${on} · ${phase}${clk} · 今日 ${st?.today?.completedFocus ?? 0} 轮 (${st?.today?.focusedMinutes ?? 0} 分钟) · 近7天 ${st?.week?.completedFocus ?? 0} 轮`;
      } catch {
        if (!ctx.signal.aborted) summary.textContent = '番茄时钟插件已挂载，可点击右侧按钮进入完整配置页。';
      }
    };
    void refresh();
    ctx.interval(() => { if (!ctx.root.ownerDocument.hidden) void refresh(); }, 5000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    pomodoro: pomodoroPanel,
  },
};

export default bundle;
