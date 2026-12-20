/**
 * Browser-only panel bundle for `cortico-world-context-attach`.
 * Uses `import type` only from Node-bearing packages.
 */
import type { ContextBlockDescriptor, PluginModelSlotsView, TriggerRecipe, VisualAttachMode } from 'companion-runtime';
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import type { ContextAttachConfig, ContextAttachStatusView } from '../../attach/context-attach-module.ts';
import { navigateCompanionTab } from '../nav.ts';
import { CONTEXT_ATTACH_TEXT } from './strings.ts';

const SLOT_ID = 'context-attach.visual';
const MODES: readonly VisualAttachMode[] = ['off', 'screenshot', 'recent_video', 'decision_auto'];

function openAuxModels(fromEl: Element): void {
  navigateCompanionTab(fromEl, 'models');
}

export const attachPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = CONTEXT_ATTACH_TEXT[language ?? 'zh'] ?? CONTEXT_ATTACH_TEXT.en;
    const wrap = ui.h('div', 'companion-section-group');

    let latest: ContextAttachStatusView | null = null;
    let lastConfirmed: ContextAttachStatusView | null = null;
    let hydrated = false;
    let syncSeq = 0;
    let saveInFlight = 0;
    let slotSeq = 0;
    let slotBindInFlight = 0;
    let saveChain: Promise<void> = Promise.resolve();

    const DEFAULT_WATCH_RECIPE: TriggerRecipe = { enabled: false, contextBlocks: [], visualMode: 'off' };
    const cloneStatus = (st: ContextAttachStatusView): ContextAttachStatusView => {
      const dw = st.config.desktopWatch ?? DEFAULT_WATCH_RECIPE;
      return {
        ...st,
        config: {
          enabled: st.config.enabled,
          userMessage: { ...st.config.userMessage, contextBlocks: [...st.config.userMessage.contextBlocks] },
          petTouch: { ...st.config.petTouch, contextBlocks: [...st.config.petTouch.contextBlocks] },
          desktopWatch: { ...dw, contextBlocks: [...dw.contextBlocks] },
        },
      };
    };

    const computeNeedsDecision = (cfg: ContextAttachConfig): boolean =>
      cfg.enabled && (
        (cfg.userMessage.enabled && cfg.userMessage.visualMode === 'decision_auto')
        || (cfg.petTouch.enabled && cfg.petTouch.visualMode === 'decision_auto')
        || (cfg.desktopWatch?.enabled === true && cfg.desktopWatch.visualMode === 'decision_auto')
      );

    const topSheet = ui.sheet({ title: t.title, desc: t.desc });
    const privacyNote = ui.h('p', 'home-note', t.privacyNote);
    privacyNote.hidden = true;
    const msgLine = ui.msgline('');
    const enabledSw = ui.checkbox(t.enabledCheck, {
      onChange: (on) => void savePatch({ enabled: on }),
    });
    enabledSw.input.disabled = true;
    const enabledRow = ui.h('div', 'field-row');
    enabledRow.append(ui.h('label', null, t.enabledLabel), enabledSw.el);

    const slotSel = ui.select({
      value: '__none__',
      options: [{ value: '__none__', label: t.noneOption }],
      onChange: (val) => {
        const profileId = val === '__none__' ? null : val;
        slotSel.disabled = true;
        slotBindInFlight += 1;
        slotSeq += 1;
        void ctx.invoke<PluginModelSlotsView>('bindModelSlot', [{ slot: SLOT_ID, profileId }])
          .then((nextSlots) => {
            if (signal.aborted) return;
            slotSeq += 1;
            if (latest) latest = { ...latest, modelSlots: nextSlots };
            if (lastConfirmed) lastConfirmed = { ...lastConfirmed, modelSlots: nextSlots };
            if (saveInFlight === 0) {
              msgLine.classList.remove('bad');
              msgLine.textContent = '';
            }
            if (latest) renderSlots(nextSlots, computeNeedsDecision(latest.config));
            sync();
          })
          .catch((e) => {
            if (signal.aborted) return;
            msgLine.classList.add('bad');
            msgLine.textContent = e instanceof Error ? e.message : String(e);
            if (latest) renderSlots(latest.modelSlots, computeNeedsDecision(latest.config));
          })
          .finally(() => {
            slotBindInFlight = Math.max(0, slotBindInFlight - 1);
            if (!signal.aborted) slotSel.disabled = false;
          });
      },
    });
    const manageBtn = ui.button(t.manageBtn, { size: 'sm', onClick: () => openAuxModels(manageBtn) });
    const slotBar = ui.rowbar();
    slotBar.style.marginBottom = '0';
    slotBar.append(slotSel, manageBtn);
    const slotRow = ui.h('div', 'field-row');
    slotRow.append(ui.h('label', null, t.slotLabel), slotBar);
    slotRow.hidden = true;

    topSheet.body.append(privacyNote, enabledRow, slotRow, msgLine);

    const makeRecipeCard = (key: 'userMessage' | 'petTouch' | 'desktopWatch', title: string, enLabel: string) => {
      const sheet = ui.sheet({ title });
      const sw = ui.checkbox(enLabel, {
        onChange: (on) => {
          void savePatch((base) => ({ [key]: { ...base[key], enabled: on } }));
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
          void savePatch((base) => ({ [key]: { ...base[key], visualMode: val as VisualAttachMode } }));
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
            const checked = inp.checked;
            const blkId = blk.id;
            void savePatch((base) => {
              const nextSet = new Set(base[key].contextBlocks);
              if (checked) nextSet.add(blkId);
              else nextSet.delete(blkId);
              return { [key]: { ...base[key], contextBlocks: [...nextSet] } };
            });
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
    const watchCard = makeRecipeCard('desktopWatch', t.watchTitle, t.watchEnabledCheck);
    userCard.el.hidden = true;
    touchCard.el.hidden = true;
    watchCard.el.hidden = true;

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
      latest = cloneStatus(st);
      lastConfirmed = cloneStatus(st);
      if (!hydrated) {
        hydrated = true;
        enabledSw.input.disabled = false;
      }
      privacyNote.hidden = !st.privacyMode;
      enabledSw.setChecked(latest.config.enabled);
      userCard.el.hidden = !latest.config.enabled;
      touchCard.el.hidden = !latest.config.enabled;
      watchCard.el.hidden = !latest.config.enabled;
      userCard.render(latest.config.userMessage, st.blocks);
      touchCard.render(latest.config.petTouch, st.blocks);
      watchCard.render(latest.config.desktopWatch, st.blocks);
      renderSlots(st.modelSlots, computeNeedsDecision(latest.config));
    };

    const savePatch = (
      patchOrBuild: Partial<ContextAttachConfig> | ((base: ContextAttachConfig) => Partial<ContextAttachConfig>),
    ): Promise<void> => {
      if (typeof patchOrBuild === 'function' && !hydrated) return Promise.resolve();
      saveInFlight += 1;
      const mySeq = ++syncSeq;
      msgLine.classList.remove('bad');
      msgLine.textContent = t.saving;
      const run = async () => {
        try {
          const base = lastConfirmed?.config ?? latest?.config;
          const patch = typeof patchOrBuild === 'function'
            ? (base ? patchOrBuild(base) : null)
            : patchOrBuild;
          if (!patch) {
            if (!signal.aborted && mySeq === syncSeq) msgLine.textContent = '';
            return;
          }
          const slotSeqBefore = slotSeq;
          const next = await ctx.invoke<ContextAttachStatusView>('save', [patch]);
          if (signal.aborted) return;
          const mergedNext = (slotSeqBefore !== slotSeq || slotBindInFlight > 0) && (lastConfirmed?.modelSlots ?? latest?.modelSlots)
            ? { ...next, modelSlots: lastConfirmed?.modelSlots ?? latest?.modelSlots ?? next.modelSlots }
            : next;
          // Always advance lastConfirmed from committed server responses so rollback never reverts an earlier save.
          lastConfirmed = cloneStatus(mergedNext);
          if (mySeq === syncSeq) {
            msgLine.classList.remove('bad');
            msgLine.textContent = t.saved;
            apply(mergedNext);
          }
        } catch (e) {
          if (!signal.aborted && mySeq === syncSeq) {
            msgLine.classList.add('bad');
            msgLine.textContent = e instanceof Error ? e.message : String(e);
            if (lastConfirmed) apply(lastConfirmed);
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
      const slotSeqBefore = slotSeq;
      void ctx.invoke<ContextAttachStatusView>('status', []).then((st) => {
        if (signal.aborted || mySeq !== syncSeq) return;
        const merged = (slotSeqBefore !== slotSeq || slotBindInFlight > 0) && (lastConfirmed?.modelSlots ?? latest?.modelSlots)
          ? { ...st, modelSlots: lastConfirmed?.modelSlots ?? latest?.modelSlots ?? st.modelSlots }
          : st;
        apply(merged);
      }).catch(() => {});
    };

    wrap.append(topSheet.el, userCard.el, touchCard.el, watchCard.el);
    ctx.root.append(wrap);
    sync();
    ctx.interval(() => { if (!doc.hidden) sync(); }, 5_000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    'context-attach': attachPanel,
  },
};

export default bundle;
