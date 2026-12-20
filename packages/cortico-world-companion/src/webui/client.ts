/**
 * Browser-only WebUI bundle for `cortico-world-companion`.
 * Declares 4 cohesive native ConsolePageHost panels:
 *   - `companion`  (陪伴方式)
 *   - `perception` (感知与隐私)
 *   - `brain`      (决策大脑)
 *   - `debug`      (调试)
 * Strictly `import type` only from Node-bearing modules.
 */
import type { WebUiClientBundle } from 'cortico/web/shared/client-panel.ts';
import { brainPanel } from './brain/panel.ts';
import { companionPanel } from './companion/panel.ts';
import { debugPanel } from './debug/panel.ts';
import { perceptionPanel } from './perception/panel.ts';
import './styles.css';

const bundle: WebUiClientBundle = {
  panels: {
    companion: companionPanel,
    perception: perceptionPanel,
    brain: brainPanel,
    debug: debugPanel,
  },
};

export default bundle;
