/** Shared browser-safe UI helpers for companion World panels. */
import type { ModelCapability, ModelSlotId, PluginModelSlotsView } from 'companion-runtime';
import type { Language } from 'cortico/core/language.ts';
import type { WebUi, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import { errText } from '../panel-helpers.ts';
import type { CompanionStrings } from './strings.ts';

export { errText };

export interface GitSnapshotHistoryView {
  available: boolean;
  commits: Array<{ hash: string; fullHash: string; author: string; date: string; message: string }>;
  tags: Array<{ name: string; hash: string; date: string; message: string }>;
}

export type RowBuilder = (
  label: string,
  control: HTMLElement,
  hint?: string | HTMLElement | readonly string[],
) => HTMLElement;

export function makeRowBuilder(ui: WebUi): RowBuilder {
  return (label, control, hint) => {
    const r = ui.h('div', 'companion-row');
    r.append(ui.h('div', 'companion-label', label));
    const ctrl = ui.h('div', 'companion-control');
    ctrl.append(control);
    if (hint) {
      if (typeof hint === 'string') {
        ctrl.append(ui.h('p', 'home-note', hint));
      } else if (Array.isArray(hint)) {
        for (const h of hint) if (h) ctrl.append(ui.h('p', 'home-note', h));
      } else {
        ctrl.append(hint as HTMLElement);
      }
    }
    r.append(ctrl);
    return r;
  };
}

export function fmtTime(iso: string | null | undefined, language: Language, neverRun: string): string {
  if (!iso) return neverRun;
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  const locale = language === 'zh' ? 'zh-CN' : language;
  return d.toLocaleString(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/** Compact left-aligned empty state for form rows (avoids centered 30px `.placeholder` voids). */
export function emptyInline(ui: WebUi, text: string): HTMLElement {
  return ui.h('div', 'companion-empty-inline', text);
}

/** Outlined secondary button for standalone actions inside rowbars. */
export function outlineButton(
  ui: WebUi,
  label: string,
  onClick: () => void,
): HTMLButtonElement {
  const btn = ui.button(label, { size: 'sm', onClick });
  btn.classList.add('companion-btn-outline');
  return btn;
}

/** Navigates the settings window to `#/world` using the panel's own document window. */
export function openWorldsPage(doc: Document): void {
  const win = doc.defaultView;
  if (win) win.location.hash = '#/world';
}

/** Notice shown when the owning World extension is deactivated, with a button to open `#/world`. */
export function createDeactivatedNotice(
  ui: WebUi,
  t: CompanionStrings,
  onOpenWorlds: () => void,
  desc: string = t.worldDeactivatedDesc,
): HTMLElement {
  const card = ui.sheet({
    title: t.worldDeactivated,
    desc,
  });
  card.el.dataset.companionDeactivated = 'true';
  const bar = ui.rowbar();
  bar.style.marginBottom = '0';
  bar.append(ui.button(t.goToWorlds, {
    size: 'sm',
    variant: 'primary',
    onClick: onOpenWorlds,
  }));
  card.body.append(bar);
  card.el.hidden = true;
  return card.el;
}

/** Runs an async action while locking the triggering control(s) against double-click. */
export async function runLocked<T>(
  ui: WebUi,
  els: Array<{ disabled: boolean }>,
  fn: () => Promise<T>,
): Promise<T> {
  const lock = ui.disable(...els);
  try {
    return await fn();
  } finally {
    lock.dispose();
  }
}

export interface ModelSlotRowHandle {
  el: HTMLElement;
  refresh(view: PluginModelSlotsView | null): void;
}

/** Navigates the settings window to the Auxiliary Models pool page. */
export function openAuxModelsPage(doc: Document): void {
  const win = doc.defaultView;
  if (win) win.location.hash = '#/provider/world%3Aaux-models';
}

/**
 * In-place capability-filtered model binding row shared by all companion panels.
 * Automatically stays hidden if the host does not provide `modelSlots` RPC.
 */
export function createModelSlotRow(
  ctx: WebUiPanelContext,
  opts: {
    slot: ModelSlotId;
    capability: ModelCapability;
    label: string;
    primaryOptionLabel?: string;
    noneOptionLabel?: string;
    manageLabel?: string;
    hint?: string;
    onBound?: (view: PluginModelSlotsView) => void;
  },
): ModelSlotRowHandle {
  const { ui, signal, language } = ctx;
  const doc = ctx.root.ownerDocument;
  const isZh = language === 'zh' || language === 'zh-Hant';
  const row = makeRowBuilder(ui);
  let hydrating = false;
  let lastView: PluginModelSlotsView | null = null;
  let inFlightBinds = 0;
  let bindSeq = 0;
  let lastCompletedBindAt = 0;
  let refreshSeq = 0;

  const select = ui.select({
    value: '',
    options: [],
    onChange: (val) => {
      if (hydrating) return;
      const profileId = val === '__none__' ? null : val;
      msg.classList.remove('bad');
      msg.textContent = '';
      inFlightBinds += 1;
      const mySeq = ++bindSeq;
      void runLocked(ui, [select], () =>
        ctx.invoke<PluginModelSlotsView>('bindModelSlot', [{ slot: opts.slot, profileId }]),
      ).then((next) => {
        if (signal.aborted || mySeq !== bindSeq) return;
        lastCompletedBindAt = Date.now();
        applyOptions(next);
        opts.onBound?.(next);
      }).catch((e) => {
        if (signal.aborted || mySeq !== bindSeq) return;
        msg.classList.add('bad');
        msg.textContent = errText(e);
        if (lastView) applyOptions(lastView);
      }).finally(() => {
        inFlightBinds = Math.max(0, inFlightBinds - 1);
      });
    },
  });
  const manageBtn = outlineButton(ui, opts.manageLabel ?? (isZh ? '管理模型' : 'Manage models'), () => openAuxModelsPage(doc));
  const msg = ui.msgline('');
  const bar = ui.rowbar();
  bar.style.marginBottom = '0';
  bar.append(select, manageBtn, msg);
  const el = row(opts.label, bar, opts.hint);
  el.hidden = true;

  const applyOptions = (view: PluginModelSlotsView | null) => {
    lastView = view;
    if (!view) { el.hidden = true; return; }
    el.hidden = false;
    hydrating = true;
    try {
      const options: Array<{ value: string; label: string }> = [];
      if (opts.capability === 'chat') {
        const pLabel = opts.primaryOptionLabel
          ?? (isZh
            ? `跟随主模型${view.primary.model ? `（${view.primary.model}）` : ''}`
            : `Follow primary${view.primary.model ? ` (${view.primary.model})` : ''}`);
        options.push({ value: 'primary', label: pLabel });
      } else {
        options.push({ value: '__none__', label: opts.noneOptionLabel ?? (isZh ? '不使用（关闭）' : 'None (off)') });
      }
      for (const p of view.profiles) {
        if (p.capability !== opts.capability || !p.enabled) continue;
        options.push({ value: p.id, label: p.name === p.model ? p.model : `${p.name}（${p.model}）` });
      }
      select.replaceChildren();
      for (const opt of options) {
        const o = doc.createElement('option');
        o.value = opt.value;
        o.textContent = opt.label;
        select.append(o);
      }
      const bound = view.bindings[opts.slot];
      const targetVal = opts.capability === 'chat' ? (bound || 'primary') : (bound || '__none__');
      select.value = options.some((o) => o.value === targetVal)
        ? targetVal
        : (opts.capability === 'chat' ? 'primary' : '__none__');
    } finally {
      hydrating = false;
    }
  };

  const refresh = (view: PluginModelSlotsView | null) => {
    // Ignore background poll refreshes while a bind is in flight or immediately after one completed
    if (inFlightBinds > 0) return;
    if (lastCompletedBindAt > 0 && Date.now() - lastCompletedBindAt < 1_500 && refreshSeq > 0) return;
    refreshSeq += 1;
    applyOptions(view);
  };

  return { el, refresh };
}
