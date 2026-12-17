/** Title-bar version link and update status. Native builds use the updater bridge;
 * custom builds disable unsolicited outbound GitHub API release checks.
 */
import { APP_CHANNEL, APP_VERSION } from '../app-version.ts';
import { S } from './strings.ts';

const REPO_URL = 'https://github.com/Pal-AI-Lab/Coopanion';
const RELEASES_URL = `${REPO_URL}/releases/latest`;

/** 更新器的一步(app/updater.cjs)。 */
export interface UpdateStep { phase: 'downloading' | 'ready' | 'failed'; version: string }
declare global {
  interface Window {
    /** 只在能自己更新的版本里有:上一步(还没有就是 null),以及订阅之后每一步、返回退订。 */
    coopanionUpdate?: { step(): UpdateStep | null; onStep(listener: (step: UpdateStep | null) => void): () => void };
  }
}

function link(doc: Document, className: string, text: string, href: string): HTMLAnchorElement {
  const a = doc.createElement('a');
  a.className = className;
  a.textContent = text;
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

/** The short status line; the full sentence is its tooltip, which screen readers read after the line. */
function hint(doc: Document, text: string, detail: string, href?: string): HTMLElement {
  const el = href ? link(doc, 'release-hint', text, href) : Object.assign(doc.createElement('span'), { className: 'release-hint', textContent: text });
  el.title = detail;
  return el;
}

function stepHint(doc: Document, { phase, version }: UpdateStep): HTMLElement {
  if (phase === 'failed') return hint(doc, S.updateFailedShort(version), S.updateFailed(version), RELEASES_URL);
  return phase === 'downloading'
    ? hint(doc, S.updateDownloadingShort(version), S.updateDownloading(version))
    : hint(doc, S.updateReadyShort(version), S.updateReady(version));
}

export function mountRelease(doc: Document, container: Element, signal: AbortSignal): void {
  const repo = link(doc, 'companion-version', `v${APP_VERSION} - GitHub`, REPO_URL);
  repo.title = S.repoHint;
  container.appendChild(repo);
  if (APP_CHANNEL === 'steam') return;
  const status = doc.createElement('div');
  status.className = 'companion-update';
  status.setAttribute('role', 'status');
  container.append(status);
  const updater = doc.defaultView?.coopanionUpdate;
  if (updater) {
    const show = (step: UpdateStep | null) => {
      status.replaceChildren(...(step ? [stepHint(doc, step)] : []));
    };
    show(updater.step());
    const stop = updater.onStep(show);
    signal.addEventListener('abort', stop, { once: true });
  }
}
