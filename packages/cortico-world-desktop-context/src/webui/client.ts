/**
 * Browser-only panel bundle for `cortico-world-desktop-context`.
 */
import type { DesktopContextConfig, DesktopWatch } from 'companion-context';
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import { DESKTOP_CONTEXT_TEXT } from './strings.ts';

interface StatusView {
  worldRunning: boolean;
  privacyMode: boolean;
  policy: DesktopContextConfig;
  watches: DesktopWatch[];
  foreground: string | null;
}

export const desktopContextPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = DESKTOP_CONTEXT_TEXT[language ?? 'zh'] ?? DESKTOP_CONTEXT_TEXT.en;
    const wrap = ui.h('div', 'companion-section-group');
    let saving = 0;
    let seq = 0;

    const sheet = ui.sheet({ title: t.title, desc: t.desc });
    const privacyNote = ui.h('p', 'home-note', t.privacyNote);
    privacyNote.hidden = true;
    const fgNote = ui.h('p', 'home-note');
    const msg = ui.msgline('');

    const enSw = ui.checkbox(t.enabledCheck, { onChange: (on) => void save({ enabled: on }) });
    const trSw = ui.checkbox(t.trackWinCheck, { onChange: (on) => void save({ trackWindows: on }) });
    const brSw = ui.checkbox(t.browserTitleCheck, { onChange: (on) => void save({ trackBrowserTitles: on }) });
    const afkSw = ui.checkbox(t.afkCheck, { onChange: (on) => void save({ afkDeferEnabled: on }) });
    const afkMin = ui.input({ type: 'number', value: '' });
    afkMin.style.width = '100px';
    afkMin.addEventListener('change', () => {
      const n = Number(afkMin.value);
      if (Number.isFinite(n)) void save({ afkMinutes: n });
    }, { signal });

    const r1 = ui.h('div', 'field-row'); r1.append(ui.h('label', null, t.enabledLabel), enSw.el);
    const r2 = ui.h('div', 'field-row'); r2.append(ui.h('label', null, t.trackWinLabel), trSw.el);
    const r3 = ui.h('div', 'field-row'); r3.append(ui.h('label', null, t.browserTitleLabel), brSw.el);
    const r4 = ui.h('div', 'field-row'); r4.append(ui.h('label', null, t.afkLabel), afkSw.el);
    const r5 = ui.h('div', 'field-row'); r5.append(ui.h('label', null, t.afkMinLabel), afkMin);
    sheet.body.append(privacyNote, fgNote, r1, r2, r3, r4, r5, msg);

    const wSheet = ui.sheet({ title: t.watchesTitle });
    const wEn = ui.checkbox(t.watchesEnabledCheck, { onChange: (on) => void save({ watchesEnabled: on }) });
    const wSelf = ui.checkbox(t.selfWatchesCheck, { onChange: (on) => void save({ allowSelfInitiatedWatches: on }) });
    const wShot = ui.checkbox(t.watchShotCheck, { onChange: (on) => void save({ watchAttachScreenshot: on }) });
    const wClear = ui.button(t.clearWatchesBtn, {
      size: 'sm',
      variant: 'danger',
      onClick: () => {
        const mySeq = ++seq;
        void ctx.invoke<StatusView>('clearWatches', [])
          .then((st) => { if (!signal.aborted && mySeq === seq) apply(st); })
          .catch((e) => {
            if (!signal.aborted) { msg.classList.add('bad'); msg.textContent = e instanceof Error ? e.message : String(e); }
          });
      },
    });
    const wList = ui.h('div', 'companion-card-list');
    wSheet.body.append(wEn.el, wSelf.el, wShot.el, wList, wClear);

    wrap.append(sheet.el, wSheet.el);
    ctx.root.append(wrap);

    const apply = (st: StatusView) => {
      const p = st.policy;
      privacyNote.hidden = !st.privacyMode;
      fgNote.textContent = st.foreground ?? '';
      enSw.setChecked(p.enabled);
      trSw.setChecked(p.trackWindows);
      brSw.setChecked(p.trackBrowserTitles);
      afkSw.setChecked(p.afkDeferEnabled);
      if (doc.activeElement !== afkMin) afkMin.value = String(p.afkMinutes);
      r2.hidden = !p.enabled;
      r3.hidden = !p.enabled;
      r4.hidden = !p.enabled;
      r5.hidden = !p.enabled || !p.afkDeferEnabled;
      wSheet.el.hidden = !p.enabled;
      wEn.setChecked(p.watchesEnabled);
      wSelf.el.hidden = !p.watchesEnabled;
      wShot.el.hidden = !p.watchesEnabled;
      wSelf.setChecked(p.allowSelfInitiatedWatches);
      wShot.setChecked(p.watchAttachScreenshot);
      wList.replaceChildren();
      if (st.watches.length === 0) {
        wList.append(ui.h('div', 'companion-empty-inline', t.noWatches));
      } else {
        for (const w of st.watches) {
          const item = ui.h('div', 'companion-item-card');
          const row = ui.rowbar();
          row.style.marginBottom = '0';
          row.append(
            ui.h('span', null, `${w.kind} — ${w.reason}`),
            ui.button(t.cancelBtn, {
              size: 'sm',
              onClick: () => {
                const mySeq = ++seq;
                void ctx.invoke<StatusView>('cancelWatch', [w.id])
                  .then((next) => { if (!signal.aborted && mySeq === seq) apply(next); })
                  .catch((e) => {
                    if (!signal.aborted) { msg.classList.add('bad'); msg.textContent = e instanceof Error ? e.message : String(e); }
                  });
              },
            }),
          );
          item.append(row);
          wList.append(item);
        }
      }
    };

    const save = async (patch: Partial<DesktopContextConfig>) => {
      saving += 1;
      const mySeq = ++seq;
      msg.classList.remove('bad');
      msg.textContent = t.saving;
      try {
        const next = await ctx.invoke<StatusView>('save', [patch]);
        if (signal.aborted || mySeq !== seq) return;
        msg.textContent = t.saved;
        apply(next);
      } catch (e) {
        if (!signal.aborted && mySeq === seq) {
          msg.classList.add('bad');
          msg.textContent = e instanceof Error ? e.message : String(e);
        }
      } finally {
        saving = Math.max(0, saving - 1);
      }
    };

    const sync = () => {
      if (saving > 0) return;
      const mySeq = ++seq;
      void ctx.invoke<StatusView>('status', []).then((st) => {
        if (signal.aborted || mySeq !== seq) return;
        apply(st);
      }).catch(() => {});
    };

    sync();
    ctx.interval(() => { if (!doc.hidden) sync(); }, 4_000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    'desktop-context': desktopContextPanel,
  },
};

export default bundle;
