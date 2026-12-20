import type { Language } from 'cortico/core/language.ts';

export interface ContextAttachText {
  title: string;
  desc: string;
  enabledLabel: string;
  enabledCheck: string;
  privacyNote: string;
  userTitle: string;
  userEnabledCheck: string;
  touchTitle: string;
  touchEnabledCheck: string;
  watchTitle: string;
  watchEnabledCheck: string;
  blocksLabel: string;
  visualLabel: string;
  emptyBlocks: string;
  slotLabel: string;
  noneOption: string;
  manageBtn: string;
  saving: string;
  saved: string;
  modes: {
    off: string;
    screenshot: string;
    recent_video: string;
    decision_auto: string;
  };
}

const zh: ContextAttachText = {
  title: '对话上下文与附图',
  desc: '自由组合发消息、语音与触摸桌宠时自动附带的环境积木与画面。',
  enabledLabel: '总开关',
  enabledCheck: '启用被动交互附带',
  privacyNote: '全局隐私模式已开启，所有自动附带均已暂停。',
  userTitle: '发消息 / 语音',
  userEnabledCheck: '启用消息附带',
  touchTitle: '点击桌宠',
  touchEnabledCheck: '启用触摸附带',
  watchTitle: '订阅事件触发',
  watchEnabledCheck: '启用订阅事件附带',
  blocksLabel: '附带信息积木',
  visualLabel: '画面附带方式',
  emptyBlocks: '暂无已启用的信息源插件',
  slotLabel: '决策模型',
  noneOption: '不使用（关闭智能判断）',
  manageBtn: '管理模型',
  saving: '正在保存…',
  saved: '已保存。',
  modes: {
    off: '不附带画面',
    screenshot: '当前屏幕截图（优先提取开口锚点）',
    recent_video: '近期屏幕回放（锚定开口时刻）',
    decision_auto: '决策模型智能判断',
  },
};

const en: ContextAttachText = {
  title: 'Context & Visual Attach',
  desc: 'Compose environment blocks and visuals attached to messages, voice turns, and pet touches.',
  enabledLabel: 'Enabled',
  enabledCheck: 'Enable passive context attachment',
  privacyNote: 'Global privacy mode is on; all attachments are paused.',
  userTitle: 'Message / Voice',
  userEnabledCheck: 'Attach on messages',
  touchTitle: 'Pet Touch',
  touchEnabledCheck: 'Attach on touches',
  watchTitle: 'Watched Event',
  watchEnabledCheck: 'Attach on watch events',
  blocksLabel: 'Context blocks',
  visualLabel: 'Visual mode',
  emptyBlocks: 'No context provider plugins active',
  slotLabel: 'Decision model',
  noneOption: 'None (off)',
  manageBtn: 'Manage models',
  saving: 'Saving…',
  saved: 'Saved.',
  modes: {
    off: 'No visual',
    screenshot: 'Screenshot (anchored)',
    recent_video: 'Recent replay (anchored)',
    decision_auto: 'Decisions auto',
  },
};

export const CONTEXT_ATTACH_TEXT: Readonly<Record<Language, ContextAttachText>> = {
  zh,
  'zh-Hant': { ...en, title: '對話上下文與附圖' },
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
