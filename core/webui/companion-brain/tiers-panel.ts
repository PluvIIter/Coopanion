/**
 * `tiers` panel of `world:aux-models`: Auxiliary Models
 * (Memory maintenance, Lightweight check, and optional Remote Embeddings).
 */
import type {
  ChatTierDraftOverride,
  ConnectivityResult,
  EmbeddingTierDraftOverride,
  TierPublicView,
} from 'companion-runtime';
import type { WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import { errText, makeRowBuilder, outlineButton, runLocked } from './shared.ts';
import { tiersText, type TiersStrings } from './tiers-strings.ts';

function validateUrl(raw: string, t: TiersStrings): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return t.urlEmpty;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return t.urlScheme;
    if (u.username || u.password) return t.urlCredentials;
    return null;
  } catch {
    return t.urlInvalid;
  }
}

export const tiersPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = tiersText(language);
    const row = makeRowBuilder(ui);

    const wrap = ui.h('div', 'companion-section-group companion-wide-inputs');

    const overviewSheet = ui.sheet({ title: t.title, desc: t.desc });
    const primaryPill = ui.pill(t.primaryLoading, 'off');
    overviewSheet.el.querySelector(':scope > h3')?.append(primaryPill);
    const primaryNote = ui.h('p', 'home-note');
    overviewSheet.body.append(primaryNote);

    let latestView: TierPublicView | null = null;
    let syncSeq = 0;
    let inFlightSaves = 0;

    /* ---------- Chat Tier Sheet Builder (memory / recognition) ---------- */
    const buildChatTierSheet = (
      tierKey: 'memory' | 'recognition',
      title: string,
      desc: string,
      thinkingHint: string,
    ) => {
      const sheet = ui.sheet({ title, desc });
      let dirty = false;
      let clearApiKey = false;
      let currentMode: 'inherit' | 'custom' = 'inherit';

      const modeSeg = ui.segmented([
        { value: 'inherit', label: t.sourceInherit },
        { value: 'custom', label: t.sourceCustom },
      ], {
        size: 'sm',
        onSelect: (v) => {
          currentMode = v === 'custom' ? 'custom' : 'inherit';
          markDirty();
          updateCustomVisibility();
        },
      });
      modeSeg.setValue('inherit');

      const thinkingSw = ui.checkbox(t.thinkingCheck, {
        onChange: () => markDirty(),
      });

      let defaultKeyPlaceholder = t.apiKeyPlaceholder;
      const baseUrlIn = ui.input({ placeholder: t.urlPlaceholder, onInput: () => markDirty() });
      const modelIn = ui.input({ placeholder: t.modelPlaceholder, onInput: () => markDirty() });
      const apiKeyIn = ui.input({
        type: 'password',
        placeholder: defaultKeyPlaceholder,
        onInput: () => {
          if (clearApiKey) {
            clearApiKey = false;
            apiKeyIn.placeholder = defaultKeyPlaceholder;
          }
          markDirty();
        },
      });
      const clearKeyBtn = ui.button(t.clearKey, {
        size: 'sm',
        variant: 'danger',
        onClick: () => {
          clearApiKey = true;
          apiKeyIn.value = '';
          apiKeyIn.placeholder = t.apiKeyClearedPlaceholder;
          markDirty();
        },
      });
      clearKeyBtn.hidden = true;

      const keyRow = ui.rowbar();
      keyRow.style.marginBottom = '0';
      apiKeyIn.style.flex = '1 1 220px';
      keyRow.append(apiKeyIn, clearKeyBtn);

      const urlFieldRow = row(t.urlLabel, baseUrlIn, t.urlHint);
      const modelFieldRow = row(t.modelLabel, modelIn);
      const keyFieldRow = row(t.apiKeyLabel, keyRow, t.apiKeyHint);

      const msgLine = ui.msgline('');
      const saveBtn = ui.button(t.saveConfig, {
        size: 'sm',
        variant: 'primary',
        onClick: () => void doSave(),
      });
      saveBtn.hidden = true;

      const testBtn = outlineButton(ui, t.testConn, () => void doTest());

      const actBar = ui.rowbar();
      actBar.style.marginBottom = '0';
      actBar.append(saveBtn, testBtn, msgLine);

      sheet.body.append(
        row(t.sourceLabel, modeSeg.el, t.sourceHint),
        row(t.thinkingLabel, thinkingSw.el, thinkingHint),
        urlFieldRow,
        modelFieldRow,
        keyFieldRow,
        row(t.saveTestLabel, actBar, t.saveTestHint),
      );

      const updateCustomVisibility = () => {
        const isCustom = currentMode === 'custom';
        urlFieldRow.hidden = !isCustom;
        modelFieldRow.hidden = !isCustom;
        keyFieldRow.hidden = !isCustom;
      };
      updateCustomVisibility();

      const markDirty = () => {
        dirty = true;
        saveBtn.hidden = false;
      };

      const buildDraft = (): ChatTierDraftOverride => {
        const draft: ChatTierDraftOverride = {
          mode: currentMode,
          thinking: thinkingSw.checked,
        };
        if (currentMode === 'custom') {
          draft.baseUrl = baseUrlIn.value.trim();
          draft.model = modelIn.value.trim();
          if (clearApiKey) draft.clearApiKey = true;
          else if (apiKeyIn.value.trim()) draft.apiKey = apiKeyIn.value.trim();
        }
        return draft;
      };

      const validateDraft = (): string | null => {
        if (currentMode === 'custom') {
          const urlErr = validateUrl(baseUrlIn.value, t);
          if (urlErr) return urlErr;
          if (!modelIn.value.trim()) return t.modelRequired;
        }
        return null;
      };

      const doSave = async () => {
        const err = validateDraft();
        if (err) { msgLine.classList.add('bad'); msgLine.textContent = err; return; }
        msgLine.classList.remove('bad');
        msgLine.textContent = t.saving;
        inFlightSaves += 1;
        syncSeq += 1;
        try {
          const next = await runLocked(ui, [saveBtn, testBtn], () =>
            ctx.invoke<TierPublicView>('save', [{ [tierKey]: buildDraft() }]),
          );
          if (signal.aborted) return;
          syncSeq += 1;
          dirty = false;
          clearApiKey = false;
          apiKeyIn.value = '';
          saveBtn.hidden = true;
          msgLine.textContent = t.saved;
          // Only this sheet cleared `dirty = false`; preserve unsaved drafts on sibling sheets.
          applyView(next);
        } catch (e) {
          if (!signal.aborted) { msgLine.classList.add('bad'); msgLine.textContent = t.saveFailed(errText(e)); }
        } finally {
          inFlightSaves = Math.max(0, inFlightSaves - 1);
        }
      };

      const doTest = async () => {
        const err = validateDraft();
        if (err) { msgLine.classList.add('bad'); msgLine.textContent = err; return; }
        msgLine.classList.remove('bad');
        msgLine.textContent = dirty ? t.testingDraft : t.testing;
        try {
          const testArgs = dirty ? [tierKey, buildDraft()] : [tierKey];
          const res = await runLocked(ui, [testBtn, saveBtn], () =>
            ctx.invoke<ConnectivityResult>('test', testArgs),
          );
          if (signal.aborted) return;
          msgLine.classList.toggle('bad', !res.ok);
          msgLine.textContent = res.ok
            ? t.testOk(res.latencyMs, res.model)
            : t.testFailed(res.error ?? t.unknownError);
        } catch (e) {
          if (!signal.aborted) { msgLine.classList.add('bad'); msgLine.textContent = t.testError(errText(e)); }
        }
      };

      const syncFromView = (v: TierPublicView, force = false) => {
        if (dirty && !force) return;
        const cfg = v[tierKey];
        currentMode = cfg.mode;
        modeSeg.setValue(cfg.mode);
        thinkingSw.setChecked(cfg.thinking);
        baseUrlIn.value = cfg.baseUrl;
        modelIn.value = cfg.model;
        defaultKeyPlaceholder = cfg.hasApiKey ? t.apiKeySavedPlaceholder : t.apiKeyPlaceholder;
        apiKeyIn.placeholder = defaultKeyPlaceholder;
        clearKeyBtn.hidden = !cfg.hasApiKey;
        updateCustomVisibility();
        saveBtn.hidden = !dirty;
      };

      return { el: sheet.el, syncFromView, isDirty: () => dirty };
    };

    /* ---------- Embedding Tier Sheet (Optional Remote OpenAI-Compatible Embeddings) ---------- */
    const buildEmbeddingSheet = () => {
      const sheet = ui.sheet({
        title: t.embTitle,
        desc: t.embDesc,
      });

      let dirty = false;
      let clearApiKey = false;

      const enabledSw = ui.checkbox(t.embEnableCheck, {
        onChange: () => { markDirty(); updateFieldsVisibility(); },
      });
      const baseUrlIn = ui.input({ placeholder: t.urlPlaceholder, onInput: () => markDirty() });
      const modelIn = ui.input({ placeholder: t.embModelPlaceholder, onInput: () => markDirty() });
      const dimsIn = ui.input({ type: 'number', placeholder: t.embDimsPlaceholder, onInput: () => markDirty() });
      dimsIn.min = '1';
      dimsIn.max = '16384';
      dimsIn.step = '1';
      const dimsBox = ui.h('div', 'companion-rangebox');
      dimsBox.append(dimsIn, ui.h('span', 'companion-rangeval', t.embDimsUnit));

      let defaultEmbKeyPlaceholder = t.embKeyPlaceholder;
      const apiKeyIn = ui.input({
        type: 'password',
        placeholder: defaultEmbKeyPlaceholder,
        onInput: () => {
          if (clearApiKey) {
            clearApiKey = false;
            apiKeyIn.placeholder = defaultEmbKeyPlaceholder;
          }
          markDirty();
        },
      });
      const clearKeyBtn = ui.button(t.clearKey, {
        size: 'sm',
        variant: 'danger',
        onClick: () => {
          clearApiKey = true;
          apiKeyIn.value = '';
          apiKeyIn.placeholder = t.apiKeyClearedPlaceholder;
          markDirty();
        },
      });
      clearKeyBtn.hidden = true;
      const keyRow = ui.rowbar();
      keyRow.style.marginBottom = '0';
      apiKeyIn.style.flex = '1 1 220px';
      keyRow.append(apiKeyIn, clearKeyBtn);

      const urlRow = row(t.urlLabel, baseUrlIn, t.embUrlHint);
      const modelRow = row(t.embModelLabel, modelIn);
      const dimsRow = row(t.embDimsLabel, dimsBox, t.embDimsHint);
      const keyRowWrap = row(t.apiKeyLabel, keyRow);

      const msgLine = ui.msgline('');
      const saveBtn = ui.button(t.embSave, {
        size: 'sm',
        variant: 'primary',
        onClick: () => void doSave(),
      });
      saveBtn.hidden = true;

      const testBtn = outlineButton(ui, t.embTest, () => void doTest());

      const actBar = ui.rowbar();
      actBar.style.marginBottom = '0';
      actBar.append(saveBtn, testBtn, msgLine);

      sheet.body.append(
        row(t.embEnableLabel, enabledSw.el),
        urlRow,
        modelRow,
        dimsRow,
        keyRowWrap,
        row(t.saveTestLabel, actBar),
      );

      const updateFieldsVisibility = () => {
        const on = enabledSw.checked;
        urlRow.hidden = !on;
        modelRow.hidden = !on;
        dimsRow.hidden = !on;
        keyRowWrap.hidden = !on;
        testBtn.hidden = !on;
      };
      updateFieldsVisibility();

      const markDirty = () => {
        dirty = true;
        saveBtn.hidden = false;
      };

      const parseDims = (): { ok: true; value: number | null } | { ok: false; error: string } => {
        const raw = dimsIn.value.trim();
        if (!raw) return { ok: true, value: null };
        if (!/^\d+$/.test(raw)) return { ok: false, error: t.embDimsInt };
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 1 || n > 16384) return { ok: false, error: t.embDimsRange };
        return { ok: true, value: n };
      };

      const buildDraft = (): { ok: true; draft: EmbeddingTierDraftOverride } | { ok: false; error: string } => {
        if (!enabledSw.checked) {
          return { ok: true, draft: { enabled: false } };
        }
        const dims = parseDims();
        if (!dims.ok) return dims;
        const urlErr = validateUrl(baseUrlIn.value, t);
        if (urlErr) return { ok: false, error: urlErr };
        if (!modelIn.value.trim()) return { ok: false, error: t.embModelRequired };
        const draft: EmbeddingTierDraftOverride = {
          enabled: true,
          baseUrl: baseUrlIn.value.trim(),
          model: modelIn.value.trim(),
          dimensions: dims.value,
        };
        if (clearApiKey) draft.clearApiKey = true;
        else if (apiKeyIn.value.trim()) draft.apiKey = apiKeyIn.value.trim();
        return { ok: true, draft };
      };

      const doSave = async () => {
        const built = buildDraft();
        if (!built.ok) { msgLine.classList.add('bad'); msgLine.textContent = built.error; return; }
        msgLine.classList.remove('bad');
        msgLine.textContent = t.saving;
        inFlightSaves += 1;
        syncSeq += 1;
        try {
          const next = await runLocked(ui, [saveBtn, testBtn], () =>
            ctx.invoke<TierPublicView>('save', [{ embedding: built.draft }]),
          );
          if (signal.aborted) return;
          syncSeq += 1;
          dirty = false;
          clearApiKey = false;
          apiKeyIn.value = '';
          saveBtn.hidden = true;
          msgLine.textContent = enabledSw.checked ? t.embSavedOn : t.embSavedOff;
          applyView(next);
        } catch (e) {
          if (!signal.aborted) { msgLine.classList.add('bad'); msgLine.textContent = t.saveFailed(errText(e)); }
        } finally {
          inFlightSaves = Math.max(0, inFlightSaves - 1);
        }
      };

      const doTest = async () => {
        const built = buildDraft();
        if (!built.ok) { msgLine.classList.add('bad'); msgLine.textContent = built.error; return; }
        msgLine.classList.remove('bad');
        msgLine.textContent = dirty ? t.embTestingDraft : t.embTesting;
        try {
          const testArgs = dirty ? ['embedding', built.draft] : ['embedding'];
          const res = await runLocked(ui, [testBtn, saveBtn], () =>
            ctx.invoke<ConnectivityResult>('test', testArgs),
          );
          if (signal.aborted) return;
          msgLine.classList.toggle('bad', !res.ok);
          if (res.ok) {
            msgLine.textContent = t.embTestOk(res.latencyMs, res.dimensions ?? '?', Boolean(res.dimensionsMismatch));
          } else {
            msgLine.textContent = t.embTestFailed(res.error ?? t.unknownError);
          }
        } catch (e) {
          if (!signal.aborted) { msgLine.classList.add('bad'); msgLine.textContent = t.testError(errText(e)); }
        }
      };

      const syncFromView = (v: TierPublicView, force = false) => {
        if (dirty && !force) return;
        const cfg = v.embedding;
        enabledSw.setChecked(cfg.enabled);
        baseUrlIn.value = cfg.baseUrl;
        modelIn.value = cfg.model;
        dimsIn.value = cfg.dimensions !== null ? String(cfg.dimensions) : '';
        defaultEmbKeyPlaceholder = cfg.hasApiKey ? t.embKeySavedPlaceholder : t.embKeyPlaceholder;
        apiKeyIn.placeholder = defaultEmbKeyPlaceholder;
        clearKeyBtn.hidden = !cfg.hasApiKey;
        updateFieldsVisibility();
        saveBtn.hidden = !dirty;
      };

      return { el: sheet.el, syncFromView, isDirty: () => dirty };
    };

    const memorySheet = buildChatTierSheet('memory', t.memoryTitle, t.memoryDesc, t.memoryThinkingHint);
    const recognitionSheet = buildChatTierSheet('recognition', t.recognitionTitle, t.recognitionDesc, t.recognitionThinkingHint);
    const embeddingSheet = buildEmbeddingSheet();

    ctx.guardLeave(() =>
      memorySheet.isDirty() || recognitionSheet.isDirty() || embeddingSheet.isDirty()
        ? t.unsavedLeave
        : null,
    );

    wrap.append(overviewSheet.el, memorySheet.el, recognitionSheet.el, embeddingSheet.el);
    ctx.root.appendChild(wrap);

    function applyView(view: TierPublicView, force = false): void {
      latestView = view;
      if (view.primary.available) {
        primaryPill.textContent = t.primaryReady;
        primaryPill.className = 'pill on';
        const providerLabel = [view.primary.providerName, view.primary.kind].filter(Boolean).join(' · ');
        primaryNote.className = 'home-note';
        primaryNote.textContent = t.primaryReadyNote(providerLabel, view.primary.model);
      } else {
        primaryPill.textContent = t.primaryMissing;
        primaryPill.className = 'pill off';
        primaryNote.className = 'home-note bad';
        primaryNote.textContent = t.primaryMissingNote;
      }
      memorySheet.syncFromView(view, force);
      recognitionSheet.syncFromView(view, force);
      embeddingSheet.syncFromView(view, force);
    }

    async function sync(): Promise<void> {
      if (inFlightSaves > 0) return;
      const seq = ++syncSeq;
      try {
        const view = await ctx.invoke<TierPublicView>('get');
        if (!signal.aborted && inFlightSaves === 0 && seq === syncSeq) applyView(view);
      } catch (err) {
        if (!signal.aborted && seq === syncSeq && !latestView) {
          primaryPill.textContent = t.loadFailed;
          primaryPill.className = 'pill off';
          primaryNote.className = 'home-note bad';
          primaryNote.textContent = t.loadFailedNote(errText(err));
        }
      }
    }

    void sync();
    ctx.interval(() => { if (!doc.hidden) void sync(); }, 10_000);
  },
};
