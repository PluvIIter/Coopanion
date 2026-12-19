/**
 * Voice: unifies speech input (desktop-pet World's `voice` panel) and speech output
 * (`world:tts` World extension's `tts` panel) through `mountPanel`.
 */
import type { Page, PageContext } from '../../base/page.ts';
import { sectionTabs } from '../../base/ui/section-tabs.ts';
import { intro } from '../intro.ts';
import { S } from './strings.ts';

const PET_PAGE = 'world:desktop-pet';
const TTS_PAGE = 'world:tts';

async function mount(ctx: PageContext): Promise<void> {
  const { ui, root, signal } = ctx;
  root.classList.add('home');

  const heading = intro(ui, S.nav);
  root.append(heading);

  const inputWrap = ui.h('div');
  const ttsWrap = ui.h('div');
  root.append(inputWrap, ttsWrap);

  heading.append(sectionTabs(root.ownerDocument, signal, root, [
    { value: 'input', label: S.inputTab, el: inputWrap },
    { value: 'tts', label: S.ttsTab, el: ttsWrap },
  ]).el);

  const mountInput = ctx.mountPanel(PET_PAGE, 'voice', inputWrap).then((d) => ctx.lifecycle.own(d)).catch(() => {
    if (signal.aborted) return;
    const card = ui.sheet({
      title: S.inputTab,
      desc: S.inputUnavailableDesc,
    });
    inputWrap.replaceChildren(card.el);
  });
  const mountTts = ctx.mountPanel(TTS_PAGE, 'tts', ttsWrap).then((d) => ctx.lifecycle.own(d)).catch(() => {
    if (signal.aborted) return;
    const card = ui.sheet({
      title: S.ttsTab,
      desc: S.ttsDisabledDesc,
    });
    const bar = ui.rowbar();
    const goBtn = ui.button(S.openWorldsEnable, {
      size: 'sm',
      variant: 'primary',
      onClick: () => ctx.router.navigate(['world']),
    });
    bar.append(goBtn);
    card.body.append(bar);
    ttsWrap.replaceChildren(card.el);
  });

  await Promise.all([mountInput, mountTts]);
}

export const voicePage: Page = {
  route: 'voice',
  label: S.nav,
  icon: 'activity',
  mount,
};
