import type { Language } from 'cortico/core/language.ts';

export interface DesktopContextText {
  title: string;
  desc: string;
  privacyNote: string;
  enabledLabel: string;
  enabledCheck: string;
  trackWinLabel: string;
  trackWinCheck: string;
  browserTitleLabel: string;
  browserTitleCheck: string;
  afkLabel: string;
  afkCheck: string;
  afkMinLabel: string;
  watchesTitle: string;
  watchesEnabledCheck: string;
  selfWatchesCheck: string;
  watchShotCheck: string;
  clearWatchesBtn: string;
  noWatches: string;
  cancelBtn: string;
  saving: string;
  saved: string;
}

const zh: DesktopContextText = {
  title: '桌面感知',
  desc: '窗口标题、网页标题、键鼠/手柄活跃度、停留轨迹与桌面事件订阅。',
  privacyNote: '全局隐私模式已开启，桌面感知已暂停。',
  enabledLabel: '总开关',
  enabledCheck: '启用桌面环境感知',
  trackWinLabel: '窗口轨迹',
  trackWinCheck: '记录近期应用停留轨迹与今日时长',
  browserTitleLabel: '网页标题',
  browserTitleCheck: '解析并显示浏览器当前标签页标题',
  afkLabel: '离席判定',
  afkCheck: '无键鼠操作达到阈值后判定为离席',
  afkMinLabel: '离席阈值（分钟）',
  watchesTitle: '桌面事件订阅',
  watchesEnabledCheck: '允许 Coo 订阅桌面事件（desktop_watch_*）',
  selfWatchesCheck: '允许 Coo 自主发起事件订阅',
  watchShotCheck: '事件触发时允许附带单帧截图',
  clearWatchesBtn: '清空订阅',
  noWatches: '暂无活跃事件订阅',
  cancelBtn: '取消',
  saving: '正在保存…',
  saved: '已保存。',
};

const en: DesktopContextText = {
  title: 'Desktop Context',
  desc: 'Foreground windows, browser titles, input/gamepad activity, timeline, and desktop event watches.',
  privacyNote: 'Global privacy mode is on; desktop sensing is paused.',
  enabledLabel: 'Enabled',
  enabledCheck: 'Enable desktop context sensing',
  trackWinLabel: 'Timeline',
  trackWinCheck: 'Record recent window dwell timeline and daily stats',
  browserTitleLabel: 'Browser titles',
  browserTitleCheck: 'Include browser tab titles',
  afkLabel: 'AFK detection',
  afkCheck: 'Mark user away after idle threshold',
  afkMinLabel: 'AFK threshold (min)',
  watchesTitle: 'Desktop Watches',
  watchesEnabledCheck: 'Allow desktop_watch_* subscriptions',
  selfWatchesCheck: 'Allow self-initiated watches',
  watchShotCheck: 'Allow screenshot attachment on watch trigger',
  clearWatchesBtn: 'Clear watches',
  noWatches: 'No active watches',
  cancelBtn: 'Cancel',
  saving: 'Saving…',
  saved: 'Saved.',
};

export const DESKTOP_CONTEXT_TEXT: Readonly<Record<Language, DesktopContextText>> = {
  zh,
  'zh-Hant': { ...en, title: '桌面感知' },
  en,
  ja: en,
  ko: en,
  fr: en,
  de: en,
  'es-419': en,
  'pt-BR': en,
  it: en,
  ru: en,
};
