/**
 * Console panel bundle for `world:companion-brain` (`memory`, `expression`, `proactive`, `tiers`),
 * built by `scripts/stage.ts` into `build/panels/companion-brain/`.
 *
 * Displays live real-time metrics from each subsystem AND provides a direct one-click
 * navigation button into the dedicated 「情感与记忆」 (`#/companion`) / 「辅助模型」 (`#/models`) sidebar pages.
 */
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';

function jumpBar(
  ctx: Parameters<WebUiPanel['mount']>[0],
  summaryEl: HTMLElement,
  buttonLabel: string,
  targetHash: string,
): HTMLElement {
  const bar = ctx.ui.h('div', 'companion-panel-jump');
  bar.style.display = 'flex';
  bar.style.alignItems = 'center';
  bar.style.justifyContent = 'space-between';
  bar.style.gap = '12px';
  bar.style.flexWrap = 'wrap';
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
        const s = snap?.stats;
        const on = snap?.config?.enabled !== false ? '运行中' : '已暂停';
        summary.textContent = s
          ? `状态：${on} · 日志 ${s.journalCount ?? 0} · 事实 ${s.activeFacts ?? 0} · 常驻 ${s.livePinned ?? 0} · 反思 ${s.activeReflections ?? 0} · 印象 ${s.activePersona ?? 0} · 待审矛盾 ${s.openContradictions ?? 0}`
          : `状态：${on}`;
      } catch {
        if (!ctx.signal.aborted) summary.textContent = '记忆工坊已挂载，可点击右侧按钮进入完整管理页。';
      }
    };
    void refresh();
    ctx.interval(() => { if (!ctx.root.ownerDocument.hidden) void refresh(); }, 10000);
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
        summary.textContent = `反套话启用 ${snap?.slopStats?.activeTotal ?? 0} 条 · 用户禁令 ${snap?.directives?.length ?? 0} 条 · 规避口头禅 ${snap?.avoidPhrases?.length ?? 0} 个 · 自省提醒 ${snap?.behaviorNotes?.length ?? 0} 条`;
      } catch {
        if (!ctx.signal.aborted) summary.textContent = '表达守卫已挂载，可点击右侧按钮进行管理。';
      }
    };
    void refresh();
    ctx.interval(() => { if (!ctx.root.ownerDocument.hidden) void refresh(); }, 10000);
  },
};

const proactivePanel: WebUiPanel = {
  mount(ctx) {
    const card = ctx.ui.sheet({
      title: '主动陪伴',
      desc: '免打扰时段、全屏避让、隐私边界、指数退避冷却与三层防复读门控。',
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
        const on = st?.config?.enabled ? '已开启' : '已关闭';
        const priv = st?.config?.privacyMode ? '隐私模式开' : '前台标题感知开';
        summary.textContent = `主动陪伴：${on}（${priv}）· 连续未回复 ${st?.unansweredStreak ?? 0} 次 · 当前冷却 ${st?.effectiveCooldownMinutes ?? 0} 分钟`;
      } catch {
        if (!ctx.signal.aborted) summary.textContent = '主动陪伴引擎已挂载，可点击右侧按钮进行管理。';
      }
    };
    void refresh();
    ctx.interval(() => { if (!ctx.root.ownerDocument.hidden) void refresh(); }, 10000);
  },
};

const tiersPanel: WebUiPanel = {
  mount(ctx) {
    const card = ctx.ui.sheet({
      title: '辅助模型',
      desc: '按职责分配记忆整理、轻量判定与可选在线向量模型，默认直接复用主模型。',
    });
    const summary = ctx.ui.msgline('正在加载辅助模型配置…');
    card.body.append(jumpBar(ctx, summary, '打开「辅助模型」配置页', '#/models'));
    ctx.root.appendChild(card.el);

    const fmtChat = (t?: { mode?: string; model?: string }) => (
      t?.mode === 'custom' ? `自定义(${t.model || '未填'})` : '跟随主模型'
    );
    const refresh = async () => {
      try {
        const view = await ctx.invoke<{
          primary?: { available?: boolean; model?: string };
          memory?: { mode?: string; model?: string };
          recognition?: { mode?: string; model?: string };
          embedding?: { enabled?: boolean; model?: string };
        }>('get');
        if (ctx.signal.aborted) return;
        const emb = view?.embedding?.enabled ? `在线向量(${view.embedding.model || '已启'})` : 'BM25 纯关键词';
        summary.textContent = `记忆：${fmtChat(view?.memory)} · 判定：${fmtChat(view?.recognition)} · 召回：${emb}`;
      } catch {
        if (!ctx.signal.aborted) summary.textContent = '辅助模型配置已挂载，可点击右侧按钮进入完整配置页。';
      }
    };
    void refresh();
    ctx.interval(() => { if (!ctx.root.ownerDocument.hidden) void refresh(); }, 10000);
  },
};

