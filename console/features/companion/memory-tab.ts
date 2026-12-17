/**
 * Tab 1: 记忆工坊 (Memory Workshop)
 * Full CRUD & inspection for Pinned Facts, Persona (search/filter/pagination/edit/lock/version-restore/suppress),
 * Reflections (filter/pagination/suppress), Facts (search/filter/pagination/edit/archive), and Contradictions.
 */
import type { MemoryWorkshopSnapshot, PinnedCategory, PinnedLifetimeDays } from 'companion-memory';
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';
import { badge, BRAIN_PAGE, errText, fmtTime, runLocked, type RowBuilder } from './shared.ts';

const PAGE_SIZE = 12;

const PIN_CATEGORIES: Array<{ value: PinnedCategory; label: string }> = [
  { value: 'explicit', label: '明确记住' },
  { value: 'plan', label: '日程/计划' },
  { value: 'promise', label: '承诺约定' },
  { value: 'health_safety', label: '健康/安全' },
  { value: 'identity', label: '重要身份' },
];

const PIN_LIFETIMES: Array<{ value: string; label: string }> = [
  { value: '3', label: '3 天' },
  { value: '14', label: '14 天' },
  { value: '90', label: '90 天' },
  { value: '365', label: '365 天' },
];

const ENTITY_LABELS: Record<string, string> = {
  partner: '关于对方',
  self: '关于自己',
  relationship: '双方关系',
};

const STATUS_LABELS: Record<string, { label: string; tone: 'default' | 'accent' | 'warn' | 'danger' }> = {
  pending: { label: '待确认', tone: 'default' },
  confirmed: { label: '已确认', tone: 'accent' },
  promoted: { label: '已晋升', tone: 'accent' },
  denied: { label: '已否决', tone: 'danger' },
  archived: { label: '已归档', tone: 'default' },
};

const CAT_LABELS: Record<string, string> = Object.fromEntries(PIN_CATEGORIES.map((c) => [c.value, c.label]));

export interface MemoryTabHandle {
  el: HTMLElement;
  sync(): Promise<void>;
}

