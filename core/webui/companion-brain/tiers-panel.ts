/**
 * `tiers` panel of `world:aux-models`: Decision Model Pool.
 *
 * Manages named Gemini Decisions API connection profiles, shows live reverse
 * references (`usedBy`) per profile, and tests connectivity for primary or
 * saved/draft decision profiles.
 */
import type {
  ConnectivityResult,
  DecisionImageResolution,
  ModelPoolPublicView,
  ModelProfilePublicView,
  ModelProfileUpsertInput,
} from 'companion-runtime';
import type { WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import { errText, makeRowBuilder, outlineButton, runLocked } from './shared.ts';
import { tiersText, type TiersStrings } from './tiers-strings.ts';

const PRIMARY_CHAT_PROFILE_ID = 'primary';
const DEFAULT_DECISION_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_DECISION_MODEL = 'gemini-decision-2';

function validateUrl(raw: string, t: TiersStrings): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return t.urlEmpty;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return t.urlScheme;
    if (u.username || u.password) return t.urlCredentials;
    if (u.search || u.hash) return t.urlInvalid;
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

    let latestView: ModelPoolPublicView | null = null;
    let syncSeq = 0;
    let mutationSeq = 0;
    let inFlightOps = 0;
    let editingProfileId: string | null = null;
    let formDirty = false;
    let formGen = 0;
    let confirmDeleteId: string | null = null;
    const probeResults = new Map<string, { ok: boolean; text: string }>();

    /* ---------- 1. Primary Overview ---------- */
    const overviewSheet = ui.sheet({ title: t.title, desc: t.desc });
    const primaryPill = ui.pill(t.primaryLoading, 'off');
    overviewSheet.el.querySelector(':scope > h3')?.append(primaryPill);
    const primaryNote = ui.h('p', 'home-note');
    const primaryMsg = ui.msgline('');
    const primaryThinkingSw = ui.checkbox(t.primaryThinkingCheck, {
      onChange: (on) => void savePrimaryThinking(on),
    });
    const testPrimaryBtn = outlineButton(ui, t.primaryTestBtn, () => void testTarget(PRIMARY_CHAT_PROFILE_ID, primaryMsg, [testPrimaryBtn]));
    const primaryActBar = ui.rowbar();
    primaryActBar.style.marginBottom = '0';
    primaryActBar.append(testPrimaryBtn, primaryMsg);
    overviewSheet.body.append(
      primaryNote,
      row(t.primaryThinkingLabel, primaryThinkingSw.el),
      row(t.primaryBuiltIn, primaryActBar),
    );

    const savePrimaryThinking = async (on: boolean) => {
      primaryMsg.classList.remove('bad');
      primaryMsg.textContent = t.saving;
      inFlightOps += 1;
      syncSeq += 1;
      const myMutSeq = ++mutationSeq;
      try {
        const next = await runLocked(ui, [primaryThinkingSw.input], () =>
          ctx.invoke<ModelPoolPublicView>('savePrimaryThinking', [on]),
        );
        if (signal.aborted) return;
        syncSeq += 1;
        if (myMutSeq === mutationSeq) {
          primaryMsg.classList.remove('bad');
          primaryMsg.textContent = t.saved;
          applyView(next);
        }
      } catch (e) {
        if (!signal.aborted && myMutSeq === mutationSeq) {
          primaryMsg.classList.add('bad');
          primaryMsg.textContent = t.saveFailed(errText(e));
          if (latestView) primaryThinkingSw.setChecked(latestView.primaryThinking);
        }
      } finally {
        inFlightOps = Math.max(0, inFlightOps - 1);
      }
    };

    const formatProbe = (res: ConnectivityResult): { ok: boolean; text: string } => {
      if (!res.ok) return { ok: false, text: t.testFailed(res.error || t.unknownError) };
      return { ok: true, text: t.testOk(res.latencyMs, res.model) };
    };

    const testTarget = async (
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
        const formatted = formatProbe(res);
        if (cacheKey) probeResults.set(cacheKey, formatted);
        msgEl.classList.toggle('bad', !formatted.ok);
        msgEl.textContent = formatted.text;
      } catch (e) {
        if (signal.aborted) return;
        const text = t.testFailed(errText(e));
        if (cacheKey) probeResults.set(cacheKey, { ok: false, text });
        msgEl.classList.add('bad');
        msgEl.textContent = text;
      }
    };

    /* ---------- 2. Decision Profile Pool ---------- */
    const decisionSheet = ui.sheet({ title: t.capDecisionTitle, desc: t.capDecisionDesc });
    const listEl = ui.h('div', 'companion-card-list');
    const formHost = ui.h('div');
    const addBtn = outlineButton(ui, `+ ${t.addProfileBtn}`, () => openForm(null));
    const addBar = ui.rowbar();
    addBar.style.marginBottom = '0';
    addBar.append(addBtn);
    decisionSheet.body.append(listEl, formHost, addBar);

    const closeForm = () => {
      formGen += 1;
      editingProfileId = null;
      formDirty = false;
      formHost.replaceChildren();
    };

    const openForm = (existing: ModelProfilePublicView | null) => {
      if (formDirty && !doc.defaultView?.confirm(t.unsavedLeave)) return;
      closeForm();
      const myFormGen = formGen;
      editingProfileId = existing?.id ?? null;
      formDirty = false;

      let clearApiKey = false;
      const nameIn = ui.input({
        value: existing?.name ?? '',
        placeholder: t.namePlaceholder,
        onInput: () => { formDirty = true; },
      });
      const urlIn = ui.input({
        value: existing?.baseUrl ?? DEFAULT_DECISION_BASE_URL,
        placeholder: t.urlPlaceholderDecision,
        onInput: () => { formDirty = true; },
      });
      const modelIn = ui.input({
        value: existing?.model ?? DEFAULT_DECISION_MODEL,
        placeholder: t.modelPlaceholderDecision,
        onInput: () => { formDirty = true; },
      });
      const keyIn = ui.input({
        type: 'password',
        value: '',
        placeholder: existing?.hasApiKey && !existing.reusePrimaryGeminiKey ? t.apiKeySavedPlaceholder : t.apiKeyPlaceholder,
        onInput: () => {
          formDirty = true;
          clearApiKey = false;
        },
      });
      const keyBar = ui.rowbar();
      keyBar.style.marginBottom = '0';
      keyIn.style.flex = '1 1 200px';
      keyBar.append(keyIn);
      if (existing?.hasApiKey && !existing.reusePrimaryGeminiKey) {
        const clearBtn = outlineButton(ui, t.clearKeyBtn, () => {
          clearApiKey = true;
          formDirty = true;
          keyIn.value = '';
          keyIn.placeholder = t.apiKeyClearedPlaceholder;
        });
        keyBar.append(clearBtn);
      }
      const keyRow = row(t.apiKeyLabel, keyBar);

      const resSel = ui.select({
        value: existing?.imageResolution ?? 'low',
        options: [
          { value: 'low', label: t.resLow },
          { value: 'medium', label: t.resMedium },
        ],
        onChange: () => { formDirty = true; },
      });
      const canReuseGemini = Boolean(latestView?.primary.hasGeminiKey);
      const reuseKeySw = ui.checkbox(t.reuseKeyCheck, {
        checked: Boolean(existing?.reusePrimaryGeminiKey),
        onChange: (on) => {
          formDirty = true;
          keyRow.hidden = on;
        },
      });
      if (reuseKeySw.checked) keyRow.hidden = true;

      const msgLine = ui.msgline('');
      const saveBtn = ui.button(t.saveBtn, {
        size: 'sm',
        variant: 'primary',
        onClick: () => void submit(),
      });
      const testBtn = outlineButton(ui, t.testBtn, () => {
        const err = validate();
        if (err) { msgLine.classList.add('bad'); msgLine.textContent = err; return; }
        void testTarget(buildDraft(), msgLine, [testBtn, saveBtn]);
      });
      const cancelBtn = outlineButton(ui, t.cancelBtn, () => closeForm());
      const actBar = ui.rowbar();
      actBar.style.marginBottom = '0';
      actBar.append(saveBtn, testBtn, cancelBtn, msgLine);

      const validate = (): string | null => {
        const urlErr = validateUrl(urlIn.value, t);
        if (urlErr) return urlErr;
        if (!modelIn.value.trim()) return t.modelRequired;
        return null;
      };

      const buildDraft = (): ModelProfileUpsertInput => {
        const liveExisting = existing ? latestView?.profiles.find((item) => item.id === existing.id) ?? existing : null;
        const draft: ModelProfileUpsertInput = {
          ...(existing ? { id: existing.id } : {}),
          name: nameIn.value.trim() || modelIn.value.trim(),
          capability: 'decision',
          enabled: liveExisting?.enabled ?? true,
          baseUrl: urlIn.value.trim(),
          model: modelIn.value.trim(),
          imageResolution: (resSel.value === 'medium' ? 'medium' : 'low') as DecisionImageResolution,
          reusePrimaryGeminiKey: reuseKeySw.checked,
        };
        if (clearApiKey) draft.clearApiKey = true;
        else if (keyIn.value.trim()) draft.apiKey = keyIn.value.trim();
        return draft;
      };

      const submit = async () => {
        const err = validate();
        if (err) { msgLine.classList.add('bad'); msgLine.textContent = err; return; }
        msgLine.classList.remove('bad');
        msgLine.textContent = t.saving;
        inFlightOps += 1;
        syncSeq += 1;
        const myMutSeq = ++mutationSeq;
        try {
          const res = await runLocked(ui, [saveBtn, testBtn, cancelBtn], () =>
            ctx.invoke<{ view: ModelPoolPublicView }>('upsertProfile', [buildDraft()]),
          );
          if (signal.aborted) return;
          syncSeq += 1;
          if (myFormGen === formGen) closeForm();
          if (myMutSeq === mutationSeq) applyView(res.view);
        } catch (e) {
          if (!signal.aborted) {
            msgLine.classList.add('bad');
            msgLine.textContent = t.saveFailed(errText(e));
          }
        } finally {
          inFlightOps = Math.max(0, inFlightOps - 1);
        }
      };

      const box = ui.h('div', 'companion-item-card');
      box.append(
        row(t.nameLabel, nameIn),
        row(t.urlLabel, urlIn),
        row(t.modelLabel, modelIn),
      );
      if (canReuseGemini || existing?.reusePrimaryGeminiKey) {
        box.append(row(t.reuseKeyLabel, reuseKeySw.el, !canReuseGemini ? t.reuseKeyMissingHint : undefined));
      }
      box.append(keyRow, row(t.resLabel, resSel), actBar);
      formHost.replaceChildren(box);
    };

    const renderProfileCard = (p: ModelProfilePublicView): HTMLElement => {
      const card = ui.h('div', 'companion-item-card');
      const head = ui.rowbar();
      head.style.marginBottom = '4px';
      const titleEl = ui.h('strong', null, p.name);
      const pill = !p.enabled
        ? ui.pill(t.statusDisabled, 'off')
        : p.reusePrimaryGeminiKey
          ? ui.pill(p.hasApiKey ? t.statusReuseGemini : t.statusNoKey, p.hasApiKey ? 'on' : 'off')
          : ui.pill(t.statusEnabled, 'on');
      head.append(titleEl, pill);

      const meta = ui.h('p', 'home-note', `${p.model} · ${p.baseUrl}`);
      const usedText = p.usedBy.length > 0
        ? t.usedByLabel(p.usedBy.map((s) => t.slotNames[s] ?? s).join('、'))
        : t.usedByNone;
      const usedEl = ui.h('p', 'home-note', usedText);

      const msgLine = ui.msgline('');
      const cached = probeResults.get(p.id);
      if (cached) {
        msgLine.classList.toggle('bad', !cached.ok);
        msgLine.textContent = cached.text;
      }

      const testBtn = outlineButton(ui, t.testBtn, () => void testTarget(p.id, msgLine, [testBtn], p.id));
      const editBtn = outlineButton(ui, t.editBtn, () => openForm(p));
      const toggleBtn = outlineButton(ui, p.enabled ? t.disableBtn : t.enableBtn, () => {
        inFlightOps += 1;
        syncSeq += 1;
        const myMutSeq = ++mutationSeq;
        void runLocked(ui, [toggleBtn], () =>
          ctx.invoke<{ view: ModelPoolPublicView }>('upsertProfile', [{ id: p.id, capability: 'decision', enabled: !p.enabled }]),
        ).then((res) => {
          if (signal.aborted) return;
          syncSeq += 1;
          if (myMutSeq === mutationSeq) applyView(res.view);
        }).catch((e) => {
          if (!signal.aborted) { msgLine.classList.add('bad'); msgLine.textContent = t.saveFailed(errText(e)); }
        }).finally(() => { inFlightOps = Math.max(0, inFlightOps - 1); });
      });

      const actBar = ui.rowbar();
      actBar.style.marginBottom = '0';
      if (confirmDeleteId === p.id) {
        const warnText = ui.h('span', 'home-note', t.deleteConfirm(p.name, p.usedBy.length));
        const yesBtn = ui.button(t.confirmYes, {
          size: 'sm',
          variant: 'danger',
          onClick: () => {
            inFlightOps += 1;
            syncSeq += 1;
            const myMutSeq = ++mutationSeq;
            void runLocked(ui, [yesBtn], () =>
              ctx.invoke<ModelPoolPublicView>('deleteProfile', [p.id]),
            ).then((view) => {
              if (signal.aborted) return;
              syncSeq += 1;
              if (confirmDeleteId === p.id) confirmDeleteId = null;
              probeResults.delete(p.id);
              if (editingProfileId === p.id) closeForm();
              if (myMutSeq === mutationSeq) applyView(view);
            }).catch((e) => {
              if (!signal.aborted) { msgLine.classList.add('bad'); msgLine.textContent = t.saveFailed(errText(e)); }
            }).finally(() => { inFlightOps = Math.max(0, inFlightOps - 1); });
          },
        });
        const noBtn = outlineButton(ui, t.cancelBtn, () => {
          confirmDeleteId = null;
          if (latestView) applyView(latestView);
        });
        actBar.append(warnText, yesBtn, noBtn);
      } else {
        const delBtn = ui.button(t.deleteBtn, {
          size: 'sm',
          variant: 'danger',
          onClick: () => {
            confirmDeleteId = p.id;
            if (latestView) applyView(latestView);
          },
        });
        actBar.append(testBtn, editBtn, toggleBtn, delBtn, msgLine);
      }

      card.append(head, meta, usedEl, actBar);
      return card;
    };

    const applyView = (view: ModelPoolPublicView) => {
      latestView = view;
      primaryPill.className = `pill ${view.primary.available ? 'on' : 'off'}`;
      primaryPill.textContent = view.primary.available ? t.primaryReady : t.primaryMissing;
      primaryNote.textContent = view.primary.available
        ? t.primaryReadyNote(view.primary.providerName, view.primary.model)
        : t.primaryMissingNote;
      primaryThinkingSw.setChecked(view.primaryThinking);

      listEl.replaceChildren();
      if (view.profiles.length === 0) {
        listEl.append(ui.h('div', 'companion-empty-inline', t.emptyList));
      } else {
        for (const p of view.profiles) listEl.append(renderProfileCard(p));
      }
    };

    wrap.append(overviewSheet.el, decisionSheet.el);
    ctx.root.append(wrap);

    ctx.guardLeave(() => (formDirty ? t.unsavedLeave : null));

    const sync = () => {
      if (inFlightOps > 0) return;
      const mySeq = ++syncSeq;
      void ctx.invoke<ModelPoolPublicView>('get', []).then((view) => {
        if (signal.aborted || mySeq !== syncSeq) return;
        applyView(view);
      }).catch((e) => {
        if (signal.aborted || mySeq !== syncSeq) return;
        primaryPill.className = 'pill bad';
        primaryPill.textContent = t.loadFailed;
        primaryNote.textContent = t.loadFailedNote(errText(e));
      });
    };

    sync();
    ctx.interval(() => { if (!doc.hidden) sync(); }, 15_000);
  },
};
