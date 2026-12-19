/**
 * Console panel bundle for `world:aux-models` (`tiers`),
 * built by `scripts/stage.ts` into `build/panels/aux-models/`.
 */
import type { WebUiClientBundle } from 'cortico/web/shared/client-panel.ts';
import './companion-brain/styles.css';
import { tiersPanel } from './companion-brain/tiers-panel.ts';

const bundle: WebUiClientBundle = {
  panels: {
    tiers: tiersPanel,
  },
};

export default bundle;
