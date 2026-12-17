/** Title-bar static version link. Custom builds never poll or auto-update from upstream GitHub releases. */
import { APP_VERSION } from '../app-version.ts';
import { S } from './strings.ts';

const REPO_URL = 'https://github.com/Pal-AI-Lab/Coopanion';

export function mountRelease(doc: Document, container: Element, _signal: AbortSignal): void {
  const repo = doc.createElement('a');
  repo.className = 'companion-version';
  repo.textContent = `v${APP_VERSION}`;
  repo.href = REPO_URL;
  repo.target = '_blank';
  repo.rel = 'noopener noreferrer';
  repo.title = S.repoHint;
  container.appendChild(repo);
}
