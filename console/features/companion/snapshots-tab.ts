/**
 * Tab 4: 工作区 Git 快照与一键回滚 (Workspace Git Snapshots & Reversible Rollback)
 */
import type { GitSnapshotHistoryView } from '../../../core/companion-world.ts';
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';
import { badge, BRAIN_PAGE, errText, fmtTime, runLocked, type RowBuilder } from './shared.ts';

export interface SnapshotsTabHandle {
  el: HTMLElement;
  sync(): Promise<void>;
}

export function buildSnapshotsTab(
  ctx: PageContext,
  row: RowBuilder,
  onAfterRollback: () => Promise<void>,
): SnapshotsTabHandle {
  const { ui, signal } = ctx;
  const opts = { signal };
  const sheet = ui.sheet({
    title: '工作区快照与回滚',
    desc: '人格设定（CONSTITUTION.md）、伙伴档案与记忆投影（MEMORY_SNAPSHOT.md）的每一次自动落盘都受本地 Git 版本保护，随时可安全回滚。',
  });

  const statusLine = ui.msgline('');
  let rollingBack = false;
  let lastHistoryDigest = '';
  const refreshBtn = ui.button('刷新快照列表', {
    size: 'sm',
    onClick: () => void runLocked(ui, [refreshBtn], () => sync(true)),
  });
  const tagsList = ui.h('div', 'companion-card-list');
  const commitsList = ui.h('div', 'companion-card-list');

  const topBox = ui.h('div', 'companion-switchbox');
  topBox.append(refreshBtn, statusLine);

  sheet.body.append(
    row('快照状态', topBox, '回滚前会自动创建一条安全保护提交，因此即使回滚错了也能随时切回最新状态。'),
    row('版本标签', tagsList),
    row('近期自动快照', commitsList),
  );

  const doRollback = async (rev: string, label: string, btn: { disabled: boolean }) => {
    if (rollingBack) return;
    const yes = await ui.confirm({
      title: `回滚工作区到 ${label}？`,
      body: '这会将人格设定与记忆快照文件精确还原到该版本的树状态（多余文件也会被还原清理），并在回滚前自动提交一份当前状态作为安全备份。',
      danger: true,
    });
    if (!yes || signal.aborted || rollingBack) return;
    rollingBack = true;
    statusLine.textContent = `正在回滚到 ${label}…`;
    try {
      const res = await runLocked(ui, [btn, refreshBtn], () =>
        invokePanel<{ ok: boolean; hash?: string; error?: string }>(BRAIN_PAGE, 'memory', 'gitRollback', [rev], opts),
      );
      if (signal.aborted) return;
      if (res.ok) {
        statusLine.textContent = `已成功回滚至 ${label}（安全提交：${res.hash ?? 'done'}），系统前缀已重新加载。`;
        rollingBack = false;
        await Promise.all([sync(true), onAfterRollback()]);
      } else {
        statusLine.textContent = `回滚失败：${res.error ?? '未知错误'}`;
      }
    } catch (err) {
      if (!signal.aborted) statusLine.textContent = `回滚失败：${errText(err)}`;
    } finally {
      rollingBack = false;
    }
  };

  function render(history: GitSnapshotHistoryView, force = false): void {
    const digest = JSON.stringify(history);
    if (!force && digest === lastHistoryDigest) return;
    lastHistoryDigest = digest;
    tagsList.replaceChildren();
    commitsList.replaceChildren();

    if (!history.available) {
      tagsList.append(ui.placeholder('当前工作区未启用 Git 快照（系统未检测到 git 或尚未初始化仓库）'));
      commitsList.append(ui.placeholder('暂无快照记录'));
      return;
    }

    if (!history.tags.length) {
      tagsList.append(ui.placeholder('暂无里程碑标签'));
    } else {
      for (const t of history.tags) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        head.append(ui.h('div', 'companion-item-text', `${t.name}${t.message ? ` — ${t.message}` : ''}`));
        const btn = ui.button('回滚到此标签', {
          size: 'sm',
          onClick: () => void doRollback(t.name, `标签 ${t.name}`, btn),
        });
        btn.disabled = rollingBack;
        head.append(btn);
        const meta = ui.h('div', 'companion-item-meta');
        meta.append(badge(ui, t.hash, 'accent'), ui.h('span', null, fmtTime(t.date)));
        item.append(head, meta);
        tagsList.append(item);
      }
    }

    if (!history.commits.length) {
      commitsList.append(ui.placeholder('暂无快照提交记录'));
    } else {
      history.commits.forEach((c, idx) => {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        head.append(ui.h('div', 'companion-item-text', c.message || '(无提交说明)'));
        if (idx === 0) {
          head.append(badge(ui, '当前版本', 'accent'));
        } else {
          const btn = ui.button('回滚到此版本', {
            size: 'sm',
            onClick: () => void doRollback(c.fullHash || c.hash, c.hash, btn),
          });
          btn.disabled = rollingBack;
          head.append(btn);
        }
        const meta = ui.h('div', 'companion-item-meta');
        meta.append(
          badge(ui, c.hash),
          ui.h('span', null, c.author),
          ui.h('span', null, fmtTime(c.date)),
        );
        item.append(head, meta);
        commitsList.append(item);
      });
    }
  }

  async function sync(force = false): Promise<void> {
    if (rollingBack) return;
    try {
      const history = await invokePanel<GitSnapshotHistoryView>(BRAIN_PAGE, 'memory', 'gitHistory', [], opts);
      if (!signal.aborted && !rollingBack) render(history, force);
    } catch (err) {
      if (!signal.aborted) statusLine.textContent = `加载快照历史失败：${errText(err)}`;
    }
  }

  return { el: sheet.el, sync };
}
