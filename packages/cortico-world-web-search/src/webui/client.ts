/**
 * Native World panel for `world:web-search`.
 */
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type {
  DeepSeekSearchMode,
  WebSearchConfig,
  WebSearchEngine,
  WebSearchStatusView,
} from '../world.ts';
import { errText, makeRow, pickText } from './helpers.ts';
import { WEB_SEARCH_TEXT } from './strings.ts';
import './styles.css';

const searchPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal } = ctx;
    const t = pickText(ctx.language, WEB_SEARCH_TEXT);
    ctx.root.classList.add('web-search-panel');
    const row = makeRow(ui);

    let lastStatus: WebSearchStatusView | null = null;
    let lastDigest = '';
    let inFlight = 0;
    let opSeq = 0;
    let dirty = false;
    let clearSecretSlot: 'gemini' | 'deepseek' | 'tavily' | 'bocha' | null = null;
    let currentEngine: WebSearchEngine = 'gemini_google';

    if (typeof ctx.guardLeave === 'function') {
      ctx.guardLeave(() => (dirty ? t.unsavedLeave : null));
    }

    const defaultGeminiKeyPh = (st: WebSearchStatusView | null) =>
      (st?.hasSecrets.gemini ? t.keySavedPlaceholder : t.gKeyPlaceholder);
    const defaultDeepSeekKeyPh = (st: WebSearchStatusView | null) =>
      (st?.hasSecrets.deepseek ? t.keySavedPlaceholder : t.dKeyPlaceholder);
    const defaultExtKeyPh = (eng: WebSearchEngine, st: WebSearchStatusView | null) => {
      if (eng === 'tavily') return st?.hasSecrets.tavily ? t.keySavedPlaceholder : t.tavilyKeyPlaceholder;
      if (eng === 'bocha') return st?.hasSecrets.bocha ? t.keySavedPlaceholder : t.bochaKeyPlaceholder;
      return t.extKeyPlaceholder;
    };

    const engineOptions: Array<{ value: WebSearchEngine; label: string }> = [
      { value: 'gemini_google', label: t.engines.gemini_google },
      { value: 'deepseek_search', label: t.engines.deepseek_search },
      { value: 'tavily', label: t.engines.tavily },
      { value: 'bocha', label: t.engines.bocha },
      { value: 'searxng', label: t.engines.searxng },
    ];
    const dsModeOptions: Array<{ value: DeepSeekSearchMode; label: string }> = [
      { value: 'enable_search', label: t.dsModes.enable_search },
      { value: 'online_suffix', label: t.dsModes.online_suffix },
      { value: 'web_search_options', label: t.dsModes.web_search_options },
      { value: 'plain', label: t.dsModes.plain },
    ];

    /* ---------- 1. Overview & Engine Selection ---------- */
    const mainSheet = ui.sheet({
      title: t.title,
      desc: t.desc,
    });
    const statusPill = ui.pill(t.pillLoading, 'off');
    mainSheet.el.querySelector(':scope > h3')?.append(statusPill);
    const readyHint = ui.h('p', 'home-note');

    const enabledSw = ui.checkbox(t.enableSwitch, {
      onChange: (on) => {
        void savePatch({ enabled: on }, [enabledSw.input]).then((ok) => {
          if (ok && !signal.aborted && typeof ctx.refresh === 'function') {
            void ctx.refresh().catch((err) => {
              if (!signal.aborted) ui.toast(t.saveFailed(errText(err)), 'bad');
            });
          }
        });
      },
    });

    const engineSel = ui.select({
      value: 'gemini_google',
      options: engineOptions,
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
    maxResBox.append(maxResIn, ui.h('span', 'companion-rangeval', t.unitSources));

    /* ---------- Engine-Specific Rows ---------- */
    const gUsePrimarySw = ui.checkbox(t.gUsePrimarySwitch, {
      onChange: () => { clearSecretSlot = null; dirty = true; updateVisibility(); },
    });
    const gUrlCtxSw = ui.checkbox(t.gUrlCtxSwitch, {
      onChange: () => { dirty = true; },
    });
    const gBaseUrlIn = ui.input({ placeholder: 'https://generativelanguage.googleapis.com/v1beta', onInput: () => { dirty = true; } });
    const gModelIn = ui.input({ placeholder: 'gemini-2.5-flash', onInput: () => { dirty = true; } });
    const gKeyIn = ui.input({
      type: 'password',
      placeholder: t.gKeyPlaceholder,
      onInput: () => {
        clearSecretSlot = null;
        gKeyIn.placeholder = defaultGeminiKeyPh(lastStatus);
        dirty = true;
      },
    });

    const dUsePrimarySw = ui.checkbox(t.dUsePrimarySwitch, {
      onChange: () => { clearSecretSlot = null; dirty = true; updateVisibility(); },
    });
    const dModeSel = ui.select({ value: 'enable_search', options: dsModeOptions, onChange: () => { dirty = true; } });
    const dBaseUrlIn = ui.input({ placeholder: 'https://dashscope.aliyuncs.com/compatible-mode/v1', onInput: () => { dirty = true; } });
    const dModelIn = ui.input({ placeholder: 'deepseek-chat / qwen-plus', onInput: () => { dirty = true; } });
    const dKeyIn = ui.input({
      type: 'password',
      placeholder: t.dKeyPlaceholder,
      onInput: () => {
        clearSecretSlot = null;
        dKeyIn.placeholder = defaultDeepSeekKeyPh(lastStatus);
        dirty = true;
      },
    });
    const dExtraIn = ui.input({ placeholder: t.dExtraPlaceholder, onInput: () => { dirty = true; } });

    const extUrlIn = ui.input({ placeholder: t.placeholderUrl, onInput: () => { dirty = true; } });
    const extKeyIn = ui.input({
      type: 'password',
      placeholder: t.extKeyPlaceholder,
      onInput: () => {
        clearSecretSlot = null;
        extKeyIn.placeholder = defaultExtKeyPh(currentEngine, lastStatus);
        dirty = true;
      },
    });

    const gPrimaryRow = row(t.gPrimaryRow, gUsePrimarySw.el, t.gPrimaryHint);
    const gUrlCtxRow = row(t.gUrlCtxRow, gUrlCtxSw.el, t.gUrlCtxHint);
    const gUrlRow = row(t.labelUrl, gBaseUrlIn);
    const gModelRow = row(t.labelModel, gModelIn);
    const gKeyRow = row(t.labelApiKey, gKeyIn);

    const dPrimaryRow = row(t.dPrimaryRow, dUsePrimarySw.el);
    const dModeRow = row(t.dModeRow, dModeSel);
    const dUrlRow = row(t.labelUrl, dBaseUrlIn);
    const dModelRow = row(t.labelModel, dModelIn);
    const dKeyRow = row(t.labelApiKey, dKeyIn);
    const dExtraRow = row(t.dExtraRow, dExtraIn, t.dExtraHint);

    const extUrlRow = row(t.labelUrl, extUrlIn);
    const extKeyRow = row(t.labelApiKey, extKeyIn);

    const saveMsg = ui.msgline('');
    const clearKeyBtn = ui.button(t.clearKeyBtn, {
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
        if (slot === 'gemini') { gKeyIn.value = ''; gKeyIn.placeholder = t.keyMarkedClear; }
        else if (slot === 'deepseek') { dKeyIn.value = ''; dKeyIn.placeholder = t.keyMarkedClear; }
        else { extKeyIn.value = ''; extKeyIn.placeholder = t.keyMarkedClear; }
      },
    });
    clearKeyBtn.hidden = true;

    const validateForm = (target: HTMLElement): boolean => {
      const rawMax = maxResIn.value.trim();
      const parsedMax = Number(rawMax);
      if (!rawMax || !Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 10) {
        target.textContent = t.errMaxResults;
        target.classList.add('bad');
        return false;
      }
      if (currentEngine !== 'deepseek_search' || !dExtraIn.value.trim()) return true;
      try {
        const parsed: unknown = JSON.parse(dExtraIn.value.trim());
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          target.textContent = t.errExtraObject;
          target.classList.add('bad');
          return false;
        }
        return true;
      } catch {
        target.textContent = t.errExtraJson;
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

    const saveBtn = ui.button(t.saveBtn, {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        if (!validateForm(saveMsg)) return;
        saveMsg.classList.remove('bad');
        void savePatch(buildPatch(), [saveBtn, testBtn], true).then((ok) => {
          if (ok && !signal.aborted) {
            gKeyIn.value = '';
            dKeyIn.value = '';
            extKeyIn.value = '';
            saveMsg.textContent = t.savedMsg;
            ui.toast(t.savedToast, 'ok');
          }
        });
      },
    });

    const saveBar = ui.rowbar();
    saveBar.append(saveBtn, clearKeyBtn, saveMsg);

    mainSheet.body.append(
      row(t.rowEnable, enabledSw.el, readyHint),
      row(t.rowEngine, engineSel),
      row(t.rowMaxResults, maxResBox),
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
      title: t.testTitle,
      desc: t.testDesc,
    });
    const testQueryIn = ui.input({ value: t.testQueryDefault, placeholder: t.testQueryPlaceholder });
    const testMsg = ui.msgline('');
    const testBtn = ui.button(t.testBtn, {
      size: 'sm',
      onClick: () => {
        if (!validateForm(testMsg)) return;
        testMsg.classList.remove('bad');
        testMsg.textContent = t.testRunning;
        inFlight += 1;
        const lock = ui.disable(testBtn, saveBtn);
        void ctx.invoke<{ ok: boolean; text: string; sources?: unknown[]; latencyMs?: number }>(
          'test',
          [testQueryIn.value, buildPatch()],
        ).then((r) => {
          if (signal.aborted) return;
          testMsg.classList.toggle('bad', !r.ok);
          const snippet = `${r.text.slice(0, 140)}${r.text.length > 140 ? '…' : ''}`;
          testMsg.textContent = r.ok
            ? t.testOk(r.latencyMs ?? 0, r.sources?.length ?? 0, snippet)
            : t.testFailed(r.text);
        }).catch((err) => {
          if (!signal.aborted) {
            testMsg.classList.add('bad');
            testMsg.textContent = t.testErr(errText(err));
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
    testSheet.body.append(row(t.testRowLabel, testBar), row('', testMsg));

    ctx.root.append(mainSheet.el, testSheet.el);

    /* ---------- Helpers & Sync ---------- */
    const hydrateExtFields = (eng: WebSearchEngine, st: WebSearchStatusView | null) => {
      if (eng === 'tavily') {
        extUrlIn.value = st?.config.tavily.baseUrl ?? 'https://api.tavily.com';
        extKeyIn.value = '';
        extKeyIn.placeholder = defaultExtKeyPh(eng, st);
      } else if (eng === 'bocha') {
        extUrlIn.value = st?.config.bocha.baseUrl ?? 'https://api.bochaai.com/v1/web-search';
        extKeyIn.value = '';
        extKeyIn.placeholder = defaultExtKeyPh(eng, st);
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
      const seq = ++opSeq;
      inFlight += 1;
      const lock = ui.disable(...lockEls);
      try {
        const next = await ctx.invoke<WebSearchStatusView>('save', [patch]);
        if (signal.aborted) return false;
        if (clearDirty) {
          dirty = false;
          clearSecretSlot = null;
        }
        if (seq === opSeq) applyStatus(next, true);
        return true;
      } catch (err) {
        if (!signal.aborted) {
          const msg = t.saveFailed(errText(err));
          saveMsg.classList.add('bad');
          saveMsg.textContent = msg;
          ui.toast(msg, 'bad');
          if (seq === opSeq && lastStatus) applyStatus(lastStatus, true);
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

      statusPill.textContent = st.config.enabled ? t.pillEnabled : t.pillOff;
      statusPill.className = st.config.enabled ? 'pill on' : 'pill off';
      readyHint.classList.remove('bad');

      if (!st.config.enabled) {
        readyHint.textContent = t.hintDisabled;
      } else if (st.config.engine === 'gemini_google') {
        if (st.config.gemini.usePrimaryEndpoint && st.primaryGeminiReady) {
          readyHint.textContent = t.hintGeminiPrimary(st.primaryGeminiModel);
        } else if (st.hasSecrets.gemini) {
          readyHint.textContent = t.hintGeminiCustom(st.config.gemini.model || t.modelUnset);
        } else {
          readyHint.textContent = st.config.gemini.usePrimaryEndpoint
            ? t.hintGeminiNeedsPrimary
            : t.hintGeminiNeedsCustom;
        }
      } else if (st.config.engine === 'deepseek_search') {
        if (st.config.deepseek.usePrimaryEndpoint && st.primaryDeepSeekReady) {
          readyHint.textContent = t.hintDsPrimary(st.primaryDeepSeekModel);
        } else if (st.hasSecrets.deepseek) {
          readyHint.textContent = t.hintDsCustom(st.config.deepseek.model || t.modelUnset);
        } else {
          readyHint.textContent = st.config.deepseek.usePrimaryEndpoint
            ? t.hintDsNeedsPrimary
            : t.hintDsNeedsCustom;
        }
      } else {
        readyHint.textContent = t.hintExternal(t.engines[st.config.engine] ?? st.config.engine);
      }

      if (!dirty) {
        currentEngine = st.config.engine;
        engineSel.value = st.config.engine;
        maxResIn.value = String(st.config.maxResults);
        gUsePrimarySw.setChecked(st.config.gemini.usePrimaryEndpoint);
        gUrlCtxSw.setChecked(st.config.gemini.enableUrlContext);
        gBaseUrlIn.value = st.config.gemini.baseUrl;
        gModelIn.value = st.config.gemini.model;
        gKeyIn.placeholder = defaultGeminiKeyPh(st);
        dUsePrimarySw.setChecked(st.config.deepseek.usePrimaryEndpoint);
        dModeSel.value = st.config.deepseek.searchMode;
        dBaseUrlIn.value = st.config.deepseek.baseUrl;
        dModelIn.value = st.config.deepseek.model;
        dExtraIn.value = st.config.deepseek.extraBodyJson ?? '';
        dKeyIn.placeholder = defaultDeepSeekKeyPh(st);
        hydrateExtFields(currentEngine, st);
        updateVisibility();
      }
    };

    const refresh = async () => {
      if (inFlight > 0) return;
      const seq = opSeq;
      try {
        const st = await ctx.invoke<WebSearchStatusView>('status');
        if (!signal.aborted && inFlight === 0 && seq === opSeq) applyStatus(st);
      } catch (err) {
        if (!signal.aborted) {
          lastDigest = '';
          statusPill.textContent = t.pillLoadFailed;
          statusPill.className = 'pill off';
          readyHint.classList.add('bad');
          readyHint.textContent = t.loadFailed(errText(err));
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
