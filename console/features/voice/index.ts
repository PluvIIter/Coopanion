/**
 * 「语音」: unifies speech input (desktop-pet World's `voice` panel) and speech output (streaming TTS)
 * under one clean native page with `sectionTabs`.
 */
import type { Page, PageContext } from '../../base/page.ts';
import { sectionTabs } from '../../base/ui/section-tabs.ts';
import { intro } from '../intro.ts';
import { S } from './strings.ts';
import { ttsSection } from './tts.ts';

const PET_PAGE = 'world:desktop-pet';

async function mount(ctx: PageContext): Promise<void> {
  const { ui, root, signal } = ctx;
  root.classList.add('home');

  const heading = intro(ui, S.nav);
  root.append(heading);

  const row = (label: string, control: HTMLElement, hint?: string | HTMLElement) => {
    const r = ui.h('div', 'companion-row');
    r.append(ui.h('div', 'companion-label', label));
    const ctrl = ui.h('div', 'companion-control');
    ctrl.append(control);
    if (typeof hint === 'string' && hint) ctrl.append(ui.h('p', 'home-note', hint));
    else if (hint && typeof hint !== 'string') ctrl.append(hint);
    r.append(ctrl);
    return r;
  };

  const inputWrap = ui.h('div', 'companion-voice-input');
  const tts = ttsSection(ctx, row);
  root.append(inputWrap, tts.el);

  heading.append(sectionTabs(root.ownerDocument, signal, root, [
    { value: 'input', label: '语音输入', el: inputWrap },
    { value: 'tts', label: '语音播报', el: tts.el },
  ]).el);

  ctx.lifecycle.own(await ctx.mountPanel(PET_PAGE, 'voice', inputWrap));
  await tts.sync();
  ctx.lifecycle.interval(() => {
    if (!root.ownerDocument.hidden) void tts.sync();
  }, 8_000);
}

export const voicePage: Page = {
  route: 'voice',
  label: S.nav,
  icon: 'activity',
  mount,
};
