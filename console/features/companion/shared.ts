/** Shared native UI helpers for 「情感与记忆」 (`#/companion`) and 「辅助模型」 (`#/models`). */
import type { WebUi } from 'cortico/web/shared/client-panel.ts';

export const BRAIN_PAGE = 'world:companion-brain';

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

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '尚未运行';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', {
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

/** Runs an async action while locking the triggering button(s) against double-click. */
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
