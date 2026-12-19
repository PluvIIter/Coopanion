/**
 * `expression` panel of `world:expression`: Expression Guard,
 * SlopFilter library, User Directives, Habitual Radar, and Weekly Behavior Review.
 */
import type { ExpressionSnapshot, HabitualPhraseRecord } from 'companion-expression';
import type { PluginModelSlotsView } from 'companion-runtime';
import type { WebUiPanel } from 'cortico/web/shared/client-panel.ts';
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
import { companionText } from './strings.ts';

const SLOP_PAGE_SIZE = 12;

export type ExpressionSnapshotView = ExpressionSnapshot & { worldRunning?: boolean };

export const expressionPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = companionText(language);
    const formatTime = (iso: string | null | undefined) => fmtTime(iso, language, t.neverRun);
    const row = makeRowBuilder(ui);

    const wrap = ui.h('div', 'companion-section-group companion-wide-inputs');
    const deactivatedNotice = createDeactivatedNotice(ui, t, () => openWorldsPage(doc));
    wrap.append(deactivatedNotice);

    let snap: ExpressionSnapshotView | null = null;
    let lastSnapDigest = '';
    let inFlightActions = 0;
    let opSeq = 0;
    let slopQuery = '';
    let slopFilterMode = 'all';
    let slopPage = 0;

    const callExpr = async (method: string, args: unknown[], lockEls: Array<{ disabled: boolean }> = []): Promise<boolean> => {
      inFlightActions += 1;
      const seq = ++opSeq;
      try {
        const next = await runLocked(ui, lockEls, () =>
          ctx.invoke<ExpressionSnapshotView>(method, args),
        );
        if (signal.aborted) return false;
        if (seq === opSeq) applySnapshot(next, true);
        return true;
      } catch (err) {
        if (!signal.aborted && seq === opSeq) {
          ui.toast(t.actionFailed(errText(err)), 'bad');
          if (snap) applySnapshot(snap, true);
        }
        return false;
      } finally {
        inFlightActions = Math.max(0, inFlightActions - 1);
      }
    };

    /* ---------- 1. Core Guard Toggles, Directives & Habitual Radar ---------- */
    const mainSheet = ui.sheet({
      title: t.exprTitle,
      desc: t.exprDesc,
    });
    const statusPill = ui.pill(t.statusLoading, 'off');
    statusPill.hidden = true;
    mainSheet.el.querySelector(':scope > h3')?.append(statusPill);
    const syncMsg = ui.msgline('');

    const slopSw = ui.checkbox(t.exprSlopCheck, {
      onChange: (on) => void callExpr('setConfig', [{ slopFilterEnabled: on }], [slopSw.input]),
    });
    const habitSw = ui.checkbox(t.exprHabitCheck, {
      onChange: (on) => void callExpr('setConfig', [{ habitualRadarEnabled: on }], [habitSw.input]),
    });
    const behavSw = ui.checkbox(t.exprBehavCheck, {
      onChange: (on) => void callExpr('setConfig', [{ behaviorNotesEnabled: on }], [behavSw.input]),
    });
    const dirSw = ui.checkbox(t.exprDirCheck, {
      onChange: (on) => void callExpr('setConfig', [{ directivesEnabled: on }], [dirSw.input]),
    });

    /* User Directives */
    const dirRule = ui.input({ placeholder: t.exprDirRulePlaceholder });
    const dirKw = ui.input({ placeholder: t.exprDirKwPlaceholder });
    const dirLocalMsg = ui.msgline('');
    const dirAddBtn = ui.button(t.exprDirAddBtn, {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        const rule = dirRule.value.trim();
        if (!rule) { dirLocalMsg.classList.add('bad'); dirLocalMsg.textContent = t.exprDirRuleRequired; return; }
        const keywords = dirKw.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
        dirLocalMsg.classList.remove('bad');
        dirLocalMsg.textContent = '';
        void callExpr('addDirective', [{ rule, keywords }], [dirAddBtn, dirRule, dirKw]).then((ok) => {
          if (ok && !signal.aborted) {
            dirRule.value = '';
            dirKw.value = '';
            ui.toast(keywords.length === 0 ? t.exprDirAddedNoKw : t.exprDirAddedBoth, 'ok');
          }
        });
      },
    });
    const dirBar = ui.rowbar();
    dirRule.style.flex = '1 1 200px';
    dirKw.style.flex = '1 1 180px';
    dirBar.append(dirRule, dirKw, dirAddBtn);
    const dirList = ui.h('div', 'companion-card-list');
    const dirBox = ui.h('div');
    dirBox.append(dirBar, dirLocalMsg, dirList);

    /* Habitual Phrase Radar */
    const manualBanInput = ui.input({ placeholder: t.exprHabitPlaceholder });
    const manualBanBtn = outlineButton(ui, t.exprHabitBanBtn, () => {
      const phrase = manualBanInput.value.trim();
      if (!phrase) { manualBanInput.focus(); return; }
      void callExpr('setHabitualOverride', [{ phrase, action: 'ban' }], [manualBanBtn, manualBanInput]).then((ok) => {
        if (ok && !signal.aborted) {
          manualBanInput.value = '';
          ui.toast(t.exprHabitBanned(phrase), 'ok');
        }
      });
    });
    manualBanInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') manualBanBtn.click(); }, { signal });
    const habitBar = ui.rowbar();
    manualBanInput.style.flex = '1 1 200px';
    habitBar.append(manualBanInput, manualBanBtn);
    const habitList = ui.h('div', 'companion-card-list');
    const habitBox = ui.h('div');
    habitBox.append(habitBar, habitList);

    const isZh = language === 'zh' || language === 'zh-Hant';
    const analysisSlotRow = createModelSlotRow(ctx, {
      slot: 'expression.analysis',
      capability: 'chat',
      label: isZh ? '分析判定模型' : 'Analysis model',
    });
    let slotSyncSeq = 0;
    const syncModelSlots = () => {
      const mySeq = ++slotSyncSeq;
      void ctx.invoke<PluginModelSlotsView | null>('modelSlots').then((view) => {
        if (signal.aborted || mySeq !== slotSyncSeq) return;
        analysisSlotRow.refresh(view);
      }).catch(() => {
        if (signal.aborted || mySeq !== slotSyncSeq) return;
        analysisSlotRow.refresh(null);
      });
    };

    mainSheet.body.append(
      syncMsg,
      row(t.exprSlopLabel, slopSw.el),
      row(t.exprHabitLabel, habitSw.el),
      row(t.exprBehavLabel, behavSw.el),
      row(t.exprDirLabel, dirSw.el),
      analysisSlotRow.el,
      row(t.exprDirBoxLabel, dirBox, t.exprDirBoxHint),
      row(t.exprHabitBoxLabel, habitBox, t.exprHabitBoxHint),
    );

    /* ---------- 2. 64-Rule SlopFilter Library (FoldSheet) ---------- */
    const slopSheet = ui.foldSheet('companion-expr-slop', {
      title: t.exprSlopTitle,
      desc: t.exprSlopDesc,
    });
    const slopSearch = ui.input({
      type: 'search',
      placeholder: t.exprSlopSearchPlaceholder,
      onInput: (v) => { slopQuery = v.trim().toLowerCase(); slopPage = 0; renderSlopRules(); },
    });
    const slopFilter = ui.select({
      value: 'all',
      options: [
        { value: 'all', label: t.exprSlopAll },
        { value: 'zh', label: t.exprSlopZh },
        { value: 'en', label: t.exprSlopEn },
        { value: 'custom', label: t.exprSlopCustom },
        { value: 'disabled', label: t.exprSlopDisabled },
      ],
      onChange: (v) => { slopFilterMode = v; slopPage = 0; renderSlopRules(); },
    });
    const slopToolbar = ui.rowbar();
    slopSearch.style.flex = '1 1 220px';
    slopToolbar.append(slopSearch, slopFilter);

    const customName = ui.input({ placeholder: t.exprSlopNamePlaceholder });
    const customPat = ui.input({ placeholder: t.exprSlopPatPlaceholder });
    const customRepl = ui.input({ placeholder: t.exprSlopReplPlaceholder });
    const customFlags = ui.input({ value: 'g', placeholder: 'g' });
    customFlags.style.width = '68px';
    const customLocalMsg = ui.msgline('');
    const customAddBtn = ui.button(t.exprSlopAddBtn, {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        const name = customName.value.trim();
        const pattern = customPat.value.trim();
        const replacements = customRepl.value.split('|').map((s) => s.trim()).filter(Boolean);
        const flags = customFlags.value.trim() || 'g';
        if (!name || !pattern || replacements.length === 0) {
          customLocalMsg.classList.add('bad');
          customLocalMsg.textContent = t.exprSlopAddRequired;
          return;
        }
        customLocalMsg.classList.remove('bad');
        customLocalMsg.textContent = '';
        void callExpr(
          'addSlopRule',
          [{ name, pattern, flags, replacements }],
          [customAddBtn, customName, customPat, customRepl, customFlags],
        ).then((ok) => {
          if (ok && !signal.aborted) {
            customName.value = '';
            customPat.value = '';
            customRepl.value = '';
            ui.toast(t.exprSlopAdded(name), 'ok');
          }
        });
      },
    });
    const addBar1 = ui.rowbar();
    customName.style.flex = '1 1 160px';
    customPat.style.flex = '1 1 160px';
    addBar1.append(customName, customPat);
    const addBar2 = ui.rowbar();
    customRepl.style.flex = '1 1 200px';
    addBar2.append(customRepl, ui.h('span', 'companion-rangeval', t.exprSlopFlagsLabel), customFlags, customAddBtn);

    const slopList = ui.h('div', 'companion-card-list');
    const slopPager = ui.h('div', 'companion-pager');
    slopSheet.body.append(addBar1, addBar2, customLocalMsg, slopToolbar, slopList, slopPager);

    /* ---------- 3. Weekly Behavior Introspection Notes (FoldSheet) ---------- */
    const reviewSheet = ui.foldSheet('companion-expr-review', {
      title: t.exprReviewTitle,
      desc: t.exprReviewDesc,
    });
    const reviewMsg = ui.msgline('');
    const reviewMetaNote = ui.h('p', 'home-note');
    const runReviewBtn = outlineButton(ui, t.exprRunReviewBtn, () => {
      reviewMsg.classList.remove('bad');
      reviewMsg.textContent = t.exprRunningReview;
      void callExpr('runReviewNow', [], [runReviewBtn]).then((ok) => {
        if (ok && !signal.aborted) reviewMsg.textContent = t.exprDoneReview;
      });
    });
    const reviewBar = ui.rowbar();
    reviewBar.append(runReviewBtn, reviewMsg);
    const notesList = ui.h('div', 'companion-card-list');
    reviewSheet.body.append(reviewBar, reviewMetaNote, notesList);

    wrap.append(mainSheet.el, slopSheet.el, reviewSheet.el);
    ctx.root.appendChild(wrap);

    /* ---------- Renderers ---------- */
    function renderDirectives(): void {
      dirList.replaceChildren();
      const items = snap?.directives ?? [];
      if (!items.length) {
        dirList.append(emptyInline(ui, t.exprNoDirectives));
        return;
      }
      for (const d of items) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        const delBtn = ui.button(t.deleteBtn, {
          size: 'sm',
          variant: 'danger',
          onClick: () => void callExpr('removeDirective', [d.id], [delBtn]),
        });
        head.append(ui.h('div', 'companion-item-text', d.rule), delBtn);
        const meta = ui.h('div', 'companion-item-meta');
        meta.append(ui.chip(d.source === 'manual' ? t.exprDirManual : t.exprDirExtracted, 'accent'));
        for (const kw of d.keywords) meta.append(ui.chip(kw));
        if (d.expiresAt) meta.append(ui.h('span', null, t.exprExpires(formatTime(d.expiresAt))));
        item.append(head, meta);
        dirList.append(item);
      }
    }

    function renderHabitual(): void {
      habitList.replaceChildren();
      const records = snap?.habitualRecords ?? [];
      const overrides = snap?.habitualOverrides ?? [];
      const overrideMap = new Map(overrides.map((o) => [o.phrase, o.action]));
      const seen = new Set<string>();
      const rows: Array<{
        phrase: string;
        sessionCount?: number;
        totalCount?: number;
        verdict?: HabitualPhraseRecord['verdict'];
        override?: 'allow' | 'ban';
      }> = [];

      for (const r of records) {
        seen.add(r.phrase);
        rows.push({
          phrase: r.phrase,
          sessionCount: r.sessionCount,
          totalCount: r.totalCount,
          verdict: r.verdict,
          override: overrideMap.get(r.phrase),
        });
      }
      for (const o of overrides) {
        if (!seen.has(o.phrase)) rows.push({ phrase: o.phrase, override: o.action });
      }

      if (!rows.length) {
        habitList.append(emptyInline(ui, t.exprNoHabitual));
        return;
      }

      for (const r of rows) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        head.append(ui.h('div', 'companion-item-text', `「${r.phrase}」`));

        const acts = ui.h('div', 'companion-item-actions');
        const rowBtns: Array<{ disabled: boolean }> = [];
        const allowBtn = ui.button(t.exprAllow, {
          size: 'sm',
          variant: r.override === 'allow' ? 'primary' : 'plain',
          onClick: () => void callExpr('setHabitualOverride', [{ phrase: r.phrase, action: 'allow' }], rowBtns),
        });
        const banBtn = ui.button(t.exprBan, {
          size: 'sm',
          variant: r.override === 'ban' ? 'danger' : 'plain',
          onClick: () => void callExpr('setHabitualOverride', [{ phrase: r.phrase, action: 'ban' }], rowBtns),
        });
        rowBtns.push(allowBtn, banBtn);
        acts.append(allowBtn, banBtn);
        if (r.override) {
          const clearBtn = ui.button(t.exprResetDefault, {
            size: 'sm',
            onClick: () => void callExpr('setHabitualOverride', [{ phrase: r.phrase, action: 'clear' }], rowBtns),
          });
          rowBtns.push(clearBtn);
          acts.append(clearBtn);
        }
        head.append(acts);

        const meta = ui.h('div', 'companion-item-meta');
        if (r.override === 'ban') meta.append(ui.chip(t.exprUserBanned, 'warn'));
        else if (r.override === 'allow') meta.append(ui.chip(t.exprUserAllowed, 'accent'));
        else if (r.verdict === 'avoid') meta.append(ui.chip(t.exprSuggestAvoid, 'warn'));
        else if (r.verdict === 'keep') meta.append(ui.chip(t.exprNaturalHabit));
        else meta.append(ui.chip(t.exprObserving));
        if (r.sessionCount !== undefined) {
          meta.append(ui.h('span', null, t.exprHabitMeta(r.sessionCount, r.totalCount ?? 0)));
        }
        item.append(head, meta);
        habitList.append(item);
      }
    }

    function renderSlopRules(): void {
      slopList.replaceChildren();
      slopPager.replaceChildren();
      if (!snap) return;

      const st = snap.slopStats;
      slopSheet.note.textContent = t.exprSlopActiveNote(st.activeTotal, st.builtinTotal + st.customTotal);

      const all = snap.slopRules ?? [];
      const filtered = all.filter((r) => {
        if (slopFilterMode === 'zh' && !(r.builtin && r.lang === 'zh')) return false;
        if (slopFilterMode === 'en' && !(r.builtin && r.lang === 'en')) return false;
        if (slopFilterMode === 'custom' && r.builtin) return false;
        if (slopFilterMode === 'disabled' && r.enabled) return false;
        if (slopQuery) {
          const hay = `${r.name} ${r.pattern} ${r.id}`.toLowerCase();
          if (!hay.includes(slopQuery)) return false;
        }
        return true;
      });

      if (!filtered.length) {
        slopList.append(emptyInline(ui, t.exprNoSlopMatch));
        return;
      }

      const pages = Math.max(1, Math.ceil(filtered.length / SLOP_PAGE_SIZE));
      slopPage = Math.min(slopPage, pages - 1);
      const slice = filtered.slice(slopPage * SLOP_PAGE_SIZE, (slopPage + 1) * SLOP_PAGE_SIZE);

      for (const rule of slice) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        const toggle = ui.checkbox(rule.name, {
          checked: rule.enabled,
          onChange: (on) => void callExpr('toggleSlopRule', [{ id: rule.id, enabled: on }], [toggle.input]),
        });
        head.append(toggle.el);

        const acts = ui.h('div', 'companion-item-actions');
        acts.append(ui.chip(rule.builtin ? (rule.lang === 'en' ? t.exprBuiltinEn : t.exprBuiltinZh) : t.exprCustomChip, rule.builtin ? undefined : 'accent'));
        if (!rule.builtin) {
          const delBtn = ui.button(t.deleteBtn, {
            size: 'sm',
            variant: 'danger',
            onClick: () => void callExpr('removeSlopRule', [rule.id], [delBtn]),
          });
          acts.append(delBtn);
        }
        head.append(acts);

        const meta = ui.h('div', 'companion-item-meta');
        meta.append(
          ui.h('code', null, `/${rule.pattern}/${rule.flags ?? 'g'}`),
          ui.h('span', null, t.exprReplacementsCount(rule.replacements.length)),
        );
        item.append(head, meta);
        slopList.append(item);
      }

      const from = slopPage * SLOP_PAGE_SIZE + 1;
      const to = Math.min(filtered.length, (slopPage + 1) * SLOP_PAGE_SIZE);
      slopPager.append(ui.h('span', null, t.pagerRange(from, to, filtered.length)));
      if (pages > 1) {
        const btns = ui.rowbar();
        btns.style.marginBottom = '0';
        const prev = outlineButton(ui, t.prevPage, () => { slopPage = Math.max(0, slopPage - 1); renderSlopRules(); });
        const next = outlineButton(ui, t.nextPage, () => { slopPage = Math.min(pages - 1, slopPage + 1); renderSlopRules(); });
        prev.disabled = slopPage === 0;
        next.disabled = slopPage >= pages - 1;
        btns.append(prev, ui.h('span', null, `${slopPage + 1} / ${pages}`), next);
        slopPager.append(btns);
      }
    }

    function renderNotes(): void {
      const notes = snap?.behaviorNotes ?? [];
      reviewSheet.note.textContent = notes.length ? t.exprReviewPending(notes.length) : t.exprReviewNone;
      reviewMetaNote.textContent = t.exprLastReview(formatTime(snap?.lastBehaviorReviewAt));
      notesList.replaceChildren();
      if (!notes.length) {
        notesList.append(emptyInline(ui, t.exprNoNotes));
        return;
      }
      for (const n of notes) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        const delBtn = ui.button(t.exprDismiss, {
          size: 'sm',
          onClick: () => void callExpr('removeBehaviorNote', [n.id], [delBtn]),
        });
        head.append(ui.h('div', 'companion-item-text', n.text), delBtn);
        const meta = ui.h('div', 'companion-item-meta');
        meta.append(ui.chip(t.exprEvidence(n.evidenceCount), 'accent'), ui.h('span', null, formatTime(n.createdAt)));
        item.append(head, meta);
        notesList.append(item);
      }
    }

    function applySnapshot(next: ExpressionSnapshotView, force = false): void {
      const digest = JSON.stringify(next);
      if (!force && digest === lastSnapDigest) return;
      lastSnapDigest = digest;
      snap = next;

      const worldStopped = next.worldRunning === false;
      deactivatedNotice.hidden = !worldStopped;
      statusPill.hidden = !worldStopped;
      if (worldStopped) {
        statusPill.textContent = t.worldDeactivated;
        statusPill.className = 'pill off';
      }

      slopSw.setChecked(next.config.slopFilterEnabled);
      habitSw.setChecked(next.config.habitualRadarEnabled);
      behavSw.setChecked(next.config.behaviorNotesEnabled);
      dirSw.setChecked(next.config.directivesEnabled);
      renderDirectives();
      renderHabitual();
      renderSlopRules();
      renderNotes();
    }

    async function sync(): Promise<void> {
      if (inFlightActions > 0) return;
      const syncAt = opSeq;
      try {
        const next = await ctx.invoke<ExpressionSnapshotView>('snapshot');
        if (!signal.aborted && inFlightActions === 0 && syncAt === opSeq) {
          syncMsg.classList.remove('bad');
          syncMsg.textContent = '';
          applySnapshot(next);
        }
      } catch (err) {
        if (!signal.aborted && syncAt === opSeq) {
          syncMsg.classList.add('bad');
          syncMsg.textContent = t.exprLoadFailed(errText(err));
        }
      }
    }

    void sync();
    syncModelSlots();
    ctx.interval(() => { if (!doc.hidden) { void sync(); syncModelSlots(); } }, 10_000);
  },
};
