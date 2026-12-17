/**
 * Console panel bundle for `world:companion-brain` (`memory`, `expression`, `proactive`),
 * built by `scripts/stage.ts` into `build/panels/companion-brain/`.
 *
 * Strictly scoped to the 3 companion mind modules — Vision, TTS, and Auxiliary Tiers live in
 * their own independent Worlds (`world:screen-vision`, `world:tts`, `world:coopanion`).
 */
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';

function jumpBar(
  ctx: Parameters<WebUiPanel['mount']>[0],
  summaryEl: HTMLElement,
  buttonLabel: string,
  targetHash: string,
): HTMLElement {
  const bar = ctx.ui.rowbar();
  bar.style.justifyContent = 'space-between';
  bar.style.marginTop = '10px';
  const goBtn = ctx.ui.button(buttonLabel, {
    size: 'sm',
    variant: 'primary',
    onClick: () => {
      const win = ctx.root.ownerDocument.defaultView;
      if (win) win.location.hash = targetHash;
    },
  });
  bar.append(summaryEl, goBtn);
  return bar;
}

const memoryPanel: WebUiPanel = {
  mount(ctx) {
    const card = ctx.ui.sheet({
      title: '记忆工坊',
      desc: '四层科学记忆引擎（日志 → 原子事实 → 反思 → 长期印象 / 常驻事项 / Git 快照）。',
    });
    const summary = ctx.ui.msgline('正在加载实时记忆概览…');
    card.body.append(jumpBar(ctx, summary, '打开「情感与记忆」管理页', '#/companion'));
    ctx.root.appendChild(card.el);

    const refresh = async () => {
      try {
        const snap = await ctx.invoke<{
          config?: { enabled?: boolean; powerfulMemory?: boolean };
          stats?: {
            journalCount?: number;
            activeFacts?: number;
            livePinned?: number;
            activeReflections?: number;
            activePersona?: number;
            openContradictions?: number;
          };
        }>('snapshot');
        if (ctx.signal.aborted) return;
        summary.classList.remove('bad');
        const s = snap?.stats;
        const on = snap?.config?.enabled !== false ? '运行中' : '已暂停';
        summary.textContent = s
          ? `状态：${on} · 日志 ${s.journalCount ?? 0} · 事实 ${s.activeFacts ?? 0} · 常驻 ${s.livePinned ?? 0} · 反思 ${s.activeReflections ?? 0} · 印象 ${s.activePersona ?? 0} · 待审矛盾 ${s.openContradictions ?? 0}`
          : `状态：${on}`;
      } catch (err) {
        if (!ctx.signal.aborted) {
          summary.classList.add('bad');
          summary.textContent = `加载记忆概览失败：${err instanceof Error ? err.message : String(err)}`;
        }
      }
    };
    void refresh();
    ctx.interval(() => { if (!ctx.root.ownerDocument.hidden) void refresh(); }, 10_000);
  },
};

const expressionPanel: WebUiPanel = {
  mount(ctx) {
    const card = ctx.ui.sheet({
      title: '表达与防崩',
      desc: '64 条内置中英文反套话规则、口头禅雷达、用户禁令与代码核验行为自省。',
    });
    const summary = ctx.ui.msgline('正在加载表达守护状态…');
    card.body.append(jumpBar(ctx, summary, '打开「情感与记忆」配置', '#/companion'));
    ctx.root.appendChild(card.el);

    const refresh = async () => {
      try {
        const snap = await ctx.invoke<{
          directives?: unknown[];
          avoidPhrases?: unknown[];
          behaviorNotes?: unknown[];
          slopStats?: { activeTotal?: number; builtinTotal?: number; customTotal?: number };
        }>('snapshot');
        if (ctx.signal.aborted) return;
        summary.classList.remove('bad');
        summary.textContent = `反套话启用 ${snap?.slopStats?.activeTotal ?? 0} 条 · 用户禁令 ${snap?.directives?.length ?? 0} 条 · 规避口头禅 ${snap?.avoidPhrases?.length ?? 0} 个 · 自省提醒 ${snap?.behaviorNotes?.length ?? 0} 条`;
      } catch (err) {
        if (!ctx.signal.aborted) {
          summary.classList.add('bad');
          summary.textContent = `加载表达状态失败：${err instanceof Error ? err.message : String(err)}`;
        }
      }
    };
    void refresh();
    ctx.interval(() => { if (!ctx.root.ownerDocument.hidden) void refresh(); }, 10_000);
  },
};

const proactivePanel: WebUiPanel = {
  mount(ctx) {
    const card = ctx.ui.sheet({
      title: '主动陪伴',
      desc: '免打扰时段、四态场景感知、隐私边界、指数退避冷却与三层防复读门控。',
    });
    const summary = ctx.ui.msgline('正在加载主动陪伴状态…');
    card.body.append(jumpBar(ctx, summary, '打开「情感与记忆」配置', '#/companion'));
    ctx.root.appendChild(card.el);

    const refresh = async () => {
      try {
        const st = await ctx.invoke<{
          config?: { enabled?: boolean; privacyMode?: boolean };
          unansweredStreak?: number;
          effectiveCooldownMinutes?: number;
        }>('status');
        if (ctx.signal.aborted) return;
        summary.classList.remove('bad');
        const on = st?.config?.enabled ? '已开启' : '已关闭';
        const priv = st?.config?.privacyMode ? '隐私模式开' : '场景感知开';
        summary.textContent = `主动陪伴：${on}（${priv}）· 连续未回复 ${st?.unansweredStreak ?? 0} 次 · 当前冷却 ${st?.effectiveCooldownMinutes ?? 0} 分钟`;
      } catch (err) {
        if (!ctx.signal.aborted) {
          summary.classList.add('bad');
          summary.textContent = `加载主动陪伴状态失败：${err instanceof Error ? err.message : String(err)}`;
        }
      }
    };
    void refresh();
    ctx.interval(() => { if (!ctx.root.ownerDocument.hidden) void refresh(); }, 10_000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    memory: memoryPanel,
    expression: expressionPanel,
    proactive: proactivePanel,
  },
};

export default bundle;
