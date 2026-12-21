/**
 * Pure deterministic browser window-title parser (zero extensions required).
 */
import { BROWSER_EXES } from './scene.ts';
import type { ParsedBrowserTitle } from './types.ts';

const BROWSER_NAMES: Readonly<Record<string, string>> = {
  'chrome.exe': 'Chrome',
  'chrome': 'Chrome',
  'google chrome': 'Chrome',
  'google-chrome': 'Chrome',
  'chromium': 'Chromium',
  'msedge.exe': 'Edge',
  'microsoft edge': 'Edge',
  'microsoft-edge': 'Edge',
  'firefox.exe': 'Firefox',
  'firefox': 'Firefox',
  'brave.exe': 'Brave',
  'brave': 'Brave',
  'brave browser': 'Brave',
  'arc.exe': 'Arc',
  'arc': 'Arc',
  'opera.exe': 'Opera',
  'opera': 'Opera',
  'vivaldi.exe': 'Vivaldi',
  'vivaldi': 'Vivaldi',
  'zen.exe': 'Zen',
  'zen': 'Zen',
  'floorp.exe': 'Floorp',
  'waterfox.exe': 'Waterfox',
  'librewolf.exe': 'LibreWolf',
  'safari': 'Safari',
  '360chrome.exe': '360浏览器',
  '360se.exe': '360浏览器',
  'qqbrowser.exe': 'QQ浏览器',
  'centbrowser.exe': 'CentBrowser',
};

const INVISIBLE_TITLE_CHARS_RE = /[\u200B\u200E\u200F\uFEFF]/g;
const PROFILE_LABEL_PATTERN = '(?:(?:个人|個人|工作|Personal|Work)(?:\\s+\\d+)?|配置文件\\s*\\d+|設定檔\\s*\\d+|Profile\\s+\\d+|Person\\s+\\d+)';
const BROWSER_BRAND_PATTERN = '(?:Google Chrome|Microsoft\\s*Edge|Mozilla Firefox|Firefox|Brave|Opera|Vivaldi|Arc|Zen Browser|Waterfox|LibreWolf|Floorp|Chromium|Safari|360安全浏览器|360极速浏览器|QQ浏览器)(?:\\s*Beta|\\s*Dev|\\s*Canary)?';
const BROWSER_SUFFIX_RE = new RegExp(`\\s+(?:[-–—]\\s*${PROFILE_LABEL_PATTERN}\\s*)?[-–—]\\s*${BROWSER_BRAND_PATTERN}$`, 'i');
const BROWSER_ONLY_RE = new RegExp(`^(?:[-–—]\\s*(?:${PROFILE_LABEL_PATTERN}\\s*[-–—]\\s*)?)?${BROWSER_BRAND_PATTERN}$`, 'i');
const LEADING_UNREAD_RE = /^\(\d+\+?\)\s+/;
const EDGE_TAB_COUNT_RE = /\s+和(?:另外|其他)\s*\d+\s*[个個][页頁]面$/;
const EDGE_TAB_COUNT_EN_RE = /\s+and\s+\d+\s+more\s+pages?$/i;

export function parseBrowserTitle(processName: string | null, rawTitle: string | null): ParsedBrowserTitle {
  const procLower = processName?.trim().toLowerCase() ?? '';
  const isBrowser = Boolean(
    procLower
    && (BROWSER_EXES.has(procLower) || procLower in BROWSER_NAMES || /^(?:google[- ]chrome|microsoft[- ]edge|msedge|firefox|brave|vivaldi|opera|zen|floorp|waterfox|librewolf|safari|chromium)(?:\.exe)?$/i.test(procLower)),
  );
  if (!isBrowser) {
    return { isBrowser: false, browserName: null, pageTitle: null };
  }
  const browserName = BROWSER_NAMES[procLower] ?? (processName?.replace(/\.exe$/i, '').trim() || 'Browser');
  let title = (rawTitle ?? '').replace(INVISIBLE_TITLE_CHARS_RE, '').trim();
  if (!title || BROWSER_ONLY_RE.test(title)) {
    return { isBrowser: true, browserName, pageTitle: null };
  }
  title = title.replace(BROWSER_SUFFIX_RE, '').trim();
  title = title.replace(EDGE_TAB_COUNT_RE, '').replace(EDGE_TAB_COUNT_EN_RE, '').trim();
  title = title.replace(LEADING_UNREAD_RE, '').trim();
  return {
    isBrowser: true,
    browserName,
    pageTitle: title || null,
  };
}