export function buildMemoryTab(ctx: PageContext, row: RowBuilder): MemoryTabHandle {
  const { ui, signal } = ctx;
  const opts = { signal };
  const sheet = ui.sheet({
    title: '记忆工坊',
    desc: '四层科学记忆管理：常驻重要事项、长期沉淀印象（支持编辑/锁定/版本回溯/压制）、近期反思、原子事实与矛盾仲裁。',
  });

  let snap: MemoryWorkshopSnapshot | null = null;
  let lastSnapDigest = '';
  let inFlightActions = 0;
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

  const callAction = async (action: Record<string, unknown>, lockEls: Array<{ disabled: boolean }> = []): Promise<boolean> => {
    inFlightActions += 1;
    try {
      const next = await runLocked(ui, lockEls, () =>
        invokePanel<MemoryWorkshopSnapshot>(BRAIN_PAGE, 'memory', 'action', [action], opts),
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

  /* ---------- Toggles & Stats ---------- */
  const memEnabled = ui.checkbox('启用四层科学记忆整理', {
    onChange: (on) => void callAction({ type: 'setConfig', patch: { enabled: on } }),
  });
  const memPowerful = ui.checkbox('强力记忆模式（证据晋升 / 矛盾仲裁 / 每周自省）', {
    onChange: (on) => void callAction({ type: 'setConfig', patch: { powerfulMemory: on } }),
  });
  const memPassive = ui.checkbox('每轮对话被动召回关联历史记忆', {
    onChange: (on) => void callAction({ type: 'setConfig', patch: { passiveTurnRecall: on } }),
  });
  const switchBox = ui.h('div', 'companion-switchbox');
  switchBox.append(memEnabled.el, memPowerful.el, memPassive.el);

  const statsBar = ui.h('div', 'companion-stats-bar');
  const timesLine = ui.h('div', 'companion-hint-line');
  const runMaintBtn = ui.button('立即运行一轮记忆整理', {
    size: 'sm',
    onClick: () => {
      statusLine.textContent = '正在运行一轮后台记忆提取与整理…';
      void callAction({ type: 'runMaintenanceNow' }, [runMaintBtn, runIntroBtn]).then((ok) => {
        if (ok && !signal.aborted) statusLine.textContent = '已完成一轮记忆整理。';
      });
    },
  });
  const runIntroBtn = ui.button('立即运行每周记忆自省', {
    size: 'sm',
    onClick: () => {
      statusLine.textContent = '正在执行每周记忆自省（去重 / 消歧 / 冲突审视）…';
      void callAction({ type: 'runIntrospectionNow' }, [runMaintBtn, runIntroBtn]).then((ok) => {
        if (ok && !signal.aborted) statusLine.textContent = '已完成记忆自省。';
      });
    },
  });
  const actionBar = ui.h('div', 'companion-inline');
  actionBar.append(runMaintBtn, runIntroBtn);
  const overviewBox = ui.h('div');
  overviewBox.append(statsBar, timesLine, actionBar, statusLine);

  /* ---------- Pinned Facts ---------- */
  const pinCat = ui.select({
    value: 'explicit',
    options: PIN_CATEGORIES,
  });
  const pinLife = ui.select({
    value: '90',
    options: PIN_LIFETIMES,
  });
  const pinInput = ui.input({ placeholder: '添加一条需要长期记住的重要事项、日期或约定…' });
  const pinAddBtn = ui.button('添加', {
    size: 'sm',
    variant: 'primary',
    onClick: () => {
      const text = pinInput.value.trim();
      if (!text) return;
      const category = (pinCat.value || 'explicit') as PinnedCategory;
      const lifetimeDays = (Number(pinLife.value) || 90) as PinnedLifetimeDays;
      void callAction({ type: 'addPinned', text, category, lifetimeDays }, [pinAddBtn, pinInput]).then((ok) => {
        if (ok && !signal.aborted) {
          pinInput.value = '';
          statusLine.textContent = '已添加常驻事项。';
        }
      });
    },
  });
  const pinAddRow = ui.h('div', 'companion-inline');
  pinAddRow.append(pinCat, pinLife, pinInput, pinAddBtn);
  const pinnedList = ui.h('div', 'companion-card-list');
  const pinnedBox = ui.h('div');
  pinnedBox.append(pinAddRow, pinnedList);

  /* ---------- Persona (Search + Filter + Pagination + Edit + Lock + Versions + Suppress) ---------- */
  const personaSearch = ui.input({
    type: 'search',
    placeholder: '搜索长期印象内容…',
    onInput: (v) => { personaQuery = v.trim().toLowerCase(); personaPage = 0; renderPersona(); },
  });
  const personaFilter = ui.select({
    value: 'all',
    options: [
      { value: 'all', label: '全部对象' },
      { value: 'partner', label: '关于对方' },
      { value: 'self', label: '关于自己' },
      { value: 'relationship', label: '双方关系' },
    ],
    onChange: (v) => { personaEntity = v; personaPage = 0; renderPersona(); },
  });
  const personaToolbar = ui.h('div', 'companion-toolbar');
  personaToolbar.append(personaSearch, personaFilter);
  const personaList = ui.h('div', 'companion-card-list');
  const personaPager = ui.h('div', 'companion-pager');
  const personaBox = ui.h('div');
  personaBox.append(personaToolbar, personaList, personaPager);

  /* ---------- Reflections ---------- */
  const reflFilter = ui.select({
    value: 'all',
    options: [
      { value: 'all', label: '全部状态' },
      { value: 'pending', label: '待确认' },
      { value: 'confirmed', label: '已确认' },
      { value: 'promoted', label: '已晋升' },
    ],
    onChange: (v) => { reflStatus = v; reflPage = 0; renderReflections(); },
  });
  const reflToolbar = ui.h('div', 'companion-toolbar');
  reflToolbar.append(reflFilter);
  const reflList = ui.h('div', 'companion-card-list');
  const reflPager = ui.h('div', 'companion-pager');
  const reflBox = ui.h('div');
  reflBox.append(reflToolbar, reflList, reflPager);

  /* ---------- Facts (Search + Source Filter + Pagination + Edit + Archive) ---------- */
  const factSearch = ui.input({
    type: 'search',
    placeholder: '搜索近期原子事实…',
    onInput: (v) => { factQuery = v.trim().toLowerCase(); factPage = 0; renderFacts(); },
  });
  const factFilter = ui.select({
    value: 'all',
    options: [
      { value: 'all', label: '全部来源' },
      { value: 'user', label: '对方说' },
      { value: 'ai_disclosure', label: 'AI 自述' },
    ],
    onChange: (v) => { factSource = v; factPage = 0; renderFacts(); },
  });
  const factToolbar = ui.h('div', 'companion-toolbar');
  factToolbar.append(factSearch, factFilter);
  const factList = ui.h('div', 'companion-card-list');
  const factPager = ui.h('div', 'companion-pager');
  const factBox = ui.h('div');
  factBox.append(factToolbar, factList, factPager);

  /* ---------- Contradictions ---------- */
  const contraList = ui.h('div', 'companion-card-list');

  sheet.body.append(
    row('记忆引擎开关', switchBox, '四层沉淀默认使用轻量/主模型在后台分批运行，不拖慢前台回复。'),
    row('运行概览', overviewBox),
    row('常驻重要事项', pinnedBox, '明确要求记住的事项、日期承诺与健康安全边界，不受遗忘衰减影响，到期自动清理。'),
    row('长期沉淀印象', personaBox, '支持搜索筛选、直接编辑修正、锁定保护（永不自动衰减）、查看历史版本并一键回溯。'),
    row('近期相处反思', reflBox, '多条原子事实归纳出的模式，经跨时段印证后自动晋升为长期印象。'),
    row('近期原子事实', factBox, '从对话中提炼的具体事件与偏好，标记来源以防止 AI 自我强化幻觉。'),
    row('待审记忆矛盾', contraList, '新旧长期印象发生冲突时暂停自动覆盖，交由你决定保留哪一条。'),
  );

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
    container.append(ui.h('span', null, `显示第 ${from}–${to} 条，共 ${total} 条`));
    if (pages > 1) {
      const btns = ui.h('div', 'companion-inline');
      const prev = ui.button('上一页', { size: 'sm', onClick: () => onChange(Math.max(0, page - 1)) });
      const next = ui.button('下一页', { size: 'sm', onClick: () => onChange(Math.min(pages - 1, page + 1)) });
      prev.disabled = page === 0;
      next.disabled = page >= pages - 1;
      btns.append(prev, ui.h('span', null, `${page + 1} / ${pages}`), next);
      container.append(btns);
    }
  }

  function renderStats(): void {
    if (!snap) return;
    const s = snap.stats;
    const pills: Array<[string, string]> = [
      ['对话日志', `${s.journalCount}`],
      ['活跃/归档事实', `${s.activeFacts} / ${s.archivedFacts}`],
      ['常驻事项', `${s.livePinned}`],
      ['活跃反思', `${s.activeReflections}`],
      ['长期印象', `${s.activePersona}`],
      ['待审矛盾', `${s.openContradictions}`],
    ];
    statsBar.replaceChildren(...pills.map(([k, v]) => {
      const el = ui.h('span', 'companion-stat-pill');
      el.append(ui.h('span', null, k), ui.h('strong', null, v));
      return el;
    }));
    timesLine.textContent = `最近反思归纳：${fmtTime(s.lastSynthesisAt)} · 最近反驳巡检：${fmtTime(s.lastRebuttalScanAt)} · 最近每周自省：${fmtTime(s.lastIntrospectionAt)}`;
  }

  function renderPinned(): void {
    pinnedList.replaceChildren();
    const items = snap?.pinned ?? [];
    if (!items.length) {
      pinnedList.append(ui.placeholder('暂无常驻事项'));
      return;
    }
    for (const p of items) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      const text = ui.h('div', 'companion-item-text', p.text);
      const delBtn = ui.button('删除', {
        size: 'sm',
        variant: 'danger',
        onClick: () => void callAction({ type: 'deletePinned', id: p.id }, [delBtn]),
      });
      head.append(text, delBtn);
      const meta = ui.h('div', 'companion-item-meta');
      meta.append(
        badge(ui, CAT_LABELS[p.category] ?? p.category, 'accent'),
        badge(ui, `有效期至 ${p.expiresAt.slice(0, 10)}`),
        ui.h('span', null, `修订 v${p.rev}`),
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
      personaList.append(ui.placeholder(all.length ? '没有匹配筛选条件的长期印象' : '尚无长期沉淀印象'));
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
      const editBtn = ui.button(editingPersonaId === entry.id ? '收起编辑' : '编辑', {
        size: 'sm',
        onClick: () => {
          editingPersonaId = editingPersonaId === entry.id ? null : entry.id;
          renderPersona();
        },
      });
      const lockBtn = ui.button(entry.protected ? '解锁' : '锁定', {
        size: 'sm',
        onClick: () => void callAction({ type: 'toggleProtectPersona', id: entry.id }, [lockBtn]),
      });
      acts.append(editBtn, lockBtn);

      if (entry.versionHistory.length > 0) {
        const verBtn = ui.button(
          expandedVersionId === entry.id ? '收起历史' : `历史版本 (${entry.versionHistory.length})`,
          {
            size: 'sm',
            onClick: () => {
              expandedVersionId = expandedVersionId === entry.id ? null : entry.id;
              renderPersona();
            },
          },
        );
        acts.append(verBtn);
      }

      const supBtn = ui.button('压制', {
        size: 'sm',
        variant: 'danger',
        onClick: () => {
          void ui.confirm({
            title: '永久压制这条长期印象？',
            body: `压制后将不再注入对话，也不会被重复归纳恢复：\n\n「${entry.text}」`,
            danger: true,
          }).then((yes) => {
            if (yes) void callAction({ type: 'suppressPersona', id: entry.id }, [supBtn]);
          });
        },
      });
      acts.append(supBtn);
      head.append(acts);

      const meta = ui.h('div', 'companion-item-meta');
      meta.append(badge(ui, ENTITY_LABELS[entry.entity] ?? entry.entity, 'accent'));
      if (entry.protected) meta.append(badge(ui, '已锁定保护', 'warn'));
      meta.append(
        ui.h('span', null, `印证 ${entry.reinforcement.toFixed(1)}`),
        ui.h('span', null, `反驳 ${entry.disputation.toFixed(1)}`),
        ui.h('span', null, `提及 ${entry.mentionCount} 次`),
        ui.h('span', null, `更新于 ${fmtTime(entry.updatedAt)}`),
      );
      item.append(head, meta);

      if (editingPersonaId === entry.id) {
        const editRow = ui.h('div', 'companion-edit-row');
        const input = ui.input({ value: entry.text });
        const saveBtn = ui.button('保存修改', {
          size: 'sm',
          variant: 'primary',
          onClick: () => {
            const nextText = input.value.trim();
            if (!nextText) return;
            void callAction({ type: 'editPersona', id: entry.id, text: nextText }, [saveBtn, input]).then((ok) => {
              if (ok && !signal.aborted) {
                editingPersonaId = null;
                statusLine.textContent = '已更新长期印象（已自动保存旧版至历史记录）。';
                renderPersona();
              }
            });
          },
        });
        const cancelBtn = ui.button('取消', {
          size: 'sm',
          onClick: () => { editingPersonaId = null; renderPersona(); },
        });
        editRow.append(input, saveBtn, cancelBtn);
        item.append(editRow);
      }

      if (expandedVersionId === entry.id && entry.versionHistory.length > 0) {
        const vList = ui.h('div', 'companion-version-list');
        entry.versionHistory.forEach((v, idx) => {
          const vRow = ui.h('div', 'companion-version-item');
          const vInfo = ui.h('div', null, `v${idx + 1} (${fmtTime(v.replacedAt)}${v.reason ? ` · ${v.reason}` : ''})：${v.text}`);
          const restoreBtn = ui.button('恢复此版本', {
            size: 'sm',
            onClick: () => {
              void ui.confirm({
                title: '恢复此历史版本？',
                body: `当前版本会被保留在历史记录中，内容将切换为：\n\n「${v.text}」`,
              }).then((yes) => {
                if (yes) {
                  void callAction({ type: 'restorePersonaVersion', id: entry.id, versionIndex: idx }, [restoreBtn]).then((ok) => {
                    if (ok && !signal.aborted) statusLine.textContent = '已恢复历史版本。';
                  });
                }
              });
            },
          });
          vRow.append(vInfo, restoreBtn);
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
      reflList.append(ui.placeholder(all.length ? '该状态下暂无反思' : '暂无近期相处反思'));
      reflPager.replaceChildren();
      return;
    }
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    reflPage = Math.min(reflPage, pages - 1);
    const slice = filtered.slice(reflPage * PAGE_SIZE, (reflPage + 1) * PAGE_SIZE);

    for (const r of slice) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      head.append(ui.h('div', 'companion-item-text', r.text));
      const supBtn = ui.button('永久压制', {
        size: 'sm',
        variant: 'danger',
        onClick: () => {
          void ui.confirm({
            title: '永久压制这条反思？',
            body: `压制后该反思将退出晋升链路并阻止重复归纳：\n\n「${r.text}」`,
            danger: true,
          }).then((yes) => {
            if (yes) void callAction({ type: 'suppressReflection', id: r.id }, [supBtn]);
          });
        },
      });
      head.append(supBtn);
      const st = STATUS_LABELS[r.status] ?? { label: r.status, tone: 'default' as const };
      const meta = ui.h('div', 'companion-item-meta');
      meta.append(
        badge(ui, st.label, st.tone),
        badge(ui, ENTITY_LABELS[r.entity] ?? r.entity),
        ui.h('span', null, `用户依据 ${r.userFactCount} · AI自述 ${r.aiFactCount}`),
        ui.h('span', null, `印证 ${r.reinforcement.toFixed(1)} / 反驳 ${r.disputation.toFixed(1)}`),
        ui.h('span', null, `对话浮现 ${r.surfacedCount} 次`),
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
      factList.append(ui.placeholder(all.length ? '没有匹配筛选条件的原子事实' : '暂无活跃原子事实'));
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
      const editBtn = ui.button(editingFactId === f.id ? '收起' : '编辑', {
        size: 'sm',
        onClick: () => {
          editingFactId = editingFactId === f.id ? null : f.id;
          renderFacts();
        },
      });
      const archBtn = ui.button('归档', {
        size: 'sm',
        onClick: () => void callAction({ type: 'archiveFact', id: f.id }, [archBtn]),
      });
      acts.append(editBtn, archBtn);
      head.append(acts);

      const meta = ui.h('div', 'companion-item-meta');
      meta.append(
        badge(ui, f.source === 'user' ? '对方说' : 'AI 自述', f.source === 'user' ? 'accent' : 'default'),
        badge(ui, `重要度 ${f.importance}/5`),
        ui.h('span', null, f.eventTime ? `日期 ${f.eventTime}` : `记录于 ${fmtTime(f.createdAt)}`),
      );
      if (f.absorbedBy) meta.append(badge(ui, '已纳入反思'));
      item.append(head, meta);

      if (editingFactId === f.id) {
        const editRow = ui.h('div', 'companion-edit-row');
        const input = ui.input({ value: f.text });
        const saveBtn = ui.button('保存', {
          size: 'sm',
          variant: 'primary',
          onClick: () => {
            const nextText = input.value.trim();
            if (!nextText) return;
            void callAction({ type: 'editFact', id: f.id, text: nextText }, [saveBtn, input]).then((ok) => {
              if (ok && !signal.aborted) {
                editingFactId = null;
                statusLine.textContent = '已修正原子事实。';
                renderFacts();
              }
            });
          },
        });
        const cancelBtn = ui.button('取消', {
          size: 'sm',
          onClick: () => { editingFactId = null; renderFacts(); },
        });
        editRow.append(input, saveBtn, cancelBtn);
        item.append(editRow);
      }

      factList.append(item);
    }

    renderPager(factPager, filtered.length, factPage, (p) => { factPage = p; renderFacts(); });
  }

  function renderContradictions(): void {
    contraList.replaceChildren();
    const items = snap?.contradictions ?? [];
    if (!items.length) {
      contraList.append(ui.placeholder('当前没有待处理的记忆矛盾'));
      return;
    }
    for (const c of items) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      const desc = ui.h('div', 'companion-item-text', `旧：「${c.existingText}」\n新：「${c.candidateText}」`);
      const acts = ui.h('div', 'companion-item-actions');
      const keepOld = ui.button('保留旧的', {
        size: 'sm',
        onClick: () => void callAction({ type: 'resolveContradiction', id: c.id, keep: 'existing' }, [keepOld, takeNew]),
      });
      const takeNew = ui.button('采纳新的', {
        size: 'sm',
        variant: 'primary',
        onClick: () => void callAction({ type: 'resolveContradiction', id: c.id, keep: 'candidate' }, [keepOld, takeNew]),
      });
      acts.append(keepOld, takeNew);
      head.append(desc, acts);
      const meta = ui.h('div', 'companion-item-meta');
      meta.append(
        badge(ui, ENTITY_LABELS[c.entity] ?? c.entity, 'warn'),
        ui.h('span', null, c.reason || '新旧印象冲突'),
      );
      item.append(head, meta);
      contraList.append(item);
    }
  }

  function applySnapshot(next: MemoryWorkshopSnapshot, forceRender = false): void {
    const digest = JSON.stringify(next);
    if (!forceRender && digest === lastSnapDigest) return;
    lastSnapDigest = digest;
    snap = next;
    memEnabled.setChecked(next.config.enabled);
    memPowerful.setChecked(next.config.powerfulMemory);
    memPassive.setChecked(next.config.passiveTurnRecall);
    if (editingPersonaId && !next.persona.some((e) => e.id === editingPersonaId)) {
      editingPersonaId = null;
    }
    if (editingFactId && !next.facts.some((f) => f.id === editingFactId)) {
      editingFactId = null;
    }
    renderStats();
    renderPinned();
    // Avoid clobbering active inline edit input during background polls; always re-render after explicit actions
    if (forceRender || !editingPersonaId) renderPersona();
    renderReflections();
    if (forceRender || !editingFactId) renderFacts();
    renderContradictions();
  }

  return {
    el: sheet.el,
    async sync(): Promise<void> {
      if (inFlightActions > 0) return;
      try {
        const next = await invokePanel<MemoryWorkshopSnapshot>(BRAIN_PAGE, 'memory', 'snapshot', [], opts);
        if (!signal.aborted && inFlightActions === 0) applySnapshot(next);
      } catch (err) {
        if (!signal.aborted) statusLine.textContent = `记忆数据加载失败：${errText(err)}`;
      }
    },
  };
}
