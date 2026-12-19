/** Shared browser-safe UI helpers for `world:companion-brain` panels. */
import type { Language } from 'cortico/core/language.ts';
import type { WebUi } from 'cortico/web/shared/client-panel.ts';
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
