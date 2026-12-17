/**
 * 「语音」: unifies speech input (desktop-pet World's `voice` panel) and speech output
 * (`world:tts` independent plugin's `tts` panel) using Coopanion's native `mountPanel` embedding.
 * Zero duplicated UI code — both 「语音 → 语音播报」 and 「世界 → 语音播报」 share one single panel.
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

  const inputWrap = ui.h('div', 'companion-voice-input');
  const ttsWrap = ui.h('div', 'companion-embedded-panel');
  root.append(inputWrap, ttsWrap);

  heading.append(sectionTabs(root.ownerDocument, signal, root, [
    { value: 'input', label: '语音输入', el: inputWrap },
    { value: 'tts', label: '语音播报', el: ttsWrap },
  ]).el);

  const mountInput = ctx.mountPanel(PET_PAGE, 'voice', inputWrap).then((d) => ctx.lifecycle.own(d)).catch(() => {
    if (signal.aborted) return;
    const card = ui.sheet({
      title: '语音输入',
      desc: '桌宠插件当前未就绪，请稍候或在「世界」中检查状态。',
    });
    inputWrap.replaceChildren(card.el);
  });
  const mountTts = ctx.mountPanel(TTS_PAGE, 'tts', ttsWrap).then((d) => ctx.lifecycle.own(d)).catch(() => {
    if (signal.aborted) return;
    const card = ui.sheet({
      title: '语音播报',
      desc: '独立插件「语音播报（world:tts）」当前已停用；启用后可配置流式人声与音色网关。',
    });
    const bar = ui.rowbar();
    const goBtn = ui.button('前往「世界」启用插件', {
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
