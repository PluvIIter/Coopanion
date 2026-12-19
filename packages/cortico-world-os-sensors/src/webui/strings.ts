import type { Language } from 'cortico/core/language.ts';

export interface OsSensorsText {
  title: string;
  privacyNote: string;
  enabledLabel: string;
  enabledCheck: string;
  mediaLabel: string;
  mediaCheck: string;
  hardwareLabel: string;
  hardwareCheck: string;
  notificationsLabel: string;
  notificationsCheck: string;
  blocklistLabel: string;
  saveBlocklistBtn: string;
  clipboardLabel: string;
  clipboardCheck: string;
  statusMedia: string;
  statusAudio: string;
  statusBattery: string;
  statusClipboard: string;
  statusNotifications: string;
  saving: string;
  saved: string;
  none: string;
}

const zh: OsSensorsText = {
  title: '系统感知',
  privacyNote: '全局隐私模式已开启，系统采集已暂停。',
  enabledLabel: '总开关',
  enabledCheck: '启用系统感知',
  mediaLabel: '正在播放',
  mediaCheck: '读取媒体标题与播放状态',
  hardwareLabel: '音量与电量',
  hardwareCheck: '读取系统音量、输出设备与笔记本电量',
  notificationsLabel: '系统通知',
  notificationsCheck: '只读获取近期通知摘要（默认关闭，过滤验证码）',
  blocklistLabel: '通知屏蔽词（每行一个）',
  saveBlocklistBtn: '保存屏蔽词',
  clipboardLabel: '剪贴板',
  clipboardCheck: '仅内存保留最近文本摘录（默认关闭，上限 300 字）',
  statusMedia: '媒体',
  statusAudio: '音频',
  statusBattery: '电量',
  statusClipboard: '剪贴板',
  statusNotifications: '通知',
  saving: '正在保存…',
  saved: '已保存。',
  none: '暂无',
};

const en: OsSensorsText = {
  title: 'OS Sensors',
  privacyNote: 'Global privacy mode is on; OS sensing is paused.',
  enabledLabel: 'Enabled',
  enabledCheck: 'Enable OS sensors',
  mediaLabel: 'Media',
  mediaCheck: 'Read SMTC playback metadata',
  hardwareLabel: 'Audio & battery',
  hardwareCheck: 'Read output volume/device and battery',
  notificationsLabel: 'Notifications',
  notificationsCheck: 'Read-only recent toast summary (OTP scrubbed)',
  blocklistLabel: 'Notification blocklist (one per line)',
  saveBlocklistBtn: 'Save blocklist',
  clipboardLabel: 'Clipboard',
  clipboardCheck: 'RAM-only recent text snippet (300 chars max)',
  statusMedia: 'Media',
  statusAudio: 'Audio',
  statusBattery: 'Battery',
  statusClipboard: 'Clipboard',
  statusNotifications: 'Notifications',
  saving: 'Saving…',
  saved: 'Saved.',
  none: 'None',
};

export const OS_SENSORS_TEXT: Readonly<Record<Language, OsSensorsText>> = {
  zh,
  'zh-Hant': { ...en, title: '系統感知' },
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
