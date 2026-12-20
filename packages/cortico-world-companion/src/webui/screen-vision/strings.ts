import type { Language } from 'cortico/core/language.ts';

export interface ScreenVisionText {
  title: string;
  desc: string;
  privacyNote: string;
  shotLabel: string;
  shotCheck: string;
  videoLabel: string;
  videoCheck: string;
  durLabel: string;
  retLabel: string;
  fpsLabel: string;
  archiveLabel: string;
  archiveCheck: string;
  intervalLabel: string;
  maxCountLabel: string;
  clearBtn: string;
  testShotBtn: string;
  testClipBtn: string;
  sensitiveLabel: string;
  saveSensitiveBtn: string;
  saving: string;
  saved: string;
}

const zh: ScreenVisionText = {
  title: '屏幕视觉',
  desc: '按需截屏、内存环形回放（自动锚定发言时刻）、定时截图留档与脉冲帧差。',
  privacyNote: '全局隐私模式已开启，画面采集已暂停。',
  shotLabel: '按需截屏',
  shotCheck: '允许 Coo 查看当前屏幕截图（look_screen）',
  videoLabel: '环形录屏',
  videoCheck: '在内存中保留近期回放（look_recent_video）',
  durLabel: '单段时长（秒）',
  retLabel: '保留时长（秒）',
  fpsLabel: '采样帧率（FPS）',
  archiveLabel: '定时留档',
  archiveCheck: '定期保存截图与窗口信息到磁盘（look_screen_archive）',
  intervalLabel: '留档间隔（秒）',
  maxCountLabel: '保留上限（张）',
  clearBtn: '清空留档',
  testShotBtn: '测试截屏',
  testClipBtn: '测试回放',
  sensitiveLabel: '敏感窗口屏蔽词（每行一个）',
  saveSensitiveBtn: '保存屏蔽词',
  saving: '正在保存…',
  saved: '已保存。',
};

const en: ScreenVisionText = {
  title: 'Screen Vision',
  desc: 'On-demand screenshots, anchored rolling RAM video buffer, periodic archive, and visual pulse frames.',
  privacyNote: 'Global privacy mode is on; screen capture is paused.',
  shotLabel: 'On-demand screenshot',
  shotCheck: 'Allow look_screen capture',
  videoLabel: 'Rolling replay',
  videoCheck: 'Keep recent RAM replay (look_recent_video)',
  durLabel: 'Clip duration (s)',
  retLabel: 'Retention (s)',
  fpsLabel: 'FPS',
  archiveLabel: 'Snapshot archive',
  archiveCheck: 'Periodically save screenshots (look_screen_archive)',
  intervalLabel: 'Interval (s)',
  maxCountLabel: 'Max count',
  clearBtn: 'Clear archive',
  testShotBtn: 'Test shot',
  testClipBtn: 'Test clip',
  sensitiveLabel: 'Sensitive keywords (one per line)',
  saveSensitiveBtn: 'Save keywords',
  saving: 'Saving…',
  saved: 'Saved.',
};

export const SCREEN_VISION_TEXT: Readonly<Record<Language, ScreenVisionText>> = {
  zh,
  'zh-Hant': { ...en, title: '螢幕視覺' },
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
