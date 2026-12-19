/**
 * Console panel bundle for `world:expression` (`expression`),
 * built by `scripts/stage.ts` into `build/panels/expression/`.
 */
import type { WebUiClientBundle } from 'cortico/web/shared/client-panel.ts';
import './companion-brain/styles.css';
import { expressionPanel } from './companion-brain/expression-panel.ts';

const bundle: WebUiClientBundle = {
  panels: {
    expression: expressionPanel,
  },
};

export default bundle;
