import type { WebUiClientBundle } from 'cortico/web/shared/client-panel.ts';
import './styles.css';
import { tiersPanel } from './tiers-panel.ts';

export const bundle: WebUiClientBundle = {
  panels: {
    tiers: tiersPanel,
  },
};

export default bundle;
