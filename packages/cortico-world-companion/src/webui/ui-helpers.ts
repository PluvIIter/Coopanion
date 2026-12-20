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

export interface HelpTipController {
  attach: (tipText: string, labelForAria: string) => HTMLButtonElement;
}

/**
 * Shared floating tooltip controller scoped strictly inside `root` (never `document.body`).
 * Uses `position: fixed` with viewport edge flipping and never sets `title` / `data-tip`
 * so the host console's `hover-hint.ts` never spawns a duplicate tooltip.
 */
export function createHelpTipController(
  ui: WebUi,
  root: HTMLElement,
  signal: AbortSignal,
  formatAriaLabel?: (label: string) => string,
): HelpTipController {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const tipEl = ui.h('div', 'companion-help-tip');
  tipEl.setAttribute('role', 'tooltip');
  tipEl.hidden = true;
  const tipId = `companion-help-tip-${Math.random().toString(36).slice(2, 9)}`;
  tipEl.id = tipId;
  root.append(tipEl);

  let activeBtn: HTMLButtonElement | null = null;
  let pinned = false;
  let showTimer = 0;
  let hideTimer = 0;

  const clearTimers = () => {
    if (showTimer && win) { win.clearTimeout(showTimer); showTimer = 0; }
    if (hideTimer && win) { win.clearTimeout(hideTimer); hideTimer = 0; }
  };

  const hide = (force = false) => {
    if (pinned && !force) return;
    clearTimers();
    pinned = false;
    if (activeBtn) {
      activeBtn.removeAttribute('aria-describedby');
      activeBtn.setAttribute('aria-expanded', 'false');
      activeBtn = null;
    }
    tipEl.hidden = true;
  };

  const place = (btn: HTMLButtonElement) => {
    if (!win || !btn.isConnected) return;
    const rect = btn.getBoundingClientRect();
    const edge = 8;
    const gap = 6;
    tipEl.style.left = '0px';
    tipEl.style.top = '0px';
    tipEl.hidden = false;
    const tw = tipEl.offsetWidth;
    const th = tipEl.offsetHeight;
    const belowTop = rect.bottom + gap;
    const top = belowTop + th > win.innerHeight - edge
      ? Math.max(edge, rect.top - gap - th)
      : belowTop;
    const rawLeft = rect.left + rect.width / 2 - tw / 2;
    const left = Math.max(edge, Math.min(win.innerWidth - tw - edge, rawLeft));
    tipEl.style.top = `${Math.round(top)}px`;
    tipEl.style.left = `${Math.round(left)}px`;
  };

  const show = (btn: HTMLButtonElement, text: string, pin = false) => {
    clearTimers();
    if (activeBtn && activeBtn !== btn) {
      activeBtn.removeAttribute('aria-describedby');
      activeBtn.setAttribute('aria-expanded', 'false');
    }
    activeBtn = btn;
    pinned = pin;
    btn.setAttribute('aria-describedby', tipId);
    btn.setAttribute('aria-expanded', 'true');
    tipEl.textContent = text;
    place(btn);
  };

  doc.addEventListener('pointerdown', (ev) => {
    if (!pinned) return;
    const target = ev.target as Node | null;
    if (target && (tipEl.contains(target) || (activeBtn && activeBtn.contains(target)))) return;
    hide(true);
  }, { capture: true, signal });
  doc.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !tipEl.hidden) hide(true);
  }, { capture: true, signal });
  doc.addEventListener('scroll', () => {
    if (!tipEl.hidden) hide(true);
  }, { capture: true, passive: true, signal });
  win?.addEventListener('resize', () => {
    if (!tipEl.hidden) hide(true);
  }, { signal });
  signal.addEventListener('abort', () => {
    clearTimers();
    tipEl.remove();
  }, { once: true });

  return {
    attach(tipText, labelForAria) {
      const btn = ui.h('button', 'companion-help-btn', '?');
      btn.type = 'button';
      const aria = formatAriaLabel ? formatAriaLabel(labelForAria) : `查看「${labelForAria}」说明`;
      btn.setAttribute('aria-label', aria);
      btn.setAttribute('aria-expanded', 'false');
      btn.addEventListener('pointerenter', () => {
        if (pinned && activeBtn === btn) {
          clearTimers();
          return;
        }
        clearTimers();
        if (win) {
          showTimer = win.setTimeout(() => { show(btn, tipText, false); }, 120);
        } else {
          show(btn, tipText, false);
        }
      }, { signal });
      btn.addEventListener('pointerleave', () => {
        if (pinned) return;
        clearTimers();
        if (win) {
          hideTimer = win.setTimeout(() => hide(false), 80);
        } else {
          hide(false);
        }
      }, { signal });
      btn.addEventListener('focus', () => {
        if (!pinned) show(btn, tipText, false);
      }, { signal });
      btn.addEventListener('blur', () => {
        if (activeBtn === btn) hide(true);
      }, { signal });
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (pinned && activeBtn === btn) {
          hide(true);
        } else {
          show(btn, tipText, true);
        }
      }, { signal });
      return btn;
    },
  };
}

export type RowBuilder = (
  label: string,
  control: HTMLElement,
  hint?: string | HTMLElement | readonly string[],
  tip?: string,
) => HTMLElement;

export function makeRowBuilder(ui: WebUi, helpTip?: HelpTipController): RowBuilder {
  return (label, control, hint, tip) => {
    const r = ui.h('div', 'companion-row');
    if (tip && helpTip) {
      const labelEl = ui.h('div', 'companion-label companion-label-with-tip');
      labelEl.append(ui.h('span', null, label), helpTip.attach(tip, label));
      r.append(labelEl);
    } else {
      r.append(ui.h('div', 'companion-label', label));
    }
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
