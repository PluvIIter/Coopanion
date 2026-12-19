import type { WebUiClientBundle } from 'cortico/web/shared/client-panel.ts';
import './styles.css';
import { proactivePanel } from './proactive-panel.ts';

export const bundle: WebUiClientBundle = {
  panels: {
    proactive: proactivePanel,
  },
};

export default bundle;
