/**
 * 「情感与记忆」设置与工坊区（简体中文）：
 * 1. 四层科学记忆工坊：总开关、强力记忆、回复前隐式召回、统计概览、手动添加/删除常驻承诺、
 *    查看/锁定/压制长期人格印象、裁决记忆矛盾、一键运行整理。
 * 2. 去 AI 味与人格防崩塌：4 项独立开关（反套话重写 / 口头禅雷达 / 行为自省 / 用户禁令），
 *    手动添加/删除用户禁令、一键执行表达体检。
 * 3. 主动陪伴引擎：总开关、隐私模式开关、基础冷却间隔、免打扰时段、开屏问候、久坐提醒，
 *    以及「立即测试一次主动搭话」按钮（展示精确门控状态）。
 */
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';

type RowFn = (label: string, control: HTMLElement, hint?: string | HTMLElement | readonly string[]) => HTMLElement;

const PAGE = 'world:companion-brain';

interface MemorySnapshot {
  config: {
    enabled: boolean;
    powerfulMemory: boolean;
    passiveTurnRecall: boolean;
  };
  stats: {
    journalCount: number;
    activeFacts: number;
    archivedFacts: number;
    livePinned: number;
    activeReflections: number;
    activePersona: number;
    openContradictions: number;
  };
  pinned: Array<{ id: string; text: string; category: string; expiresAt: string }>;
  persona: Array<{ id: string; entity: string; text: string; protected?: boolean }>;
  contradictions: Array<{ id: string; existingText: string; candidateText: string; reason: string }>;
}

interface ExpressionSnapshot {
  config: {
    slopFilterEnabled: boolean;
    habitualRadarEnabled: boolean;
    behaviorNotesEnabled: boolean;
    directivesEnabled: boolean;
  };
  avoidPhrases: string[];
  directives: Array<{ id: string; rule: string; keywords: string[]; source: string }>;
  behaviorNotes: Array<{ id: string; text: string; evidenceCount: number }>;
}

interface ProactiveStatus {
  config: {
    enabled: boolean;
    privacyMode: boolean;
    intervalMinutes: number;
    quietStartHour: number;
    quietEndHour: number;
    startupGreeting: boolean;
    breakReminder: boolean;
    breakMinutes: number;
  };
  unansweredStreak: number;
  effectiveCooldownMinutes: number;
}

const REASON_LABELS: Record<string, string> = {
  delivered: '已成功投递一次主动搭话',
  disabled: '主动陪伴总开关已关闭',
  quiet_hours: '当前处于免打扰时段',
  cooldown_active: '冷却中（未达间隔时间）',
  in_flight: '上一轮主动搭话仍在生成中',
  no_candidate: '当前没有合适的话题候选',
  draft_empty: '辅助模型未返回有效草稿（请检查辅助模型配置）',
  blocked_directive: '已触发用户禁令硬闸，静默拦截',
  blocked_anti_repeat: '已触发三层防复读闸，避免重复唠叨',
  preempted_by_user: '检测到你刚刚互动，主动搭话已自动让位',
};

