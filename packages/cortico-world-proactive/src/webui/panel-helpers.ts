/**
 * Shared browser-safe helpers for `core/webui/*-client.ts` panel bundles.
 * Imports types only outside `core/webui/` so esbuild bundles cleanly for the browser.
 */
import type { Language } from 'cortico/core/language.ts';
import type { WebUi } from 'cortico/web/shared/client-panel.ts';

export type FullLanguageTable<T> = Readonly<Record<Language, T>>;

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function pickText<T>(language: Language | undefined, table: FullLanguageTable<T>): T {
  if (language && Object.prototype.hasOwnProperty.call(table, language)) {
    return table[language];
  }
  return table.zh;
}

export function makeRow(ui: WebUi) {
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
