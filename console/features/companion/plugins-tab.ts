/**
 * Tab: 插件扩展（联网搜索 & 番茄时钟）
 * Manages the two built-in pluggable World plugins (`world:web-search` & `world:pomodoro`):
 * - `world:web-search`: Gemini native Google Search + URL Context, DeepSeek/Bailian/OpenRouter search, Tavily, Bocha, SearXNG.
 * - `world:pomodoro`: Focus / Short break / Long break countdown, quick actions, daily stats, and FocusSignalBus deep-work lock.
 */
import type { PomodoroConfig, PomodoroPhase, PomodoroStatusView } from '../../../core/plugins/pomodoro-world.ts';
import type {
  DeepSeekSearchMode,
  WebSearchConfig,
  WebSearchEngine,
  WebSearchStatusView,
} from '../../../core/plugins/web-search-world.ts';
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';
import { errText, runLocked, type RowBuilder } from './shared.ts';

const SEARCH_PAGE = 'world:web-search';
const POMO_PAGE = 'world:pomodoro';

const ENGINE_OPTIONS: Array<{ value: WebSearchEngine; label: string }> = [
  { value: 'gemini_google', label: 'Gemini 原生 Google 搜索（推荐，复用主 Key）' },
  { value: 'deepseek_search', label: 'DeepSeek / 百炼 / OpenRouter 联网搜索' },
  { value: 'tavily', label: 'Tavily Search API' },
  { value: 'bocha', label: '博查（Bocha）搜索 API' },
  { value: 'searxng', label: '自建 SearXNG 实例（免 Key）' },
];

const DS_MODE_OPTIONS: Array<{ value: DeepSeekSearchMode; label: string }> = [
  { value: 'enable_search', label: 'enable_search: true（百炼 / 火山 / 兼容中转）' },
  { value: 'online_suffix', label: ':online 模型后缀（OpenRouter 等）' },
  { value: 'web_search_options', label: 'web_search_options（OpenAI 联网格式）' },
  { value: 'plain', label: '纯自定义联网模型（中转站自带联网）' },
];

const PHASE_LABELS: Record<PomodoroPhase, string> = {
  idle: '空闲中',
  focus: '专注中（已锁定免打扰）',
  short_break: '短休息中',
  long_break: '长休息中',
  paused: '已暂停',
};

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export interface PluginsTabHandle {
  el: HTMLElement;
  sync(): Promise<void>;
}

