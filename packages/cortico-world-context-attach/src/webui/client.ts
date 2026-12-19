/**
 * Browser-only panel bundle for `cortico-world-context-attach`.
 * Uses `import type` only from Node-bearing packages.
 */
import type { ContextBlockDescriptor, PluginModelSlotsView, TriggerRecipe, VisualAttachMode } from 'companion-runtime';
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type { ContextAttachConfig, ContextAttachStatusView } from '../world.ts';
import { CONTEXT_ATTACH_TEXT } from './strings.ts';

const SLOT_ID = 'context-attach.visual';
const MODES: readonly VisualAttachMode[] = ['off', 'screenshot', 'recent_video', 'decision_auto'];

function openAuxModels(doc: Document): void {
  const win = doc.defaultView;
  if (win) win.location.hash = '#/provider/world%3Aaux-models';
}

export const contextAttachPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = CONTEXT_ATTACH_TEXT[language ?? 'zh'] ?? CONTEXT_ATTACH_TEXT.en;
    const wrap = ui.h('div', 'companion-section-group');

    let latest: ContextAttachStatusView | null = null;
    let lastConfirmed: ContextAttachStatusView | null = null;
    let syncSeq = 0;
    let saveInFlight = 0;
    let saveChain: Promise<void> = Promise.resolve();

    const topSheet = ui.sheet({ title: t.title, desc: t.desc });
    const privacyNote = ui.h('p', 'home-note', t.privacyNote);
    privacyNote.hidden = true;
    const msgLine = ui.msgline('');
    const enabledSw = ui.checkbox(t.enabledCheck, {
      onChange: (on) => void savePatch({ enabled: on }),
    });
    const enabledRow = ui.h('div', 'field-row');
    enabledRow.append(ui.h('label', null, t.enabledLabel), enabledSw.el);

    const slotSel = ui.select({
      value: '__none__',
      options: [{ value: '__none__', label: t.noneOption }],
      onChange: (val) => {
        const profileId = val === '__none__' ? null : val;
        slotSel.disabled = true;
        void ctx.invoke<PluginModelSlotsView>('bindModelSlot', [{ slot: SLOT_ID, profileId }])
          .then(() => { if (!signal.aborted) sync(); })
          .catch((e) => {
            if (signal.aborted) return;
            msgLine.classList.add('bad');
            msgLine.textContent = e instanceof Error ? e.message : String(e);
            if (latest) renderSlots(latest.modelSlots, true);
          })
          .finally(() => { if (!signal.aborted) slotSel.disabled = false; });
      },
    });
    const manageBtn = ui.button(t.manageBtn, { size: 'sm', onClick: () => openAuxModels(doc) });
    const slotBar = ui.rowbar();
    slotBar.style.marginBottom = '0';
    slotBar.append(slotSel, manageBtn);
    const slotRow = ui.h('div', 'field-row');
    slotRow.append(ui.h('label', null, t.slotLabel), slotBar);
    slotRow.hidden = true;

    topSheet.body.append(privacyNote, enabledRow, slotRow, msgLine);

    const makeRecipeCard = (key: 'userMessage' | 'petTouch', title: string, enLabel: string) => {
      const sheet = ui.sheet({ title });
      const sw = ui.checkbox(enLabel, {
        onChange: (on) => {
          if (!latest) return;
          const nextRecipe = { ...latest.config[key], enabled: on };
          latest = { ...latest, config: { ...latest.config, [key]: nextRecipe } };
          void savePatch({ [key]: nextRecipe });
        },
      });
      const blocksHost = ui.h('div');
      blocksHost.style.display = 'flex';
      blocksHost.style.flexWrap = 'wrap';
      blocksHost.style.gap = '6px 12px';
      const blocksRow = ui.h('div', 'field-row');
      blocksRow.append(ui.h('label', null, t.blocksLabel), blocksHost);

      const visSel = ui.select({
        value: 'off',
        options: MODES.map((m) => ({ value: m, label: t.modes[m as keyof typeof t.modes] })),
        onChange: (val) => {
          if (!latest) return;
          const nextRecipe = { ...latest.config[key], visualMode: val as VisualAttachMode };
          latest = { ...latest, config: { ...latest.config, [key]: nextRecipe } };
          void savePatch({ [key]: nextRecipe });
        },
      });
      const visRow = ui.h('div', 'field-row');
      visRow.append(ui.h('label', null, t.visualLabel), visSel);

      sheet.body.append(sw.el, blocksRow, visRow);

      const render = (recipe: TriggerRecipe, blocks: readonly ContextBlockDescriptor[]) => {
        sw.setChecked(recipe.enabled);
        blocksRow.hidden = !recipe.enabled;
        visRow.hidden = !recipe.enabled;
        visSel.value = MODES.includes(recipe.visualMode) ? recipe.visualMode : 'off';
        blocksHost.replaceChildren();
        if (blocks.length === 0) {
          blocksHost.append(ui.h('span', 'home-note', t.emptyBlocks));
          return;
        }
        for (const blk of blocks) {
          const lbl = doc.createElement('label');
          lbl.style.display = 'inline-flex';
          lbl.style.alignItems = 'center';
          lbl.style.gap = '4px';
          if (!blk.available) lbl.style.opacity = '0.55';
          const inp = doc.createElement('input');
          inp.type = 'checkbox';
          inp.checked = recipe.contextBlocks.includes(blk.id);
          inp.addEventListener('change', () => {
            if (!latest) return;
            const nextSet = new Set(latest.config[key].contextBlocks);
            if (inp.checked) nextSet.add(blk.id);
            else nextSet.delete(blk.id);
            const nextRecipe = { ...latest.config[key], contextBlocks: [...nextSet] };
            latest = { ...latest, config: { ...latest.config, [key]: nextRecipe } };
            void savePatch({ [key]: nextRecipe });
          });
          const sp = doc.createElement('span');
          sp.textContent = blk.available ? blk.label : `${blk.label} (${language === 'zh' ? '未就绪' : 'off'})`;
          lbl.append(inp, sp);
          blocksHost.append(lbl);
        }
      };

      return { el: sheet.el, render };
    };

    const userCard = makeRecipeCard('userMessage', t.userTitle, t.userEnabledCheck);
    const touchCard = makeRecipeCard('petTouch', t.touchTitle, t.touchEnabledCheck);

    const renderSlots = (view: PluginModelSlotsView | null, showSlot: boolean) => {
      slotRow.hidden = !showSlot || !view;
      if (!view) return;
      slotSel.replaceChildren();
      const noneOpt = doc.createElement('option');
      noneOpt.value = '__none__';
      noneOpt.textContent = t.noneOption;
      slotSel.append(noneOpt);
      for (const p of view.profiles) {
        if (!p.enabled) continue;
        const opt = doc.createElement('option');
        opt.value = p.id;
        opt.textContent = p.name === p.model ? p.model : `${p.name}（${p.model}）`;
        slotSel.append(opt);
      }
      const bound = view.bindings[SLOT_ID];
      slotSel.value = bound && view.profiles.some((p) => p.id === bound && p.enabled) ? bound : '__none__';
    };

    const apply = (st: ContextAttachStatusView) => {
      latest = st;
      lastConfirmed = {
        ...st,
        config: {
          enabled: st.config.enabled,
          userMessage: { ...st.config.userMessage, contextBlocks: [...st.config.userMessage.contextBlocks] },
          petTouch: { ...st.config.petTouch, contextBlocks: [...st.config.petTouch.contextBlocks] },
        },
      };
      privacyNote.hidden = !st.privacyMode;
      enabledSw.setChecked(st.config.enabled);
      userCard.el.hidden = !st.config.enabled;
      touchCard.el.hidden = !st.config.enabled;
      userCard.render(st.config.userMessage, st.blocks);
      touchCard.render(st.config.petTouch, st.blocks);
      const needsDecision = st.config.enabled && (
        (st.config.userMessage.enabled && st.config.userMessage.visualMode === 'decision_auto')
        || (st.config.petTouch.enabled && st.config.petTouch.visualMode === 'decision_auto')
      );
      renderSlots(st.modelSlots, needsDecision);
    };

    const savePatch = (patch: Partial<ContextAttachConfig>): Promise<void> => {
      saveInFlight += 1;
      const mySeq = ++syncSeq;
      msgLine.classList.remove('bad');
      msgLine.textContent = t.saving;
      const run = async () => {
        try {
          const next = await ctx.invoke<ContextAttachStatusView>('save', [patch]);
          if (signal.aborted) return;
          // Always advance lastConfirmed from committed server responses so rollback never reverts an earlier save.
          lastConfirmed = {
            ...next,
            config: {
              enabled: next.config.enabled,
              userMessage: { ...next.config.userMessage, contextBlocks: [...next.config.userMessage.contextBlocks] },
              petTouch: { ...next.config.petTouch, contextBlocks: [...next.config.petTouch.contextBlocks] },
            },
          };
          if (mySeq === syncSeq) {
            msgLine.textContent = t.saved;
            apply(next);
          }
        } catch (e) {
          if (!signal.aborted) {
            msgLine.classList.add('bad');
            msgLine.textContent = e instanceof Error ? e.message : String(e);
            if (mySeq === syncSeq && lastConfirmed) apply(lastConfirmed);
          }
        } finally {
          saveInFlight = Math.max(0, saveInFlight - 1);
        }
      };
      const queued = saveChain.then(run, run);
      saveChain = queued;
      return queued;
    };

    const sync = () => {
      if (saveInFlight > 0) return;
      const mySeq = ++syncSeq;
      void ctx.invoke<ContextAttachStatusView>('status', []).then((st) => {
        if (signal.aborted || mySeq !== syncSeq) return;
        apply(st);
      }).catch(() => {});
    };

    wrap.append(topSheet.el, userCard.el, touchCard.el);
    ctx.root.append(wrap);
    sync();
    ctx.interval(() => { if (!doc.hidden) sync(); }, 5_000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    'context-attach': contextAttachPanel,
  },
};

export default bundle;