export function companionSection(ctx: PageContext, row: RowFn): { el: HTMLElement; sync: () => Promise<void> } {
  const { ui, lifecycle } = ctx;
  const signal = lifecycle.signal;
  const opts = { signal };
  const sheet = ui.sheet({ title: '情感陪伴、记忆工坊与防崩塌' });

  /* ---------- 1. 四层科学记忆工坊 ---------- */
  const memEnabled = ui.checkbox('启用四层科学记忆流水线（Facts → Pinned → Reflections → Persona）', {
    onChange: (on) => void memAction({ type: 'setConfig', patch: { enabled: on } }),
  });
  const memPowerful = ui.checkbox('启用强力记忆（证据衰减升格、矛盾仲裁与每周自省）', {
    onChange: (on) => void memAction({ type: 'setConfig', patch: { powerfulMemory: on } }),
  });
  const memPassive = ui.checkbox('启用回复前静默召回（每轮最多 2 条高置信旧记忆，8 轮冷却）', {
    onChange: (on) => void memAction({ type: 'setConfig', patch: { passiveTurnRecall: on } }),
  });
  const memStatsLine = ui.h('p', 'home-note', '正在加载记忆状态…');
  const memRunBtn = ui.button('立即运行一轮记忆整理', { variant: 'plain', size: 'sm', onClick: () => void memAction({ type: 'runMaintenanceNow' }) });
  const memMsg = ui.h('p', 'home-note');

  const pinInput = ui.input({ placeholder: '手动添加常驻事项或承诺，例如：下周三上午十点复查' });
  const pinAddBtn = ui.button('置顶记下（14天）', {
    variant: 'primary',
    size: 'sm',
    onClick: async () => {
      const text = pinInput.value.trim();
      if (!text) return;
      if (await memAction({ type: 'addPinned', text, category: 'explicit', lifetimeDays: 14 })) {
        pinInput.value = '';
      }
    },
  });
  const pinAddBar = ui.h('div', 'companion-inline');
  pinAddBar.append(pinInput, pinAddBtn);
  const pinnedList = ui.h('div', 'companion-switchbox');
  const personaList = ui.h('div', 'companion-switchbox');
  const contradictionList = ui.h('div', 'companion-switchbox');

  const memWrap = ui.h('div', 'companion-switchbox');
  memWrap.append(memEnabled.el, memPowerful.el, memPassive.el, memStatsLine, memRunBtn, pinAddBar, pinnedList, personaList, contradictionList, memMsg);

  let lastMemSig = '';
  function renderMemory(snap: MemorySnapshot): void {
    memEnabled.setChecked(snap.config.enabled);
    memPowerful.setChecked(snap.config.powerfulMemory);
    memPassive.setChecked(snap.config.passiveTurnRecall);
    const s = snap.stats;
    memStatsLine.textContent = `日志 ${s.journalCount} 条 ｜ 活跃事实 ${s.activeFacts}（归档 ${s.archivedFacts}）｜ 常驻承诺 ${s.livePinned} ｜ 反思 ${s.activeReflections} ｜ 长期人格 ${s.activePersona} ｜ 待审矛盾 ${s.openContradictions}`;

    const sig = JSON.stringify([snap.pinned, snap.persona, snap.contradictions]);
    if (sig === lastMemSig) return;
    lastMemSig = sig;

    pinnedList.replaceChildren(
      ui.h('p', 'home-note', snap.pinned.length ? '当前常驻重要事项：' : '当前无常驻重要事项。'),
      ...snap.pinned.map((p) => {
        const line = ui.h('div', 'companion-inline');
        line.append(
          ui.h('span', 'home-note', `[${p.category}] ${p.text}（至 ${p.expiresAt.slice(0, 10)}）`),
          ui.button('移除', { variant: 'plain', size: 'sm', onClick: () => void memAction({ type: 'deletePinned', id: p.id }) }),
        );
        return line;
      }),
    );

    personaList.replaceChildren(
      ui.h('p', 'home-note', snap.persona.length ? '长期沉淀印象（已同步至工作区 MEMORY_SNAPSHOT.md）：' : '暂无长期沉淀印象。'),
      ...snap.persona.slice(0, 12).map((p) => {
        const line = ui.h('div', 'companion-inline');
        line.append(
          ui.h('span', 'home-note', `[${p.entity}] ${p.text}${p.protected ? ' [已锁定]' : ''}`),
          ui.button(p.protected ? '解锁' : '锁定', { variant: 'plain', size: 'sm', onClick: () => void memAction({ type: 'toggleProtectPersona', id: p.id }) }),
          ui.button('永久压制', { variant: 'danger', size: 'sm', onClick: () => void memAction({ type: 'suppressPersona', id: p.id }) }),
        );
        return line;
      }),
    );

    contradictionList.replaceChildren(
      ...(snap.contradictions.length ? [ui.h('p', 'home-note', '待审记忆矛盾：')] : []),
      ...snap.contradictions.map((c) => {
        const line = ui.h('div', 'companion-inline');
        line.append(
          ui.h('span', 'home-note', `旧「${c.existingText}」 vs 新「${c.candidateText}」`),
          ui.button('保留旧的', { variant: 'plain', size: 'sm', onClick: () => void memAction({ type: 'resolveContradiction', id: c.id, keep: 'existing' }) }),
          ui.button('采纳新的', { variant: 'primary', size: 'sm', onClick: () => void memAction({ type: 'resolveContradiction', id: c.id, keep: 'candidate' }) }),
        );
        return line;
      }),
    );
  }

  async function memAction(action: Record<string, unknown>): Promise<boolean> {
    try {
      memMsg.textContent = action.type === 'runMaintenanceNow' ? '正在整理记忆…' : '';
      const snap = await invokePanel<MemorySnapshot>(PAGE, 'memory', 'action', [action], opts);
      renderMemory(snap);
      if (action.type === 'runMaintenanceNow') memMsg.textContent = '本轮记忆整理已完成，已同步写入 MEMORY_SNAPSHOT.md。';
      return true;
    } catch (err) {
      if (!signal.aborted) memMsg.textContent = `记忆操作失败：${err instanceof Error ? err.message : String(err)}`;
      return false;
    }
  }

  /* ---------- 2. 去 AI 味与人格防崩塌 ---------- */
  const slopOn = ui.checkbox('Prompt 侧静默反套话重写（不改聊天存档，切断模型复读网文腔与客服腔）', {
    onChange: (on) => void exprSave({ slopFilterEnabled: on }),
  });
  const habitualOn = ui.checkbox('口头禅雷达（自动识别跨会话高频复读词并生成规避清单）', {
    onChange: (on) => void exprSave({ habitualRadarEnabled: on }),
  });
  const behaviorOn = ui.checkbox('每周行为自省（对照核心人设纠偏，绝不破坏 CONSTITUTION.md）', {
    onChange: (on) => void exprSave({ behaviorNotesEnabled: on }),
  });
  const directivesOn = ui.checkbox('用户禁令系统（记住「别再提 XX」，并在主动搭话前硬拦截）', {
    onChange: (on) => void exprSave({ directivesEnabled: on }),
  });
  const dirRuleInput = ui.input({ placeholder: '添加禁令规则，例如：不要再提加班' });
  const dirKwInput = ui.input({ placeholder: '拦截关键词（逗号分隔），例如：加班,KPI' });
  const dirAddBtn = ui.button('添加禁令', {
    variant: 'primary',
    size: 'sm',
    onClick: async () => {
      const rule = dirRuleInput.value.trim();
      if (!rule) return;
      const keywords = dirKwInput.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      try {
        const snap = await invokePanel<ExpressionSnapshot>(PAGE, 'expression', 'addDirective', [{ rule, keywords }], opts);
        dirRuleInput.value = '';
        dirKwInput.value = '';
        renderExpression(snap);
      } catch (err) {
        if (!signal.aborted) exprMsg.textContent = `添加失败：${err instanceof Error ? err.message : String(err)}`;
      }
    },
  });
  const exprReviewBtn = ui.button('立即执行一次口头禅与人设自省', {
    variant: 'plain',
    size: 'sm',
    onClick: async () => {
      exprMsg.textContent = '正在体检近期表达…';
      try {
        const snap = await invokePanel<ExpressionSnapshot>(PAGE, 'expression', 'runReviewNow', [], opts);
        renderExpression(snap);
        exprMsg.textContent = '表达自省已完成。';
      } catch (err) {
        if (!signal.aborted) exprMsg.textContent = `自省失败：${err instanceof Error ? err.message : String(err)}`;
      }
    },
  });
  const dirBar = ui.h('div', 'companion-inline');
  dirBar.append(dirRuleInput, dirKwInput, dirAddBtn);
  const directivesList = ui.h('div', 'companion-switchbox');
  const avoidLine = ui.h('p', 'home-note');
  const notesList = ui.h('div', 'companion-switchbox');
  const exprMsg = ui.h('p', 'home-note');

  const exprWrap = ui.h('div', 'companion-switchbox');
  exprWrap.append(slopOn.el, habitualOn.el, behaviorOn.el, directivesOn.el, dirBar, directivesList, avoidLine, notesList, exprReviewBtn, exprMsg);

  let lastExprSig = '';
  function renderExpression(snap: ExpressionSnapshot): void {
    slopOn.setChecked(snap.config.slopFilterEnabled);
    habitualOn.setChecked(snap.config.habitualRadarEnabled);
    behaviorOn.setChecked(snap.config.behaviorNotesEnabled);
    directivesOn.setChecked(snap.config.directivesEnabled);

    avoidLine.textContent = snap.avoidPhrases.length
      ? `当前口头禅规避清单：${snap.avoidPhrases.join('、')}`
      : '当前无口头禅规避条目。';

    const sig = JSON.stringify([snap.directives, snap.behaviorNotes]);
    if (sig === lastExprSig) return;
    lastExprSig = sig;

    directivesList.replaceChildren(
      ui.h('p', 'home-note', snap.directives.length ? '生效中的用户禁令：' : '当前无用户禁令。'),
      ...snap.directives.map((d) => {
        const line = ui.h('div', 'companion-inline');
        line.append(
          ui.h('span', 'home-note', `${d.rule}${d.keywords.length ? `（关键词：${d.keywords.join(' / ')}）` : ''}`),
          ui.button('删除', {
            variant: 'plain',
            size: 'sm',
            onClick: async () => {
              try {
                const next = await invokePanel<ExpressionSnapshot>(PAGE, 'expression', 'removeDirective', [d.id], opts);
                renderExpression(next);
              } catch (err) {
                if (!signal.aborted) exprMsg.textContent = `删除失败：${err instanceof Error ? err.message : String(err)}`;
              }
            },
          }),
        );
        return line;
      }),
    );

    notesList.replaceChildren(
      ...(snap.behaviorNotes.length ? [ui.h('p', 'home-note', '近期行为微调提醒：')] : []),
      ...snap.behaviorNotes.map((n) => {
        const line = ui.h('div', 'companion-inline');
        line.append(
          ui.h('span', 'home-note', `${n.text}（证据 ${n.evidenceCount} 次）`),
          ui.button('忽略', {
            variant: 'plain',
            size: 'sm',
            onClick: async () => {
              try {
                const next = await invokePanel<ExpressionSnapshot>(PAGE, 'expression', 'removeBehaviorNote', [n.id], opts);
                renderExpression(next);
              } catch (err) {
                if (!signal.aborted) exprMsg.textContent = `操作失败：${err instanceof Error ? err.message : String(err)}`;
              }
            },
          }),
        );
        return line;
      }),
    );
  }

  async function exprSave(patch: Record<string, unknown>): Promise<void> {
    try {
      const snap = await invokePanel<ExpressionSnapshot>(PAGE, 'expression', 'setConfig', [patch], opts);
      renderExpression(snap);
    } catch (err) {
      if (!signal.aborted) exprMsg.textContent = `保存失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /* ---------- 3. 可插拔主动陪伴引擎 ---------- */
  let proDirty = false;
  const proEnabled = ui.checkbox('启用主动陪伴搭话（空闲时结合承诺与记忆自然找你聊）', {
    onChange: (on) => void proSave({ enabled: on }),
  });
  const proPrivacy = ui.checkbox('隐私模式（开启后绝不读取前台窗口或屏幕摘要，仅基于记忆与承诺关心）', {
    onChange: (on) => void proSave({ privacyMode: on }),
  });
  const proGreeting = ui.checkbox('开屏问候（每次启动后自然打招呼，多角度轮换不重复）', {
    onChange: (on) => void proSave({ startupGreeting: on }),
  });
  const proBreak = ui.checkbox('久坐温和提醒（连续使用电脑过久时提醒喝水活动）', {
    onChange: (on) => void proSave({ breakReminder: on }),
  });
  const proInterval = ui.input({ type: 'number', placeholder: '间隔分钟（默认 45）' });
  const proQuietStart = ui.input({ type: 'number', placeholder: '免打扰开始时（0-23）' });
  const proQuietEnd = ui.input({ type: 'number', placeholder: '免打扰结束时（0-23）' });
  for (const inp of [proInterval, proQuietStart, proQuietEnd]) {
    inp.addEventListener('input', () => { proDirty = true; }, { signal });
  }
  const proSaveNumsBtn = ui.button('保存时间参数', {
    variant: 'primary',
    size: 'sm',
    onClick: async () => {
      const iv = Number(proInterval.value.trim());
      const qs = Number(proQuietStart.value.trim());
      const qe = Number(proQuietEnd.value.trim());
      if (!Number.isFinite(iv) || !Number.isFinite(qs) || !Number.isFinite(qe)) {
        proStatusLine.textContent = '请输入有效的时间数字（间隔 5–480 分钟，时段 0–23 时）。';
        return;
      }
      if (await proSave({ intervalMinutes: iv, quietStartHour: qs, quietEndHour: qe }, true)) {
        proDirty = false;
      }
    },
  });
  const proTestBtn = ui.button('立即测试一次主动搭话', {
    variant: 'plain',
    size: 'sm',
    onClick: async () => {
      proStatusLine.textContent = '正在执行主动搭话门控链…';
      try {
        const res = await invokePanel<{ ok: boolean; reasonCode: string; text?: string }>(PAGE, 'proactive', 'triggerNow', [], opts);
        const label = REASON_LABELS[res.reasonCode] ?? res.reasonCode;
        proStatusLine.textContent = res.ok && res.text ? `${label}：「${res.text}」` : `未发起：${label}`;
      } catch (err) {
        if (!signal.aborted) proStatusLine.textContent = `测试失败：${err instanceof Error ? err.message : String(err)}`;
      }
    },
  });
  const proNumsBar = ui.h('div', 'companion-inline');
  proNumsBar.append(
    ui.h('span', 'home-note', '冷却(分)'), proInterval,
    ui.h('span', 'home-note', '免打扰'), proQuietStart,
    ui.h('span', 'home-note', '至'), proQuietEnd,
    proSaveNumsBtn,
  );
  const proStatusLine = ui.h('p', 'home-note');

  const proWrap = ui.h('div', 'companion-switchbox');
  proWrap.append(proEnabled.el, proPrivacy.el, proGreeting.el, proBreak.el, proNumsBar, proTestBtn, proStatusLine);

  function renderProactive(st: ProactiveStatus, force = false): void {
    proEnabled.setChecked(st.config.enabled);
    proPrivacy.setChecked(st.config.privacyMode);
    proGreeting.setChecked(st.config.startupGreeting);
    proBreak.setChecked(st.config.breakReminder);
    if (!proDirty || force) {
      if (force || document.activeElement !== proInterval) proInterval.value = String(st.config.intervalMinutes);
      if (force || document.activeElement !== proQuietStart) proQuietStart.value = String(st.config.quietStartHour);
      if (force || document.activeElement !== proQuietEnd) proQuietEnd.value = String(st.config.quietEndHour);
    }
    if (!proStatusLine.textContent || proStatusLine.textContent.startsWith('当前有效冷却')) {
      proStatusLine.textContent = `当前有效冷却：${st.effectiveCooldownMinutes} 分钟（连续未回复 ${st.unansweredStreak} 次，你一开口立即复位）`;
    }
  }

  async function proSave(patch: Record<string, unknown>, forceNums = false): Promise<boolean> {
    try {
      const st = await invokePanel<ProactiveStatus>(PAGE, 'proactive', 'save', [patch], opts);
      renderProactive(st, forceNums);
      return true;
    } catch (err) {
      if (!signal.aborted) proStatusLine.textContent = `保存失败：${err instanceof Error ? err.message : String(err)}`;
      return false;
    }
  }

  sheet.body.append(
    row('记忆工坊', memWrap, '结构化四层科学记忆 + 自动投影至工作区 MEMORY_SNAPSHOT.md 并纳入 Git 历史，随时可读可回滚。'),
    row('去 AI 味与防崩塌', exprWrap, '从提示词源头阻断 AI 酸腐套话与口头禅复读，保护核心人设长期稳固。'),
    row('主动陪伴引擎', proWrap, '内置用户禁令硬闸、三层防复读、轮次抢占与指数退避，懂分寸不打扰。'),
  );

  async function sync(): Promise<void> {
    try {
      const [memSnap, exprSnap, proStat] = await Promise.all([
        invokePanel<MemorySnapshot>(PAGE, 'memory', 'snapshot', [], opts),
        invokePanel<ExpressionSnapshot>(PAGE, 'expression', 'snapshot', [], opts),
        invokePanel<ProactiveStatus>(PAGE, 'proactive', 'status', [], opts),
      ]);
      renderMemory(memSnap);
      renderExpression(exprSnap);
      renderProactive(proStat);
    } catch { /* World panel may be unavailable in static layout tests */ }
  }

  return { el: sheet.el, sync };
}
