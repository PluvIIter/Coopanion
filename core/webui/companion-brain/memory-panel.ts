/**
 * `memory` panel of `world:memory`: Memory Workshop (4-Layer Memory)
 * and Workspace Git Snapshots drawer.
 */
import type { MemoryWorkshopSnapshot, PinnedCategory, PinnedLifetimeDays } from 'companion-memory';
import type { PluginModelSlotsView } from 'companion-runtime';
import type { Disposable, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import {
  createDeactivatedNotice,
  createModelSlotRow,
  emptyInline,
  errText,
  fmtTime,
  makeRowBuilder,
  openWorldsPage,
  outlineButton,
  runLocked,
} from './shared.ts';
import { openSnapshotsDrawer } from './snapshots-drawer.ts';
import { companionText } from './strings.ts';

const PAGE_SIZE = 12;

export type MemorySnapshotView = MemoryWorkshopSnapshot & { worldRunning?: boolean };

const STATUS_TONES: Record<string, 'accent' | 'warn' | undefined> = {
  pending: undefined,
  confirmed: 'accent',
  promoted: 'accent',
  denied: 'warn',
  archived: undefined,
};

export const memoryPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = companionText(language);
    const formatTime = (iso: string | null | undefined) => fmtTime(iso, language, t.neverRun);
    const row = makeRowBuilder(ui);

    const pinCategories: Array<{ value: PinnedCategory; label: string }> = [
      { value: 'explicit', label: t.pinCategories.explicit },
      { value: 'plan', label: t.pinCategories.plan },
      { value: 'promise', label: t.pinCategories.promise },
      { value: 'health_safety', label: t.pinCategories.health_safety },
      { value: 'identity', label: t.pinCategories.identity },
    ];
    const pinLifetimes: Array<{ value: string; label: string }> = [
      { value: '3', label: t.pinLifetimeDays(3) },
      { value: '14', label: t.pinLifetimeDays(14) },
      { value: '90', label: t.pinLifetimeDays(90) },
      { value: '365', label: t.pinLifetimeDays(365) },
    ];

    const wrap = ui.h('div', 'companion-section-group companion-wide-inputs');
    const deactivatedNotice = createDeactivatedNotice(ui, t, () => openWorldsPage(doc));
    wrap.append(deactivatedNotice);

    /* ---------- 1. Core Memory Overview & Toggles ---------- */
    const mainSheet = ui.sheet({
      title: t.memTitle,
      desc: t.memDesc,
    });
    const statusPill = ui.pill(t.statusLoading, 'off');
    mainSheet.el.querySelector(':scope > h3')?.append(statusPill);

    let snap: MemorySnapshotView | null = null;
    let lastSnapDigest = '';
    let inFlightActions = 0;
    let opSeq = 0;

    let personaQuery = '';
    let personaEntity = 'all';
    let personaPage = 0;
    let editingPersonaId: string | null = null;
    let expandedVersionId: string | null = null;

    let reflStatus = 'all';
    let reflPage = 0;

    let factQuery = '';
    let factSource = 'all';
    let factPage = 0;
    let editingFactId: string | null = null;

    const statusLine = ui.msgline('');

    const callAction = async (
      action: Record<string, unknown>,
      lockEls: Array<{ disabled: boolean }> = [],
      actionOpts?: { forcePersona?: boolean; forceFacts?: boolean; onBeforeApply?: () => void },
    ): Promise<boolean> => {
      inFlightActions += 1;
      const seq = ++opSeq;
      try {
        const next = await runLocked(ui, lockEls, () =>
          ctx.invoke<MemorySnapshotView>('action', [action]),
        );
        if (signal.aborted) return false;
        if (seq === opSeq) {
          actionOpts?.onBeforeApply?.();
          applySnapshot(next, true, actionOpts);
        }
        return true;
      } catch (err) {
        if (!signal.aborted && seq === opSeq) {
          const msg = t.actionFailed(errText(err));
          statusLine.classList.add('bad');
          statusLine.textContent = msg;
          ui.toast(msg, 'bad');
          if (snap) applySnapshot(snap, true);
        }
        return false;
      } finally {
        inFlightActions = Math.max(0, inFlightActions - 1);
      }
    };

    /* StatGrid */
    const journalVal = ui.h('span', null, '0');
    const factsVal = ui.h('span', null, '0');
    const pinnedVal = ui.h('span', null, '0');
    const personaVal = ui.h('span', null, '0');
    const statGrid = ui.statgrid([
      { k: t.statJournal, v: journalVal },
      { k: t.statFacts, v: factsVal },
      { k: t.statPinned, v: pinnedVal },
      { k: t.statPersona, v: personaVal, accent: true },
    ]);

    /* Individual Toggles */
    const memEnabled = ui.checkbox(t.memEnabledCheck, {
      onChange: (on) => void callAction({ type: 'setConfig', patch: { enabled: on } }, [memEnabled.input]),
    });
    const memPowerful = ui.checkbox(t.memPowerfulCheck, {
      onChange: (on) => void callAction({ type: 'setConfig', patch: { powerfulMemory: on } }, [memPowerful.input]),
    });
    const memPassive = ui.checkbox(t.memPassiveCheck, {
      onChange: (on) => void callAction({ type: 'setConfig', patch: { passiveTurnRecall: on } }, [memPassive.input]),
    });

    let activeSnapshotsDrawer: Disposable | null = null;
    ctx.own({
      dispose() {
        activeSnapshotsDrawer?.dispose();
        activeSnapshotsDrawer = null;
      },
    });

    const timesNote = ui.h('p', 'home-note');
    const runMaintBtn = outlineButton(ui, t.memRunMaintBtn, () => {
      statusLine.classList.remove('bad');
      statusLine.textContent = t.memRunningMaint;
      void callAction({ type: 'runMaintenanceNow' }, [runMaintBtn, runIntroBtn]).then((ok) => {
        if (ok && !signal.aborted) statusLine.textContent = t.memDoneMaint;
      });
    });
    const runIntroBtn = outlineButton(ui, t.memRunIntroBtn, () => {
      statusLine.classList.remove('bad');
      statusLine.textContent = t.memRunningIntro;
      void callAction({ type: 'runIntrospectionNow' }, [runMaintBtn, runIntroBtn]).then((ok) => {
        if (ok && !signal.aborted) statusLine.textContent = t.memDoneIntro;
      });
    });
    const snapshotsBtn = outlineButton(ui, t.snapshotsBtn, () => {
      activeSnapshotsDrawer?.dispose();
      activeSnapshotsDrawer = openSnapshotsDrawer(ctx, t, () => sync());
    });
    snapshotsBtn.title = t.snapshotsBtnHint;

    const maintBar = ui.rowbar();
    maintBar.append(runMaintBtn, runIntroBtn, snapshotsBtn, statusLine);

    /* Pinned Facts */
    const pinCat = ui.select({ value: 'explicit', options: pinCategories });
    const pinLife = ui.select({ value: '90', options: pinLifetimes });
    const pinInput = ui.input({ placeholder: t.memPinnedPlaceholder });
    const pinAddBtn = ui.button(t.memAddBtn, {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        const text = pinInput.value.trim();
        if (!text) { pinInput.focus(); return; }
        const category = (pinCat.value || 'explicit') as PinnedCategory;
        const lifetimeDays = (Number(pinLife.value) || 90) as PinnedLifetimeDays;
        void callAction({ type: 'addPinned', text, category, lifetimeDays }, [pinAddBtn, pinInput]).then((ok) => {
          if (ok && !signal.aborted) {
            pinInput.value = '';
            ui.toast(t.memPinnedAdded, 'ok');
          }
        });
      },
    });
    pinInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') pinAddBtn.click(); }, { signal });
    const pinBar = ui.rowbar();
    pinInput.style.flex = '1 1 200px';
    pinBar.append(pinCat, pinLife, pinInput, pinAddBtn);
    const pinnedList = ui.h('div', 'companion-card-list');
    const pinnedBox = ui.h('div');
    pinnedBox.append(pinBar, pinnedList);

    /* Contradictions */
    const contraList = ui.h('div', 'companion-card-list');
    const contraRow = row(t.memContraLabel, contraList, t.memContraHint);
    contraRow.hidden = true;

    const isZh = language === 'zh' || language === 'zh-Hant';
    const synSlotRow = createModelSlotRow(ctx, {
      slot: 'memory.synthesis',
      capability: 'chat',
      label: isZh ? '归纳整理模型' : 'Synthesis model',
    });
    const chkSlotRow = createModelSlotRow(ctx, {
      slot: 'memory.check',
      capability: 'chat',
      label: isZh ? '语义校验模型' : 'Check model',
    });
    const embSlotRow = createModelSlotRow(ctx, {
      slot: 'memory.embedding',
      capability: 'embedding',
      label: isZh ? '向量检索模型' : 'Embedding model',
    });
    let slotSyncSeq = 0;
    const syncModelSlots = () => {
      const mySeq = ++slotSyncSeq;
      void ctx.invoke<PluginModelSlotsView | null>('modelSlots').then((view) => {
        if (signal.aborted || mySeq !== slotSyncSeq) return;
        synSlotRow.refresh(view);
        chkSlotRow.refresh(view);
        embSlotRow.refresh(view);
      }).catch(() => {
        if (signal.aborted || mySeq !== slotSyncSeq) return;
        synSlotRow.refresh(null);
        chkSlotRow.refresh(null);
        embSlotRow.refresh(null);
      });
    };

    mainSheet.body.append(
      statGrid,
      row(t.memEnabledLabel, memEnabled.el),
      row(t.memPowerfulLabel, memPowerful.el),
      row(t.memPassiveLabel, memPassive.el),
      synSlotRow.el,
      chkSlotRow.el,
      embSlotRow.el,
      row(t.memMaintLabel, maintBar, timesNote),
      row(t.memPinnedLabel, pinnedBox, t.memPinnedHint),
      contraRow,
    );

    /* ---------- 1.5 Tuning Sheet (Folded, Auto-Save) ---------- */
    const tuningSheet = ui.foldSheet('companion-memory-tuning', {
      title: t.memTuningTitle,
      desc: t.memTuningDesc,
    });
    const makeTuningRow = (
      label: string,
      key: 'extractEveryUserTurns' | 'synthesisMinFacts' | 'passiveCooldownTurns',
      min: number,
      max: number,
      unit: string,
      hint: string,
    ) => {
      const inp = ui.input({ type: 'number' });
      inp.min = String(min);
      inp.max = String(max);
      inp.step = '1';
      inp.addEventListener('change', () => {
        const n = Math.round(Number(inp.value));
        if (!inp.value.trim() || !Number.isFinite(n) || n < min || n > max) {
          inp.value = inp.dataset.saved ?? '';
          ui.toast(t.rangeError(label, min, max), 'bad');
          return;
        }
        inp.value = String(n);
        if (inp.value === inp.dataset.saved) return;
        void callAction({ type: 'setConfig', patch: { [key]: n } }, [inp]).then((ok) => {
          if (ok && !signal.aborted) inp.dataset.saved = String(n);
        });
      }, { signal });
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); }, { signal });
      const box = ui.h('div', 'companion-rangebox');
      box.append(inp, ui.h('span', 'companion-rangeval', unit));
      return { el: row(label, box, hint), inp };
    };
    const extractRow = makeTuningRow(t.memExtractLabel, 'extractEveryUserTurns', 1, 20, t.memExtractUnit, t.memExtractHint);
    const synthRow = makeTuningRow(t.memSynthLabel, 'synthesisMinFacts', 2, 30, t.memSynthUnit, t.memSynthHint);
    const passiveCoolRow = makeTuningRow(t.memPassiveCoolLabel, 'passiveCooldownTurns', 1, 20, t.memPassiveCoolUnit, t.memPassiveCoolHint);
    tuningSheet.body.append(extractRow.el, synthRow.el, passiveCoolRow.el);

    /* ---------- 2. Persona (FoldSheet, defaultOpen: true) ---------- */
    const personaSheet = ui.foldSheet('companion-memory-persona', {
      title: t.memPersonaTitle,
      desc: t.memPersonaDesc,
      defaultOpen: true,
    });
    const personaSearch = ui.input({
      type: 'search',
      placeholder: t.memPersonaSearchPlaceholder,
      onInput: (v) => { personaQuery = v.trim().toLowerCase(); personaPage = 0; renderPersona(); },
    });
    const personaFilter = ui.select({
      value: 'all',
      options: [
        { value: 'all', label: t.memEntityAll },
        { value: 'partner', label: t.memEntities.partner },
        { value: 'self', label: t.memEntities.self },
        { value: 'relationship', label: t.memEntities.relationship },
      ],
      onChange: (v) => { personaEntity = v; personaPage = 0; renderPersona(); },
    });
    const personaToolbar = ui.rowbar();
    personaSearch.style.flex = '1 1 220px';
    personaToolbar.append(personaSearch, personaFilter);
    const personaList = ui.h('div', 'companion-card-list');
    const personaPager = ui.h('div', 'companion-pager');
    personaSheet.body.append(personaToolbar, personaList, personaPager);

    /* ---------- 3. Reflections (FoldSheet) ---------- */
    const reflSheet = ui.foldSheet('companion-memory-reflections', {
      title: t.memReflTitle,
      desc: t.memReflDesc,
    });
    const reflFilter = ui.select({
      value: 'all',
      options: [
        { value: 'all', label: t.memStatusAll },
        { value: 'pending', label: t.memStatuses.pending },
        { value: 'confirmed', label: t.memStatuses.confirmed },
        { value: 'promoted', label: t.memStatuses.promoted },
      ],
      onChange: (v) => { reflStatus = v; reflPage = 0; renderReflections(); },
    });
    const reflToolbar = ui.rowbar();
    reflToolbar.append(reflFilter);
    const reflList = ui.h('div', 'companion-card-list');
    const reflPager = ui.h('div', 'companion-pager');
    reflSheet.body.append(reflToolbar, reflList, reflPager);

    /* ---------- 4. Atomic Facts (FoldSheet) ---------- */
    const factSheet = ui.foldSheet('companion-memory-facts', {
      title: t.memFactTitle,
      desc: t.memFactDesc,
    });
    const factSearch = ui.input({
      type: 'search',
      placeholder: t.memFactSearchPlaceholder,
      onInput: (v) => { factQuery = v.trim().toLowerCase(); factPage = 0; renderFacts(); },
    });
    const factFilter = ui.select({
      value: 'all',
      options: [
        { value: 'all', label: t.memSourceAll },
        { value: 'user', label: t.memSourceUser },
        { value: 'ai_disclosure', label: t.memSourceAi },
      ],
      onChange: (v) => { factSource = v; factPage = 0; renderFacts(); },
    });
    const factToolbar = ui.rowbar();
    factSearch.style.flex = '1 1 220px';
    factToolbar.append(factSearch, factFilter);
    const factList = ui.h('div', 'companion-card-list');
    const factPager = ui.h('div', 'companion-pager');
    factSheet.body.append(factToolbar, factList, factPager);

    wrap.append(mainSheet.el, tuningSheet.el, personaSheet.el, reflSheet.el, factSheet.el);
    ctx.root.appendChild(wrap);

    /* ---------- Renderers ---------- */
    function renderPager(
      container: HTMLElement,
      total: number,
      page: number,
      onChange: (next: number) => void,
    ): void {
      container.replaceChildren();
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      if (total === 0) return;
      const from = page * PAGE_SIZE + 1;
      const to = Math.min(total, (page + 1) * PAGE_SIZE);
      container.append(ui.h('span', null, t.pagerRange(from, to, total)));
      if (pages > 1) {
        const btns = ui.rowbar();
        btns.style.marginBottom = '0';
        const prev = outlineButton(ui, t.prevPage, () => onChange(Math.max(0, page - 1)));
        const next = outlineButton(ui, t.nextPage, () => onChange(Math.min(pages - 1, page + 1)));
        prev.disabled = page === 0;
        next.disabled = page >= pages - 1;
        btns.append(prev, ui.h('span', null, `${page + 1} / ${pages}`), next);
        container.append(btns);
      }
    }

    function renderStats(): void {
      if (!snap) return;
      const s = snap.stats;
      const worldStopped = snap.worldRunning === false;
      deactivatedNotice.hidden = !worldStopped;

      if (worldStopped) {
        statusPill.textContent = t.worldDeactivated;
        statusPill.className = 'pill off';
      } else {
        statusPill.textContent = snap.config.enabled ? t.statusRunning : t.statusPaused;
        statusPill.className = snap.config.enabled ? 'pill on' : 'pill off';
      }
      journalVal.textContent = String(s.journalCount);
      factsVal.textContent = `${s.activeFacts} / ${s.archivedFacts}`;
      pinnedVal.textContent = String(s.livePinned);
      personaVal.textContent = String(s.activePersona);
      timesNote.textContent = t.memTimesNote(
        formatTime(s.lastSynthesisAt),
        formatTime(s.lastRebuttalScanAt),
        formatTime(s.lastIntrospectionAt),
      );
      personaSheet.note.textContent = t.memCount(snap.persona.length);
      reflSheet.note.textContent = t.memCount(snap.reflections.length);
      factSheet.note.textContent = s.activeFacts > snap.facts.length
        ? t.memFactCountPartial(snap.facts.length, s.activeFacts)
        : t.memCount(snap.facts.length);
    }

    function renderPinned(): void {
      pinnedList.replaceChildren();
      const items = snap?.pinned ?? [];
      if (!items.length) {
        pinnedList.append(emptyInline(ui, t.memNoPinned));
        return;
      }
      for (const p of items) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        const delBtn = ui.button(t.deleteBtn, {
          size: 'sm',
          variant: 'danger',
          onClick: () => void callAction({ type: 'deletePinned', id: p.id }, [delBtn]),
        });
        head.append(ui.h('div', 'companion-item-text', p.text), delBtn);
        const meta = ui.h('div', 'companion-item-meta');
        meta.append(
          ui.chip(t.pinCategories[p.category] ?? p.category, 'accent'),
          ui.chip(t.memValidUntil(p.expiresAt.slice(0, 10))),
          ui.h('span', null, `v${p.rev}`),
        );
        item.append(head, meta);
        pinnedList.append(item);
      }
    }

    function renderPersona(): void {
      personaList.replaceChildren();
      const all = snap?.persona ?? [];
      const filtered = all.filter((e) => {
        if (personaEntity !== 'all' && e.entity !== personaEntity) return false;
        if (personaQuery && !e.text.toLowerCase().includes(personaQuery)) return false;
        return true;
      });
      if (!filtered.length) {
        personaList.append(emptyInline(ui, all.length ? t.memNoPersonaMatch : t.memNoPersona));
        personaPager.replaceChildren();
        return;
      }
      const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
      personaPage = Math.min(personaPage, pages - 1);
      const slice = filtered.slice(personaPage * PAGE_SIZE, (personaPage + 1) * PAGE_SIZE);

      for (const entry of slice) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        head.append(ui.h('div', 'companion-item-text', entry.text));

        const acts = ui.h('div', 'companion-item-actions');
        const editBtn = ui.button(editingPersonaId === entry.id ? t.memCollapse : t.memEdit, {
          size: 'sm',
          onClick: () => { editingPersonaId = editingPersonaId === entry.id ? null : entry.id; renderPersona(); },
        });
        const lockBtn = ui.button(entry.protected ? t.memUnlock : t.memLock, {
          size: 'sm',
          onClick: () => void callAction({ type: 'toggleProtectPersona', id: entry.id }, [lockBtn]),
        });
        acts.append(editBtn, lockBtn);

        if (entry.versionHistory.length > 0) {
          const verBtn = ui.button(
            expandedVersionId === entry.id ? t.memCollapseHistory : t.memHistory(entry.versionHistory.length),
            {
              size: 'sm',
              onClick: () => { expandedVersionId = expandedVersionId === entry.id ? null : entry.id; renderPersona(); },
            },
          );
          acts.append(verBtn);
        }

        const supBtn = ui.button(t.memSuppress, {
          size: 'sm',
          variant: 'danger',
          onClick: () => {
            void ui.confirm({
              title: t.memSuppressPersonaTitle,
              body: t.memSuppressPersonaBody(entry.text),
              danger: true,
            }).then((yes) => {
              if (yes) void callAction({ type: 'suppressPersona', id: entry.id }, [supBtn]);
            });
          },
        });
        acts.append(supBtn);
        head.append(acts);

        const meta = ui.h('div', 'companion-item-meta');
        meta.append(ui.chip(t.memEntities[entry.entity] ?? entry.entity, 'accent'));
        if (entry.protected) meta.append(ui.chip(t.memLockedChip, 'warn'));
        meta.append(
          ui.h('span', null, t.memPersonaMeta(entry.reinforcement.toFixed(1), entry.disputation.toFixed(1), entry.mentionCount, formatTime(entry.updatedAt))),
        );
        item.append(head, meta);

        if (editingPersonaId === entry.id) {
          const editBar = ui.rowbar();
          editBar.style.marginTop = '6px';
          editBar.style.marginBottom = '0';
          const input = ui.input({ value: entry.text });
          input.style.flex = '1 1 240px';
          const saveBtn = ui.button(t.memSave, {
            size: 'sm',
            variant: 'primary',
            onClick: () => {
              const nextText = input.value.trim();
              if (!nextText) return;
              void callAction(
                { type: 'editPersona', id: entry.id, text: nextText },
                [saveBtn, input],
                {
                  forcePersona: true,
                  onBeforeApply: () => { editingPersonaId = null; },
                },
              ).then((ok) => {
                if (ok && !signal.aborted) ui.toast(t.memPersonaSaved, 'ok');
              });
            },
          });
          const cancelBtn = ui.button(t.memCancel, {
            size: 'sm',
            onClick: () => { editingPersonaId = null; renderPersona(); },
          });
          editBar.append(input, saveBtn, cancelBtn);
          item.append(editBar);
        }

        if (expandedVersionId === entry.id && entry.versionHistory.length > 0) {
          const vList = ui.h('div', 'companion-version-list');
          entry.versionHistory.forEach((v, idx) => {
            const vRow = ui.h('div', 'companion-version-item');
            vRow.append(ui.h('span', null, t.memVersionItem(idx + 1, formatTime(v.replacedAt), v.reason, v.text)));
            const targetPersonaId = entry.id;
            const targetReplacedAt = v.replacedAt;
            const targetText = v.text;
            const restoreBtn = outlineButton(ui, t.memRestore, () => {
              void ui.confirm({
                title: t.memRestoreTitle,
                body: t.memRestoreBody(targetText),
              }).then((yes) => {
                if (!yes || signal.aborted) return;
                const currentEntry = snap?.persona.find((e) => e.id === targetPersonaId);
                const currentIdx = currentEntry?.versionHistory.findIndex(
                  (ver) => ver.replacedAt === targetReplacedAt && ver.text === targetText,
                ) ?? -1;
                if (currentIdx < 0) {
                  ui.toast(t.memVersionMissing, 'bad');
                  return;
                }
                void callAction({ type: 'restorePersonaVersion', id: targetPersonaId, versionIndex: currentIdx }, [restoreBtn]).then((ok) => {
                  if (ok && !signal.aborted) ui.toast(t.memRestored, 'ok');
                });
              });
            });
            vRow.append(restoreBtn);
            vList.append(vRow);
          });
          item.append(vList);
        }

        personaList.append(item);
      }

      renderPager(personaPager, filtered.length, personaPage, (p) => { personaPage = p; renderPersona(); });
    }

    function renderReflections(): void {
      reflList.replaceChildren();
      const all = snap?.reflections ?? [];
      const filtered = all.filter((r) => reflStatus === 'all' || r.status === reflStatus);
      if (!filtered.length) {
        reflList.append(emptyInline(ui, all.length ? t.memNoReflMatch : t.memNoRefl));
        reflPager.replaceChildren();
        return;
      }
      const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
      reflPage = Math.min(reflPage, pages - 1);
      const slice = filtered.slice(reflPage * PAGE_SIZE, (reflPage + 1) * PAGE_SIZE);

      for (const r of slice) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        const supBtn = ui.button(t.memSuppress, {
          size: 'sm',
          variant: 'danger',
          onClick: () => {
            void ui.confirm({
              title: t.memSuppressReflTitle,
              body: t.memSuppressReflBody(r.text),
              danger: true,
            }).then((yes) => {
              if (yes) void callAction({ type: 'suppressReflection', id: r.id }, [supBtn]);
            });
          },
        });
        head.append(ui.h('div', 'companion-item-text', r.text), supBtn);
        const statusLabel = t.memStatuses[r.status] ?? r.status;
        const meta = ui.h('div', 'companion-item-meta');
        meta.append(
          ui.chip(statusLabel, STATUS_TONES[r.status]),
          ui.chip(t.memEntities[r.entity] ?? r.entity),
          ui.h('span', null, t.memReflMeta(r.userFactCount, r.aiFactCount, r.reinforcement.toFixed(1), r.disputation.toFixed(1), r.surfacedCount)),
        );
        item.append(head, meta);
        reflList.append(item);
      }

      renderPager(reflPager, filtered.length, reflPage, (p) => { reflPage = p; renderReflections(); });
    }

    function renderFacts(): void {
      factList.replaceChildren();
      const all = snap?.facts ?? [];
      const filtered = all.filter((f) => {
        if (factSource !== 'all' && f.source !== factSource) return false;
        if (factQuery && !f.text.toLowerCase().includes(factQuery)) return false;
        return true;
      });
      if (!filtered.length) {
        factList.append(emptyInline(ui, all.length ? t.memNoFactMatch : t.memNoFact));
        factPager.replaceChildren();
        return;
      }
      const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
      factPage = Math.min(factPage, pages - 1);
      const slice = filtered.slice(factPage * PAGE_SIZE, (factPage + 1) * PAGE_SIZE);

      for (const f of slice) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        head.append(ui.h('div', 'companion-item-text', f.text));

        const acts = ui.h('div', 'companion-item-actions');
        const editBtn = ui.button(editingFactId === f.id ? t.memCollapse : t.memEdit, {
          size: 'sm',
          onClick: () => { editingFactId = editingFactId === f.id ? null : f.id; renderFacts(); },
        });
        const archBtn = ui.button(t.memArchive, {
          size: 'sm',
          onClick: () => void callAction({ type: 'archiveFact', id: f.id }, [archBtn]),
        });
        acts.append(editBtn, archBtn);
        head.append(acts);

        const meta = ui.h('div', 'companion-item-meta');
        meta.append(
          ui.chip(f.source === 'user' ? t.memSourceUser : t.memSourceAi, f.source === 'user' ? 'accent' : undefined),
          ui.chip(t.memImportance(f.importance)),
          ui.h('span', null, f.eventTime ? t.memEventDate(f.eventTime) : formatTime(f.createdAt)),
        );
        if (f.absorbedBy) meta.append(ui.chip(t.memAbsorbed));
        item.append(head, meta);

        if (editingFactId === f.id) {
          const editBar = ui.rowbar();
          editBar.style.marginTop = '6px';
          editBar.style.marginBottom = '0';
          const input = ui.input({ value: f.text });
          input.style.flex = '1 1 240px';
          const saveBtn = ui.button(t.memSave, {
            size: 'sm',
            variant: 'primary',
            onClick: () => {
              const nextText = input.value.trim();
              if (!nextText) return;
              void callAction(
                { type: 'editFact', id: f.id, text: nextText },
                [saveBtn, input],
                {
                  forceFacts: true,
                  onBeforeApply: () => { editingFactId = null; },
                },
              ).then((ok) => {
                if (ok && !signal.aborted) ui.toast(t.memFactSaved, 'ok');
              });
            },
          });
          const cancelBtn = ui.button(t.memCancel, {
            size: 'sm',
            onClick: () => { editingFactId = null; renderFacts(); },
          });
          editBar.append(input, saveBtn, cancelBtn);
          item.append(editBar);
        }

        factList.append(item);
      }

      renderPager(factPager, filtered.length, factPage, (p) => { factPage = p; renderFacts(); });
    }

    function renderContradictions(): void {
      contraList.replaceChildren();
      const items = snap?.contradictions ?? [];
      contraRow.hidden = items.length === 0;
      for (const c of items) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        const desc = ui.h('div', 'companion-item-text', t.memContraPair(c.existingText, c.candidateText));
        const acts = ui.h('div', 'companion-item-actions');
        const keepOld = outlineButton(ui, t.memKeepOld, () => {
          void callAction({ type: 'resolveContradiction', id: c.id, keep: 'existing' }, [keepOld, takeNew]);
        });
        const takeNew = ui.button(t.memTakeNew, {
          size: 'sm',
          variant: 'primary',
          onClick: () => void callAction({ type: 'resolveContradiction', id: c.id, keep: 'candidate' }, [keepOld, takeNew]),
        });
        acts.append(keepOld, takeNew);
        head.append(desc, acts);
        const meta = ui.h('div', 'companion-item-meta');
        meta.append(ui.chip(t.memEntities[c.entity] ?? c.entity, 'warn'), ui.h('span', null, c.reason || t.memContraDefaultReason));
        item.append(head, meta);
        contraList.append(item);
      }
    }

    function applySnapshot(
      next: MemorySnapshotView,
      forceRender = false,
      renderOpts?: { forcePersona?: boolean; forceFacts?: boolean },
    ): void {
      const digest = JSON.stringify(next);
      if (!forceRender && digest === lastSnapDigest) return;
      lastSnapDigest = digest;
      snap = next;
      memEnabled.setChecked(next.config.enabled);
      memPowerful.setChecked(next.config.powerfulMemory);
      memPassive.setChecked(next.config.passiveTurnRecall);
      const setNum = (inp: HTMLInputElement, val: number) => {
        inp.dataset.saved = String(val);
        if (doc.activeElement !== inp) inp.value = String(val);
      };
      setNum(extractRow.inp, next.config.extractEveryUserTurns);
      setNum(synthRow.inp, next.config.synthesisMinFacts);
      setNum(passiveCoolRow.inp, next.config.passiveCooldownTurns);
      if (editingPersonaId && !next.persona.some((e) => e.id === editingPersonaId)) editingPersonaId = null;
      if (editingFactId && !next.facts.some((f) => f.id === editingFactId)) editingFactId = null;
      renderStats();
      renderPinned();
      if (!editingPersonaId || renderOpts?.forcePersona) renderPersona();
      renderReflections();
      if (!editingFactId || renderOpts?.forceFacts) renderFacts();
      renderContradictions();
    }

    async function sync(): Promise<void> {
      if (inFlightActions > 0) return;
      const syncAt = opSeq;
      try {
        const next = await ctx.invoke<MemorySnapshotView>('snapshot');
        if (!signal.aborted && inFlightActions === 0 && syncAt === opSeq) {
          if (statusLine.classList.contains('bad')) {
            statusLine.classList.remove('bad');
            statusLine.textContent = '';
          }
          applySnapshot(next);
        }
      } catch (err) {
        if (!signal.aborted && syncAt === opSeq) {
          lastSnapDigest = '';
          statusPill.textContent = t.statusLoadFailed;
          statusPill.className = 'pill off';
          statusLine.classList.add('bad');
          statusLine.textContent = t.memLoadFailed(errText(err));
        }
      }
    }

    void sync();
    syncModelSlots();
    ctx.interval(() => { if (!doc.hidden) { void sync(); syncModelSlots(); } }, 10_000);
  },
};
