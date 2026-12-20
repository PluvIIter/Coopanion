/**
 * Native ConsolePageHost hash-route navigation helper for `cortico-world-companion` 3-panel WebUI.
 * Pure browser utility with zero Node dependencies.
 */
export type CompanionTabId = 'companion' | 'perception' | 'brain';

export const COMPANION_PAGE_HASH = '#/provider/world%3Acompanion';

export function companionPanelHash(tab: CompanionTabId): string {
  return `${COMPANION_PAGE_HASH}/${encodeURIComponent(tab)}`;
}

export function navigateCompanionTab(fromEl: Element | Document, tab: CompanionTabId): boolean {
  const doc = 'defaultView' in fromEl ? fromEl : fromEl.ownerDocument;
  const win = doc?.defaultView;
  if (!win) return false;
  win.location.hash = companionPanelHash(tab);
  return true;
}
