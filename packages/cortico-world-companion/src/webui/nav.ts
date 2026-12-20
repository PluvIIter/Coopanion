/**
 * In-panel tab navigation signal shared by `cortico-world-companion` sub-tabs.
 * Pure browser utility with zero Node dependencies.
 */
export type CompanionTabId = 'overview' | 'desktop-os' | 'vision' | 'attach' | 'proactive' | 'models';

const navTargets = new WeakMap<Element, (tab: CompanionTabId) => void>();

export function registerCompanionTabNavigator(root: Element, navigate: (tab: CompanionTabId) => void): () => void {
  navTargets.set(root, navigate);
  return () => {
    if (navTargets.get(root) === navigate) navTargets.delete(root);
  };
}

export function navigateCompanionTab(fromEl: Element, tab: CompanionTabId): boolean {
  let cur: Element | null = fromEl;
  while (cur) {
    const fn = navTargets.get(cur);
    if (fn) {
      fn(tab);
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}
