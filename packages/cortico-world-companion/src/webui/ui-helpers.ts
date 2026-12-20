/**
 * Shared browser-safe UI primitives for `cortico-world-companion` panels.
 * Mirrors Coopanion's native Habits page conventions (`console/features/pet/index.ts`).
 */
import type { WebUi } from 'cortico/web/shared/client-panel.ts';

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Formats an ISO timestamp into local `HH:MM:SS`, falling back to raw slicing if unparseable. */
export function formatLocalTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(11, 19);
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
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

/** Compact left-aligned empty state for list rows. */
export function emptyInline(ui: WebUi, text: string): HTMLElement {
  return ui.h('div', 'companion-empty-inline', text);
}

/** Outlined secondary button for actions inside rowbars and card footers. */
export function outlineButton(
  ui: WebUi,
  label: string,
  onClick: () => void,
): HTMLButtonElement {
  const btn = ui.button(label, { size: 'sm', onClick });
  btn.classList.add('companion-btn-outline');
  return btn;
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

/** Builds a numeric input paired with a trailing unit label (`.companion-rangebox`). */
export function makeNumberUnit(
  ui: WebUi,
  signal: AbortSignal,
  opts: {
    min?: number;
    max?: number;
    step?: string;
    unit?: string;
    ariaLabel?: string;
    onCommit: (value: number) => void;
    onInvalid?: (message: string) => void;
  },
): { box: HTMLElement; input: HTMLInputElement; setValue: (v: number) => void } {
  const input = ui.input({ type: 'number', value: '' });
  if (opts.min !== undefined) input.min = String(opts.min);
  if (opts.max !== undefined) input.max = String(opts.max);
  if (opts.step !== undefined) input.step = opts.step;
  if (opts.ariaLabel) input.setAttribute('aria-label', opts.ariaLabel);
  input.addEventListener('change', () => {
    const raw = input.value.trim();
    const n = Number(raw);
    const outOfRange = !raw
      || !Number.isFinite(n)
      || (opts.min !== undefined && n < opts.min)
      || (opts.max !== undefined && n > opts.max);
    if (outOfRange) {
      input.value = input.dataset.saved ?? '';
      if (opts.onInvalid && opts.min !== undefined && opts.max !== undefined) {
        opts.onInvalid(`${opts.ariaLabel ?? ''} ${opts.min}–${opts.max}`.trim());
      }
      return;
    }
    const rounded = opts.step === '1' ? Math.round(n) : n;
    input.value = String(rounded);
    if (input.value === input.dataset.saved) return;
    opts.onCommit(rounded);
  }, { signal });
  input.addEventListener('blur', () => {
    if (!input.disabled && input.dataset.saved !== undefined && input.value !== input.dataset.saved) {
      input.value = input.dataset.saved;
    }
  }, { signal });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur();
  }, { signal });
  const box = ui.h('div', 'companion-rangebox');
  box.append(input);
  if (opts.unit) box.append(ui.h('span', 'companion-rangeval', opts.unit));
  const setValue = (v: number) => {
    input.dataset.saved = String(v);
    if (input.ownerDocument.activeElement !== input) input.value = String(v);
  };
  return { box, input, setValue };
}
