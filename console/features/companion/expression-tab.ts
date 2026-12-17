/**
 * Tab 2: 表达与防崩 (Expression Guard)
 * Full management for:
 * - User Directives (add/delete)
 * - Habitual Phrase Radar (allow/ban/clear per detected phrase + manual phrase ban)
 * - Full 64-Rule Builtin + Custom SlopFilter (stats, search/filter, per-rule toggle, add/remove custom rules)
 * - Code-Verified Weekly Behavior Introspection Notes (trigger now + dismiss)
 */
import type { ExpressionSnapshot, HabitualPhraseRecord } from 'companion-expression';
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';
import { badge, BRAIN_PAGE, errText, fmtTime, runLocked, type RowBuilder } from './shared.ts';

const SLOP_PAGE_SIZE = 12;

export interface ExpressionTabHandle {
  el: HTMLElement;
  sync(): Promise<void>;
}

export function buildExpressionTab(ctx: PageContext, row: RowBuilder): ExpressionTabHandle {
  const { ui, signal } = ctx;
  const opts = { signal };
  const sheet = ui.sheet({
    title: '表达与防崩',
    desc: '在模型推理层与记忆注入层同时防止“客服腔 / 模板复读 / 人设飘移”，不影响屏幕原始记录。',
  });

  let snap: ExpressionSnapshot | null = null;
  let lastSnapDigest = '';
  let inFlightActions = 0;
  let slopQuery = '';
  let slopFilterMode = 'all';
  let slopPage = 0;

  const statusLine = ui.msgline('');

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
        const msg = `操作失败：${errText(err)}`;
        statusLine.textContent = msg;
        ui.toast(msg, 'bad');
        if (snap) applySnapshot(snap, true);
      }
      return false;
    } finally {
      inFlightActions = Math.max(0, inFlightActions - 1);
    }
  };

  /* ---------- Master Toggles ---------- */
  const slopSw = ui.checkbox('反套话重写（仅改写送给模型的历史上下文，不改原对话记录）', {
    onChange: (on) => void callExpr('setConfig', [{ slopFilterEnabled: on }]),
  });
  const habitSw = ui.checkbox('口头禅雷达（自动检测跨段高频重复词并提醒规避）', {
    onChange: (on) => void callExpr('setConfig', [{ habitualRadarEnabled: on }]),
  });
  const behavSw = ui.checkbox('每周行为自省提醒（仅作提醒，绝不自动覆盖人格设定）', {
    onChange: (on) => void callExpr('setConfig', [{ behaviorNotesEnabled: on }]),
  });
  const dirSw = ui.checkbox('用户禁令优先守护（主动搭话前硬门控拦截）', {
    onChange: (on) => void callExpr('setConfig', [{ directivesEnabled: on }]),
  });
  const switchBox = ui.h('div', 'companion-switchbox');
  switchBox.append(slopSw.el, habitSw.el, behavSw.el, dirSw.el);

  /* ---------- User Directives ---------- */
  const dirRule = ui.input({ placeholder: '规则说明，例如：不要提醒我熬夜或催我睡觉' });
  const dirKw = ui.input({ placeholder: '主动搭话硬拦截关键词（逗号分隔，如：熬夜,早点睡）' });
  const dirLocalMsg = ui.msgline('');
  const dirAddBtn = ui.button('添加禁令', {
    size: 'sm',
    variant: 'primary',
    onClick: () => {
      const rule = dirRule.value.trim();
      if (!rule) { dirLocalMsg.textContent = '请填写禁令规则说明。'; return; }
      const keywords = dirKw.value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
      dirLocalMsg.textContent = '';
      void callExpr('addDirective', [{ rule, keywords }], [dirAddBtn, dirRule, dirKw]).then((ok) => {
        if (ok && !signal.aborted) {
          dirRule.value = '';
          dirKw.value = '';
          const note = keywords.length === 0
            ? '已添加禁令（未填关键词：仅在对话前缀生效，不会触发主动搭话硬拦截）。'
            : '已添加用户禁令（对话与主动搭话双重生效）。';
          dirLocalMsg.textContent = note;
          ui.toast(note, 'ok');
        }
      });
    },
  });
  const dirAddRow = ui.h('div', 'companion-inline');
  dirAddRow.append(dirRule, dirKw, dirAddBtn);
  const dirList = ui.h('div', 'companion-card-list');
  const dirBox = ui.h('div');
  dirBox.append(dirAddRow, dirLocalMsg, dirList);

  /* ---------- Habitual Phrase Radar ---------- */
  const manualBanInput = ui.input({ placeholder: '手动加入禁用口头禅（例如：说实话、没关系啦）' });
  const manualBanBtn = ui.button('加入禁用', {
    size: 'sm',
    onClick: () => {
      const phrase = manualBanInput.value.trim();
      if (!phrase) return;
      void callExpr('setHabitualOverride', [{ phrase, action: 'ban' }], [manualBanBtn, manualBanInput]).then((ok) => {
        if (ok && !signal.aborted) {
          manualBanInput.value = '';
          statusLine.textContent = `已将「${phrase}」设为禁用口头禅。`;
        }
      });
    },
  });
  const habitAddRow = ui.h('div', 'companion-inline');
  habitAddRow.append(manualBanInput, manualBanBtn);
  const habitList = ui.h('div', 'companion-card-list');
  const habitBox = ui.h('div');
  habitBox.append(habitAddRow, habitList);

  /* ---------- SlopFilter 64 Built-in + Custom Rules ---------- */
  const slopStatsBanner = ui.h('div', 'companion-stats-bar');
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
  const slopToolbar = ui.h('div', 'companion-toolbar');
  slopToolbar.append(slopSearch, slopFilter);

  // Add custom slop rule form
  const customName = ui.input({ placeholder: '规则名称（如：禁止“说白了”）' });
  const customPat = ui.input({ placeholder: '正则表达式（如：说白了|讲真）' });
  const customRepl = ui.input({ placeholder: '自然替换候选，用 | 分隔（如：其实|换句话说|倒不如说）' });
  const customFlags = ui.input({ value: 'g', placeholder: '标志（默认 g 或 gi）' });
  customFlags.classList.add('companion-num-input');
  const customLocalMsg = ui.msgline('');
  const customAddBtn = ui.button('新增自定义规则', {
    size: 'sm',
    variant: 'primary',
    onClick: () => {
      const name = customName.value.trim();
      const pattern = customPat.value.trim();
      const replacements = customRepl.value.split('|').map((s) => s.trim()).filter(Boolean);
      const flags = customFlags.value.trim() || 'g';
      if (!name || !pattern || replacements.length === 0) {
        customLocalMsg.textContent = '请填写规则名称、正则表达式以及至少一个替换候选词。';
        return;
      }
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
          customLocalMsg.textContent = `已新增自定义反套话规则「${name}」。`;
          ui.toast(`已新增自定义规则「${name}」`, 'ok');
        }
      });
    },
  });
  const customFormGrid = ui.h('div', 'companion-form-grid');
  customFormGrid.append(customName, customPat, customRepl);
  const customFormAct = ui.h('div', 'companion-inline');
  customFormAct.append(ui.h('span', null, '正则标志'), customFlags, customAddBtn);

  const slopList = ui.h('div', 'companion-card-list');
  const slopPager = ui.h('div', 'companion-pager');
  const slopBox = ui.h('div');
  slopBox.append(slopStatsBanner, customFormGrid, customFormAct, customLocalMsg, slopToolbar, slopList, slopPager);

  /* ---------- Weekly Behavior Notes ---------- */
  const reviewMetaLine = ui.h('div', 'companion-hint-line');
  const runReviewBtn = ui.button('立即执行一次表达自省', {
    size: 'sm',
    onClick: () => {
      statusLine.textContent = '正在扫描近期发言执行口头禅挖掘与行为自省…';
      void callExpr('runReviewNow', [], [runReviewBtn]).then((ok) => {
        if (ok && !signal.aborted) statusLine.textContent = '已完成一轮表达自省与证据核验。';
      });
    },
  });
  const notesList = ui.h('div', 'companion-card-list');
  const notesBox = ui.h('div');
  notesBox.append(runReviewBtn, reviewMetaLine, notesList);

  sheet.body.append(
    row('表达守护开关', switchBox),
    row('状态提示', statusLine),
    row('用户禁令列表', dirBox, '对话中你明确说过“别提/别再做”的禁忌也会自动提取到这里；主动搭话撞上禁令会静默丢弃。'),
    row('口头禅雷达', habitBox, '可对自动检出的高频词点「允许」（设为角色特色口癖）或「禁用」（提醒避开）。'),
    row('反套话规则库', slopBox, '完整移植 64 条中英文去 AI 味规则，支持逐条开关与自定义正则规则（含 ReDoS 安全校验）。'),
    row('每周行为自省提醒', notesBox, '每条提醒都经过代码侧真实历史原话核验，过滤模型臆造的伪问题。'),
  );

  function renderDirectives(): void {
    dirList.replaceChildren();
    const items = snap?.directives ?? [];
    if (!items.length) {
      dirList.append(ui.placeholder('暂无用户禁令'));
      return;
    }
    for (const d of items) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      head.append(ui.h('div', 'companion-item-text', d.rule));
      const delBtn = ui.button('删除', {
        size: 'sm',
        variant: 'danger',
        onClick: () => void callExpr('removeDirective', [d.id], [delBtn]),
      });
      head.append(delBtn);
      const meta = ui.h('div', 'companion-item-meta');
      meta.append(badge(ui, d.source === 'manual' ? '手动设定' : '对话提取', 'accent'));
      for (const kw of d.keywords) meta.append(badge(ui, kw));
      if (d.expiresAt) meta.append(ui.h('span', null, `到期：${fmtTime(d.expiresAt)}`));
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
      if (!seen.has(o.phrase)) {
        rows.push({ phrase: o.phrase, override: o.action });
      }
    }

    if (!rows.length) {
      habitList.append(ui.placeholder('暂未检测到重复口头禅（对话积累后会自动挖掘，也可手动加入禁用）'));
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
      if (r.override === 'ban') meta.append(badge(ui, '用户禁用', 'danger'));
      else if (r.override === 'allow') meta.append(badge(ui, '用户允许', 'accent'));
      else if (r.verdict === 'avoid') meta.append(badge(ui, '自动建议避开', 'warn'));
      else if (r.verdict === 'keep') meta.append(badge(ui, '自然口癖'));
      else meta.append(badge(ui, '观察中'));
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
    slopStatsBanner.replaceChildren(
      ...([
        ['内置规则', `${st.builtinTotal}`],
        ['自定义规则', `${st.customTotal}`],
        ['当前启用', `${st.activeTotal}`],
      ] as const).map(([k, v]) => {
        const el = ui.h('span', 'companion-stat-pill');
        el.append(ui.h('span', null, k), ui.h('strong', null, v));
        return el;
      }),
    );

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
      slopList.append(ui.placeholder('没有匹配当前筛选条件的反套话规则'));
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
      acts.append(badge(ui, rule.builtin ? (rule.lang === 'en' ? 'EN 内置' : 'ZH 内置') : '自定义', rule.builtin ? 'default' : 'accent'));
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
    slopPager.append(ui.h('span', null, `显示第 ${from}–${to} 条，共 ${filtered.length} 条规则`));
    if (pages > 1) {
      const btns = ui.h('div', 'companion-inline');
      const prev = ui.button('上一页', { size: 'sm', onClick: () => { slopPage = Math.max(0, slopPage - 1); renderSlopRules(); } });
      const next = ui.button('下一页', { size: 'sm', onClick: () => { slopPage = Math.min(pages - 1, slopPage + 1); renderSlopRules(); } });
      prev.disabled = slopPage === 0;
      next.disabled = slopPage >= pages - 1;
      btns.append(prev, ui.h('span', null, `${slopPage + 1} / ${pages}`), next);
      slopPager.append(btns);
    }
  }

  function renderNotes(): void {
    reviewMetaLine.textContent = `最近行为自省时间：${fmtTime(snap?.lastBehaviorReviewAt)}`;
    notesList.replaceChildren();
    const notes = snap?.behaviorNotes ?? [];
    if (!notes.length) {
      notesList.append(ui.placeholder('当前没有待关注的行为自省提醒'));
      return;
    }
    for (const n of notes) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      head.append(ui.h('div', 'companion-item-text', n.text));
      const delBtn = ui.button('忽略', {
        size: 'sm',
        onClick: () => void callExpr('removeBehaviorNote', [n.id], [delBtn]),
      });
      head.append(delBtn);
      const meta = ui.h('div', 'companion-item-meta');
      meta.append(
        badge(ui, `已核验证据 ${n.evidenceCount} 条`, 'accent'),
        ui.h('span', null, `生成于 ${fmtTime(n.createdAt)}`),
      );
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
    el: sheet.el,
    async sync(): Promise<void> {
      if (inFlightActions > 0) return;
      try {
        const next = await invokePanel<ExpressionSnapshot>(BRAIN_PAGE, 'expression', 'snapshot', [], opts);
        if (!signal.aborted && inFlightActions === 0) applySnapshot(next);
      } catch (err) {
        if (!signal.aborted) statusLine.textContent = `表达守卫加载失败：${errText(err)}`;
      }
    },
  };
}
