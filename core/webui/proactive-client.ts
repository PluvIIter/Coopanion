/**
 * Console panel bundle for `world:proactive` (`proactive`),
 * built by `scripts/stage.ts` into `build/panels/proactive/`.
 */
import type { WebUiClientBundle } from 'cortico/web/shared/client-panel.ts';
import './companion-brain/styles.css';
import { proactivePanel } from './companion-brain/proactive-panel.ts';

const bundle: WebUiClientBundle = {
  panels: {
    proactive: proactivePanel,
  },
};

export default bundle;
