/**
 * Native drawer for Workspace Git Snapshots & Reversible Rollback, opened from the
 * titlebar action button on 「情感与记忆」 (`#/companion`) instead of occupying a top-level tab.
 */
import type { GitSnapshotHistoryView } from '../../../core/companion-world.ts';
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';
import { BRAIN_PAGE, emptyInline, errText, fmtTime, outlineButton, runLocked } from './shared.ts';

let activeDrawerClose: (() => void) | null = null;

export function openSnapshotsDrawer(
  ctx: PageContext,
  opener: HTMLElement,
  onAfterRollback: () => Promise<void>,
): void {
  if (activeDrawerClose) {
    activeDrawerClose();
    activeDrawerClose = null;
  }
  const { ui, signal } = ctx;
  const opts = { signal };
  const body = ui.h('div', 'companion-drawer-body');
  body.append(
    ui.h('p', 'home-note', '人格设定与记忆投影的每次自动落盘都受本地 Git 版本保护；回滚前会自动保存当前状态，随时可再切回。'),
  );

  const statusLine = ui.msgline('');
  let rollingBack = false;
  let closed = false;
  const rollbackBtns: HTMLButtonElement[] = [];

  const refreshBtn = outlineButton(ui, '刷新快照', () => void runLocked(ui, [refreshBtn], () => load()));
  const topBar = ui.rowbar();
  topBar.append(refreshBtn, statusLine);

  const tagsHead = ui.section('版本标签');
  const tagsList = ui.h('div', 'companion-card-list');
  const commitsHead = ui.section('近期自动快照');
  const commitsList = ui.h('div', 'companion-card-list');

  body.append(topBar, tagsHead, tagsList, commitsHead, commitsList);

  const doRollback = async (rev: string, label: string, btn: { disabled: boolean }) => {
    if (rollingBack || closed) return;
    const yes = await ui.confirm({
      title: `回滚工作区到 ${label}？`,
      body: '这会将人格设定与记忆快照文件精确还原到该版本，并在回滚前自动提交一份当前状态作为安全备份。',
      danger: true,
    });
    if (!yes || signal.aborted || closed || rollingBack) return;
    rollingBack = true;
    for (const b of rollbackBtns) b.disabled = true;
    statusLine.classList.remove('bad');
    statusLine.textContent = `正在回滚到 ${label}…`;
    try {
      const res = await runLocked(ui, [btn, refreshBtn], () =>
        invokePanel<{ ok: boolean; hash?: string; error?: string }>(BRAIN_PAGE, 'memory', 'gitRollback', [rev], opts),
      );
      if (signal.aborted || closed) return;
      if (res.ok) {
        statusLine.textContent = `已回滚至 ${label}（安全提交：${res.hash ?? 'done'}）。`;
        ui.toast(`已回滚至 ${label}`, 'ok');
        await Promise.all([load(true), onAfterRollback()]);
      } else {
        statusLine.classList.add('bad');
        statusLine.textContent = `回滚失败：${res.error ?? '未知错误'}`;
      }
    } catch (err) {
      if (!signal.aborted && !closed) {
        statusLine.classList.add('bad');
        statusLine.textContent = `回滚失败：${errText(err)}`;
      }
    } finally {
      rollingBack = false;
      for (const b of rollbackBtns) b.disabled = false;
    }
  };

  const render = (history: GitSnapshotHistoryView) => {
    tagsList.replaceChildren();
    commitsList.replaceChildren();
    rollbackBtns.length = 0;
    if (!history.available) {
      tagsList.append(emptyInline(ui, '当前工作区未启用 Git 快照（系统未检测到 git 或尚未初始化仓库）'));
      commitsList.append(emptyInline(ui, '暂无快照记录'));
      return;
    }
    if (!history.tags.length) {
      tagsList.append(emptyInline(ui, '暂无里程碑标签'));
    } else {
      for (const t of history.tags) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        head.append(ui.h('div', 'companion-item-text', `${t.name}${t.message ? ` — ${t.message}` : ''}`));
        const btn = outlineButton(ui, '回滚', () => void doRollback(t.name, `标签 ${t.name}`, btn));
        btn.disabled = rollingBack;
        rollbackBtns.push(btn);
        head.append(btn);
        const meta = ui.h('div', 'companion-item-meta');
        meta.append(ui.chip(t.hash, 'accent'), ui.h('span', null, fmtTime(t.date)));
        item.append(head, meta);
        tagsList.append(item);
      }
    }
    if (!history.commits.length) {
      commitsList.append(emptyInline(ui, '暂无快照提交记录'));
    } else {
      history.commits.forEach((c, idx) => {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        head.append(ui.h('div', 'companion-item-text', c.message || '(无提交说明)'));
        if (idx === 0) {
          head.append(ui.pill('当前版本', 'on'));
        } else {
          const btn = outlineButton(ui, '回滚', () => void doRollback(c.fullHash || c.hash, c.hash, btn));
          btn.disabled = rollingBack;
          rollbackBtns.push(btn);
          head.append(btn);
        }
        const meta = ui.h('div', 'companion-item-meta');
        meta.append(ui.chip(c.hash), ui.h('span', null, c.author), ui.h('span', null, fmtTime(c.date)));
        item.append(head, meta);
        commitsList.append(item);
      });
    }
  };

  const load = async (allowDuringRollback = false) => {
    if ((!allowDuringRollback && rollingBack) || closed) return;
    try {
      const history = await invokePanel<GitSnapshotHistoryView>(BRAIN_PAGE, 'memory', 'gitHistory', [], opts);
      if (!signal.aborted && !closed) {
        if (statusLine.classList.contains('bad')) {
          statusLine.classList.remove('bad');
          statusLine.textContent = '';
        }
        render(history);
      }
    } catch (err) {
      if (!signal.aborted && !closed) {
        statusLine.classList.add('bad');
        statusLine.textContent = `加载快照失败：${errText(err)}`;
      }
    }
  };

  const handle = ui.drawer('工作区快照与回滚', body);
  const doc = ctx.root.ownerDocument;
  let observer: MutationObserver | null = null;
  const markClosed = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', closeDrawer);
    observer?.disconnect();
    observer = null;
    if (activeDrawerClose === closeDrawer) activeDrawerClose = null;
    if (opener.isConnected) {
      try { opener.focus(); } catch { /* ignore */ }
    }
  };
  const closeDrawer = () => {
    markClosed();
    handle.dispose();
  };
  activeDrawerClose = closeDrawer;
  if (typeof MutationObserver !== 'undefined' && doc.body) {
    observer = new MutationObserver(() => {
      if (!body.isConnected) markClosed();
    });
    observer.observe(doc.body, { childList: true, subtree: true });
  }
  signal.addEventListener('abort', closeDrawer, { once: true });
  void load();
}
