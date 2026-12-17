/**
 * Native World panel for `world:web-search`, served directly under 「世界 → 联网搜索」.
 * Built by `scripts/stage.ts` into `build/panels/web-search/` and styled strictly with
 * Coopanion's native `.companion-row` / `.home-note` / `.rowbar` / `ui.pill` / `ui.foldSheet` patterns.
 */
import type { WebUi, WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type {
  DeepSeekSearchMode,
  WebSearchConfig,
  WebSearchEngine,
  WebSearchStatusView,
} from '../plugins/web-search-world.ts';

const ENGINE_OPTIONS: Array<{ value: WebSearchEngine; label: string }> = [
  { value: 'gemini_google', label: 'Gemini 原生 Google 搜索（推荐）' },
  { value: 'deepseek_search', label: 'DeepSeek / 兼容中转联网' },
  { value: 'tavily', label: 'Tavily API' },
  { value: 'bocha', label: '博查（Bocha）API' },
  { value: 'searxng', label: '自建 SearXNG' },
];

const DS_MODE_OPTIONS: Array<{ value: DeepSeekSearchMode; label: string }> = [
  { value: 'enable_search', label: 'enable_search: true（百炼 / 火山 / 中转）' },
  { value: 'online_suffix', label: ':online 模型后缀（OpenRouter）' },
  { value: 'web_search_options', label: 'web_search_options（OpenAI 联网格式）' },
  { value: 'plain', label: '纯自定义联网模型' },
];

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function makeRow(ui: WebUi) {
  return (label: string, control: HTMLElement, hint?: string | HTMLElement): HTMLElement => {
    const r = ui.h('div', 'companion-row');
    r.append(ui.h('div', 'companion-label', label));
    const ctrl = ui.h('div', 'companion-control');
    ctrl.append(control);
    if (typeof hint === 'string' && hint) ctrl.append(ui.h('p', 'home-note', hint));
    else if (hint && typeof hint !== 'string') ctrl.append(hint);
    r.append(ctrl);
    return r;
  };
}

const searchPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal } = ctx;
    ctx.root.classList.add('companion-wide-inputs');
    const row = makeRow(ui);

    let lastStatus: WebSearchStatusView | null = null;
    let lastDigest = '';
    let inFlight = 0;
    let dirty = false;
    let clearSecretSlot: 'gemini' | 'deepseek' | 'tavily' | 'bocha' | null = null;
    let currentEngine: WebSearchEngine = 'gemini_google';

    /* ---------- 1. Overview & Engine Selection ---------- */
    const mainSheet = ui.sheet({
      title: '联网搜索',
      desc: '向模型提供 web_search 与 web_fetch 工具；关闭后零工具注入、零上下文开销。',
    });
    const statusPill = ui.pill('读取中', 'off');
    mainSheet.el.querySelector(':scope > h3')?.append(statusPill);
    const readyHint = ui.h('p', 'home-note');

    const enabledSw = ui.checkbox('启用联网搜索与网页直读', {
      onChange: (on) => void savePatch({ enabled: on }),
    });

    const engineSel = ui.select({
      value: 'gemini_google',
      options: ENGINE_OPTIONS,
      onChange: (v) => {
        currentEngine = v as WebSearchEngine;
        clearSecretSlot = null;
        dirty = true;
        hydrateExtFields(currentEngine, lastStatus);
        updateVisibility();
      },
    });

    const maxResIn = ui.input({ type: 'number', onInput: () => { dirty = true; } });
    maxResIn.min = '1';
    maxResIn.max = '10';
    maxResIn.step = '1';
    const maxResBox = ui.h('div', 'companion-rangebox');
    maxResBox.append(maxResIn, ui.h('span', 'companion-rangeval', '条来源'));

    /* ---------- Engine-Specific Rows ---------- */
    // Gemini
    const gUsePrimarySw = ui.checkbox('复用主模型的 Gemini 接口与密钥', {
      onChange: () => { clearSecretSlot = null; dirty = true; updateVisibility(); },
    });
    const gUrlCtxSw = ui.checkbox('web_fetch 优先使用 Gemini 原生 URL Context', {
      onChange: () => { dirty = true; },
    });
    const gBaseUrlIn = ui.input({ placeholder: 'https://generativelanguage.googleapis.com/v1beta', onInput: () => { dirty = true; } });
    const gModelIn = ui.input({ placeholder: 'gemini-2.5-flash', onInput: () => { dirty = true; } });
    const gKeyIn = ui.input({ type: 'password', placeholder: '独立 Gemini API Key', onInput: () => { clearSecretSlot = null; dirty = true; } });

    // DeepSeek
    const dUsePrimarySw = ui.checkbox('复用主模型的 DeepSeek / 兼容端点', {
      onChange: () => { clearSecretSlot = null; dirty = true; updateVisibility(); },
    });
    const dModeSel = ui.select({ value: 'enable_search', options: DS_MODE_OPTIONS, onChange: () => { dirty = true; } });
    const dBaseUrlIn = ui.input({ placeholder: 'https://dashscope.aliyuncs.com/compatible-mode/v1', onInput: () => { dirty = true; } });
    const dModelIn = ui.input({ placeholder: 'deepseek-chat / qwen-plus', onInput: () => { dirty = true; } });
    const dKeyIn = ui.input({ type: 'password', placeholder: '独立 API Key', onInput: () => { clearSecretSlot = null; dirty = true; } });
    const dExtraIn = ui.input({ placeholder: '例如：{"search_options":{"forced_search":true}}', onInput: () => { dirty = true; } });

    // External API (Tavily / Bocha / SearXNG)
    const extUrlIn = ui.input({ placeholder: '接口地址', onInput: () => { dirty = true; } });
    const extKeyIn = ui.input({ type: 'password', placeholder: 'API Key（保存在 .env.companion）', onInput: () => { clearSecretSlot = null; dirty = true; } });

    const gPrimaryRow = row('端点来源', gUsePrimarySw.el, '独立发出纯净 googleSearch 请求，不混用自定义函数，避免中转 400。');
    const gUrlCtxRow = row('网页直读', gUrlCtxSw.el, '关闭时退回公开网页抓取，仍受 SSRF 保护。');
    const gUrlRow = row('接口地址', gBaseUrlIn);
    const gModelRow = row('搜索模型', gModelIn);
    const gKeyRow = row('API Key', gKeyIn);

    const dPrimaryRow = row('端点来源', dUsePrimarySw.el);
    const dModeRow = row('联网协议', dModeSel);
    const dUrlRow = row('接口地址', dBaseUrlIn);
    const dModelRow = row('搜索模型', dModelIn);
    const dKeyRow = row('API Key', dKeyIn);
    const dExtraRow = row('额外 JSON', dExtraIn, '可选，合并到请求体顶层的 JSON 对象。');

    const extUrlRow = row('接口地址', extUrlIn);
    const extKeyRow = row('API Key', extKeyIn);

    const saveMsg = ui.msgline('');
    const clearKeyBtn = ui.button('清除已保存 Key', {
      size: 'sm',
      variant: 'danger',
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
        dirty = true;
        if (slot === 'gemini') { gKeyIn.value = ''; gKeyIn.placeholder = '已标记清除，点击保存生效'; }
        else if (slot === 'deepseek') { dKeyIn.value = ''; dKeyIn.placeholder = '已标记清除，点击保存生效'; }
        else { extKeyIn.value = ''; extKeyIn.placeholder = '已标记清除，点击保存生效'; }
      },
    });
    clearKeyBtn.hidden = true;

    const validateForm = (target: HTMLElement): boolean => {
      const rawMax = maxResIn.value.trim();
      const parsedMax = Number(rawMax);
      if (!rawMax || !Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 10) {
        target.textContent = '来源上限必须为 1–10 之间的整数。';
        target.classList.add('bad');
        return false;
      }
      if (currentEngine !== 'deepseek_search' || !dExtraIn.value.trim()) return true;
      try {
        const parsed = JSON.parse(dExtraIn.value.trim());
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          target.textContent = '额外参数必须是 JSON 对象，例如 {"search_options":{}}';
          target.classList.add('bad');
          return false;
        }
        return true;
      } catch {
        target.textContent = '额外 JSON 格式无效，请检查括号与引号。';
        target.classList.add('bad');
        return false;
      }
    };

    const buildPatch = (): Partial<WebSearchConfig> & { secrets?: Record<string, string | null> } => {
      const secrets: Record<string, string | null> = {};
      const activeSlot = currentEngine === 'gemini_google'
        ? (!gUsePrimarySw.checked ? 'gemini' : null)
        : currentEngine === 'deepseek_search'
          ? (!dUsePrimarySw.checked ? 'deepseek' : null)
          : currentEngine === 'tavily'
            ? 'tavily'
            : currentEngine === 'bocha'
              ? 'bocha'
              : null;
      if (clearSecretSlot && clearSecretSlot === activeSlot) secrets[clearSecretSlot] = null;
      if (currentEngine === 'gemini_google' && !gUsePrimarySw.checked && gKeyIn.value.trim()) {
        secrets.gemini = gKeyIn.value.trim();
      } else if (currentEngine === 'deepseek_search' && !dUsePrimarySw.checked && dKeyIn.value.trim()) {
        secrets.deepseek = dKeyIn.value.trim();
      } else if (currentEngine === 'tavily' && extKeyIn.value.trim()) {
        secrets.tavily = extKeyIn.value.trim();
      } else if (currentEngine === 'bocha' && extKeyIn.value.trim()) {
        secrets.bocha = extKeyIn.value.trim();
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

    const saveBtn = ui.button('保存配置', {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        if (!validateForm(saveMsg)) return;
        saveMsg.classList.remove('bad');
        void savePatch(buildPatch(), [saveBtn], true).then((ok) => {
          if (ok && !signal.aborted) {
            gKeyIn.value = '';
            dKeyIn.value = '';
            extKeyIn.value = '';
            saveMsg.textContent = '已保存联网搜索配置。';
            ui.toast('联网搜索配置已保存', 'ok');
          }
        });
      },
    });

    const saveBar = ui.rowbar();
    saveBar.append(saveBtn, clearKeyBtn, saveMsg);

    mainSheet.body.append(
      row('启用插件', enabledSw.el, readyHint),
      row('搜索引擎', engineSel),
      row('来源上限', maxResBox),
      gPrimaryRow,
      gUrlCtxRow,
      gUrlRow,
      gModelRow,
      gKeyRow,
      dPrimaryRow,
      dModeRow,
      dUrlRow,
      dModelRow,
      dKeyRow,
      dExtraRow,
      extUrlRow,
      extKeyRow,
      row('', saveBar),
    );

    /* ---------- 2. Live Search Test Sheet ---------- */
    const testSheet = ui.foldSheet('web-search-test', {
      title: '连通性与搜索测试',
      desc: '使用当前表单草稿实时发起一次搜索验证，不会改动已保存的密钥与配置。',
    });
    const testQueryIn = ui.input({ value: '艾尔登法环 梅瑟莫 打法', placeholder: '输入测试关键词…' });
    const testMsg = ui.msgline('');
    const testBtn = ui.button('立即测试', {
      size: 'sm',
      onClick: () => {
        if (!validateForm(testMsg)) return;
        testMsg.classList.remove('bad');
        testMsg.textContent = '正在执行联网搜索…';
        inFlight += 1;
        const lock = ui.disable(testBtn, saveBtn);
        void ctx.invoke<{ ok: boolean; text: string; sources?: unknown[]; latencyMs?: number }>(
          'test',
          [testQueryIn.value, buildPatch()],
        ).then((r) => {
          if (signal.aborted) return;
          testMsg.classList.toggle('bad', !r.ok);
          testMsg.textContent = r.ok
            ? `成功（${r.latencyMs ?? 0} ms，来源 ${r.sources?.length ?? 0} 条）：${r.text.slice(0, 140)}${r.text.length > 140 ? '…' : ''}`
            : `失败：${r.text}`;
        }).catch((err) => {
          if (!signal.aborted) {
            testMsg.classList.add('bad');
            testMsg.textContent = `测试失败：${errText(err)}`;
          }
        }).finally(() => {
          lock.dispose();
          inFlight = Math.max(0, inFlight - 1);
        });
      },
    });
    testBtn.classList.add('companion-btn-outline');
    const testBar = ui.rowbar();
    testBar.append(testQueryIn, testBtn);
    testQueryIn.style.flex = '1 1 220px';
    testSheet.body.append(row('测试词', testBar), row('', testMsg));

    ctx.root.append(mainSheet.el, testSheet.el);

    /* ---------- Helpers & Sync ---------- */
    const hydrateExtFields = (eng: WebSearchEngine, st: WebSearchStatusView | null) => {
      if (eng === 'tavily') {
        extUrlIn.value = st?.config.tavily.baseUrl ?? 'https://api.tavily.com';
        extKeyIn.value = '';
        extKeyIn.placeholder = st?.hasSecrets.tavily ? '已保存 Key（留空保持不变）' : 'Tavily API Key';
      } else if (eng === 'bocha') {
        extUrlIn.value = st?.config.bocha.baseUrl ?? 'https://api.bochaai.com/v1/web-search';
        extKeyIn.value = '';
        extKeyIn.placeholder = st?.hasSecrets.bocha ? '已保存 Key（留空保持不变）' : '博查 API Key';
      } else if (eng === 'searxng') {
        extUrlIn.value = st?.config.searxng.baseUrl ?? '';
        extKeyIn.value = '';
      }
    };

    const updateVisibility = () => {
      const isG = currentEngine === 'gemini_google';
      const isD = currentEngine === 'deepseek_search';
      const isExt = !isG && !isD;
      const gCustom = isG && !gUsePrimarySw.checked;
      const dCustom = isD && !dUsePrimarySw.checked;

      gPrimaryRow.hidden = !isG;
      gUrlCtxRow.hidden = !isG;
      gUrlRow.hidden = !gCustom;
      gModelRow.hidden = !gCustom;
      gKeyRow.hidden = !gCustom;

      dPrimaryRow.hidden = !isD;
      dModeRow.hidden = !isD;
      dUrlRow.hidden = !dCustom;
      dModelRow.hidden = !dCustom;
      dKeyRow.hidden = !dCustom;
      dExtraRow.hidden = !isD;

      extUrlRow.hidden = !isExt;
      extKeyRow.hidden = !isExt || currentEngine === 'searxng';
      if (currentEngine === 'tavily') extUrlIn.placeholder = 'https://api.tavily.com';
      else if (currentEngine === 'bocha') extUrlIn.placeholder = 'https://api.bochaai.com/v1/web-search';
      else if (currentEngine === 'searxng') extUrlIn.placeholder = 'http://127.0.0.1:8080';

      const hasKeyNow = isG
        ? Boolean(lastStatus?.hasSecrets.gemini && !gUsePrimarySw.checked)
        : isD
          ? Boolean(lastStatus?.hasSecrets.deepseek && !dUsePrimarySw.checked)
          : currentEngine === 'tavily'
            ? Boolean(lastStatus?.hasSecrets.tavily)
            : currentEngine === 'bocha'
              ? Boolean(lastStatus?.hasSecrets.bocha)
              : false;
      clearKeyBtn.hidden = !hasKeyNow;
    };

    const savePatch = async (
      patch: Record<string, unknown>,
      lockEls: Array<{ disabled: boolean }> = [],
      clearDirty = false,
    ): Promise<boolean> => {
      inFlight += 1;
      const lock = ui.disable(...lockEls);
      try {
        const next = await ctx.invoke<WebSearchStatusView>('save', [patch]);
        if (signal.aborted) return false;
        if (clearDirty) {
          dirty = false;
          clearSecretSlot = null;
        }
        applyStatus(next, true);
        return true;
      } catch (err) {
        if (!signal.aborted) {
          const msg = `保存失败：${errText(err)}`;
          saveMsg.classList.add('bad');
          saveMsg.textContent = msg;
          ui.toast(msg, 'bad');
          if (lastStatus) applyStatus(lastStatus, true);
        }
        return false;
      } finally {
        lock.dispose();
        inFlight = Math.max(0, inFlight - 1);
      }
    };

    const applyStatus = (st: WebSearchStatusView, force = false) => {
      const digest = JSON.stringify(st);
      if (!force && digest === lastDigest) return;
      lastDigest = digest;
      lastStatus = st;
      enabledSw.setChecked(st.config.enabled);

      statusPill.textContent = st.config.enabled ? '已启用' : '已关闭';
      statusPill.className = st.config.enabled ? 'pill on' : 'pill off';
      readyHint.classList.remove('bad');

      if (!st.config.enabled) {
        readyHint.textContent = '已从上下文卸载全部联网工具。';
      } else if (st.config.engine === 'gemini_google') {
        if (st.config.gemini.usePrimaryEndpoint && st.primaryGeminiReady) {
          readyHint.textContent = `将复用主模型 Gemini（${st.primaryGeminiModel}）。`;
        } else if (st.hasSecrets.gemini) {
          readyHint.textContent = `使用独立 Gemini 端点（${st.config.gemini.model || '未填模型'}）。`;
        } else {
          readyHint.textContent = st.config.gemini.usePrimaryEndpoint
            ? '请先在「开始」页连接 Gemini，或关闭复用并填写下方独立密钥。'
            : '请在下方填写独立 Gemini 接口、模型与 API Key。';
        }
      } else if (st.config.engine === 'deepseek_search') {
        if (st.config.deepseek.usePrimaryEndpoint && st.primaryDeepSeekReady) {
          readyHint.textContent = `将复用主模型联网端点（${st.primaryDeepSeekModel}）。`;
        } else if (st.hasSecrets.deepseek) {
          readyHint.textContent = `使用独立联网端点（${st.config.deepseek.model || '未填模型'}）。`;
        } else {
          readyHint.textContent = st.config.deepseek.usePrimaryEndpoint
            ? '主模型尚未检测到支持联网的兼容端点，请关闭复用并在下方配置。'
            : '请在下方配置兼容联网端点、模型与密钥。';
        }
      } else {
        readyHint.textContent = `当前使用外部搜索引擎：${st.config.engine}。`;
      }

      if (!dirty) {
        currentEngine = st.config.engine;
        engineSel.value = st.config.engine;
        maxResIn.value = String(st.config.maxResults);
        gUsePrimarySw.setChecked(st.config.gemini.usePrimaryEndpoint);
        gUrlCtxSw.setChecked(st.config.gemini.enableUrlContext);
        gBaseUrlIn.value = st.config.gemini.baseUrl;
        gModelIn.value = st.config.gemini.model;
        gKeyIn.placeholder = st.hasSecrets.gemini ? '已保存 Key（留空保持不变）' : '独立 Gemini API Key';
        dUsePrimarySw.setChecked(st.config.deepseek.usePrimaryEndpoint);
        dModeSel.value = st.config.deepseek.searchMode;
        dBaseUrlIn.value = st.config.deepseek.baseUrl;
        dModelIn.value = st.config.deepseek.model;
        dExtraIn.value = st.config.deepseek.extraBodyJson ?? '';
        dKeyIn.placeholder = st.hasSecrets.deepseek ? '已保存 Key（留空保持不变）' : '独立 API Key';
        hydrateExtFields(currentEngine, st);
        updateVisibility();
      }
    };

    const refresh = async () => {
      if (inFlight > 0) return;
      try {
        const st = await ctx.invoke<WebSearchStatusView>('status');
        if (!signal.aborted && inFlight === 0) applyStatus(st);
      } catch (err) {
        if (!signal.aborted) {
          lastDigest = '';
          statusPill.textContent = '读取失败';
          statusPill.className = 'pill off';
          readyHint.classList.add('bad');
          readyHint.textContent = `读取状态失败：${errText(err)}`;
        }
      }
    };

    void refresh();
    ctx.interval(() => { if (!ctx.root.ownerDocument.hidden) void refresh(); }, 10_000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    search: searchPanel,
  },
};

export default bundle;
