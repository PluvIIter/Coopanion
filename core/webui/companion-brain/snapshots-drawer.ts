/**
 * Drawer for Workspace Git Snapshots & Reversible Rollback, opened from the
 * Memory Workshop panel via `ctx.ui.drawer(...)` and `ctx.invoke(...)`.
 */
import type { Disposable, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import {
  emptyInline,
  errText,
  fmtTime,
  outlineButton,
  runLocked,
  type GitSnapshotHistoryView,
} from './shared.ts';
import type { CompanionStrings } from './strings.ts';

export function openSnapshotsDrawer(
  ctx: WebUiPanelContext,
  t: CompanionStrings,
  onAfterRollback: () => Promise<void>,
): Disposable {
  const { ui, signal, language } = ctx;
  const formatTime = (iso: string | null | undefined) => fmtTime(iso, language, t.neverRun);
  const body = ui.h('div', 'companion-drawer-body');
  body.append(ui.h('p', 'home-note', t.snapDrawerIntro));

  const statusLine = ui.msgline('');
  let rollingBack = false;
  let closed = false;
  const rollbackBtns: HTMLButtonElement[] = [];

  const handle = ui.drawer(t.snapDrawerTitle, body);
  const attached = body.isConnected;
  const isClosed = () => closed || signal.aborted || (attached && !body.isConnected);

  const refreshBtn = outlineButton(ui, t.snapRefresh, () => void runLocked(ui, [refreshBtn], () => load()));
  const topBar = ui.rowbar();
  topBar.append(refreshBtn, statusLine);

  const tagsHead = ui.section(t.snapTagsSection);
  const tagsList = ui.h('div', 'companion-card-list');
  const commitsHead = ui.section(t.snapCommitsSection);
  const commitsList = ui.h('div', 'companion-card-list');

  body.append(topBar, tagsHead, tagsList, commitsHead, commitsList);

  const doRollback = async (rev: string, label: string, btn: { disabled: boolean }) => {
    if (rollingBack || isClosed()) return;
    const yes = await ui.confirm({
      title: t.snapRollbackTitle(label),
      body: t.snapRollbackBody,
      danger: true,
    });
    if (!yes || isClosed() || rollingBack) return;
    rollingBack = true;
    for (const b of rollbackBtns) b.disabled = true;
    statusLine.classList.remove('bad');
    statusLine.textContent = t.snapRollingBack(label);
    try {
      const res = await runLocked(ui, [btn, refreshBtn], () =>
        ctx.invoke<{ ok: boolean; hash?: string; error?: string }>('gitRollback', [rev]),
      );
      if (res.ok) {
        if (!isClosed()) {
          statusLine.textContent = t.snapRolledBack(label, res.hash ?? 'done');
          ui.toast(t.snapRolledBackToast(label), 'ok');
          await Promise.all([load(true), onAfterRollback()]);
        } else {
          await onAfterRollback();
        }
      } else if (!isClosed()) {
        statusLine.classList.add('bad');
        statusLine.textContent = t.snapRollbackFailed(res.error ?? t.unknownError);
      }
    } catch (err) {
      if (!isClosed()) {
        statusLine.classList.add('bad');
        statusLine.textContent = t.snapRollbackFailed(errText(err));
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
      tagsList.append(emptyInline(ui, t.snapGitUnavailable));
      commitsList.append(emptyInline(ui, t.snapNoRecords));
      return;
    }
    if (!history.tags.length) {
      tagsList.append(emptyInline(ui, t.snapNoTags));
    } else {
      for (const tag of history.tags) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        head.append(ui.h('div', 'companion-item-text', `${tag.name}${tag.message ? ` — ${tag.message}` : ''}`));
        const btn = outlineButton(ui, t.snapRollbackBtn, () => void doRollback(tag.name, t.snapTagLabel(tag.name), btn));
        btn.disabled = rollingBack;
        rollbackBtns.push(btn);
        head.append(btn);
        const meta = ui.h('div', 'companion-item-meta');
        meta.append(ui.chip(tag.hash, 'accent'), ui.h('span', null, formatTime(tag.date)));
        item.append(head, meta);
        tagsList.append(item);
      }
    }
    if (!history.commits.length) {
      commitsList.append(emptyInline(ui, t.snapNoCommits));
    } else {
      history.commits.forEach((c, idx) => {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        head.append(ui.h('div', 'companion-item-text', c.message || t.snapNoCommitMsg));
        if (idx === 0) {
          head.append(ui.pill(t.snapCurrentVersion, 'on'));
        } else {
          const btn = outlineButton(ui, t.snapRollbackBtn, () => void doRollback(c.fullHash || c.hash, c.hash, btn));
          btn.disabled = rollingBack;
          rollbackBtns.push(btn);
          head.append(btn);
        }
        const meta = ui.h('div', 'companion-item-meta');
        meta.append(ui.chip(c.hash), ui.h('span', null, c.author), ui.h('span', null, formatTime(c.date)));
        item.append(head, meta);
        commitsList.append(item);
      });
    }
  };

  const load = async (allowDuringRollback = false) => {
    if ((!allowDuringRollback && rollingBack) || isClosed()) return;
    try {
      const history = await ctx.invoke<GitSnapshotHistoryView>('gitHistory');
      if (!isClosed()) {
        if (statusLine.classList.contains('bad')) {
          statusLine.classList.remove('bad');
          statusLine.textContent = '';
        }
        render(history);
      }
    } catch (err) {
      if (!isClosed()) {
        statusLine.classList.add('bad');
        statusLine.textContent = t.snapLoadFailed(errText(err));
      }
    }
  };

  void load();

  return {
    dispose() {
      closed = true;
      handle.dispose();
    },
  };
}
