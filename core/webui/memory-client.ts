/**
 * Console panel bundle for `world:memory` (`memory`),
 * built by `scripts/stage.ts` into `build/panels/memory/`.
 */
import type { WebUiClientBundle } from 'cortico/web/shared/client-panel.ts';
import './companion-brain/styles.css';
import { memoryPanel } from './companion-brain/memory-panel.ts';

const bundle: WebUiClientBundle = {
  panels: {
    memory: memoryPanel,
  },
};

export default bundle;
