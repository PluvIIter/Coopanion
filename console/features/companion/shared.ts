/** Shared UI helpers for the dedicated 「情感与记忆」 page. */
import type { WebUi } from 'cortico/web/shared/client-panel.ts';

export const BRAIN_PAGE = 'world:companion-brain';

export type RowBuilder = (label: string, control: HTMLElement, hint?: string | string[]) => HTMLElement;

export function makeRowBuilder(ui: WebUi): RowBuilder {
  return (label, control, hint) => {
    const r = ui.h('div', 'companion-row');
    r.append(ui.h('div', 'companion-label', label));
    const ctrl = ui.h('div', 'companion-control');
    ctrl.append(control);
    const hints = Array.isArray(hint) ? hint : hint ? [hint] : [];
    for (const h of hints) {
      if (h) ctrl.append(ui.h('div', 'companion-hint-line', h));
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

export function badge(ui: WebUi, text: string, tone: 'default' | 'accent' | 'warn' | 'danger' = 'default'): HTMLElement {
  const cls = tone === 'default' ? 'companion-badge' : `companion-badge is-${tone}`;
  return ui.h('span', cls, text);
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