export function buildPluginsTab(ctx: PageContext, row: RowBuilder): PluginsTabHandle {
  const { ui, signal } = ctx;
  const opts = { signal };
  const wrap = ui.h('div', 'companion-plugins-wrap');

  /* ==================== 1. Web Search Plugin Card ==================== */
  const searchSheet = ui.sheet({
    title: '联网搜索插件（world:web-search）',
    desc: '支持 Gemini 原生 Google Search + URL Context、DeepSeek / 中转站联网参数搜索、Tavily、博查与自建 SearXNG。关闭后零上下文 Token 占用。',
  });

  let lastSearchStatus: WebSearchStatusView | null = null;
  let searchDigest = '';
  let searchInFlight = 0;
  let searchDirty = false;
  let clearSecretSlot: 'gemini' | 'deepseek' | 'tavily' | 'bocha' | null = null;
  let currentEngine: WebSearchEngine = 'gemini_google';

  const searchBanner = ui.h('div', 'companion-banner');
  const searchMsg = ui.msgline('');
  const searchTestMsg = ui.msgline('');

  const saveSearch = async (
    patch: Record<string, unknown>,
    lockEls: Array<{ disabled: boolean }> = [],
    clearDirty = false,
  ): Promise<boolean> => {
    searchInFlight += 1;
    try {
      const next = await runLocked(ui, lockEls, () =>
        invokePanel<WebSearchStatusView>(SEARCH_PAGE, 'search', 'save', [patch], opts),
      );
      if (signal.aborted) return false;
      if (clearDirty) {
        searchDirty = false;
        clearSecretSlot = null;
      }
      applySearch(next, true);
      return true;
    } catch (err) {
      if (!signal.aborted) {
        const msg = `保存搜索插件失败：${errText(err)}`;
        searchMsg.textContent = msg;
        ui.toast(msg, 'bad');
        if (lastSearchStatus) applySearch(lastSearchStatus, true);
      }
      return false;
    } finally {
      searchInFlight = Math.max(0, searchInFlight - 1);
    }
  };

  const searchEnabledSw = ui.checkbox('启用联网搜索与网页直读插件（暴露 web_search / web_fetch 工具）', {
    onChange: (on) => void saveSearch({ enabled: on }),
  });
  const hydrateExtFieldsForEngine = (eng: WebSearchEngine, st: WebSearchStatusView | null) => {
    if (eng === 'tavily') {
      extUrlIn.value = st?.config.tavily.baseUrl ?? 'https://api.tavily.com';
      extKeyIn.value = '';
      extKeyIn.placeholder = st?.hasSecrets.tavily ? '已保存 Tavily Key（留空保持不变）' : 'Tavily API Key';
    } else if (eng === 'bocha') {
      extUrlIn.value = st?.config.bocha.baseUrl ?? 'https://api.bochaai.com/v1/web-search';
      extKeyIn.value = '';
      extKeyIn.placeholder = st?.hasSecrets.bocha ? '已保存博查 Key（留空保持不变）' : '博查 API Key';
    } else if (eng === 'searxng') {
      extUrlIn.value = st?.config.searxng.baseUrl ?? '';
      extKeyIn.value = '';
    }
  };
  const engineSel = ui.select({
    value: 'gemini_google',
    options: ENGINE_OPTIONS,
    onChange: (v) => {
      currentEngine = v as WebSearchEngine;
      clearSecretSlot = null;
      searchDirty = true;
      hydrateExtFieldsForEngine(currentEngine, lastSearchStatus);
      updateEngineVisibility();
    },
  });
  const maxResIn = ui.input({ type: 'number', onInput: () => { searchDirty = true; } });
  maxResIn.min = '1';
  maxResIn.max = '10';
  maxResIn.classList.add('companion-num-input');

  // Gemini Google Search fields
  const gUsePrimarySw = ui.checkbox('自动复用主模型的 Gemini 接口与密钥（官方或中转均可，零额外配置）', {
    onChange: () => { searchDirty = true; updateEngineVisibility(); },
  });
  const gUrlCtxSw = ui.checkbox('web_fetch 优先使用 Gemini 原生 URL Context 读网页', {
    onChange: () => { searchDirty = true; },
  });
  const gBaseUrlIn = ui.input({ placeholder: 'https://generativelanguage.googleapis.com/v1beta', onInput: () => { searchDirty = true; } });
  const gModelIn = ui.input({ placeholder: 'gemini-2.5-flash', onInput: () => { searchDirty = true; } });
  const gKeyIn = ui.input({ type: 'password', placeholder: '独立 Gemini API Key（复用主模型时留空）', onInput: () => { clearSecretSlot = null; searchDirty = true; } });

  // DeepSeek Search fields
  const dUsePrimarySw = ui.checkbox('优先复用已配置的 DeepSeek / 兼容主模型端点', {
    onChange: () => { searchDirty = true; updateEngineVisibility(); },
  });
  const dModeSel = ui.select({ value: 'enable_search', options: DS_MODE_OPTIONS, onChange: () => { searchDirty = true; } });
  const dBaseUrlIn = ui.input({ placeholder: 'https://dashscope.aliyuncs.com/compatible-mode/v1 或中转地址', onInput: () => { searchDirty = true; } });
  const dModelIn = ui.input({ placeholder: 'deepseek-chat / deepseek-v4-pro / qwen-plus', onInput: () => { searchDirty = true; } });
  const dKeyIn = ui.input({ type: 'password', placeholder: '独立 DeepSeek / 中转 API Key', onInput: () => { clearSecretSlot = null; searchDirty = true; } });
  const dExtraIn = ui.input({ placeholder: '可选额外 JSON 参数（如 {"search_options":{"forced_search":true}}）', onInput: () => { searchDirty = true; } });

  // Tavily / Bocha / SearXNG fields
  const extUrlIn = ui.input({ placeholder: '接口地址', onInput: () => { searchDirty = true; } });
  const extKeyIn = ui.input({ type: 'password', placeholder: 'API Key（保存在 .env.companion）', onInput: () => { clearSecretSlot = null; searchDirty = true; } });

  const clearSearchKeyBtn = ui.button('清除已保存 Key', {
    size: 'sm',
    onClick: () => {
      const slot = currentEngine === 'gemini_google'
        ? 'gemini'
        : currentEngine === 'deepseek_search'
          ? 'deepseek'
          : currentEngine === 'tavily'
            ? 'tavily'
            : currentEngine === 'bocha'
              ? 'bocha'
              : null;
      if (!slot) return;
      clearSecretSlot = slot;
      searchDirty = true;
      if (slot === 'gemini') { gKeyIn.value = ''; gKeyIn.placeholder = '已标记清除，点击保存后生效'; }
      else if (slot === 'deepseek') { dKeyIn.value = ''; dKeyIn.placeholder = '已标记清除，点击保存后生效'; }
      else { extKeyIn.value = ''; extKeyIn.placeholder = '已标记清除，点击保存后生效'; }
    },
  });
  clearSearchKeyBtn.hidden = true;

  const gBox = ui.h('div', 'companion-switchbox');
  gBox.append(gUsePrimarySw.el, gUrlCtxSw.el, gBaseUrlIn, gModelIn, gKeyIn);
  const dBox = ui.h('div', 'companion-switchbox');
  dBox.append(dUsePrimarySw.el, dModeSel, dBaseUrlIn, dModelIn, dKeyIn, dExtraIn);
  const extBox = ui.h('div', 'companion-switchbox');
  extBox.append(extUrlIn, extKeyIn);

  const gRow = row('Gemini 搜索参数', gBox, '每次搜索发一条纯净的 Gemini googleSearch 请求，不混用自定义函数，避免中转站 400 报错。');
  const dRow = row('DeepSeek 联网参数', dBox, '支持国内百炼/火山 enable_search、OpenRouter :online 后缀或自定义联网中转站。');
  const extRow = row('搜索引擎接口', extBox);

  const updateEngineVisibility = () => {
    gRow.hidden = currentEngine !== 'gemini_google';
    dRow.hidden = currentEngine !== 'deepseek_search';
    extRow.hidden = currentEngine === 'gemini_google' || currentEngine === 'deepseek_search';
    const gCustom = !gUsePrimarySw.checked;
    gBaseUrlIn.hidden = !gCustom;
    gModelIn.hidden = !gCustom;
    gKeyIn.hidden = !gCustom;
    const dCustom = !dUsePrimarySw.checked;
    dBaseUrlIn.hidden = !dCustom;
    dModelIn.hidden = !dCustom;
    dKeyIn.hidden = !dCustom;
    extKeyIn.hidden = currentEngine === 'searxng';
    if (currentEngine === 'tavily') extUrlIn.placeholder = 'https://api.tavily.com';
    else if (currentEngine === 'bocha') extUrlIn.placeholder = 'https://api.bochaai.com/v1/web-search';
    else if (currentEngine === 'searxng') extUrlIn.placeholder = 'http://127.0.0.1:8080 或你的 SearXNG 地址';
    const hasKeyNow = currentEngine === 'gemini_google'
      ? Boolean(lastSearchStatus?.hasSecrets.gemini && !gUsePrimarySw.checked)
      : currentEngine === 'deepseek_search'
        ? Boolean(lastSearchStatus?.hasSecrets.deepseek && !dUsePrimarySw.checked)
        : currentEngine === 'tavily'
          ? Boolean(lastSearchStatus?.hasSecrets.tavily)
          : currentEngine === 'bocha'
            ? Boolean(lastSearchStatus?.hasSecrets.bocha)
            : false;
    clearSearchKeyBtn.hidden = !hasKeyNow;
  };

  const buildSearchPatch = (): Partial<WebSearchConfig> & { secrets?: Record<string, string | null> } => {
    const secrets: Record<string, string | null> = {};
    if (clearSecretSlot) secrets[clearSecretSlot] = null;
    if (gKeyIn.value.trim()) secrets.gemini = gKeyIn.value.trim();
    if (dKeyIn.value.trim()) secrets.deepseek = dKeyIn.value.trim();
    if (extKeyIn.value.trim()) {
      if (currentEngine === 'tavily') secrets.tavily = extKeyIn.value.trim();
      if (currentEngine === 'bocha') secrets.bocha = extKeyIn.value.trim();
    }
    return {
      engine: currentEngine,
      maxResults: Math.max(1, Math.min(10, Math.round(Number(maxResIn.value) || 5))),
      gemini: {
        usePrimaryEndpoint: gUsePrimarySw.checked,
        baseUrl: gBaseUrlIn.value.trim(),
        model: gModelIn.value.trim(),
        enableUrlContext: gUrlCtxSw.checked,
      },
      deepseek: {
        usePrimaryEndpoint: dUsePrimarySw.checked,
        baseUrl: dBaseUrlIn.value.trim(),
        model: dModelIn.value.trim(),
        searchMode: dModeSel.value as DeepSeekSearchMode,
        extraBodyJson: dExtraIn.value.trim(),
      },
      ...(currentEngine === 'tavily' ? { tavily: { baseUrl: extUrlIn.value.trim() } } : {}),
      ...(currentEngine === 'bocha' ? { bocha: { baseUrl: extUrlIn.value.trim() } } : {}),
      ...(currentEngine === 'searxng' ? { searxng: { baseUrl: extUrlIn.value.trim() } } : {}),
      ...(Object.keys(secrets).length ? { secrets } : {}),
    };
  };

  const saveSearchBtn = ui.button('保存搜索配置', {
    size: 'sm',
    variant: 'primary',
    onClick: () => {
      if (currentEngine === 'deepseek_search' && dExtraIn.value.trim()) {
        try {
          const parsed = JSON.parse(dExtraIn.value.trim());
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            searchMsg.textContent = '额外 JSON 参数必须是 JSON 对象，例如 {"search_options":{}}';
            return;
          }
        } catch {
          searchMsg.textContent = '额外 JSON 参数格式无效，请检查括号与引号。';
          return;
        }
      }
      const patch = buildSearchPatch();
      void saveSearch(patch, [saveSearchBtn], true).then((ok) => {
        if (ok && !signal.aborted) {
          gKeyIn.value = '';
          dKeyIn.value = '';
          extKeyIn.value = '';
          searchMsg.textContent = '已保存联网搜索插件配置。';
        }
      });
    },
  });

  const testQueryIn = ui.input({ value: '艾尔登法环 黄金树幽影 梅瑟莫 打法', placeholder: '输入测试搜索词…' });
  const testSearchBtn = ui.button('测试联网搜索', {
    size: 'sm',
    onClick: () => {
      if (currentEngine === 'deepseek_search' && dExtraIn.value.trim()) {
        try {
          const parsed = JSON.parse(dExtraIn.value.trim());
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            searchTestMsg.textContent = '额外 JSON 参数必须是 JSON 对象，例如 {"search_options":{}}';
            return;
          }
        } catch {
          searchTestMsg.textContent = '额外 JSON 参数格式无效，请检查括号与引号。';
          return;
        }
      }
      searchTestMsg.textContent = '正在执行实时联网搜索测试…';
      searchInFlight += 1;
      void runLocked(ui, [testSearchBtn, saveSearchBtn], () =>
        invokePanel<{ ok: boolean; text: string; sources?: unknown[]; latencyMs?: number }>(
          SEARCH_PAGE, 'search', 'test', [testQueryIn.value, buildSearchPatch()], opts,
        ),
      ).then((r) => {
        if (signal.aborted) return;
        searchTestMsg.textContent = r.ok
          ? `搜索成功（${r.latencyMs ?? 0} ms，来源 ${r.sources?.length ?? 0} 条）：${r.text.slice(0, 140)}${r.text.length > 140 ? '…' : ''}`
          : `搜索失败：${r.text}`;
      }).catch((err) => {
        if (!signal.aborted) searchTestMsg.textContent = `测试失败：${errText(err)}`;
      }).finally(() => {
        searchInFlight = Math.max(0, searchInFlight - 1);
      });
    },
  });

  const engineRowBox = ui.h('div', 'companion-inline');
  engineRowBox.append(engineSel, ui.h('span', null, '最多来源数'), maxResIn);
  const searchActBox = ui.h('div', 'companion-switchbox');
  const testBar = ui.h('div', 'companion-inline');
  testBar.append(saveSearchBtn, clearSearchKeyBtn, testQueryIn, testSearchBtn);
  searchActBox.append(testBar, searchMsg, searchTestMsg);

  searchSheet.body.append(
    row('插件状态', searchBanner),
    row('启用开关', searchEnabledSw.el),
    row('搜索引擎', engineRowBox),
    gRow,
    dRow,
    extRow,
    row('保存与校验', searchActBox),
  );

  function applySearch(st: WebSearchStatusView, force = false): void {
    const digest = JSON.stringify(st);
    if (!force && digest === searchDigest) return;
    searchDigest = digest;
    lastSearchStatus = st;
    searchEnabledSw.setChecked(st.config.enabled);
    if (!searchDirty) {
      currentEngine = st.config.engine;
      engineSel.value = st.config.engine;
      maxResIn.value = String(st.config.maxResults);
      gUsePrimarySw.setChecked(st.config.gemini.usePrimaryEndpoint);
      gUrlCtxSw.setChecked(st.config.gemini.enableUrlContext);
      gBaseUrlIn.value = st.config.gemini.baseUrl;
      gModelIn.value = st.config.gemini.model;
      gKeyIn.placeholder = st.hasSecrets.gemini ? '已保存独立 Gemini Key（留空保持不变）' : '独立 Gemini API Key';
      dUsePrimarySw.setChecked(st.config.deepseek.usePrimaryEndpoint);
      dModeSel.value = st.config.deepseek.searchMode;
      dBaseUrlIn.value = st.config.deepseek.baseUrl;
      dModelIn.value = st.config.deepseek.model;
      dExtraIn.value = st.config.deepseek.extraBodyJson ?? '';
      dKeyIn.placeholder = st.hasSecrets.deepseek ? '已保存独立 DeepSeek Key（留空保持不变）' : '独立 DeepSeek / 中转 API Key';
      hydrateExtFieldsForEngine(currentEngine, st);
      updateEngineVisibility();
    }
    searchBanner.className = `companion-banner ${st.config.enabled ? 'is-ok' : 'is-warn'}`;
    const readyHint = st.config.engine === 'gemini_google'
      ? (st.primaryGeminiReady ? `主模型 Gemini 已就绪（${st.primaryGeminiModel}）` : (st.hasSecrets.gemini ? '使用独立 Gemini Key' : '请先在主页连接 Gemini 或填独立 Key'))
      : st.config.engine === 'deepseek_search'
        ? (st.primaryDeepSeekReady ? `可复用主模型（${st.primaryDeepSeekModel}）` : (st.hasSecrets.deepseek ? '使用独立 DeepSeek Key' : '请配置兼容联网端点'))
        : `当前引擎：${st.config.engine}`;
    searchBanner.textContent = st.config.enabled
      ? `联网搜索插件已启用 · ${readyHint}`
      : '联网搜索插件已关闭（web_search / web_fetch 已从上下文移除）';
  }

  /* ==================== 2. Pomodoro Plugin Card ==================== */
  const pomoSheet = ui.sheet({
    title: '番茄时钟插件（world:pomodoro）',
    desc: '专注期自动向主体发出 FocusSignal 锁定深度工作免打扰；专注结束自动释放并温柔提醒休息。也支持直接对桌宠口头说“帮我开个 25 分钟番茄钟”。',
  });

  let lastPomoStatus: PomodoroStatusView | null = null;
  let lastPomoSyncedAt = 0;
  let pomoDigest = '';
  let pomoInFlight = 0;
  let pomoDirty = false;

  const pomoBanner = ui.h('div', 'companion-banner');
  const pomoStatsLine = ui.h('div', 'companion-hint-line');
  const pomoMsg = ui.msgline('');

  const callPomo = async (
    method: string,
    args: unknown[] = [],
    lockEls: Array<{ disabled: boolean }> = [],
    clearDirty = false,
  ): Promise<boolean> => {
    pomoInFlight += 1;
    try {
      const next = await runLocked(ui, lockEls, () =>
        invokePanel<PomodoroStatusView>(POMO_PAGE, 'pomodoro', method, args, opts),
      );
      if (signal.aborted) return false;
      if (clearDirty) pomoDirty = false;
      applyPomo(next, true);
      return true;
    } catch (err) {
      if (!signal.aborted) {
        pomoMsg.textContent = `操作失败：${errText(err)}`;
        ui.toast(pomoMsg.textContent, 'bad');
        if (lastPomoStatus) applyPomo(lastPomoStatus, true);
      }
      return false;
    } finally {
      pomoInFlight = Math.max(0, pomoInFlight - 1);
    }
  };

  const pomoEnabledSw = ui.checkbox('启用番茄时钟插件（关闭后卸载全部番茄钟工具）', {
    onChange: (on) => void callPomo('save', [{ enabled: on }]),
  });
  const pomoLockSw = ui.checkbox('专注期自动联动主体进入「深度工作免打扰」', {
    onChange: (on) => void callPomo('save', [{ lockDeepWorkOnFocus: on }]),
  });
  const pomoAnnounceSw = ui.checkbox('专注完成 / 休息结束时由桌宠温柔播报提醒', {
    onChange: (on) => void callPomo('save', [{ announceTransitions: on }]),
  });
  const pomoAutoSw = ui.checkbox('休息结束后自动开始下一轮专注', {
    onChange: (on) => void callPomo('save', [{ autoContinue: on }]),
  });
  const pomoSwitchBox = ui.h('div', 'companion-switchbox');
  pomoSwitchBox.append(pomoEnabledSw.el, pomoLockSw.el, pomoAnnounceSw.el, pomoAutoSw.el);

  const taskIn = ui.input({ placeholder: '可选：本轮专注目标（如：写完接口文档）' });
  const startBtn = ui.button('开始专注', { size: 'sm', variant: 'primary', onClick: () => void callPomo('start', [{ task: taskIn.value.trim() }], [startBtn]) });
  const pauseBtn = ui.button('暂停', { size: 'sm', onClick: () => void callPomo('pause', [], [pauseBtn]) });
  const resumeBtn = ui.button('继续', { size: 'sm', variant: 'primary', onClick: () => void callPomo('resume', [], [resumeBtn]) });
  const extBtn = ui.button('+5 分钟', { size: 'sm', onClick: () => void callPomo('extend', [5], [extBtn]) });
  const skipBtn = ui.button('跳过本段', { size: 'sm', onClick: () => void callPomo('skip', [], [skipBtn]) });
  const stopBtn = ui.button('结束重置', { size: 'sm', variant: 'danger', onClick: () => void callPomo('stop', [], [stopBtn]) });
  const ctrlRow = ui.h('div', 'companion-inline');
  ctrlRow.append(taskIn, startBtn, pauseBtn, resumeBtn, extBtn, skipBtn, stopBtn);

  const mkNum = (min: number, max: number) => {
    const el = ui.input({ type: 'number', onInput: () => { pomoDirty = true; } });
    el.min = String(min);
    el.max = String(max);
    el.classList.add('companion-num-input');
    return el;
  };
  const focusMinIn = mkNum(5, 120);
  const shortMinIn = mkNum(1, 30);
  const longMinIn = mkNum(5, 60);
  const roundsIn = mkNum(2, 8);
  const savePomoBtn = ui.button('保存时长参数', {
    size: 'sm',
    onClick: () => {
      const checkInt = (raw: string, min: number, max: number, label: string): number | null => {
        const n = Number(raw.trim());
        if (!Number.isInteger(n) || n < min || n > max) {
          pomoMsg.textContent = `${label}须为 ${min}–${max} 的整数`;
          return null;
        }
        return n;
      };
      const focusMinutes = checkInt(focusMinIn.value, 5, 120, '专注时长');
      if (focusMinutes === null) return;
      const shortBreakMinutes = checkInt(shortMinIn.value, 1, 30, '短休时长');
      if (shortBreakMinutes === null) return;
      const longBreakMinutes = checkInt(longMinIn.value, 5, 60, '长休时长');
      if (longBreakMinutes === null) return;
      const roundsBeforeLongBreak = checkInt(roundsIn.value, 2, 8, '长休周期');
      if (roundsBeforeLongBreak === null) return;
      const patch: Partial<PomodoroConfig> = {
        focusMinutes,
        shortBreakMinutes,
        longBreakMinutes,
        roundsBeforeLongBreak,
      };
      pomoMsg.textContent = '';
      void callPomo('save', [patch], [savePomoBtn], true).then((ok) => {
        if (ok && !signal.aborted) {
          pomoMsg.textContent = '已保存番茄时钟参数。';
        }
      });
    },
  });
  const durRow = ui.h('div', 'companion-inline');
  durRow.append(
    ui.h('span', null, '专注（分）'), focusMinIn,
    ui.h('span', null, '短休（分）'), shortMinIn,
    ui.h('span', null, '长休（分）'), longMinIn,
    ui.h('span', null, '长休周期（轮）'), roundsIn,
    savePomoBtn,
  );
  const durBox = ui.h('div', 'companion-switchbox');
  durBox.append(durRow, pomoMsg);

  const pomoTopBox = ui.h('div');
  pomoTopBox.append(pomoBanner, pomoStatsLine);

  pomoSheet.body.append(
    row('当前计时状态', pomoTopBox),
    row('快捷控制', ctrlRow),
    row('插件开关', pomoSwitchBox),
    row('时长配置', durBox),
  );

  function renderPomoBanner(st: PomodoroStatusView): void {
    const isIdle = st.phase === 'idle';
    const isRunning = st.phase === 'focus' || st.phase === 'short_break' || st.phase === 'long_break';
    const elapsedSec = isRunning ? Math.floor((Date.now() - lastPomoSyncedAt) / 1000) : 0;
    const displayRem = Math.max(0, st.remainingSeconds - elapsedSec);
    pomoBanner.className = `companion-banner ${st.phase === 'focus' ? 'is-ok' : !st.config.enabled ? 'is-warn' : ''}`;
    pomoBanner.textContent = !st.config.enabled
      ? '番茄时钟插件已关闭'
      : isIdle
        ? `空闲中 · 点击「开始专注」开启 ${st.config.focusMinutes} 分钟番茄`
        : `${PHASE_LABELS[st.phase]} · 剩余 ${fmtClock(displayRem)}${st.task ? ` · ${st.task}` : ''}`;
  }

  function applyPomo(st: PomodoroStatusView, force = false): void {
    const digest = JSON.stringify(st);
    if (!force && digest === pomoDigest) return;
    pomoDigest = digest;
    lastPomoStatus = st;
    lastPomoSyncedAt = Date.now();
    pomoEnabledSw.setChecked(st.config.enabled);
    pomoLockSw.setChecked(st.config.lockDeepWorkOnFocus);
    pomoAnnounceSw.setChecked(st.config.announceTransitions);
    pomoAutoSw.setChecked(st.config.autoContinue);
    if (!pomoDirty) {
      focusMinIn.value = String(st.config.focusMinutes);
      shortMinIn.value = String(st.config.shortBreakMinutes);
      longMinIn.value = String(st.config.longBreakMinutes);
      roundsIn.value = String(st.config.roundsBeforeLongBreak);
    }
    const isIdle = st.phase === 'idle';
    const isPaused = st.phase === 'paused';
    startBtn.hidden = !isIdle;
    pauseBtn.hidden = isIdle || isPaused;
    resumeBtn.hidden = !isPaused;
    extBtn.hidden = isIdle;
    skipBtn.hidden = isIdle;
    stopBtn.hidden = isIdle;
    startBtn.disabled = !st.config.enabled;

    renderPomoBanner(st);
    const weekInfo = st.week ? ` · 近 7 天 ${st.week.completedFocus} 轮（${st.week.focusedMinutes} 分钟）` : '';
    pomoStatsLine.textContent = `今日已完成 ${st.today.completedFocus} 个番茄（累计专注 ${st.today.focusedMinutes} 分钟）${weekInfo} · 本轮周期 ${st.roundInCycle} / ${st.config.roundsBeforeLongBreak}`;
  }

  // Smooth local 1-second UI countdown tick while a Pomodoro phase is actively running
  ctx.lifecycle.interval(() => {
    if (!lastPomoStatus || ctx.root.ownerDocument.hidden) return;
    if (lastPomoStatus.phase === 'focus' || lastPomoStatus.phase === 'short_break' || lastPomoStatus.phase === 'long_break') {
      renderPomoBanner(lastPomoStatus);
    }
  }, 1_000);

  wrap.append(searchSheet.el, pomoSheet.el);

  async function sync(): Promise<void> {
    await Promise.all([
      (async () => {
        if (searchInFlight > 0) return;
        try {
          const st = await invokePanel<WebSearchStatusView>(SEARCH_PAGE, 'search', 'status', [], opts);
          if (!signal.aborted && searchInFlight === 0) applySearch(st);
        } catch (err) {
          if (!signal.aborted) searchBanner.textContent = `联网搜索状态加载失败：${errText(err)}`;
        }
      })(),
      (async () => {
        if (pomoInFlight > 0) return;
        try {
          const st = await invokePanel<PomodoroStatusView>(POMO_PAGE, 'pomodoro', 'status', [], opts);
          if (!signal.aborted && pomoInFlight === 0) applyPomo(st);
        } catch (err) {
          if (!signal.aborted) pomoBanner.textContent = `番茄时钟状态加载失败：${errText(err)}`;
        }
      })(),
    ]);
  }

  return { el: wrap, sync };
}
