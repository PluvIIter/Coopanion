/**
 * Section 1 of 「情感与记忆」: 记忆工坊 (4-Layer Memory Workshop)
 * Uses Coopanion's native `ui.statgrid`, `ui.pill`, `ui.chip`, `ui.foldSheet`,
 * single-setting `companion-row`, and compact `emptyInline` patterns.
 */
import type { MemoryWorkshopSnapshot, PinnedCategory, PinnedLifetimeDays } from 'companion-memory';
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';
import { BRAIN_PAGE, emptyInline, errText, fmtTime, outlineButton, runLocked, type RowBuilder } from './shared.ts';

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

const STATUS_LABELS: Record<string, { label: string; tone?: 'accent' | 'warn' }> = {
  pending: { label: '待确认' },
  confirmed: { label: '已确认', tone: 'accent' },
  promoted: { label: '已晋升', tone: 'accent' },
  denied: { label: '已否决', tone: 'warn' },
  archived: { label: '已归档' },
};

const CAT_LABELS: Record<string, string> = Object.fromEntries(PIN_CATEGORIES.map((c) => [c.value, c.label]));

export interface MemoryTabHandle {
  el: HTMLElement;
  sync(): Promise<void>;
}

export function buildMemoryTab(ctx: PageContext, row: RowBuilder): MemoryTabHandle {
  const { ui, signal } = ctx;
  const opts = { signal };
  const wrap = ui.h('div', 'companion-section-group');

  /* ---------- 1. Core Memory Overview & Toggles ---------- */
  const mainSheet = ui.sheet({
    title: '记忆工坊',
    desc: '四层科学记忆（对话日志 → 原子事实 → 相处反思 → 长期印象），在后台异步沉淀不阻塞回复。',
  });
  const statusPill = ui.pill('读取中', 'off');
  mainSheet.el.querySelector(':scope > h3')?.append(statusPill);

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

  const callAction = async (
    action: Record<string, unknown>,
    lockEls: Array<{ disabled: boolean }> = [],
    renderOpts?: { forcePersona?: boolean; forceFacts?: boolean },
  ): Promise<boolean> => {
    inFlightActions += 1;
    try {
      const next = await runLocked(ui, lockEls, () =>
        invokePanel<MemoryWorkshopSnapshot>(BRAIN_PAGE, 'memory', 'action', [action], opts),
      );
      if (signal.aborted) return false;
      applySnapshot(next, true, renderOpts);
      return true;
    } catch (err) {
      if (!signal.aborted) {
        const msg = `操作失败：${errText(err)}`;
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
    { k: '对话日志', v: journalVal },
    { k: '活跃事实', v: factsVal },
    { k: '常驻事项', v: pinnedVal },
    { k: '长期印象', v: personaVal, accent: true },
  ]);

  /* Individual Toggles (one setting per companion-row) */
  const memEnabled = ui.checkbox('启用四层科学记忆整理', {
    onChange: (on) => void callAction({ type: 'setConfig', patch: { enabled: on } }),
  });
  const memPowerful = ui.checkbox('开启证据晋升、矛盾仲裁与每周记忆自省', {
    onChange: (on) => void callAction({ type: 'setConfig', patch: { powerfulMemory: on } }),
  });
  const memPassive = ui.checkbox('每轮对话自动检索并召回关联历史记忆', {
    onChange: (on) => void callAction({ type: 'setConfig', patch: { passiveTurnRecall: on } }),
  });

  const timesNote = ui.h('p', 'home-note');
  const runMaintBtn = outlineButton(ui, '立即运行记忆整理', () => {
    statusLine.classList.remove('bad');
    statusLine.textContent = '正在运行一轮后台记忆整理…';
    void callAction({ type: 'runMaintenanceNow' }, [runMaintBtn, runIntroBtn]).then((ok) => {
      if (ok && !signal.aborted) statusLine.textContent = '已完成一轮记忆整理。';
    });
  });
  const runIntroBtn = outlineButton(ui, '运行每周记忆自省', () => {
    statusLine.classList.remove('bad');
    statusLine.textContent = '正在执行每周记忆自省（去重 / 消歧 / 冲突审视）…';
    void callAction({ type: 'runIntrospectionNow' }, [runMaintBtn, runIntroBtn]).then((ok) => {
      if (ok && !signal.aborted) statusLine.textContent = '已完成每周记忆自省。';
    });
  });
  const maintBar = ui.rowbar();
  maintBar.append(runMaintBtn, runIntroBtn, statusLine);

  /* Pinned Facts */
  const pinCat = ui.select({ value: 'explicit', options: PIN_CATEGORIES });
  const pinLife = ui.select({ value: '90', options: PIN_LIFETIMES });
  const pinInput = ui.input({ placeholder: '添加需要长期记住的重要事项、日期或约定…' });
  const pinAddBtn = ui.button('添加', {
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
          ui.toast('已添加常驻事项', 'ok');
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

  /* Contradictions (shown prominently only when conflicts exist) */
  const contraList = ui.h('div', 'companion-card-list');
  const contraRow = row('待审记忆矛盾', contraList, '新旧长期印象发生冲突时暂停自动覆盖，由你决定保留哪一条。');
  contraRow.hidden = true;

  mainSheet.body.append(
    statGrid,
    row('记忆整理', memEnabled.el),
    row('强力记忆', memPowerful.el),
    row('被动召回', memPassive.el),
    row('手动维护', maintBar, timesNote),
    row('常驻事项', pinnedBox, '不受遗忘衰减影响，到期自动清理。'),
    contraRow,
  );

  /* ---------- 1.5 Tuning Sheet (Folded, Auto-Save) ---------- */
  const tuningSheet = ui.foldSheet('companion-memory-tuning', {
    title: '提取与召回节奏',
    desc: '调整后台记忆提取、反思归纳与被动召回的触发频率；修改后按回车或移开焦点自动保存。',
  });
  const doc = ctx.root.ownerDocument;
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
        ui.toast(`${label}须在 ${min}–${max} 之间`, 'bad');
        return;
      }
      inp.value = String(n);
      if (inp.value === inp.dataset.saved) return;
      void callAction({ type: 'setConfig', patch: { [key]: n } }).then((ok) => {
        if (ok && !signal.aborted) inp.dataset.saved = String(n);
      });
    }, { signal });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); }, { signal });
    const box = ui.h('div', 'companion-rangebox');
    box.append(inp, ui.h('span', 'companion-rangeval', unit));
    return { el: row(label, box, hint), inp };
  };
  const extractRow = makeTuningRow('提取间隔', 'extractEveryUserTurns', 1, 20, '轮用户发言', '累计多少轮用户消息后在后台提炼一批原子事实。');
  const synthRow = makeTuningRow('归纳阈值', 'synthesisMinFacts', 2, 30, '条原子事实', '未归纳原子事实达到该数量时尝试归纳相处反思。');
  const passiveCoolRow = makeTuningRow('被动召回冷却', 'passiveCooldownTurns', 1, 20, '轮对话', '同一条记忆被静默召回后间隔多少轮才允许再次浮现。');
  tuningSheet.body.append(extractRow.el, synthRow.el, passiveCoolRow.el);

  /* ---------- 2. Persona (FoldSheet, defaultOpen: true) ---------- */
  const personaSheet = ui.foldSheet('companion-memory-persona', {
    title: '长期沉淀印象',
    desc: '支持检索筛选、直接编辑修正、锁定保护（永不衰减）以及历史版本回溯。',
    defaultOpen: true,
  });
  const personaSearch = ui.input({
    type: 'search',
    placeholder: '搜索长期印象…',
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
  const personaToolbar = ui.rowbar();
  personaSearch.style.flex = '1 1 220px';
  personaToolbar.append(personaSearch, personaFilter);
  const personaList = ui.h('div', 'companion-card-list');
  const personaPager = ui.h('div', 'companion-pager');
  personaSheet.body.append(personaToolbar, personaList, personaPager);

  /* ---------- 3. Reflections (FoldSheet) ---------- */
  const reflSheet = ui.foldSheet('companion-memory-reflections', {
    title: '近期相处反思',
    desc: '多条原子事实归纳出的规律，经跨时段印证后晋升为长期印象。',
  });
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
  const reflToolbar = ui.rowbar();
  reflToolbar.append(reflFilter);
  const reflList = ui.h('div', 'companion-card-list');
  const reflPager = ui.h('div', 'companion-pager');
  reflSheet.body.append(reflToolbar, reflList, reflPager);

  /* ---------- 4. Atomic Facts (FoldSheet) ---------- */
  const factSheet = ui.foldSheet('companion-memory-facts', {
    title: '近期原子事实',
    desc: '从对话中提炼的具体事件与偏好，区分来源以防 AI 自我强化幻觉。',
  });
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
  const factToolbar = ui.rowbar();
  factSearch.style.flex = '1 1 220px';
  factToolbar.append(factSearch, factFilter);
  const factList = ui.h('div', 'companion-card-list');
  const factPager = ui.h('div', 'companion-pager');
  factSheet.body.append(factToolbar, factList, factPager);

  wrap.append(mainSheet.el, tuningSheet.el, personaSheet.el, reflSheet.el, factSheet.el);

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
    container.append(ui.h('span', null, `第 ${from}–${to} 条，共 ${total} 条`));
    if (pages > 1) {
      const btns = ui.rowbar();
      btns.style.marginBottom = '0';
      const prev = outlineButton(ui, '上一页', () => onChange(Math.max(0, page - 1)));
      const next = outlineButton(ui, '下一页', () => onChange(Math.min(pages - 1, page + 1)));
      prev.disabled = page === 0;
      next.disabled = page >= pages - 1;
      btns.append(prev, ui.h('span', null, `${page + 1} / ${pages}`), next);
      container.append(btns);
    }
  }

  function renderStats(): void {
    if (!snap) return;
    const s = snap.stats;
    statusPill.textContent = snap.config.enabled ? '运行中' : '已暂停';
    statusPill.className = snap.config.enabled ? 'pill on' : 'pill off';
    journalVal.textContent = String(s.journalCount);
    factsVal.textContent = `${s.activeFacts} / ${s.archivedFacts}`;
    pinnedVal.textContent = String(s.livePinned);
    personaVal.textContent = String(s.activePersona);
    timesNote.textContent = `反思归纳：${fmtTime(s.lastSynthesisAt)} · 反驳巡检：${fmtTime(s.lastRebuttalScanAt)} · 每周自省：${fmtTime(s.lastIntrospectionAt)}`;
    personaSheet.note.textContent = `${snap.persona.length} 条`;
    reflSheet.note.textContent = `${snap.reflections.length} 条`;
    factSheet.note.textContent = s.activeFacts > snap.facts.length
      ? `显示前 ${snap.facts.length} / 共 ${s.activeFacts} 条`
      : `${snap.facts.length} 条`;
  }

  function renderPinned(): void {
    pinnedList.replaceChildren();
    const items = snap?.pinned ?? [];
    if (!items.length) {
      pinnedList.append(emptyInline(ui, '暂无常驻事项'));
      return;
    }
    for (const p of items) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      const delBtn = ui.button('删除', {
        size: 'sm',
        variant: 'danger',
        onClick: () => void callAction({ type: 'deletePinned', id: p.id }, [delBtn]),
      });
      head.append(ui.h('div', 'companion-item-text', p.text), delBtn);
      const meta = ui.h('div', 'companion-item-meta');
      meta.append(
        ui.chip(CAT_LABELS[p.category] ?? p.category, 'accent'),
        ui.chip(`有效期至 ${p.expiresAt.slice(0, 10)}`),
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
      personaList.append(emptyInline(ui, all.length ? '没有匹配筛选条件的长期印象' : '尚无长期沉淀印象'));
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
      const editBtn = ui.button(editingPersonaId === entry.id ? '收起' : '编辑', {
        size: 'sm',
        onClick: () => { editingPersonaId = editingPersonaId === entry.id ? null : entry.id; renderPersona(); },
      });
      const lockBtn = ui.button(entry.protected ? '解锁' : '锁定', {
        size: 'sm',
        onClick: () => void callAction({ type: 'toggleProtectPersona', id: entry.id }, [lockBtn]),
      });
      acts.append(editBtn, lockBtn);

      if (entry.versionHistory.length > 0) {
        const verBtn = ui.button(
          expandedVersionId === entry.id ? '收起历史' : `历史 (${entry.versionHistory.length})`,
          {
            size: 'sm',
            onClick: () => { expandedVersionId = expandedVersionId === entry.id ? null : entry.id; renderPersona(); },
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
      meta.append(ui.chip(ENTITY_LABELS[entry.entity] ?? entry.entity, 'accent'));
      if (entry.protected) meta.append(ui.chip('已锁定', 'warn'));
      meta.append(
        ui.h('span', null, `印证 ${entry.reinforcement.toFixed(1)} · 反驳 ${entry.disputation.toFixed(1)} · 提及 ${entry.mentionCount} 次 · ${fmtTime(entry.updatedAt)}`),
      );
      item.append(head, meta);

      if (editingPersonaId === entry.id) {
        const editBar = ui.rowbar();
        editBar.style.marginTop = '6px';
        editBar.style.marginBottom = '0';
        const input = ui.input({ value: entry.text });
        input.style.flex = '1 1 240px';
        const saveBtn = ui.button('保存', {
          size: 'sm',
          variant: 'primary',
          onClick: () => {
            const nextText = input.value.trim();
            if (!nextText) return;
            void callAction({ type: 'editPersona', id: entry.id, text: nextText }, [saveBtn, input], { forcePersona: true }).then((ok) => {
              if (ok && !signal.aborted) {
                editingPersonaId = null;
                ui.toast('已更新长期印象（旧版已留存）', 'ok');
                renderPersona();
              }
            });
          },
        });
        const cancelBtn = ui.button('取消', {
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
          vRow.append(ui.h('span', null, `v${idx + 1} (${fmtTime(v.replacedAt)}${v.reason ? ` · ${v.reason}` : ''})：${v.text}`));
          const restoreBtn = outlineButton(ui, '恢复', () => {
            void ui.confirm({
              title: '恢复此历史版本？',
              body: `当前版本会被保留在历史记录中，内容将切换为：\n\n「${v.text}」`,
            }).then((yes) => {
              if (yes) {
                void callAction({ type: 'restorePersonaVersion', id: entry.id, versionIndex: idx }, [restoreBtn]).then((ok) => {
                  if (ok && !signal.aborted) ui.toast('已恢复历史版本', 'ok');
                });
              }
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
      reflList.append(emptyInline(ui, all.length ? '该状态下暂无反思' : '暂无近期相处反思'));
      reflPager.replaceChildren();
      return;
    }
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    reflPage = Math.min(reflPage, pages - 1);
    const slice = filtered.slice(reflPage * PAGE_SIZE, (reflPage + 1) * PAGE_SIZE);

    for (const r of slice) {
      const item = ui.h('div', 'companion-item-row');
      const head = ui.h('div', 'companion-item-head');
      const supBtn = ui.button('压制', {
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
      head.append(ui.h('div', 'companion-item-text', r.text), supBtn);
      const st = STATUS_LABELS[r.status] ?? { label: r.status };
      const meta = ui.h('div', 'companion-item-meta');
      meta.append(
        ui.chip(st.label, st.tone),
        ui.chip(ENTITY_LABELS[r.entity] ?? r.entity),
        ui.h('span', null, `用户 ${r.userFactCount} · AI ${r.aiFactCount} · 印证 ${r.reinforcement.toFixed(1)} / 反驳 ${r.disputation.toFixed(1)} · 浮现 ${r.surfacedCount} 次`),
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
      factList.append(emptyInline(ui, all.length ? '没有匹配筛选条件的原子事实' : '暂无活跃原子事实'));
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
        onClick: () => { editingFactId = editingFactId === f.id ? null : f.id; renderFacts(); },
      });
      const archBtn = ui.button('归档', {
        size: 'sm',
        onClick: () => void callAction({ type: 'archiveFact', id: f.id }, [archBtn]),
      });
      acts.append(editBtn, archBtn);
      head.append(acts);

      const meta = ui.h('div', 'companion-item-meta');
      meta.append(
        ui.chip(f.source === 'user' ? '对方说' : 'AI 自述', f.source === 'user' ? 'accent' : undefined),
        ui.chip(`重要度 ${f.importance}/5`),
        ui.h('span', null, f.eventTime ? `日期 ${f.eventTime}` : fmtTime(f.createdAt)),
      );
      if (f.absorbedBy) meta.append(ui.chip('已纳入反思'));
      item.append(head, meta);

      if (editingFactId === f.id) {
        const editBar = ui.rowbar();
        editBar.style.marginTop = '6px';
        editBar.style.marginBottom = '0';
        const input = ui.input({ value: f.text });
        input.style.flex = '1 1 240px';
        const saveBtn = ui.button('保存', {
          size: 'sm',
          variant: 'primary',
          onClick: () => {
            const nextText = input.value.trim();
            if (!nextText) return;
            void callAction({ type: 'editFact', id: f.id, text: nextText }, [saveBtn, input], { forceFacts: true }).then((ok) => {
              if (ok && !signal.aborted) {
                editingFactId = null;
                ui.toast('已修正原子事实', 'ok');
                renderFacts();
              }
            });
          },
        });
        const cancelBtn = ui.button('取消', {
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
      const desc = ui.h('div', 'companion-item-text', `旧：「${c.existingText}」\n新：「${c.candidateText}」`);
      const acts = ui.h('div', 'companion-item-actions');
      const keepOld = outlineButton(ui, '保留旧的', () => {
        void callAction({ type: 'resolveContradiction', id: c.id, keep: 'existing' }, [keepOld, takeNew]);
      });
      const takeNew = ui.button('采纳新的', {
        size: 'sm',
        variant: 'primary',
        onClick: () => void callAction({ type: 'resolveContradiction', id: c.id, keep: 'candidate' }, [keepOld, takeNew]),
      });
      acts.append(keepOld, takeNew);
      head.append(desc, acts);
      const meta = ui.h('div', 'companion-item-meta');
      meta.append(ui.chip(ENTITY_LABELS[c.entity] ?? c.entity, 'warn'), ui.h('span', null, c.reason || '新旧印象冲突'));
      item.append(head, meta);
      contraList.append(item);
    }
  }

  function applySnapshot(
    next: MemoryWorkshopSnapshot,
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

  return {
    el: wrap,
    async sync(): Promise<void> {
      if (inFlightActions > 0) return;
      try {
        const next = await invokePanel<MemoryWorkshopSnapshot>(BRAIN_PAGE, 'memory', 'snapshot', [], opts);
        if (!signal.aborted && inFlightActions === 0) {
          if (statusLine.classList.contains('bad')) {
            statusLine.classList.remove('bad');
            statusLine.textContent = '';
          }
          applySnapshot(next);
        }
      } catch (err) {
        if (!signal.aborted) {
          lastSnapDigest = '';
          statusPill.textContent = '加载失败';
          statusPill.className = 'pill off';
          statusLine.classList.add('bad');
          statusLine.textContent = `记忆加载失败：${errText(err)}`;
        }
      }
    },
  };
}
