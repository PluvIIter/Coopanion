/**
 * Console panel bundle for `world:companion-brain` (`memory`, `expression`),
 * built by `scripts/stage.ts` into `build/panels/companion-brain/`.
 */
import type { WebUiClientBundle } from 'cortico/web/shared/client-panel.ts';
import './companion-brain/styles.css';
import { expressionPanel } from './companion-brain/expression-panel.ts';
import { memoryPanel } from './companion-brain/memory-panel.ts';

const bundle: WebUiClientBundle = {
  panels: {
    memory: memoryPanel,
    expression: expressionPanel,
  },
};

export default bundle;
