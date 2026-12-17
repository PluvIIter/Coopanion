/**
 * Dedicated top-level sidebar page: 「情感与记忆」 (`#/companion`)
 * Hosts all companion tabs cleanly separated from 「习惯」:
 * 1. 记忆工坊 (Memory Workshop)
 * 2. 表达与防崩 (Expression Guard)
 * 3. 主动陪伴 (Proactive Engine)
 * 4. 屏幕视觉 (Screen Vision & Rolling Video)
 * 5. 语音合成 (Streaming TTS)
 * 6. 搜索与番茄钟 (Built-in World Plugins)
 * 7. 工作区快照与回滚 (Git Snapshots)
 */
import type { Page, PageContext } from '../../base/page.ts';
import { sectionTabs } from '../../base/ui/section-tabs.ts';
import { intro } from '../intro.ts';
import { buildExpressionTab } from './expression-tab.ts';
import { buildMemoryTab } from './memory-tab.ts';
import { buildPluginsTab } from './plugins-tab.ts';
import { buildProactiveTab } from './proactive-tab.ts';
import { makeRowBuilder } from './shared.ts';
import { buildSnapshotsTab } from './snapshots-tab.ts';
import { buildTtsTab } from './tts-tab.ts';
import { buildVisionTab } from './vision-tab.ts';

async function mount(ctx: PageContext): Promise<void> {
  const { ui, root, signal } = ctx;
  root.classList.add('home', 'companion-brain-page');

  const heading = intro(ui, '情感与记忆', {
    desc: '四层科学记忆、表达防崩、四态场景主动陪伴、屏幕视觉录屏、流式语音合成、联网搜索/番茄钟插件与 Git 安全快照。',
  });
  root.append(heading);

  const row = makeRowBuilder(ui);
  const memoryTab = buildMemoryTab(ctx, row);
  const expressionTab = buildExpressionTab(ctx, row);
  const proactiveTab = buildProactiveTab(ctx, row);
  const visionTab = buildVisionTab(ctx, row);
  const ttsTab = buildTtsTab(ctx, row);
  const pluginsTab = buildPluginsTab(ctx, row);
  const snapshotsTab = buildSnapshotsTab(ctx, row, () => memoryTab.sync());

  root.append(memoryTab.el, expressionTab.el, proactiveTab.el, visionTab.el, ttsTab.el, pluginsTab.el, snapshotsTab.el);

  heading.append(sectionTabs(root.ownerDocument, signal, root, [
    { value: 'memory', label: '记忆工坊', el: memoryTab.el },
    { value: 'expression', label: '表达与防崩', el: expressionTab.el },
    { value: 'proactive', label: '主动陪伴', el: proactiveTab.el },
    { value: 'vision', label: '屏幕视觉', el: visionTab.el },
    { value: 'tts', label: '语音合成', el: ttsTab.el },
    { value: 'plugins', label: '搜索与番茄钟', el: pluginsTab.el },
    { value: 'snapshots', label: '快照与回滚', el: snapshotsTab.el },
  ]).el);

  // Refresh Git history lazily when the user navigates to the Snapshots section (never poll git.exe on a timer)
  snapshotsTab.el.addEventListener('focus', () => void snapshotsTab.sync(), { signal });

  const syncLiveTabs = async () => {
    await Promise.all([
      memoryTab.sync(),
      expressionTab.sync(),
      proactiveTab.sync(),
      visionTab.sync(),
      ttsTab.sync(),
      pluginsTab.sync(),
    ]);
  };

  await Promise.all([syncLiveTabs(), snapshotsTab.sync()]);
  ctx.lifecycle.interval(() => {
    if (!root.ownerDocument.hidden) void syncLiveTabs();
  }, 10_000);
}

export const companionPage: Page = {
  route: 'companion',
  label: '情感与记忆',
  icon: 'sparkles',
  mount,
};
