/**
 * Console panel bundle for `world:web-search`, built by `scripts/stage.ts` into `build/panels/web-search/`.
 */
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';

const ENGINE_LABELS: Record<string, string> = {
  gemini_google: 'Gemini 原生 Google 搜索',
  deepseek_search: 'DeepSeek / 中转联网',
  tavily: 'Tavily API',
  bocha: '博查（Bocha）',
  searxng: '自建 SearXNG',
};

const searchPanel: WebUiPanel = {
  mount(ctx) {
    const card = ctx.ui.sheet({
      title: '联网搜索配置',
      desc: '可插拔联网搜索插件（关闭时零工具注入、零 Token 消耗；支持 Gemini 原生 Google 搜索 / DeepSeek 联网 / Tavily / 博查 / SearXNG）。',
    });
    const summary = ctx.ui.msgline('正在加载联网搜索状态…');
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
          config?: { enabled?: boolean; engine?: string; maxResults?: number };
        }>('status');
        if (ctx.signal.aborted) return;
        const on = st?.config?.enabled ? '已开启' : '已关闭';
        const eng = ENGINE_LABELS[st?.config?.engine ?? ''] ?? (st?.config?.engine || '未配置');
        summary.textContent = `状态：${on} · 引擎：${eng} · 单次来源上限：${st?.config?.maxResults ?? 5}`;
      } catch {
        if (!ctx.signal.aborted) summary.textContent = '联网搜索插件已挂载，可点击右侧按钮进入完整配置页。';
      }
    };
    void refresh();
    ctx.interval(() => { if (!ctx.root.ownerDocument.hidden) void refresh(); }, 10000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    search: searchPanel,
  },
};

export default bundle;
