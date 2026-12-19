/**
 * Browser-safe composable `TriggerRecipe` editor shared by trigger plugins
 * (`context-attach`, `proactive`, `desktop-context` watches).
 *
 * Dynamically renders checkboxes for all currently registered text `ContextBlockDescriptor`s
 * plus a visual attachment mode selector. Uses `import type` only from `companion-runtime`.
 */
import type { ContextBlockDescriptor, TriggerRecipe, VisualAttachMode } from 'companion-runtime';
import type { WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';

const VISUAL_MODE_LABELS_ZH: Readonly<Record<VisualAttachMode, string>> = {
  off: '不附带画面',
  screenshot: '当前屏幕截图',
  recent_video: '近期屏幕回放',
  decision_auto: '决策模型智能判断',
  pulse_frames: '变化前后脉冲帧',
};

const VISUAL_MODE_LABELS_EN: Readonly<Record<VisualAttachMode, string>> = {
  off: 'No visual',
  screenshot: 'Current screenshot',
  recent_video: 'Recent replay',
  decision_auto: 'Decisions auto',
  pulse_frames: 'Pulse frames',
};

export interface RecipeEditorHandle {
  el: HTMLElement;
  setDisabled(disabled: boolean): void;
  update(recipe: TriggerRecipe, blocks: readonly ContextBlockDescriptor[]): void;
}

export function createRecipeEditor(
  ctx: Pick<WebUiPanelContext, 'ui' | 'root' | 'language'>,
  opts: {
    blocksLabel?: string;
    visualLabel?: string;
    emptyBlocksText?: string;
    allowedVisualModes: readonly VisualAttachMode[];
    initialRecipe: TriggerRecipe;
    initialBlocks?: readonly ContextBlockDescriptor[];
    onChange(next: TriggerRecipe): void;
  },
): RecipeEditorHandle {
  const { ui, language } = ctx;
  const doc = ctx.root.ownerDocument;
  const isZh = language === 'zh' || language === 'zh-Hant';
  const modeLabels = isZh ? VISUAL_MODE_LABELS_ZH : VISUAL_MODE_LABELS_EN;

  let recipe: TriggerRecipe = {
    ...opts.initialRecipe,
    contextBlocks: [...opts.initialRecipe.contextBlocks],
  };
  let blocks: readonly ContextBlockDescriptor[] = opts.initialBlocks ?? [];
  let disabled = false;
  let hydrating = false;

  const el = ui.h('div', 'companion-recipe-editor');
  const blocksRow = ui.h('div', 'field-row');
  const blocksLabelEl = ui.h('label', null, opts.blocksLabel ?? (isZh ? '附带环境信息' : 'Context blocks'));
  const blocksHost = ui.h('div', 'companion-recipe-blocks');
  blocksHost.style.display = 'flex';
  blocksHost.style.flexWrap = 'wrap';
  blocksHost.style.gap = '6px 12px';
  blocksRow.append(blocksLabelEl, blocksHost);

  const visualRow = ui.h('div', 'field-row');
  const visualLabelEl = ui.h('label', null, opts.visualLabel ?? (isZh ? '画面附带' : 'Visual attach'));
  const visualSel = ui.select({
    value: recipe.visualMode,
    options: opts.allowedVisualModes.map((m) => ({ value: m, label: modeLabels[m] })),
    onChange: (val) => {
      if (hydrating) return;
      recipe = { ...recipe, visualMode: val as VisualAttachMode };
      opts.onChange({ ...recipe, contextBlocks: [...recipe.contextBlocks] });
    },
  });
  visualRow.append(visualLabelEl, visualSel);

  if (opts.allowedVisualModes.length > 0) {
    el.append(blocksRow, visualRow);
  } else {
    el.append(blocksRow);
  }

  const checkboxes: HTMLInputElement[] = [];

  const renderBlocks = () => {
    checkboxes.length = 0;
    blocksHost.replaceChildren();
    const textBlocks = blocks.filter((b) => b.kind === 'text');
    if (textBlocks.length === 0) {
      const empty = ui.h('span', 'home-note', opts.emptyBlocksText ?? (isZh ? '暂无已启用的信息源插件' : 'No context providers active'));
      blocksHost.append(empty);
      return;
    }
    for (const blk of textBlocks) {
      const lbl = doc.createElement('label');
      lbl.style.display = 'inline-flex';
      lbl.style.alignItems = 'center';
      lbl.style.gap = '4px';
      lbl.style.cursor = blk.available ? 'pointer' : 'default';
      if (!blk.available) lbl.style.opacity = '0.55';
      const inp = doc.createElement('input');
      inp.type = 'checkbox';
      inp.checked = recipe.contextBlocks.includes(blk.id);
      inp.disabled = disabled;
      inp.addEventListener('change', () => {
        if (hydrating) return;
        const nextSet = new Set(recipe.contextBlocks);
        if (inp.checked) nextSet.add(blk.id);
        else nextSet.delete(blk.id);
        recipe = { ...recipe, contextBlocks: [...nextSet] };
        opts.onChange({ ...recipe, contextBlocks: [...recipe.contextBlocks] });
      });
      checkboxes.push(inp);
      const text = doc.createElement('span');
      text.textContent = blk.available ? blk.label : `${blk.label}${isZh ? '（未就绪）' : ' (off)'}`;
      lbl.append(inp, text);
      if (blk.description) lbl.title = blk.description;
      blocksHost.append(lbl);
    }
  };

  const render = () => {
    hydrating = true;
    try {
      renderBlocks();
      visualSel.value = opts.allowedVisualModes.includes(recipe.visualMode)
        ? recipe.visualMode
        : (opts.allowedVisualModes[0] ?? 'off');
      visualSel.disabled = disabled;
    } finally {
      hydrating = false;
    }
  };

  render();

  return {
    el,
    setDisabled(nextDisabled) {
      disabled = nextDisabled;
      for (const cb of checkboxes) cb.disabled = disabled;
      visualSel.disabled = disabled;
    },
    update(nextRecipe, nextBlocks) {
      recipe = { ...nextRecipe, contextBlocks: [...nextRecipe.contextBlocks] };
      blocks = nextBlocks;
      render();
    },
  };
}
