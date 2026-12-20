/**
 * Browser-only 6-tab WebUI bundle for `cortico-world-companion`.
 * Tabs: 总览 | 桌面与系统 | 屏幕视觉 | 对话附带 | 主动陪伴 | 决策模型
 * Strictly `import type` only from Node-bearing modules.
 */
import type { WebUiClientBundle, WebUiPanel, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import type { CompanionOverviewStatus } from '../world.ts';
import { attachPanel } from './context-attach/client.ts';
import { desktopContextPanel } from './desktop-context/client.ts';
import { tiersPanel } from './models/tiers-panel.ts';
import { registerCompanionTabNavigator, type CompanionTabId } from './nav.ts';
import { osSensorsPanel } from './os-sensors/client.ts';
import { proactivePanel } from './proactive/proactive-panel.ts';
import { screenVisionPanel } from './screen-vision/client.ts';
import './models/styles.css';
import './proactive/styles.css';
import './styles.css';

function createScopedCtx(ctx: WebUiPanelContext, prefix: string, root: HTMLElement): WebUiPanelContext {
  return {
    ...ctx,
    root,
    invoke: <T = unknown>(method: string, args?: unknown[]) => ctx.invoke<T>(`${prefix}:${method}`, args),
  };
}

interface TabDef {
  id: CompanionTabId;
  zh: string;
  en: string;
}

const TABS: readonly TabDef[] = [
  { id: 'overview', zh: '总览', en: 'Overview' },
  { id: 'desktop-os', zh: '桌面与系统', en: 'Desktop & OS' },
  { id: 'vision', zh: '屏幕视觉', en: 'Vision' },
  { id: 'attach', zh: '对话附带', en: 'Attach' },
  { id: 'proactive', zh: '主动陪伴', en: 'Proactive' },
  { id: 'models', zh: '决策模型', en: 'Models' },
];

const SCENE_NAMES: Record<string, { zh: string; en: string }> = {
  deep_work: { zh: '专注工作', en: 'Deep work' },
  entertainment_game: { zh: '游戏娱乐', en: 'Game' },
  casual: { zh: '日常休闲', en: 'Casual' },
  away: { zh: '离席', en: 'Away' },
};

export const companionPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const isZh = !language || language === 'zh' || language === 'zh-Hant';

    const shell = ui.h('div', 'companion-section-group');
    const tabBar = ui.h('div', 'companion-suite-tabs');
    tabBar.setAttribute('role', 'tablist');

    const panes = new Map<CompanionTabId, HTMLElement>();
    const tabButtons = new Map<CompanionTabId, HTMLButtonElement>();
    const mounted = new Set<CompanionTabId>();
    let activeTab: CompanionTabId = 'overview';
    let refreshOverview: (() => void) | null = null;

    const mountTab = (id: CompanionTabId) => {
      if (mounted.has(id)) return;
      const pane = panes.get(id);
      if (!pane) return;
      mounted.add(id);

      if (id === 'overview') {
        mountOverview(pane);
        return;
      }
      if (id === 'desktop-os') {
        const stack = ui.h('div', 'companion-suite-stack');
        const dcRoot = doc.createElement('div');
        const osRoot = doc.createElement('div');
        stack.append(dcRoot, osRoot);
        pane.append(stack);
        void desktopContextPanel.mount(createScopedCtx(ctx, 'desktop', dcRoot));
        void osSensorsPanel.mount(createScopedCtx(ctx, 'os', osRoot));
        return;
      }
      if (id === 'vision') {
        const r = doc.createElement('div');
        pane.append(r);
        void screenVisionPanel.mount(createScopedCtx(ctx, 'vision', r));
        return;
      }
      if (id === 'attach') {
        const r = doc.createElement('div');
        pane.append(r);
        void attachPanel.mount(createScopedCtx(ctx, 'attach', r));
        return;
      }
      if (id === 'proactive') {
        const r = doc.createElement('div');
        pane.append(r);
        void proactivePanel.mount(createScopedCtx(ctx, 'proactive', r));
        return;
      }
      if (id === 'models') {
        const r = doc.createElement('div');
        pane.append(r);
        void tiersPanel.mount(createScopedCtx(ctx, 'models', r));
      }
    };

    const selectTab = (id: CompanionTabId) => {
      activeTab = id;
      for (const tab of TABS) {
        const btn = tabButtons.get(tab.id);
        const pane = panes.get(tab.id);
        const isOn = tab.id === id;
        if (btn) btn.setAttribute('aria-selected', isOn ? 'true' : 'false');
        if (pane) pane.hidden = !isOn;
      }
      mountTab(id);
      if (id === 'overview' && refreshOverview) refreshOverview();
    };

    const unregNav = registerCompanionTabNavigator(shell, selectTab);
    signal.addEventListener('abort', unregNav, { once: true });

    for (const tab of TABS) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'companion-suite-tab';
      btn.setAttribute('role', 'tab');
      btn.textContent = isZh ? tab.zh : tab.en;
      btn.setAttribute('aria-selected', 'false');
      btn.addEventListener('click', () => selectTab(tab.id));
      tabButtons.set(tab.id, btn);
      tabBar.append(btn);

      const pane = ui.h('div', 'companion-suite-pane');
      pane.hidden = true;
      panes.set(tab.id, pane);
    }

    const mountOverview = (pane: HTMLElement) => {
      const guardSheet = ui.sheet({ title: isZh ? '全局护栏与状态' : 'Guardrails & status' });
      const guardRow = ui.h('div');
      guardRow.style.display = 'flex';
      guardRow.style.flexWrap = 'wrap';
      guardRow.style.gap = '8px';
      const privacyPill = ui.pill(isZh ? '读取中…' : 'Loading…', 'off');
      const quietPill = ui.pill('—', 'off');
      const dndPill = ui.pill('—', 'off');
      guardRow.append(privacyPill, quietPill, dndPill);
      guardSheet.body.append(guardRow);

      const modSheet = ui.sheet({ title: isZh ? '模块概览' : 'Modules' });
      const grid = ui.h('div', 'companion-suite-grid');
      modSheet.body.append(grid);

      const mkCard = (target: CompanionTabId, title: string) => {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'companion-suite-mod';
        const head = ui.h('div', 'companion-suite-mod-head');
        const label = ui.h('span', null, title);
        const pill = ui.pill('—', 'off');
        head.append(label, pill);
        const meta = ui.h('div', 'companion-suite-mod-meta', '—');
        btn.append(head, meta);
        btn.addEventListener('click', () => selectTab(target));
        grid.append(btn);
        return { pill, meta };
      };

      const cardDesktop = mkCard('desktop-os', isZh ? '桌面感知' : 'Desktop context');
      const cardOs = mkCard('desktop-os', isZh ? '系统感知' : 'OS sensors');
      const cardVision = mkCard('vision', isZh ? '屏幕视觉' : 'Screen vision');
      const cardAttach = mkCard('attach', isZh ? '对话附带' : 'Context attach');
      const cardPro = mkCard('proactive', isZh ? '主动陪伴' : 'Proactive');
      const cardModels = mkCard('models', isZh ? '决策模型' : 'Decision models');

      const setState = (card: { pill: HTMLElement; meta: HTMLElement }, on: boolean, meta: string) => {
        card.pill.textContent = on ? (isZh ? '已开启' : 'On') : (isZh ? '已关闭' : 'Off');
        card.pill.className = `pill ${on ? 'ok' : 'off'}`;
        card.meta.textContent = meta;
      };

      let syncSeq = 0;
      const syncOverview = () => {
        const mySeq = ++syncSeq;
        void ctx.invoke<CompanionOverviewStatus>('overview:status', []).then((st) => {
          if (signal.aborted || mySeq !== syncSeq) return;
          const g = st.guardrails;
          privacyPill.textContent = g.privacyMode
            ? (isZh ? '隐私模式：已开启' : 'Privacy: On')
            : (isZh ? '隐私模式：关闭' : 'Privacy: Off');
          privacyPill.className = `pill ${g.privacyMode ? 'bad' : 'off'}`;

          const quietOff = !g.quietHoursEnabled || g.quietStartHour === g.quietEndHour;
          quietPill.textContent = quietOff
            ? (isZh ? '免打扰时段：未设置' : 'Quiet hours: Off')
            : (isZh ? `免打扰：${String(g.quietStartHour).padStart(2, '0')}:00–${String(g.quietEndHour).padStart(2, '0')}:00` : `Quiet: ${g.quietStartHour}:00–${g.quietEndHour}:00`);
          quietPill.className = `pill ${quietOff ? 'off' : 'ok'}`;

          dndPill.textContent = st.temporaryDnd.active
            ? (isZh ? `专注勿扰：${st.temporaryDnd.label ?? st.temporaryDnd.ownerId ?? '进行中'}` : `Focus DND: ${st.temporaryDnd.label ?? 'Active'}`)
            : (isZh ? '专注勿扰：空闲' : 'Focus DND: Idle');
          dndPill.className = `pill ${st.temporaryDnd.active ? 'ok' : 'off'}`;

          const sceneEntry = st.modules.desktop.scene ? SCENE_NAMES[st.modules.desktop.scene] : null;
          const sceneTxt = sceneEntry ? (isZh ? sceneEntry.zh : sceneEntry.en) : (isZh ? '未知' : '—');
          setState(cardDesktop, st.modules.desktop.enabled, isZh ? `当前场景：${sceneTxt}` : `Scene: ${sceneTxt}`);
          setState(cardOs, st.modules.os.enabled, st.modules.os.helperRunning ? (isZh ? '采集进程运行中' : 'Helper active') : (isZh ? '采集进程未运行' : 'Helper idle'));
          const visionMeta = !st.worldRunning
            ? (isZh ? '模块未运行' : 'Stopped')
            : !st.modules.vision.enabled
              ? (isZh ? '视觉功能已关闭' : 'Vision disabled')
              : st.modules.vision.rollingVideo
                ? (isZh ? '滚动回放已启用' : 'Rolling video on')
                : st.modules.vision.screenshotAvailable && st.modules.vision.snapshotArchive
                  ? (isZh ? '按需截图 + 定时留档' : 'On-demand + archive')
                  : !st.modules.vision.screenshotAvailable && st.modules.vision.snapshotArchive
                    ? (isZh ? '仅定时留档' : 'Archive only')
                    : (isZh ? '仅按需截图' : 'On-demand shot');
          setState(cardVision, st.modules.vision.enabled, visionMeta);
          setState(cardAttach, st.modules.attach.enabled, st.modules.attach.decisionSlotBound ? (isZh ? '已绑定决策模型' : 'Decision bound') : (isZh ? '未绑定决策模型' : 'No decision slot'));
          setState(cardPro, st.modules.proactive.enabled, st.modules.proactive.enabled ? (isZh ? '节奏巡检运行中' : 'Scheduler active') : (isZh ? '未启用主动搭话' : 'Paused'));
          setState(cardModels, st.modules.models.profileCount > 0, isZh ? `${st.modules.models.profileCount} 个档案 · ${st.modules.models.boundSlots} 个槽位已绑` : `${st.modules.models.profileCount} profiles · ${st.modules.models.boundSlots} bound`);
        }).catch((err) => {
          if (signal.aborted || mySeq !== syncSeq) return;
          privacyPill.textContent = isZh
            ? `读取失败：${err instanceof Error ? err.message : String(err)}`
            : `Load failed: ${err instanceof Error ? err.message : String(err)}`;
          privacyPill.className = 'pill bad';
          quietPill.textContent = '—';
          quietPill.className = 'pill off';
          dndPill.textContent = '—';
          dndPill.className = 'pill off';
          for (const card of [cardDesktop, cardOs, cardVision, cardAttach, cardPro, cardModels]) {
            card.pill.textContent = '—';
            card.pill.className = 'pill off';
            card.meta.textContent = '—';
          }
        });
      };
      refreshOverview = syncOverview;

      pane.append(guardSheet.el, modSheet.el);
      ctx.interval(() => {
        if (!doc.hidden && activeTab === 'overview') syncOverview();
      }, 5_000);
    };

    shell.append(tabBar, ...TABS.map((t) => panes.get(t.id)!));
    ctx.root.append(shell);
    selectTab('overview');
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    companion: companionPanel,
  },
};

export default bundle;
