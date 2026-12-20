/**
 * `brain` panel (决策大脑):
 * Single global active Decision Model profile management (no multi-slot binding indirection).
 * Call logs live in the `debug` panel.
 */
import type {
  ConnectivityResult,
  DecisionBreakerStatus,
  DecisionImageResolution,
  DecisionProtocol,
  ModelPoolPublicView,
  ModelProfilePublicView,
  ModelProfileUpsertInput,
} from 'companion-runtime';
import type { WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import { createHelpTipController, emptyInline, errText, makeRowBuilder, outlineButton, runLocked } from '../ui-helpers.ts';
import { brainText, type BrainStrings } from './strings.ts';

type BrainPoolView = ModelPoolPublicView & { breaker?: DecisionBreakerStatus };

const DEFAULT_DECISION_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_DECISION_MODEL = 'gemini-decision-2';
const DEFAULT_PERPLEXITY_DECISION_BASE_URL = 'https://api.perplexity.ai/v1';
const DEFAULT_PERPLEXITY_DECISION_MODEL = 'pplx-decider-v1.3';

function validateUrl(raw: string, t: BrainStrings): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return t.urlInvalid;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return t.urlInvalid;
    if (u.username || u.password || u.search || u.hash) return t.urlInvalid;
    return null;
  } catch {
    return t.urlInvalid;
  }
}

