/**
 * Dedicated top-level sidebar page: 「情感与记忆」 (`#/companion`)
 * Focused strictly on the 3 cohesive companion mind subsystems:
 * 1. 记忆工坊 (4-Layer Memory Workshop)
 * 2. 表达与防崩 (Anti-Slop / Habitual Radar / Directives / Weekly Review)
 * 3. 主动陪伴 (4-State Scene-Aware Proactive Companion)
 *
 * Workspace Git Snapshots live in a native `ui.drawer` launched from the titlebar action button,
 * keeping the page clean and uncluttered.
 */
import type { Page, PageContext } from '../../base/page.ts';
import { sectionTabs } from '../../base/ui/section-tabs.ts';
import { intro } from '../intro.ts';
import { buildExpressionTab } from './expression-tab.ts';
import { buildMemoryTab } from './memory-tab.ts';
import { buildProactiveTab } from './proactive-tab.ts';
import { makeRowBuilder, outlineButton } from './shared.ts';
import { openSnapshotsDrawer } from './snapshots-drawer.ts';

async function mount(ctx: PageContext): Promise<void> {
  const { ui, root, signal } = ctx;
  root.classList.add('home', 'companion-brain-page');

  const row = makeRowBuilder(ui);
  const memoryTab = buildMemoryTab(ctx, row);
  const expressionTab = buildExpressionTab(ctx, row);
  const proactiveTab = buildProactiveTab(ctx, row);

  const snapshotsBtn = outlineButton(ui, '工作区快照', () => {
    openSnapshotsDrawer(ctx, snapshotsBtn, () => memoryTab.sync());
  });
  snapshotsBtn.title = '查看本地 Git 版本快照与一键安全回滚';

  const heading = intro(ui, '情感与记忆', {
    desc: '四层科学记忆、表达防崩守护与四态场景主动陪伴。',
    actions: [snapshotsBtn],
  });
  root.append(heading, memoryTab.el, expressionTab.el, proactiveTab.el);

  heading.append(sectionTabs(root.ownerDocument, signal, root, [
    { value: 'memory', label: '记忆工坊', el: memoryTab.el },
    { value: 'expression', label: '表达与防崩', el: expressionTab.el },
    { value: 'proactive', label: '主动陪伴', el: proactiveTab.el },
  ]).el);

  const syncAll = async () => {
    await Promise.all([
      memoryTab.sync(),
      expressionTab.sync(),
      proactiveTab.sync(),
    ]);
  };

  await syncAll();
  ctx.lifecycle.interval(() => {
    if (!root.ownerDocument.hidden) void syncAll();
  }, 10_000);
}

export const companionPage: Page = {
  route: 'companion',
  label: '情感与记忆',
  icon: 'sparkles',
  mount,
};
