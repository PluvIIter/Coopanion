/**
 * Console panel bundle for `world:companion-brain` (`memory`, `expression`, `proactive`),
 * built by `scripts/stage.ts` into `build/panels/companion-brain/`.
 */
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';

function summaryPanel(title: string, desc: string): WebUiPanel {
  return {
    mount(ctx) {
      const card = ctx.ui.sheet({ title, desc });
      ctx.root.appendChild(card.el);
    },
  };
}

const bundle: WebUiClientBundle = {
  panels: {
    memory: summaryPanel('记忆工坊', '四层科学记忆工坊（常驻事项、长期印象、矛盾仲裁与即时整理）请在「习惯 → 情感与记忆」页操作。'),
    expression: summaryPanel('表达与防崩', '反套话重写、口头禅雷达、行为自省与用户禁令请在「习惯 → 情感与记忆」页配置。'),
    proactive: summaryPanel('主动陪伴', '主动搭话门控、隐私模式与免打扰时段请在「习惯 → 情感与记忆」页配置。'),
  },
};

export default bundle;