export const brainPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const t = brainText(language);
    const wrap = ui.h('div', 'companion-section-group companion-suite-scope companion-wide-inputs');
    const helpTip = createHelpTipController(ui, wrap, signal);
    const row = makeRowBuilder(ui, helpTip);

    let latestView: BrainPoolView | null = null;
    let formDirty = false;
    let formEditRev = 0;
    let confirmDeleteId: string | null = null;
    let poolSyncSeq = 0;
    let poolMutSeq = 0;
    let poolInFlight = 0;
    const probeResults = new Map<string, { ok: boolean; text: string }>();

    /* ---------- 1. Single Active Decision Model Pool ---------- */
    const decisionSheet = ui.sheet({ title: t.decisionTitle, desc: t.decisionDesc });
    const statusBanner = ui.h('div', 'companion-banner-note');
    const breakerBanner = ui.h('div', 'companion-banner-note bad');
    breakerBanner.hidden = true;
    const breakerText = ui.h('span', null, '');
    const resetBreakerBtn = outlineButton(ui, t.resetBreakerBtn, () => {
      const id = latestView?.breaker?.profileId ?? undefined;
      void runLocked(ui, [resetBreakerBtn], () => ctx.invoke<BrainPoolView>('resetBreaker', id ? [id] : []))
        .then((next) => { if (!signal.aborted) applyPool(next); })
        .catch(() => {});
    });
    breakerBanner.append(breakerText, resetBreakerBtn);
    const blockedBanner = ui.h('div', 'companion-banner-note bad', t.loadBlockedWarn);
    blockedBanner.hidden = true;
    const listEl = ui.h('div', 'companion-card-list');
    const formHost = ui.h('div');
    const addBtn = outlineButton(ui, `+ ${t.addBtn}`, () => openForm(null));
    const addBar = ui.rowbar();
    addBar.style.marginBottom = '0';
    addBar.append(addBtn);
    decisionSheet.body.append(blockedBanner, statusBanner, breakerBanner, listEl, formHost, addBar);

    const closeForm = () => {
      formDirty = false;
      formHost.replaceChildren();
    };

    const runProbe = async (
      target: string | ModelProfileUpsertInput,
      msgEl: HTMLElement,
      lockEls: Array<{ disabled: boolean }>,
      cacheKey?: string,
    ) => {
      msgEl.classList.remove('bad');
      msgEl.textContent = t.testing;
      try {
        const res = await runLocked(ui, lockEls, () => ctx.invoke<ConnectivityResult>('testProfile', [target]));
        if (signal.aborted) return;
        const text = res.ok ? t.testOk(res.latencyMs, res.model) : t.testFail(res.error || 'unknown');
        if (cacheKey) probeResults.set(cacheKey, { ok: res.ok, text });
        msgEl.classList.toggle('bad', !res.ok);
        msgEl.textContent = text;
        if (res.ok && typeof target === 'string') syncPool();
      } catch (e) {
        if (signal.aborted) return;
        const text = t.testFail(errText(e));
        if (cacheKey) probeResults.set(cacheKey, { ok: false, text });
        msgEl.classList.add('bad');
        msgEl.textContent = text;
      }
    };

    const openForm = (existing: ModelProfilePublicView | null) => {
      closeForm();
      const markDirty = () => { formDirty = true; formEditRev += 1; };
      const initialProtocol: DecisionProtocol = existing?.protocol === 'perplexity' ? 'perplexity' : 'gemini';
      const defaultUrlFor = (p: DecisionProtocol) => (
        p === 'perplexity' ? DEFAULT_PERPLEXITY_DECISION_BASE_URL : DEFAULT_DECISION_BASE_URL
      );
      const defaultModelFor = (p: DecisionProtocol) => (
        p === 'perplexity' ? DEFAULT_PERPLEXITY_DECISION_MODEL : DEFAULT_DECISION_MODEL
      );
      const nameIn = ui.input({ value: existing?.name ?? '', placeholder: t.namePh, onInput: markDirty });
      const urlIn = ui.input({ value: existing?.baseUrl ?? defaultUrlFor(initialProtocol), onInput: markDirty });
      const modelIn = ui.input({ value: existing?.model ?? defaultModelFor(initialProtocol), onInput: markDirty });
      const keyIn = ui.input({
        type: 'password',
        value: '',
        placeholder: existing?.hasApiKey && !existing.reusePrimaryGeminiKey ? t.keySavedPh : t.keyPh,
        onInput: markDirty,
      });
      const keyRow = row(t.keyLabel, keyIn, undefined, t.tips?.key);
      const clearKeySw = ui.checkbox(t.clearKeyCheck, {
        checked: false,
        onChange: (on) => {
          markDirty();
          keyIn.disabled = on;
          if (on) keyIn.value = '';
        },
      });
      const clearKeyRow = row(t.clearKeyLabel, clearKeySw.el, undefined, t.tips?.clearKey);
      const showClearKey = Boolean(existing?.hasApiKey && !existing.reusePrimaryGeminiKey);
      clearKeyRow.hidden = !showClearKey;
      const resSel = ui.select({
        value: existing?.imageResolution ?? 'medium',
        options: [
          { value: 'low', label: t.resLow },
          { value: 'medium', label: t.resMedium },
        ],
        onChange: markDirty,
      });
      const resRow = row(t.resLabel, resSel, undefined, t.tips?.res);
      const canShowReuse = Boolean(latestView?.primary.hasGeminiKey || existing?.reusePrimaryGeminiKey);
      const reuseSw = ui.checkbox(t.reuseKeyCheck, {
        checked: initialProtocol === 'gemini' && Boolean(existing?.reusePrimaryGeminiKey),
        onChange: (on) => {
          markDirty();
          keyRow.hidden = on;
          if (on) {
            clearKeySw.setChecked(false);
            keyIn.disabled = false;
          }
          clearKeyRow.hidden = on || !existing?.hasApiKey || Boolean(existing.reusePrimaryGeminiKey);
        },
      });
      const reuseRow = row(t.reuseKeyLabel, reuseSw.el, undefined, t.tips?.reuseKey);
      const applyProtocolVisibility = (proto: DecisionProtocol) => {
        const isGemini = proto === 'gemini';
        resRow.hidden = !isGemini;
        reuseRow.hidden = !isGemini || !canShowReuse;
        if (!isGemini) {
          reuseSw.setChecked(false);
          keyRow.hidden = false;
          clearKeyRow.hidden = !showClearKey;
        } else {
          keyRow.hidden = reuseSw.checked;
          clearKeyRow.hidden = reuseSw.checked || !showClearKey;
        }
      };
      const protocolSel = ui.select({
        value: initialProtocol,
        options: [
          { value: 'gemini', label: t.protocolGemini },
          { value: 'perplexity', label: t.protocolPerplexity },
        ],
        onChange: () => {
          markDirty();
          const nextProto: DecisionProtocol = protocolSel.value === 'perplexity' ? 'perplexity' : 'gemini';
          const otherProto: DecisionProtocol = nextProto === 'perplexity' ? 'gemini' : 'perplexity';
          const curUrl = urlIn.value.trim();
          if (!curUrl || curUrl === defaultUrlFor(otherProto)) {
            urlIn.value = defaultUrlFor(nextProto);
          }
          const curModel = modelIn.value.trim();
          if (!curModel || curModel === defaultModelFor(otherProto)) {
            modelIn.value = defaultModelFor(nextProto);
          }
          applyProtocolVisibility(nextProto);
        },
      });
      applyProtocolVisibility(initialProtocol);

      const msgEl = ui.msgline('');
      const validate = () => {
        const uErr = validateUrl(urlIn.value, t);
        if (uErr) return uErr;
        if (!modelIn.value.trim()) return t.modelRequired;
        return null;
      };
      const buildDraft = (activate?: boolean): ModelProfileUpsertInput => {
        const proto: DecisionProtocol = protocolSel.value === 'perplexity' ? 'perplexity' : 'gemini';
        return {
          ...(existing ? { id: existing.id } : {}),
          name: nameIn.value.trim() || modelIn.value.trim(),
          capability: 'decision',
          protocol: proto,
          enabled: true,
          baseUrl: urlIn.value.trim(),
          model: modelIn.value.trim(),
          imageResolution: (resSel.value === 'medium' ? 'medium' : 'low') as DecisionImageResolution,
          reusePrimaryGeminiKey: proto === 'gemini' ? reuseSw.checked : false,
          ...(clearKeySw.checked ? { clearApiKey: true } : keyIn.value.trim() ? { apiKey: keyIn.value.trim() } : {}),
          ...(activate !== undefined ? { activate } : {}),
        };
      };

      const submit = async (activate: boolean) => {
        const err = validate();
        if (err) { msgEl.classList.add('bad'); msgEl.textContent = err; return; }
        poolInFlight += 1;
        poolSyncSeq += 1;
        const myMut = ++poolMutSeq;
        const startRev = formEditRev;
        msgEl.classList.remove('bad');
        msgEl.textContent = t.saving;
        try {
          const res = await runLocked(ui, [saveActBtn, saveBtn, testBtn], () =>
            ctx.invoke<{ view: BrainPoolView }>('upsertProfile', [buildDraft(activate)]),
          );
          if (signal.aborted) return;
          poolSyncSeq += 1;
          if (formEditRev === startRev) {
            closeForm();
          } else {
            msgEl.classList.remove('bad');
            msgEl.textContent = t.saved;
          }
          if (myMut === poolMutSeq) applyPool(res.view);
        } catch (e) {
          if (!signal.aborted && myMut === poolMutSeq) { msgEl.classList.add('bad'); msgEl.textContent = t.saveFail(errText(e)); }
        } finally {
          poolInFlight = Math.max(0, poolInFlight - 1);
        }
      };

      const saveActBtn = ui.button(t.saveActivateBtn, { size: 'sm', variant: 'primary', onClick: () => void submit(true) });
      const saveBtn = outlineButton(ui, t.saveBtn, () => void submit(false));
      const testBtn = outlineButton(ui, t.testBtn, () => {
        const err = validate();
        if (err) { msgEl.classList.add('bad'); msgEl.textContent = err; return; }
        void runProbe(buildDraft(), msgEl, [saveActBtn, saveBtn, testBtn]);
      });
      const cancelBtn = outlineButton(ui, t.cancelBtn, closeForm);
      const actBar = ui.rowbar();
      actBar.style.marginBottom = '0';
      actBar.append(saveActBtn, saveBtn, testBtn, cancelBtn, msgEl);

      const box = ui.h('div', 'companion-item-card');
      box.append(
        row(t.nameLabel, nameIn, undefined, t.tips?.name),
        row(t.protocolLabel, protocolSel, undefined, t.tips?.protocol),
        row(t.urlLabel, urlIn, undefined, t.tips?.url),
        row(t.modelLabel, modelIn, undefined, t.tips?.model),
        reuseRow,
        keyRow,
        clearKeyRow,
        resRow,
        actBar,
      );
      formHost.replaceChildren(box);
    };

    const applyPool = (view: BrainPoolView) => {
      latestView = view;
      addBtn.disabled = view.loadBlocked;
      blockedBanner.hidden = !view.loadBlocked;

      const activeProfile = view.profiles.find((p) => p.active);
      statusBanner.textContent = activeProfile
        ? `${t.activeBadge}: ${activeProfile.name} (${activeProfile.model})`
        : t.activeMissing;
      statusBanner.classList.toggle('bad', !activeProfile);

      const br = view.breaker;
      breakerBanner.hidden = !br?.open;
      if (br?.open) {
        const sec = Math.max(1, Math.ceil(br.remainingMs / 1000));
        breakerText.textContent = `${t.breakerOpenBanner(sec)} `;
      }

      listEl.replaceChildren();
      if (view.profiles.length === 0) {
        listEl.append(emptyInline(ui, t.emptyList));
        return;
      }
      for (const p of view.profiles) {
        const card = ui.h('div', `companion-item-card${p.active ? ' is-active' : ''}`);
        const head = ui.rowbar();
        head.style.marginBottom = '2px';
        head.append(ui.h('strong', null, p.name));
        if (p.active) head.append(ui.pill(t.activeBadge, 'on'));
        const protoLabel = p.protocol === 'perplexity' ? t.protocolPerplexity : t.protocolGemini;
        const meta = ui.h('p', 'home-note', `${protoLabel} · ${p.model} · ${p.baseUrl}`);
        const msgEl = ui.msgline('');
        const cached = probeResults.get(p.id);
        if (cached) {
          msgEl.classList.toggle('bad', !cached.ok);
          msgEl.textContent = cached.text;
        }
        const actBar = ui.rowbar();
        actBar.style.marginBottom = '0';

        if (confirmDeleteId === p.id) {
          const yesBtn = ui.button(t.confirmYes, {
            size: 'sm',
            variant: 'danger',
            onClick: () => {
              poolInFlight += 1;
              poolSyncSeq += 1;
              const myMut = ++poolMutSeq;
              void runLocked(ui, [yesBtn, noBtn], () => ctx.invoke<BrainPoolView>('deleteProfile', [p.id]))
                .then((next) => {
                  if (signal.aborted) return;
                  poolSyncSeq += 1;
                  probeResults.delete(p.id);
                  if (confirmDeleteId === p.id) confirmDeleteId = null;
                  if (myMut === poolMutSeq) applyPool(next);
                })
                .catch((e) => { if (!signal.aborted && myMut === poolMutSeq) { msgEl.classList.add('bad'); msgEl.textContent = errText(e); } })
                .finally(() => { poolInFlight = Math.max(0, poolInFlight - 1); });
            },
          });
          yesBtn.disabled = view.loadBlocked;
          const noBtn = outlineButton(ui, t.cancelBtn, () => { confirmDeleteId = null; if (latestView) applyPool(latestView); });
          actBar.append(ui.h('span', 'home-note', t.deleteConfirm(p.name)), yesBtn, noBtn);
        } else {
          const activeBtn = outlineButton(ui, p.active ? t.deactivateBtn : t.setActiveBtn, () => {
            poolInFlight += 1;
            poolSyncSeq += 1;
            const myMut = ++poolMutSeq;
            void runLocked(ui, [activeBtn, delBtn], () => ctx.invoke<BrainPoolView>('setActiveProfile', [p.active ? null : p.id]))
              .then((next) => {
                if (signal.aborted) return;
                poolSyncSeq += 1;
                if (myMut === poolMutSeq) applyPool(next);
              })
              .catch((e) => { if (!signal.aborted && myMut === poolMutSeq) { msgEl.classList.add('bad'); msgEl.textContent = errText(e); } })
              .finally(() => { poolInFlight = Math.max(0, poolInFlight - 1); });
          });
          activeBtn.disabled = view.loadBlocked;
          const testBtn = outlineButton(ui, t.testBtn, () => void runProbe(p.id, msgEl, [testBtn], p.id));
          const editBtn = outlineButton(ui, t.editBtn, () => openForm(p));
          editBtn.disabled = view.loadBlocked;
          const delBtn = ui.button(t.deleteBtn, {
            size: 'sm',
            variant: 'danger',
            onClick: () => { confirmDeleteId = p.id; if (latestView) applyPool(latestView); },
          });
          delBtn.disabled = view.loadBlocked;
          actBar.append(activeBtn, testBtn, editBtn, delBtn, msgEl);
        }
        card.append(head, meta, actBar);
        listEl.append(card);
      }
    };

    const syncPool = () => {
      if (poolInFlight > 0) return;
      const mySeq = ++poolSyncSeq;
      void ctx.invoke<BrainPoolView>('get', [])
        .then((v) => { if (!signal.aborted && mySeq === poolSyncSeq) applyPool(v); })
        .catch((e) => {
          if (!signal.aborted && mySeq === poolSyncSeq) {
            statusBanner.classList.add('bad');
            statusBanner.textContent = errText(e);
          }
        });
    };

    wrap.append(decisionSheet.el);
    ctx.root.append(wrap);
    ctx.guardLeave(() => (formDirty ? t.unsavedLeave : null));

    syncPool();
  },
};
