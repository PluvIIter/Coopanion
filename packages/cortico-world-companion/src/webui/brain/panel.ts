/**
 * `brain` panel (决策大脑与日志):
 * - Single global active Decision Model profile management (no multi-slot binding indirection)
 * - Live white-box Decision Call Logs stream with filter, auto-refresh, clear, and expandable details
 */
import type {
  ConnectivityResult,
  DecisionBreakerStatus,
  DecisionCallSource,
  DecisionImageResolution,
  DecisionLogEntry,
  DecisionLogOutcome,
  ModelPoolPublicView,
  ModelProfilePublicView,
  ModelProfileUpsertInput,
} from 'companion-runtime';
import type { WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import { emptyInline, errText, formatLocalTime, makeRowBuilder, outlineButton, runLocked } from '../ui-helpers.ts';
import { brainText, type BrainStrings } from './strings.ts';

type BrainPoolView = ModelPoolPublicView & { breaker?: DecisionBreakerStatus };

const DEFAULT_DECISION_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_DECISION_MODEL = 'gemini-decision-2';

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

function outcomePillClass(outcome: DecisionLogOutcome): string {
  if (outcome === 'error') return 'pill companion-pill-bad';
  if (outcome === 'speak' || outcome === 'react_only' || outcome === 'routed') return 'pill on';
  return 'pill off';
}

function formatLogDetails(entry: DecisionLogEntry): string {
  const lines: string[] = [];
  if (entry.inputSummary) lines.push(`summary: ${entry.inputSummary}`);
  if (entry.model || entry.latencyMs !== undefined || entry.inputTokens !== undefined) {
    lines.push([
      entry.model ? `model=${entry.model}` : '',
      entry.latencyMs !== undefined ? `latency=${entry.latencyMs}ms` : '',
      entry.inputTokens !== undefined ? `input_tokens=${entry.inputTokens}` : '',
      entry.imageCount !== undefined ? `images=${entry.imageCount}` : '',
      entry.longFrameCount !== undefined || entry.shortFrameCount !== undefined
        ? `dual_frames(long=${entry.longFrameCount ?? 0}, short=${entry.shortFrameCount ?? 0})`
        : '',
    ].filter(Boolean).join(' · '));
  }
  if (entry.routeSelected) {
    const r = entry.routeSelected;
    lines.push(`route: ${JSON.stringify(r)}`);
  }
  if (entry.answers && Object.keys(entry.answers).length > 0) {
    const ansParts = Object.entries(entry.answers).map(([k, a]) => {
      if (a.type === 'noul') return `${k}=noul(${a.probability.toFixed(2)}, c=${a.confidence.toFixed(2)})`;
      if (a.type === 'score') return `${k}=score(${a.score.toFixed(2)}, c=${a.confidence.toFixed(2)})`;
      return `${k}=choice(${a.choice}, c=${a.confidence.toFixed(2)})`;
    });
    lines.push(`answers: ${ansParts.join(' | ')}`);
  }
  if (entry.error) lines.push(`error: ${entry.error}`);
  return lines.join('\n') || `${entry.stage} · ${entry.reason}`;
}

export const brainPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = brainText(language);
    const row = makeRowBuilder(ui);
    const wrap = ui.h('div', 'companion-section-group companion-suite-scope companion-wide-inputs');

    let latestView: BrainPoolView | null = null;
    let formDirty = false;
    let formEditRev = 0;
    let confirmDeleteId: string | null = null;
    let logFilter: DecisionLogOutcome | 'all' = 'all';
    let sourceFilter: DecisionCallSource | 'all' = 'all';
    let lastLogsFingerprint = '';
    let autoRefresh = true;
    let poolSyncSeq = 0;
    let logSyncSeq = 0;
    let poolMutSeq = 0;
    let poolInFlight = 0;
    const expandedLogs = new Set<string>();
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
        syncLogs();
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
      const nameIn = ui.input({ value: existing?.name ?? '', placeholder: t.namePh, onInput: markDirty });
      const urlIn = ui.input({ value: existing?.baseUrl ?? DEFAULT_DECISION_BASE_URL, onInput: markDirty });
      const modelIn = ui.input({ value: existing?.model ?? DEFAULT_DECISION_MODEL, onInput: markDirty });
      const keyIn = ui.input({
        type: 'password',
        value: '',
        placeholder: existing?.hasApiKey && !existing.reusePrimaryGeminiKey ? t.keySavedPh : t.keyPh,
        onInput: markDirty,
      });
      const keyRow = row(t.keyLabel, keyIn);
      const clearKeySw = ui.checkbox(t.clearKeyCheck, {
        checked: false,
        onChange: (on) => {
          markDirty();
          keyIn.disabled = on;
          if (on) keyIn.value = '';
        },
      });
      const clearKeyRow = row(t.clearKeyLabel, clearKeySw.el);
      const showClearKey = Boolean(existing?.hasApiKey && !existing.reusePrimaryGeminiKey);
      clearKeyRow.hidden = !showClearKey;
      const resSel = ui.select({
        value: existing?.imageResolution ?? 'low',
        options: [
          { value: 'low', label: t.resLow },
          { value: 'medium', label: t.resMedium },
        ],
        onChange: markDirty,
      });
      const reuseSw = ui.checkbox(t.reuseKeyCheck, {
        checked: Boolean(existing?.reusePrimaryGeminiKey),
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
      if (reuseSw.checked) keyRow.hidden = true;

      const msgEl = ui.msgline('');
      const validate = () => {
        const uErr = validateUrl(urlIn.value, t);
        if (uErr) return uErr;
        if (!modelIn.value.trim()) return t.modelRequired;
        return null;
      };
      const buildDraft = (activate?: boolean): ModelProfileUpsertInput => ({
        ...(existing ? { id: existing.id } : {}),
        name: nameIn.value.trim() || modelIn.value.trim(),
        capability: 'decision',
        enabled: true,
        baseUrl: urlIn.value.trim(),
        model: modelIn.value.trim(),
        imageResolution: (resSel.value === 'medium' ? 'medium' : 'low') as DecisionImageResolution,
        reusePrimaryGeminiKey: reuseSw.checked,
        ...(clearKeySw.checked ? { clearApiKey: true } : keyIn.value.trim() ? { apiKey: keyIn.value.trim() } : {}),
        ...(activate !== undefined ? { activate } : {}),
      });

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
        row(t.nameLabel, nameIn),
        row(t.urlLabel, urlIn),
        row(t.modelLabel, modelIn),
      );
      if (latestView?.primary.hasGeminiKey || existing?.reusePrimaryGeminiKey) {
        box.append(row(t.reuseKeyLabel, reuseSw.el));
      }
      box.append(keyRow, clearKeyRow, row(t.resLabel, resSel), actBar);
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
        const meta = ui.h('p', 'home-note', `${p.model} · ${p.baseUrl}`);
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

    /* ---------- 3. Live Decision Call Logs ---------- */
    const logsSheet = ui.sheet({ title: t.logsTitle, desc: t.logsDesc });
    const sourceSel = ui.select({
      value: 'all',
      options: [
        { value: 'all', label: t.srcAll },
        { value: 'proactive', label: t.srcProactive },
        { value: 'context-router', label: t.srcRouter },
        { value: 'diagnostic', label: t.srcDiagnostic },
        { value: 'probe', label: t.srcProbe },
      ],
      onChange: (v) => {
        sourceFilter = v as DecisionCallSource | 'all';
        lastLogsFingerprint = '';
        syncLogs();
      },
    });
    const filterSel = ui.select({
      value: 'all',
      options: [
        { value: 'all', label: t.filterAll },
        { value: 'speak', label: t.filterSpeak },
        { value: 'react_only', label: t.filterReact },
        { value: 'routed', label: t.filterRouted },
        { value: 'silent', label: t.filterSilent },
        { value: 'blocked', label: t.filterBlocked },
        { value: 'error', label: t.filterError },
      ],
      onChange: (v) => {
        logFilter = v as DecisionLogOutcome | 'all';
        lastLogsFingerprint = '';
        syncLogs();
      },
    });
    const autoRefSw = ui.checkbox(t.autoRefreshCheck, {
      checked: true,
      onChange: (on) => { autoRefresh = on; },
    });
    const logMsg = ui.msgline('');
    const refreshBtn = outlineButton(ui, t.refreshBtn, () => { lastLogsFingerprint = ''; syncLogs(); });
    const clearBtn = outlineButton(ui, t.clearLogsBtn, () => {
      logSyncSeq += 1;
      void runLocked(ui, [clearBtn], () => ctx.invoke<DecisionLogEntry[]>('clearDecisionLogs', []))
        .then(() => {
          if (!signal.aborted) {
            logSyncSeq += 1;
            logMsg.classList.remove('bad');
            logMsg.textContent = '';
            expandedLogs.clear();
            lastLogsFingerprint = '';
            renderLogs([]);
          }
        })
        .catch((e) => {
          if (!signal.aborted) {
            logMsg.classList.add('bad');
            logMsg.textContent = t.logsClearFail(errText(e));
          }
        });
    });
    const logToolbar = ui.rowbar();
    logToolbar.append(sourceSel, filterSel, refreshBtn, clearBtn, autoRefSw.el, logMsg);
    const logsList = ui.h('div', 'companion-card-list');
    logsSheet.body.append(logToolbar, logsList);

    const renderLogs = (entries: DecisionLogEntry[]) => {
      const fp = entries.map((e) => `${e.id}:${e.outcome}:${e.reason}:${e.latencyMs ?? ''}`).join('|');
      if (fp === lastLogsFingerprint && logsList.childElementCount > 0) return;
      lastLogsFingerprint = fp;
      const activeIds = new Set(entries.map((e) => e.id));
      for (const id of expandedLogs) {
        if (!activeIds.has(id)) expandedLogs.delete(id);
      }
      logsList.replaceChildren();
      if (entries.length === 0) {
        logsList.append(emptyInline(ui, t.logsEmpty));
        return;
      }
      for (const e of entries) {
        const box = ui.h('div', 'companion-log-entry');
        const headBtn = doc.createElement('button');
        headBtn.type = 'button';
        headBtn.className = 'companion-log-summary';
        const timeEl = ui.h('span', 'companion-log-time', formatLocalTime(e.at));
        const srcPill = ui.pill(e.source, 'off');
        const outPill = ui.h('span', outcomePillClass(e.outcome), e.outcome);
        const mainText = ui.h('span', null, `${e.triggerReason} → ${e.reason}`);
        const meta = ui.h('span', 'companion-log-time', [
          e.latencyMs !== undefined ? `${e.latencyMs}ms` : '',
          e.imageCount !== undefined && e.imageCount > 0 ? `${e.imageCount}img` : '',
        ].filter(Boolean).join(' · '));
        headBtn.append(timeEl, srcPill, outPill, mainText, ui.h('span', 'grow'), meta);

        const detail = ui.h('div', 'companion-log-detail', formatLogDetails(e));
        detail.hidden = !expandedLogs.has(e.id);
        headBtn.addEventListener('click', () => {
          if (expandedLogs.has(e.id)) {
            expandedLogs.delete(e.id);
            detail.hidden = true;
          } else {
            expandedLogs.add(e.id);
            detail.hidden = false;
          }
        }, { signal });
        box.append(headBtn, detail);
        logsList.append(box);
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

    const syncLogs = () => {
      const mySeq = ++logSyncSeq;
      const filter: Record<string, unknown> = { limit: 100 };
      if (logFilter !== 'all') filter.outcome = logFilter;
      if (sourceFilter !== 'all') filter.source = sourceFilter;
      void ctx.invoke<DecisionLogEntry[]>('getDecisionLogs', [filter])
        .then((list) => {
          if (signal.aborted || mySeq !== logSyncSeq) return;
          logMsg.classList.remove('bad');
          logMsg.textContent = '';
          renderLogs(list);
        })
        .catch((e) => {
          if (signal.aborted || mySeq !== logSyncSeq) return;
          logMsg.classList.add('bad');
          logMsg.textContent = t.logsLoadFail(errText(e));
        });
    };

    wrap.append(decisionSheet.el, logsSheet.el);
    ctx.root.append(wrap);
    ctx.guardLeave(() => (formDirty ? t.unsavedLeave : null));

    syncPool();
    syncLogs();
    ctx.interval(() => {
      if (!doc.hidden && autoRefresh) syncLogs();
    }, 5_000);
  },
};
