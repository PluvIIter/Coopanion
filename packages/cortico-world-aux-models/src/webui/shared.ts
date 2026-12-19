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
      if (typeof hint === 'string') ctrl.append(ui.h('p', 'home-note', hint));
      else if (Array.isArray(hint)) {
        for (const h of hint) if (h) ctrl.append(ui.h('p', 'home-note', h));
      } else {
        ctrl.append(hint as HTMLElement);
      }
    }
    r.append(ctrl);
    return r;
  };
}

export function outlineButton(ui: WebUi, label: string, onClick: () => void): HTMLButtonElement {
  const btn = ui.button(label, { size: 'sm', onClick });
  btn.classList.add('companion-btn-outline');
  return btn;
}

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