const visionPanel: WebUiPanel = {
  mount(ctx) {
    const card = ctx.ui.sheet({
      title: '屏幕视觉与录屏',
      desc: '只读按需截屏与后台内存环形录屏（与键鼠操控解耦，自动避让密码/银行等敏感窗口）。',
    });
    const summary = ctx.ui.msgline('正在加载屏幕视觉状态…');
    card.body.append(jumpBar(ctx, summary, '打开「情感与记忆」配置', '#/companion'));
    ctx.root.appendChild(card.el);

    const refresh = async () => {
      try {
        const st = await ctx.invoke<{
          config?: { screenVisionEnabled?: boolean; rollingVideoEnabled?: boolean; videoDurationSec?: number; videoFps?: number };
          recorderActive?: boolean;
          recorderError?: string | null;
          modelAcceptsVideo?: boolean;
        }>('status');
        if (ctx.signal.aborted) return;
        const shot = st?.config?.screenVisionEnabled ? '按需截屏开' : '按需截屏关';
        const rec = st?.config?.rollingVideoEnabled
          ? (st.recorderError ? `环形录屏异常(${st.recorderError})` : st.recorderActive ? `环形录屏运行中(${st.config.videoDurationSec ?? 15}s @ ${st.config.videoFps ?? 2}fps)` : '环形录屏已暂停')
          : '环形录屏关';
        const mode = st?.modelAcceptsVideo ? '原生视频直传' : '自动关键帧降级';
        summary.textContent = `${shot} · ${rec} · 当前模型：${mode}`;
      } catch {
        if (!ctx.signal.aborted) summary.textContent = '屏幕视觉模块已挂载，可点击右侧按钮进入管理页。';
      }
    };
    void refresh();
    ctx.interval(() => { if (!ctx.root.ownerDocument.hidden) void refresh(); }, 10000);
  },
};

const ttsPanel: WebUiPanel = {
  mount(ctx) {
    const card = ctx.ui.sheet({
      title: '语音合成 (TTS)',
      desc: '低延迟流式切句并发语音合成（支持 OpenAI 兼容中转 / 本地 GPT-SoVITS・Fish-Speech 网关与免费 Edge-TTS）。',
    });
    const summary = ctx.ui.msgline('正在加载语音合成状态…');
    card.body.append(jumpBar(ctx, summary, '打开「情感与记忆」配置', '#/companion'));
    ctx.root.appendChild(card.el);

    const refresh = async () => {
      try {
        const st = await ctx.invoke<{
          config?: { mode?: string; openai?: { voice?: string }; edge?: { voice?: string } };
        }>('status');
        if (ctx.signal.aborted) return;
        const m = st?.config?.mode;
        summary.textContent = m === 'openai_compat'
          ? `OpenAI 兼容接口（音色：${st?.config?.openai?.voice || '默认'}）`
          : m === 'edge_tts'
            ? `免费 Edge-TTS（音色：${st?.config?.edge?.voice || '晓晓'}）`
            : m === 'muted'
              ? '完全静音（桌宠对话音效已关闭）'
              : '语音合成已关闭（使用桌宠默认音效）';
      } catch {
        if (!ctx.signal.aborted) summary.textContent = '语音合成模块已挂载，可点击右侧按钮进行试听与配置。';
      }
    };
    void refresh();
    ctx.interval(() => { if (!ctx.root.ownerDocument.hidden) void refresh(); }, 10000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    memory: memoryPanel,
    expression: expressionPanel,
    proactive: proactivePanel,
    vision: visionPanel,
    tts: ttsPanel,
    tiers: tiersPanel,
  },
};

export default bundle;
