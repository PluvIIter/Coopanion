/**
 * Section 2 of 「情感与记忆」: 表达与防崩 (Expression Guard)
 * Native Coopanion layout:
 * - One setting per `companion-row` for the 4 core guards
 * - Clean `rowbar` forms & compact `emptyInline` empty states for Directives & Habitual Radar
 * - 64-rule SlopFilter & Weekly Behavior Introspection tucked cleanly into `ui.foldSheet` cards
 */
import type { ExpressionSnapshot, HabitualPhraseRecord } from 'companion-expression';
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';
import { BRAIN_PAGE, emptyInline, errText, fmtTime, outlineButton, runLocked, type RowBuilder } from './shared.ts';

const SLOP_PAGE_SIZE = 12;

export interface ExpressionTabHandle {
  el: HTMLElement;
  sync(): Promise<void>;
}

export function buildExpressionTab(ctx: PageContext, row: RowBuilder): ExpressionTabHandle {
  const { ui, signal } = ctx;
  const opts = { signal };
  const wrap = ui.h('div', 'companion-section-group');

  let snap: ExpressionSnapshot | null = null;
  let lastSnapDigest = '';
  let inFlightActions = 0;
  let slopQuery = '';
  let slopFilterMode = 'all';
  let slopPage = 0;

  const callExpr = async (method: string, args: unknown[], lockEls: Array<{ disabled: boolean }> = []): Promise<boolean> => {
    inFlightActions += 1;
    try {
      const next = await runLocked(ui, lockEls, () =>
        invokePanel<ExpressionSnapshot>(BRAIN_PAGE, 'expression', method, args, opts),
      );
      if (signal.aborted) return false;
      applySnapshot(next, true);
      return true;
    } catch (err) {
      if (!signal.aborted) {
        ui.toast(`操作失败：${errText(err)}`, 'bad');
        if (snap) applySnapshot(snap, true);
      }
      return false;
    } finally {
      inFlightActions = Math.max(0, inFlightActions - 1);
    }
  };

  /* ---------- 1. Core Guard Toggles, Directives & Habitual Radar ---------- */
  const mainSheet = ui.sheet({
    title: '表达与防崩',
    desc: '在推理上下文层去除客服腔与高频模板复读，不修改屏幕上显示的原始对话记录。',
  });
  const syncMsg = ui.msgline('');

  const slopSw = ui.checkbox('自动改写送给模型的历史上下文套话', {
    onChange: (on) => void callExpr('setConfig', [{ slopFilterEnabled: on }]),
  });
  const habitSw = ui.checkbox('自动检测跨段高频重复口头禅并提醒避开', {
    onChange: (on) => void callExpr('setConfig', [{ habitualRadarEnabled: on }]),
  });
  const behavSw = ui.checkbox('每周生成行为自省提醒（绝不自动改写人格）', {
    onChange: (on) => void callExpr('setConfig', [{ behaviorNotesEnabled: on }]),
  });
  const dirSw = ui.checkbox('主动搭话前按用户禁令硬门控拦截', {
    onChange: (on) => void callExpr('setConfig', [{ directivesEnabled: on }]),
  });

  /* User Directives */
  const dirRule = ui.input({ placeholder: '规则说明（例如：不要催我睡觉或提熬夜）' });
  const dirKw = ui.input({ placeholder: '硬拦截关键词，逗号分隔（如：熬夜,早点睡）' });
  const dirLocalMsg = ui.msgline('');
  const dirAddBtn = ui.button('添加禁令', {
    size: 'sm',
    variant: 'primary',
    onClick: () => {
      const rule = dirRule.value.trim();
      if (!rule) { dirLocalMsg.classList.add('bad'); dirLocalMsg.textContent = '请填写禁令规则说明。'; return; }
      const keywords = dirKw.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
      dirLocalMsg.classList.remove('bad');
      dirLocalMsg.textContent = '';
      void callExpr('addDirective', [{ rule, keywords }], [dirAddBtn, dirRule, dirKw]).then((ok) => {
        if (ok && !signal.aborted) {
          dirRule.value = '';
          dirKw.value = '';
          const note = keywords.length === 0
            ? '已添加禁令（未填关键词：仅在对话前缀生效）。'
            : '已添加用户禁令（对话与主动搭话双重生效）。';
          ui.toast(note, 'ok');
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
  const manualBanInput = ui.input({ placeholder: '手动加入禁用口头禅（如：说实话、没关系啦）' });
  const manualBanBtn = outlineButton(ui, '加入禁用', () => {
    const phrase = manualBanInput.value.trim();
    if (!phrase) { manualBanInput.focus(); return; }
    void callExpr('setHabitualOverride', [{ phrase, action: 'ban' }], [manualBanBtn, manualBanInput]).then((ok) => {
      if (ok && !signal.aborted) {
        manualBanInput.value = '';
        ui.toast(`已禁用口头禅「${phrase}」`, 'ok');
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

  mainSheet.body.append(
    syncMsg,
    row('反套话重写', slopSw.el),
    row('口头禅雷达', habitSw.el),
    row('行为自省', behavSw.el),
    row('禁令守护', dirSw.el),
    row('用户禁令', dirBox, '对话中你明确说过“别提/别再做”的禁忌也会自动提取到这里。'),
    row('口头禅管理', habitBox, '可对高频词点「允许」（保留为角色口癖）或「禁用」（提醒规避）。'),
  );

  /* ---------- 2. 64-Rule SlopFilter Library (FoldSheet) ---------- */
  const slopSheet = ui.foldSheet('companion-expr-slop', {
    title: '反套话规则库',
    desc: '内置 64 条中英文去 AI 味规则，支持逐条开关与新增自定义正则规则（含 ReDoS 校验）。',
  });
  const slopSearch = ui.input({
    type: 'search',
    placeholder: '搜索规则名称或正则表达式…',
    onInput: (v) => { slopQuery = v.trim().toLowerCase(); slopPage = 0; renderSlopRules(); },
  });
  const slopFilter = ui.select({
    value: 'all',
    options: [
      { value: 'all', label: '全部规则' },
      { value: 'zh', label: '中文内置' },
      { value: 'en', label: '英文内置' },
      { value: 'custom', label: '用户自定义' },
      { value: 'disabled', label: '已禁用' },
    ],
    onChange: (v) => { slopFilterMode = v; slopPage = 0; renderSlopRules(); },
  });
  const slopToolbar = ui.rowbar();
  slopSearch.style.flex = '1 1 220px';
  slopToolbar.append(slopSearch, slopFilter);

  const customName = ui.input({ placeholder: '规则名称（如：禁止“说白了”）' });
  const customPat = ui.input({ placeholder: '正则表达式（如：说白了|讲真）' });
  const customRepl = ui.input({ placeholder: '替换候选，用 | 分隔（如：其实|换句话说）' });
  const customFlags = ui.input({ value: 'g', placeholder: 'g' });
  customFlags.style.width = '68px';
  const customLocalMsg = ui.msgline('');
  const customAddBtn = ui.button('新增规则', {
    size: 'sm',
    variant: 'primary',
    onClick: () => {
      const name = customName.value.trim();
      const pattern = customPat.value.trim();
      const replacements = customRepl.value.split('|').map((s) => s.trim()).filter(Boolean);
      const flags = customFlags.value.trim() || 'g';
      if (!name || !pattern || replacements.length === 0) {
        customLocalMsg.classList.add('bad');
        customLocalMsg.textContent = '请填写规则名称、正则表达式以及至少一个替换候选词。';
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
          ui.toast(`已新增规则「${name}」`, 'ok');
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
  addBar2.append(customRepl, ui.h('span', 'companion-rangeval', '标志'), customFlags, customAddBtn);

  const slopList = ui.h('div', 'companion-card-list');
  const slopPager = ui.h('div', 'companion-pager');
  slopSheet.body.append(addBar1, addBar2, customLocalMsg, slopToolbar, slopList, slopPager);

  /* ---------- 3. Weekly Behavior Introspection Notes (FoldSheet) ---------- */
  const reviewSheet = ui.foldSheet('companion-expr-review', {
    title: '每周行为自省提醒',
    desc: '每条提醒均经代码侧历史原话核验，过滤模型臆造的伪问题。',
  });
  const reviewMsg = ui.msgline('');
  const reviewMetaNote = ui.h('p', 'home-note');
  const runReviewBtn = outlineButton(ui, '立即执行表达自省', () => {
    reviewMsg.classList.remove('bad');
    reviewMsg.textContent = '正在扫描近期发言执行自省…';
    void callExpr('runReviewNow', [], [runReviewBtn]).then((ok) => {
      if (ok && !signal.aborted) reviewMsg.textContent = '已完成一轮表达自省与证据核验。';
    });
  });
  const reviewBar = ui.rowbar();
  reviewBar.append(runReviewBtn, reviewMsg);
  const notesList = ui.h('div', 'companion-card-list');
  reviewSheet.body.append(reviewBar, reviewMetaNote, notesList);

  wrap.append(mainSheet.el, slopSheet.el, reviewSheet.el);

  /* ---------- Renderers ---------- */
  function renderDirectives(): void {
    dirList.replaceChildren();
    const items = snap?.directives ?? [];
    if (!items.length) {
      dirList.append(emptyInline(ui, '暂无用户禁令'));
      return;
    }
    for (const d of items) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      const delBtn = ui.button('删除', {
        size: 'sm',
        variant: 'danger',
        onClick: () => void callExpr('removeDirective', [d.id], [delBtn]),
      });
      head.append(ui.h('div', 'companion-item-text', d.rule), delBtn);
      const meta = ui.h('div', 'companion-item-meta');
      meta.append(ui.chip(d.source === 'manual' ? '手动设定' : '对话提取', 'accent'));
      for (const kw of d.keywords) meta.append(ui.chip(kw));
      if (d.expiresAt) meta.append(ui.h('span', null, `到期 ${fmtTime(d.expiresAt)}`));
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
      habitList.append(emptyInline(ui, '暂未检测到重复口头禅（对话积累后自动挖掘，也可手动加入禁用）'));
      return;
    }

    for (const r of rows) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      head.append(ui.h('div', 'companion-item-text', `「${r.phrase}」`));

      const acts = ui.h('div', 'companion-item-actions');
      const rowBtns: Array<{ disabled: boolean }> = [];
      const allowBtn = ui.button('允许', {
        size: 'sm',
        variant: r.override === 'allow' ? 'primary' : 'plain',
        onClick: () => void callExpr('setHabitualOverride', [{ phrase: r.phrase, action: 'allow' }], rowBtns),
      });
      const banBtn = ui.button('禁用', {
        size: 'sm',
        variant: r.override === 'ban' ? 'danger' : 'plain',
        onClick: () => void callExpr('setHabitualOverride', [{ phrase: r.phrase, action: 'ban' }], rowBtns),
      });
      rowBtns.push(allowBtn, banBtn);
      acts.append(allowBtn, banBtn);
      if (r.override) {
        const clearBtn = ui.button('恢复默认', {
          size: 'sm',
          onClick: () => void callExpr('setHabitualOverride', [{ phrase: r.phrase, action: 'clear' }], rowBtns),
        });
        rowBtns.push(clearBtn);
        acts.append(clearBtn);
      }
      head.append(acts);

      const meta = ui.h('div', 'companion-item-meta');
      if (r.override === 'ban') meta.append(ui.chip('用户禁用', 'warn'));
      else if (r.override === 'allow') meta.append(ui.chip('用户允许', 'accent'));
      else if (r.verdict === 'avoid') meta.append(ui.chip('建议避开', 'warn'));
      else if (r.verdict === 'keep') meta.append(ui.chip('自然口癖'));
      else meta.append(ui.chip('观察中'));
      if (r.sessionCount !== undefined) {
        meta.append(ui.h('span', null, `跨 ${r.sessionCount} 段对话 · 出现 ${r.totalCount ?? 0} 次`));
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
    slopSheet.note.textContent = `启用 ${st.activeTotal} / ${st.builtinTotal + st.customTotal} 条`;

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
      slopList.append(emptyInline(ui, '没有匹配当前筛选条件的规则'));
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
        onChange: (on) => void callExpr('toggleSlopRule', [{ id: rule.id, enabled: on }]),
      });
      head.append(toggle.el);

      const acts = ui.h('div', 'companion-item-actions');
      acts.append(ui.chip(rule.builtin ? (rule.lang === 'en' ? 'EN 内置' : 'ZH 内置') : '自定义', rule.builtin ? undefined : 'accent'));
      if (!rule.builtin) {
        const delBtn = ui.button('删除', {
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
        ui.h('span', null, `· ${rule.replacements.length} 个自然替换候选`),
      );
      item.append(head, meta);
      slopList.append(item);
    }

    const from = slopPage * SLOP_PAGE_SIZE + 1;
    const to = Math.min(filtered.length, (slopPage + 1) * SLOP_PAGE_SIZE);
    slopPager.append(ui.h('span', null, `第 ${from}–${to} 条，共 ${filtered.length} 条`));
    if (pages > 1) {
      const btns = ui.rowbar();
      btns.style.marginBottom = '0';
      const prev = outlineButton(ui, '上一页', () => { slopPage = Math.max(0, slopPage - 1); renderSlopRules(); });
      const next = outlineButton(ui, '下一页', () => { slopPage = Math.min(pages - 1, slopPage + 1); renderSlopRules(); });
      prev.disabled = slopPage === 0;
      next.disabled = slopPage >= pages - 1;
      btns.append(prev, ui.h('span', null, `${slopPage + 1} / ${pages}`), next);
      slopPager.append(btns);
    }
  }

  function renderNotes(): void {
    const notes = snap?.behaviorNotes ?? [];
    reviewSheet.note.textContent = notes.length ? `${notes.length} 条待看` : '暂无';
    reviewMetaNote.textContent = `最近自省时间：${fmtTime(snap?.lastBehaviorReviewAt)}`;
    notesList.replaceChildren();
    if (!notes.length) {
      notesList.append(emptyInline(ui, '当前没有待关注的行为自省提醒'));
      return;
    }
    for (const n of notes) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      const delBtn = ui.button('忽略', {
        size: 'sm',
        onClick: () => void callExpr('removeBehaviorNote', [n.id], [delBtn]),
      });
      head.append(ui.h('div', 'companion-item-text', n.text), delBtn);
      const meta = ui.h('div', 'companion-item-meta');
      meta.append(ui.chip(`已核验证据 ${n.evidenceCount} 条`, 'accent'), ui.h('span', null, fmtTime(n.createdAt)));
      item.append(head, meta);
      notesList.append(item);
    }
  }

  function applySnapshot(next: ExpressionSnapshot, force = false): void {
    const digest = JSON.stringify(next);
    if (!force && digest === lastSnapDigest) return;
    lastSnapDigest = digest;
    snap = next;
    slopSw.setChecked(next.config.slopFilterEnabled);
    habitSw.setChecked(next.config.habitualRadarEnabled);
    behavSw.setChecked(next.config.behaviorNotesEnabled);
    dirSw.setChecked(next.config.directivesEnabled);
    renderDirectives();
    renderHabitual();
    renderSlopRules();
    renderNotes();
  }

  return {
    el: wrap,
    async sync(): Promise<void> {
      if (inFlightActions > 0) return;
      try {
        const next = await invokePanel<ExpressionSnapshot>(BRAIN_PAGE, 'expression', 'snapshot', [], opts);
        if (!signal.aborted && inFlightActions === 0) {
          syncMsg.classList.remove('bad');
          syncMsg.textContent = '';
          applySnapshot(next);
        }
      } catch (err) {
        if (!signal.aborted) {
          syncMsg.classList.add('bad');
          syncMsg.textContent = `读取表达守护状态失败：${errText(err)}`;
        }
      }
    },
  };
}
