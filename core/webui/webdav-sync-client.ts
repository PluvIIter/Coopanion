/**
 * Native World panel for `world:webdav-sync`.
 * Configures OpenList / Nextcloud / standard WebDAV sync, uploads snapshots, and restores remotely.
 */
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type { RemoteBackupItem, WebdavTestResult } from '../webdav-client.ts';
import type {
  BackupNowResult,
  RestoreBackupResult,
  WebdavSyncConfig,
  WebdavSyncStatus,
} from '../webdav-sync.ts';
import { errText, makeRow, pickText } from './panel-helpers.ts';
import { WEBDAV_SYNC_TEXT } from './webdav-sync-strings.ts';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatIsoTime(iso: string | null | undefined, lang: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return d.toLocaleString(lang, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return d.toISOString();
  }
}

const syncPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal } = ctx;
    const t = pickText(ctx.language, WEBDAV_SYNC_TEXT);
    const row = makeRow(ui);

    const wrap = ui.h('div', 'companion-section-group companion-wide-inputs');

    /* ---------- 0. Startup Remote Update Banner (Scheme A) ---------- */
    const updateBanner = ui.sheet({ title: t.remoteUpdateBannerTitle });
    updateBanner.el.hidden = true;
    const updateMeta = ui.h('p', 'home-note', '');
    const bannerRestoreBtn = ui.button(t.restoreBtn, {
      variant: 'primary',
      size: 'sm',
      onClick: () => {
        const fn = lastStatus?.pendingRemoteUpdate?.filename;
        if (fn) void doRestore(fn);
      },
    });
    const bannerDismissBtn = ui.button(t.dismissUpdateBtn, {
      size: 'sm',
      onClick: () => {
        const fn = lastStatus?.pendingRemoteUpdate?.filename;
        if (fn) void doDismissUpdate(fn);
      },
    });
    const bannerBar = ui.rowbar();
    bannerBar.append(bannerRestoreBtn, bannerDismissBtn);
    updateBanner.body.append(updateMeta, bannerBar);

    /* ---------- 1. Connection & Actions Sheet ---------- */
    const connSheet = ui.sheet({ title: t.title, desc: t.desc });
    const statusPill = ui.pill(t.pillLoading, 'off');
    connSheet.el.querySelector(':scope > h3')?.append(statusPill);

    let lastStatus: WebdavSyncStatus | null = null;
    let loaded = false;
    let initialMount = true;
    let dirty = false;
    let clearPasswordRequested = false;
    let busy = false;
    let listing = false;
    let listSeq = 0;
    let statusSeq = 0;
    let restartingAfterRestore = false;
    let busyPollTimer: ReturnType<typeof setTimeout> | null = null;

    const clearBusyPoll = () => {
      if (busyPollTimer !== null) {
        clearTimeout(busyPollTimer);
        busyPollTimer = null;
      }
    };
    const scheduleBusyPoll = () => {
      if (busyPollTimer !== null) return;
      if (!lastStatus?.busyOp || busy || restartingAfterRestore || signal.aborted) return;
      busyPollTimer = setTimeout(() => {
        busyPollTimer = null;
        if (signal.aborted || busy || restartingAfterRestore || !lastStatus?.busyOp) return;
        const seq = ++statusSeq;
        void ctx.invoke<WebdavSyncStatus>('status').then((next) => {
          if (signal.aborted || restartingAfterRestore || seq !== statusSeq) return;
          applyStatus(next);
        }).catch(() => {
          if (seq === statusSeq) scheduleBusyPoll();
        });
      }, 2000);
    };
    signal.addEventListener('abort', clearBusyPoll, { once: true });

    const markDirty = () => {
      if (restartingAfterRestore) return;
      dirty = true;
      updateButtons();
    };

    const urlIn = ui.input({ placeholder: t.urlPlaceholder, onInput: markDirty });
    urlIn.autocomplete = 'off';
    urlIn.spellcheck = false;

    const userIn = ui.input({ placeholder: t.userPlaceholder, onInput: markDirty });
    userIn.autocomplete = 'off';

    const passIn = ui.input({
      placeholder: t.passEmptyPlaceholder,
      onInput: () => {
        clearPasswordRequested = false;
        passIn.placeholder = lastStatus?.hasPassword ? t.passKeepPlaceholder : t.passEmptyPlaceholder;
        clearPassBtn.hidden = !lastStatus?.hasPassword;
        markDirty();
      },
    });
    passIn.type = 'password';
    passIn.autocomplete = 'new-password';

    const clearPassBtn = ui.button(t.clearPassBtn, {
      size: 'sm',
      onClick: () => {
        passIn.value = '';
        passIn.placeholder = t.passClearPendingPlaceholder;
        clearPassBtn.hidden = true;
        clearPasswordRequested = true;
        markDirty();
      },
    });
    clearPassBtn.hidden = true;
    const passBar = ui.rowbar();
    passBar.style.marginBottom = '0';
    passBar.append(passIn, clearPassBtn);

    const dirIn = ui.input({ placeholder: t.remoteDirPlaceholder, onInput: markDirty });
    dirIn.autocomplete = 'off';
    dirIn.spellcheck = false;

    const actionMsg = ui.msgline('');
    actionMsg.hidden = true;
    const lastBackupMsg = ui.h('p', 'home-note', t.noBackupYet);

    const showMsg = (text: string, bad = false) => {
      actionMsg.textContent = text;
      actionMsg.className = bad ? 'msgline bad' : 'msgline';
      actionMsg.hidden = !text;
    };

    const saveBtn = ui.button(t.saveBtn, { variant: 'primary', size: 'sm', onClick: () => { void doSave(); } });
    const testBtn = ui.button(t.testBtn, { size: 'sm', onClick: () => { void doTest(); } });
    const backupBtn = ui.button(t.backupBtn, { size: 'sm', onClick: () => { void doBackup(); } });
    const actionBar = ui.rowbar();
    actionBar.style.marginTop = '12px';
    actionBar.append(saveBtn, testBtn, backupBtn);

    connSheet.body.append(
      row(t.urlLabel, urlIn, t.urlHint),
      row(t.userLabel, userIn),
      row(t.passLabel, passBar),
      row(t.remoteDirLabel, dirIn, t.remoteDirHint),
      actionBar,
      actionMsg,
      lastBackupMsg,
    );

    /* ---------- 2. Scope & Automation FoldSheet ---------- */
    const scopeSheet = ui.foldSheet('webdav-sync-scope', {
      title: t.scopeTitle,
      desc: t.scopeDesc,
      defaultOpen: false,
    });
    const chatSw = ui.checkbox(t.includeChat, { checked: true, onChange: markDirty });
    const figuresSw = ui.checkbox(t.includeFigures, { checked: true, onChange: markDirty });
    const keysSw = ui.checkbox(t.includeApiKeys, { checked: false, onChange: markDirty });
    const gitSw = ui.checkbox(t.includeGit, { checked: false, onChange: markDirty });
    const shutdownSw = ui.checkbox(t.autoShutdown, { checked: false, onChange: markDirty });
    const afterTurnSw = ui.checkbox(t.autoAfterTurn, { checked: false, onChange: markDirty });
    const onSettingsSw = ui.checkbox(t.autoOnSettings, { checked: false, onChange: markDirty });
    const checkStartupSw = ui.checkbox(t.checkOnStartup, { checked: true, onChange: markDirty });
    const autoRestoreSw = ui.checkbox(t.autoRestoreOnStartup, { checked: false, onChange: markDirty });

    const keepIn = ui.input({ type: 'number', onInput: markDirty });
    keepIn.min = '1'; keepIn.max = '30'; keepIn.step = '1'; keepIn.style.width = '90px';
    const keepBox = ui.h('div', 'companion-rangebox');
    keepBox.append(keepIn, ui.h('span', 'companion-rangeval', t.keepUnit));

    const intervalIn = ui.input({ type: 'number', onInput: markDirty });
    intervalIn.min = '0'; intervalIn.max = '1440'; intervalIn.step = '15'; intervalIn.style.width = '90px';
    const intervalBox = ui.h('div', 'companion-rangebox');
    intervalBox.append(intervalIn, ui.h('span', 'companion-rangeval', t.autoIntervalUnit));

    scopeSheet.body.append(
      row('', chatSw.el),
      row('', figuresSw.el),
      row('', keysSw.el, t.includeApiKeysHint),
      row('', gitSw.el),
      row(t.keepLabel, keepBox, t.keepHint),
      row(t.autoTitle, shutdownSw.el),
      row('', afterTurnSw.el),
      row('', onSettingsSw.el),
      row(t.autoIntervalLabel, intervalBox, t.autoIntervalHint),
      row(t.startupTitle, checkStartupSw.el),
      row('', autoRestoreSw.el, t.autoRestoreHint),
    );

    /* ---------- 3. Remote Snapshots Sheet ---------- */
    const snapSheet = ui.sheet({ title: t.snapshotsTitle, desc: t.snapshotsDesc });
    const refreshBtn = ui.button(t.refreshListBtn, { size: 'sm', onClick: () => { void loadSnapshots(); } });
    const snapBar = ui.rowbar();
    snapBar.append(refreshBtn);
    const snapMsg = ui.msgline('');
    snapMsg.hidden = true;
    const snapList = ui.h('div');
    snapSheet.body.append(snapBar, snapMsg, snapList);

    wrap.append(updateBanner.el, connSheet.el, scopeSheet.el, snapSheet.el);
    ctx.root.appendChild(wrap);

    ctx.guardLeave(() => (dirty && !restartingAfterRestore ? t.unsavedLeave : null));

    function renderStatusPill(): void {
      if (!lastStatus) return;
      if (!lastStatus.worldRunning) {
        statusPill.textContent = t.pillStopped;
        statusPill.className = 'pill off';
      } else if (lastStatus.busyOp || busy || restartingAfterRestore) {
        statusPill.textContent = t.pillBusy;
        statusPill.className = 'pill';
      } else if (!lastStatus.config.url) {
        statusPill.textContent = t.pillUnconfigured;
        statusPill.className = 'pill off';
      } else if (lastStatus.state.lastError) {
        statusPill.textContent = t.pillError;
        statusPill.className = 'pill off';
      } else {
        statusPill.textContent = t.pillReady;
        statusPill.className = 'pill on';
      }
    }

    const formInputs = [urlIn, userIn, passIn, dirIn, keepIn, intervalIn];
    const formCheckboxes = [
      chatSw.input, figuresSw.input, keysSw.input, gitSw.input,
      shutdownSw.input, afterTurnSw.input, onSettingsSw.input,
      checkStartupSw.input, autoRestoreSw.input,
    ];

    function updateButtons(): void {
      const running = Boolean(lastStatus?.worldRunning);
      const serverBusy = Boolean(lastStatus?.busyOp);
      const hasUrl = urlIn.value.trim().length > 0;
      const savedConfigured = Boolean(lastStatus?.config.url);
      const locked = !loaded || busy || restartingAfterRestore;
      saveBtn.disabled = locked;
      clearPassBtn.disabled = locked;
      testBtn.disabled = locked || !running || !hasUrl;
      backupBtn.disabled = locked || serverBusy || listing || !running || !savedConfigured || dirty;
      refreshBtn.disabled = locked || listing || !running || !savedConfigured;
      const pending = lastStatus?.pendingRemoteUpdate ?? null;
      updateBanner.el.hidden = !pending || !running || restartingAfterRestore;
      if (pending) {
        updateMeta.textContent = t.remoteUpdateBannerBody(
          pending.filename,
          formatBytes(pending.size),
          formatIsoTime(pending.lastModified, ctx.language),
        );
      }
      bannerRestoreBtn.disabled = locked || serverBusy || listing || !running || dirty;
      bannerDismissBtn.disabled = locked || !running;
      for (const inp of formInputs) inp.disabled = locked;
      for (const chk of formCheckboxes) chk.disabled = locked;
      for (const b of snapList.querySelectorAll<HTMLButtonElement>('button')) {
        b.disabled = locked || serverBusy || listing || !running || dirty;
      }
      renderStatusPill();
      scheduleBusyPoll();
    }

    function readDraft(): Partial<WebdavSyncConfig> & { password?: string; clearPassword?: boolean } {
      const keepRaw = Math.round(Number(keepIn.value));
      if (!Number.isFinite(keepRaw) || keepRaw < 1 || keepRaw > 30) {
        throw new Error(t.rangeError(t.keepLabel, 1, 30));
      }
      const intRaw = Math.round(Number(intervalIn.value));
      if (!Number.isFinite(intRaw) || intRaw < 0 || (intRaw > 0 && intRaw < 15) || intRaw > 1440) {
        throw new Error(t.rangeError(t.autoIntervalLabel, 15, 1440));
      }
      const patch: Partial<WebdavSyncConfig> & { password?: string; clearPassword?: boolean } = {
        url: urlIn.value.trim(),
        username: userIn.value.trim(),
        remoteDir: dirIn.value.trim(),
        includeChatHistory: chatSw.checked,
        includeFigures: figuresSw.checked,
        includeApiKeys: keysSw.checked,
        includeWorkspaceGit: gitSw.checked,
        keepCount: keepRaw,
        autoBackupOnShutdown: shutdownSw.checked,
        autoBackupAfterTurn: afterTurnSw.checked,
        autoBackupOnSettingsChange: onSettingsSw.checked,
        autoBackupIntervalMinutes: intRaw,
        checkRemoteOnStartup: checkStartupSw.checked,
        autoRestoreOnStartup: autoRestoreSw.checked,
      };
      if (clearPasswordRequested) patch.clearPassword = true;
      else if (passIn.value.length > 0) patch.password = passIn.value;
      return patch;
    }

    function applyStatus(st: WebdavSyncStatus, forceFields = false): void {
      const prevServerBusy = lastStatus?.busyOp ?? null;
      const prevWorldRunning = lastStatus?.worldRunning ?? null;
      lastStatus = st;
      clearBusyPoll();
      if (forceFields || !dirty) {
        urlIn.value = st.config.url;
        userIn.value = st.config.username;
        dirIn.value = st.config.remoteDir;
        passIn.value = '';
        passIn.placeholder = st.hasPassword ? t.passKeepPlaceholder : t.passEmptyPlaceholder;
        clearPassBtn.hidden = !st.hasPassword;
        clearPasswordRequested = false;
        chatSw.setChecked(st.config.includeChatHistory);
        figuresSw.setChecked(st.config.includeFigures);
        keysSw.setChecked(st.config.includeApiKeys);
        gitSw.setChecked(st.config.includeWorkspaceGit);
        keepIn.value = String(st.config.keepCount);
        shutdownSw.setChecked(st.config.autoBackupOnShutdown);
        afterTurnSw.setChecked(st.config.autoBackupAfterTurn);
        onSettingsSw.setChecked(st.config.autoBackupOnSettingsChange);
        intervalIn.value = String(st.config.autoBackupIntervalMinutes);
        checkStartupSw.setChecked(st.config.checkRemoteOnStartup);
        autoRestoreSw.setChecked(st.config.autoRestoreOnStartup);
        dirty = false;
      }

      if (initialMount && st.config.url && st.state.lastError) {
        showMsg(st.state.lastError, true);
      }
      loaded = true;
      initialMount = false;

      if (st.state.lastBackupAt && st.state.lastBackupFile) {
        lastBackupMsg.textContent = t.lastBackupLine(
          formatIsoTime(st.state.lastBackupAt, ctx.language),
          st.state.lastBackupFile,
          formatBytes(st.state.lastBackupBytes ?? 0),
        );
      } else {
        lastBackupMsg.textContent = t.noBackupYet;
      }
      updateButtons();

      if (st.busyOp !== null) {
        scheduleBusyPoll();
      } else if (prevServerBusy !== null && !busy && !restartingAfterRestore && !signal.aborted) {
        if (st.config.url && st.state.lastError) showMsg(st.state.lastError, true);
        void loadSnapshots();
      } else if (prevWorldRunning === true && !st.worldRunning && !busy && !restartingAfterRestore && !signal.aborted) {
        void loadSnapshots();
      }
    }

    async function syncStatus(): Promise<void> {
      if (signal.aborted || restartingAfterRestore) return;
      const seq = ++statusSeq;
      const st = await ctx.invoke<WebdavSyncStatus>('status').catch(() => null);
      if (st && !signal.aborted && !restartingAfterRestore && seq === statusSeq) applyStatus(st);
    }

    function renderSnapshots(items: RemoteBackupItem[]): void {
      snapList.replaceChildren();
      if (!items.length) {
        snapList.append(ui.h('p', 'home-note', t.snapshotsEmpty));
        return;
      }
      for (const item of items) {
        const line = ui.rowbar();
        const meta = ui.h('div', 'grow');
        meta.append(
          ui.h('div', null, item.filename),
          ui.h('div', 'home-note', `${formatBytes(item.size)} · ${formatIsoTime(item.lastModified, ctx.language)}`),
        );
        const restoreBtn = ui.button(t.restoreBtn, {
          size: 'sm',
          variant: 'primary',
          onClick: () => { void doRestore(item.filename); },
        });
        const delBtn = ui.button(t.deleteBtn, {
          size: 'sm',
          variant: 'danger',
          onClick: () => { void doDelete(item.filename); },
        });
        line.append(meta, restoreBtn, delBtn);
        snapList.append(line);
      }
      updateButtons();
    }

    async function loadSnapshots(): Promise<void> {
      const seq = ++listSeq;
      if (!lastStatus?.worldRunning) {
        listing = false;
        snapMsg.hidden = true;
        snapList.replaceChildren(ui.h('p', 'home-note', t.snapshotsDisabled));
        updateButtons();
        return;
      }
      if (!lastStatus.config.url) {
        listing = false;
        snapMsg.hidden = true;
        snapList.replaceChildren(ui.h('p', 'home-note', t.snapshotsUnconfigured));
        updateButtons();
        return;
      }
      listing = true;
      updateButtons();
      snapMsg.hidden = false;
      snapMsg.className = 'msgline';
      snapMsg.textContent = t.snapshotsLoading;
      let needStatusSync = false;
      try {
        const res = await ctx.invoke<{ items: RemoteBackupItem[] }>('list');
        if (signal.aborted || seq !== listSeq) return;
        snapMsg.hidden = true;
        renderSnapshots(res.items ?? []);
      } catch (err) {
        if (signal.aborted || seq !== listSeq) return;
        snapMsg.hidden = false;
        snapMsg.className = 'msgline bad';
        snapMsg.textContent = t.listFailed(errText(err));
        needStatusSync = true;
      } finally {
        if (seq === listSeq) {
          listing = false;
          updateButtons();
        }
      }
      if (needStatusSync && !busy && !restartingAfterRestore && !signal.aborted) {
        void syncStatus();
      }
    }

    async function doSave(): Promise<void> {
      let patch: Partial<WebdavSyncConfig> & { password?: string; clearPassword?: boolean };
      try {
        patch = readDraft();
      } catch (err) {
        showMsg(errText(err), true);
        return;
      }
      busy = true;
      saveBtn.textContent = t.savingBtn;
      updateButtons();
      let shouldRefreshList = false;
      const saveSeq = ++statusSeq;
      try {
        const st = await ctx.invoke<WebdavSyncStatus>('save', [patch]);
        if (signal.aborted || saveSeq !== statusSeq) return;
        dirty = false;
        applyStatus(st, true);
        showMsg(t.savedMsg, false);
        shouldRefreshList = true;
      } catch (err) {
        if (!signal.aborted) showMsg(t.saveFailed(errText(err)), true);
      } finally {
        busy = false;
        saveBtn.textContent = t.saveBtn;
        updateButtons();
      }
      if (shouldRefreshList && !signal.aborted) void loadSnapshots();
    }

    async function doTest(): Promise<void> {
      let draft: Partial<WebdavSyncConfig> & { password?: string; clearPassword?: boolean };
      try {
        draft = readDraft();
      } catch (err) {
        showMsg(errText(err), true);
        return;
      }
      busy = true;
      testBtn.textContent = t.testingBtn;
      updateButtons();
      let needStatusSync = false;
      try {
        const res = await ctx.invoke<WebdavTestResult>('test', [draft]);
        if (signal.aborted) return;
        if (res.ok) showMsg(t.testOk(res.elapsedMs), false);
        else showMsg(t.testFail(res.error ?? 'unknown error'), true);
      } catch (err) {
        needStatusSync = true;
        if (!signal.aborted) showMsg(t.testFail(errText(err)), true);
      } finally {
        busy = false;
        testBtn.textContent = t.testBtn;
        updateButtons();
      }
      if (needStatusSync) await syncStatus();
    }

    async function doBackup(): Promise<void> {
      busy = true;
      backupBtn.textContent = t.backingUpBtn;
      updateButtons();
      let shouldRefreshList = false;
      try {
        const res = await ctx.invoke<BackupNowResult>('backupNow');
        if (signal.aborted) return;
        if (res.ok && res.filename) {
          showMsg(t.backupOk(res.filename, formatBytes(res.bytes ?? 0), res.fileCount ?? 0), false);
        } else {
          showMsg(t.backupFail(res.error ?? 'unknown error'), true);
        }
        shouldRefreshList = true;
      } catch (err) {
        if (!signal.aborted) showMsg(t.backupFail(errText(err)), true);
      } finally {
        busy = false;
        backupBtn.textContent = t.backupBtn;
        updateButtons();
      }
      await syncStatus();
      if (shouldRefreshList && !signal.aborted) void loadSnapshots();
    }

    const canMutateSnapshot = () => !(dirty || busy || listing || restartingAfterRestore || Boolean(lastStatus?.busyOp) || !lastStatus?.worldRunning);

    async function doRestore(filename: string): Promise<void> {
      if (!canMutateSnapshot()) return;
      const confirmed = await ui.confirm({
        title: t.restoreConfirmTitle,
        body: t.restoreConfirmBody(filename),
        danger: true,
      });
      if (!confirmed || signal.aborted || !canMutateSnapshot()) return;
      busy = true;
      updateButtons();
      let needStatusSync = true;
      try {
        const res = await ctx.invoke<RestoreBackupResult>('restore', [filename]);
        if (signal.aborted) return;
        if (res.ok) {
          if (res.restarting) {
            restartingAfterRestore = true;
            dirty = false;
            needStatusSync = false;
            clearBusyPoll();
          }
          showMsg(res.restarting ? t.restoreRestarting : t.restoreNeedRestart, false);
        } else {
          showMsg(t.restoreFailed(res.error ?? 'unknown error'), true);
        }
      } catch (err) {
        if (!signal.aborted) showMsg(t.restoreFailed(errText(err)), true);
      } finally {
        busy = false;
        updateButtons();
      }
      if (needStatusSync) await syncStatus();
    }

    async function doDismissUpdate(filename: string): Promise<void> {
      if (!loaded || busy || restartingAfterRestore || !lastStatus?.worldRunning) return;
      busy = true;
      updateButtons();
      const dismissSeq = ++statusSeq;
      let needStatusSync = false;
      try {
        const st = await ctx.invoke<WebdavSyncStatus>('dismissRemoteUpdate', [filename]);
        if (signal.aborted || restartingAfterRestore || dismissSeq !== statusSeq) return;
        applyStatus(st);
      } catch (err) {
        needStatusSync = true;
        if (!signal.aborted) showMsg(errText(err), true);
      } finally {
        busy = false;
        updateButtons();
      }
      if (needStatusSync) await syncStatus();
    }

    async function doDelete(filename: string): Promise<void> {
      if (!canMutateSnapshot()) return;
      const confirmed = await ui.confirm({
        title: t.deleteConfirmTitle,
        body: t.deleteConfirmBody(filename),
        danger: true,
      });
      if (!confirmed || signal.aborted || !canMutateSnapshot()) return;
      busy = true;
      updateButtons();
      let shouldRefreshList = false;
      try {
        await ctx.invoke('deleteRemote', [filename]);
        if (signal.aborted) return;
        showMsg(t.deleteOk, false);
        shouldRefreshList = true;
      } catch (err) {
        if (!signal.aborted) showMsg(t.deleteFailed(errText(err)), true);
      } finally {
        busy = false;
        updateButtons();
      }
      await syncStatus();
      if (shouldRefreshList && !signal.aborted) void loadSnapshots();
    }

    updateButtons();
    const initSeq = ++statusSeq;
    void ctx.invoke<WebdavSyncStatus>('status').then((st) => {
      if (signal.aborted || restartingAfterRestore || initSeq !== statusSeq) return;
      applyStatus(st, true);
      void loadSnapshots();
    }).catch((err) => {
      if (signal.aborted || initSeq !== statusSeq) return;
      statusPill.textContent = t.pillError;
      statusPill.className = 'pill off';
      showMsg(errText(err), true);
    });
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    sync: syncPanel,
  },
};

export default bundle;
