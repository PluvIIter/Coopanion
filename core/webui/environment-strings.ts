/** Localized strings for the unified `world:environment` console panel. */
import type { Language } from 'cortico/core/language.ts';

export interface EnvironmentStrings {
  worldDeactivated: string;
  worldDeactivatedDesc: string;
  goToWorlds: string;
  guardrailsTitle: string;
  guardrailsPrivacyOn: string;
  guardrailsPrivacyOff: string;
  guardrailsQuietHours: (start: number, end: number) => string;
  guardrailsQuietOff: string;
  goToHabits: string;
  tabSensing: string;
  tabVision: string;
  tabRules: string;
  tabLive: string;
  // Tab 1: Sensing
  sensingTitle: string;
  sensingAdvTitle: string;
  statusLoading: string;
  statusOn: string;
  statusOff: string;
  statusPrivacy: string;
  enabledLabel: string;
  enabledCheck: string;
  trackWindowsLabel: string;
  trackWindowsCheck: string;
  trackBrowserLabel: string;
  trackBrowserCheck: string;
  fgInjectionLabel: string;
  fgInjectionCheck: string;
  fgInjectionHint: string;
  touchVisualLabel: string;
  touchVisualCheck: string;
  touchVisualHint: string;
  habitSummaryLabel: string;
  habitSummaryCheck: string;
  habitSummaryHint: string;
  minDwellLabel: string;
  timelineWindowLabel: string;
  maxEntriesLabel: string;
  afkDeferLabel: string;
  afkDeferCheck: string;
  afkMinutesLabel: string;
  // Tab 2: Vision
  visionTitle: string;
  visionAdvTitle: string;
  visionTestLabel: string;
  visionSensingOffNote: string;
  screenVisionLabel: string;
  screenVisionCheck: string;
  smartVisualAttachLabel: string;
  smartVisualAttachCheck: string;
  smartVisualAttachHint: string;
  rollingVideoLabel: string;
  rollingVideoCheck: string;
  videoDurationLabel: string;
  videoRetentionLabel: string;
  videoFpsLabel: string;
  jpegQualityLabel: string;
  snapshotArchiveLabel: string;
  snapshotArchiveCheck: string;
  snapshotIntervalLabel: string;
  snapshotMaxCountLabel: string;
  snapshotArchiveCountLabel: string;
  snapshotArchiveStats: (count: number, mb: string) => string;
  snapshotArchiveEmpty: string;
  clearSnapshotsBtn: string;
  clearSnapshotsConfirm: string;
  imagesUnit: string;
  recorderStateLabel: string;
  recorderRunning: string;
  recorderPaused: (reason: string) => string;
  recorderIdle: string;
  recorderError: (err: string) => string;
  videoCapabilityNative: string;
  videoCapabilityKeyframes: string;
  testShotBtn: string;
  testClipBtn: string;
  testShotOk: (w: number, h: number, kb: number) => string;
  testClipVideoOk: (sec: number, kb: number) => string;
  testClipFramesOk: (count: number, sec: number) => string;
  testFail: (err: string) => string;
  // Tab 2: Rules & Blocklist
  sensitiveTitle: string;
  sensitiveDesc: string;
  sensitivePlaceholder: string;
  addBtn: string;
  removeBtn: string;
  sensitiveEmpty: string;
  rulesTitle: string;
  rulesDesc: string;
  rulePatternPlaceholder: string;
  ruleEmpty: string;
  modeGame: string;
  modeWork: string;
  modeCasual: string;
  modeIgnore: string;
  // Tab 3: Live & Watches
  liveTitle: string;
  liveDesc: string;
  statScene: string;
  statApp: string;
  statWatches: string;
  statToday: string;
  sceneGame: string;
  sceneWork: string;
  sceneCasual: string;
  sceneAway: string;
  watchesTitle: string;
  watchesDesc: string;
  watchesAdvTitle: string;
  watchesActiveHeading: string;
  watchesEnabledLabel: string;
  watchesEnabledCheck: string;
  selfWatchesLabel: string;
  selfWatchesCheck: string;
  selfWatchesHint: string;
  watchShotLabel: string;
  watchShotCheck: string;
  maxWatchesLabel: string;
  maxPermanentWatchesLabel: string;
  defaultTtlLabel: string;
  watchCooldownLabel: string;
  clearWatchesBtn: string;
  clearWatchesConfirm: string;
  watchesEmpty: string;
  watchOriginUser: string;
  watchOriginSelf: string;
  watchOnce: string;
  watchRepeat: string;
  watchPermanent: string;
  watchDelayBadge: (sec: number) => string;
  watchShotBadge: string;
  watchExpiresIn: (min: number) => string;
  watchFired: (n: number) => string;
  cancelWatchBtn: string;
  timelineTitle: string;
  timelineEmpty: string;
  minutesUnit: string;
  secondsUnit: string;
  hoursUnit: string;
  entriesUnit: string;
  fpsUnit: string;
  saveFailed: (msg: string) => string;
  syncFailed: (msg: string) => string;
}

const zh: EnvironmentStrings = {
  worldDeactivated: '环境感知扩展已停用',
  worldDeactivatedDesc: '启用后可配置桌面感知、屏幕视觉、敏感窗口屏蔽和自主事件订阅。',
  goToWorlds: '前往 World 列表启用',
  guardrailsTitle: '全局护栏',
  guardrailsPrivacyOn: '隐私模式已开启（已暂停感知与视觉）',
  guardrailsPrivacyOff: '隐私模式未开启',
  guardrailsQuietHours: (s, e) => `免打扰 ${String(s).padStart(2, '0')}:00–${String(e).padStart(2, '0')}:00`,
  guardrailsQuietOff: '免打扰已关闭',
  goToHabits: '前往「习惯」修改',
  tabSensing: '桌面感知',
  tabVision: '屏幕视觉',
  tabRules: '规则与屏蔽',
  tabLive: '事件与实时',
  sensingTitle: '窗口与行为感知',
  sensingAdvTitle: '高级配置',
  statusLoading: '加载中…',
  statusOn: '运行中',
  statusOff: '已暂停',
  statusPrivacy: '隐私暂停',
  enabledLabel: '感知总开关',
  enabledCheck: '启用桌面环境感知',
  trackWindowsLabel: '活动轨迹',
  trackWindowsCheck: '记录近期应用切换轨迹与今日统计',
  trackBrowserLabel: '网页标题',
  trackBrowserCheck: '识别浏览器当前标签页标题',
  fgInjectionLabel: '对话附带前台',
  fgInjectionCheck: '发消息或互动唤醒 Coo 时附带前台应用与近期轨迹',
  fgInjectionHint: '隐私模式或敏感窗口命中时跳过。',
  touchVisualLabel: '互动附带截屏',
  touchVisualCheck: '戳、摸或拎起桌宠直接唤醒 Coo 时附带当前截图',
  touchVisualHint: '需开启「按需截屏」。',
  habitSummaryLabel: '每日习惯摘要',
  habitSummaryCheck: '每天生成脱敏桌面习惯摘要供长期记忆按需读取',
  habitSummaryHint: '仅汇总时长与时段，不含原始标题。',
  minDwellLabel: '防抖驻留',
  timelineWindowLabel: '轨迹时间窗',
  maxEntriesLabel: '轨迹条数上限',
  afkDeferLabel: '离席检测',
  afkDeferCheck: '长时间无键鼠与手柄操作时判定为离席',
  afkMinutesLabel: '离席阈值',
  visionTitle: '画面采集能力',
  visionAdvTitle: '采集与存储配置',
  visionTestLabel: '采集测试',
  visionSensingOffNote: '感知总开关已关闭，画面采集暂不生效。',
  screenVisionLabel: '按需截屏',
  screenVisionCheck: '允许 Coo 通过 look_screen 读取当前屏幕画面',
  smartVisualAttachLabel: '对话智能附图',
  smartVisualAttachCheck: '发消息时用决策模型判断是否直附截图或回放',
  smartVisualAttachHint: '需在下方选择决策模型。',
  rollingVideoLabel: '环形录屏',
  rollingVideoCheck: '在内存中保留最近若干秒的画面缓存（look_recent_video）',
  videoDurationLabel: '单段时长',
  videoRetentionLabel: '回溯保留',
  videoFpsLabel: '采集帧率',
  jpegQualityLabel: '画面质量',
  snapshotArchiveLabel: '定时截图留档',
  snapshotArchiveCheck: '按间隔保存屏幕截图到本地（排除出云备份）',
  snapshotIntervalLabel: '采集间隔',
  snapshotMaxCountLabel: '最大留存',
  snapshotArchiveCountLabel: '留档状态',
  snapshotArchiveStats: (count, mb) => `已留档 ${count} 张 · ${mb} MB`,
  snapshotArchiveEmpty: '暂无留档截图',
  clearSnapshotsBtn: '清空留档',
  clearSnapshotsConfirm: '确认删除本地全部定时截图留档吗？',
  imagesUnit: '张',
  recorderStateLabel: '录屏状态',
  recorderRunning: '正在录制到内存',
  recorderPaused: (reason) => `已暂停：${reason}`,
  recorderIdle: '未启用',
  recorderError: (err) => `录屏异常：${err}`,
  videoCapabilityNative: '当前模型支持原生视频回放',
  videoCapabilityKeyframes: '当前模型仅支持图片，自动抽取关键帧回放',
  testShotBtn: '测试截屏',
  testClipBtn: '测试回放缓存',
  testShotOk: (w, h, kb) => `截屏正常：${w}×${h}（${kb} KB）`,
  testClipVideoOk: (sec, kb) => `录像缓存正常：约 ${sec} 秒（${kb} KB）`,
  testClipFramesOk: (n, sec) => `关键帧缓存正常：${n} 张（约 ${sec} 秒）`,
  testFail: (err) => `测试失败：${err}`,
  sensitiveTitle: '敏感窗口屏蔽词',
  sensitiveDesc: '命中关键词时跳过记录、截屏、录屏与订阅。',
  sensitivePlaceholder: '输入进程名或窗口标题关键词…',
  addBtn: '添加',
  removeBtn: '移除',
  sensitiveEmpty: '暂无自定义屏蔽词（已内置密码管理器、支付与无痕窗口保护）。',
  rulesTitle: '场景分类规则',
  rulesDesc: '按进程或标题关键词覆盖自动场景分类。',
  rulePatternPlaceholder: '进程名或标题关键词，如 blender.exe',
  ruleEmpty: '暂无自定义场景规则。',
  modeGame: '游戏/娱乐',
  modeWork: '专注/工作',
  modeCasual: '日常',
  modeIgnore: '忽略',
  liveTitle: '当前状态',
  liveDesc: '经隐私与屏蔽词过滤后的实时环境摘要。',
  statScene: '当前场景',
  statApp: '前台应用',
  statWatches: '活跃订阅',
  statToday: '今日记录',
  sceneGame: '游戏/娱乐',
  sceneWork: '专注/工作',
  sceneCasual: '日常',
  sceneAway: '离席',
  watchesTitle: '桌面事件订阅',
  watchesDesc: '自主订阅独立于主动陪伴，遵守全局免打扰。',
  watchesAdvTitle: '订阅限制与冷却',
  watchesActiveHeading: '当前活跃订阅',
  watchesEnabledLabel: '订阅总开关',
  watchesEnabledCheck: '启用桌面事件订阅工具（desktop_watch_*）',
  selfWatchesLabel: '自主关注',
  selfWatchesCheck: '允许 Coo 主动设置 self_initiated 观察点',
  selfWatchesHint: '关闭后仅允许用户委托订阅。',
  watchShotLabel: '触发附图',
  watchShotCheck: '允许事件触发时按需附带一张当前截屏',
  maxWatchesLabel: '活跃上限',
  maxPermanentWatchesLabel: '长期订阅上限',
  defaultTtlLabel: '默认有效期',
  watchCooldownLabel: '自主触发冷却',
  clearWatchesBtn: '清空全部订阅',
  clearWatchesConfirm: '确认取消当前全部活跃的桌面事件订阅吗？',
  watchesEmpty: '当前没有活跃的桌面事件订阅。',
  watchOriginUser: '用户委托',
  watchOriginSelf: 'Coo 自主',
  watchOnce: '一次性',
  watchRepeat: '重复',
  watchPermanent: '长期',
  watchDelayBadge: (sec) => `延时 ${sec} 秒`,
  watchShotBadge: '附图',
  watchExpiresIn: (min) => `剩余 ${min} 分钟`,
  watchFired: (n) => `已触发 ${n} 次`,
  cancelWatchBtn: '取消',
  timelineTitle: '近期轨迹',
  timelineEmpty: '暂无近期活动记录。',
  minutesUnit: '分钟',
  secondsUnit: '秒',
  hoursUnit: '小时',
  entriesUnit: '条',
  fpsUnit: '帧/秒',
  saveFailed: (msg) => `保存失败：${msg}`,
  syncFailed: (msg) => `状态刷新失败：${msg}`,
};

const en: EnvironmentStrings = {
  ...zh,
  worldDeactivated: 'Environment World is deactivated',
  worldDeactivatedDesc: 'Enable it to configure desktop sensing, screen vision, sensitive window blocklists, and event watches.',
  goToWorlds: 'Open World list',
  guardrailsTitle: 'Global guardrails',
  guardrailsPrivacyOn: 'Privacy mode ON (sensing & vision paused)',
  guardrailsPrivacyOff: 'Privacy mode OFF',
  guardrailsQuietHours: (s, e) => `Quiet ${String(s).padStart(2, '0')}:00–${String(e).padStart(2, '0')}:00`,
  guardrailsQuietOff: 'Quiet hours off',
  goToHabits: 'Edit in Habits',
  tabSensing: 'Sensing',
  tabVision: 'Vision',
  tabRules: 'Rules',
  tabLive: 'Live & Watches',
  sensingTitle: 'Desktop Sensing',
  sensingAdvTitle: 'Advanced',
  visionTitle: 'Screen Vision',
  visionAdvTitle: 'Capture & storage parameters',
  visionTestLabel: 'Capture test',
  visionSensingOffNote: 'Desktop sensing is off; screen capture is paused.',
  smartVisualAttachLabel: 'Smart visual attach',
  smartVisualAttachCheck: 'Use the Decision model to attach screenshot/replay on user messages',
  smartVisualAttachHint: 'Select a Decision model below.',
  sensitiveTitle: 'Sensitive Window Keywords',
  rulesTitle: 'Scene Classification Rules',
  liveTitle: 'Live Status',
  watchesTitle: 'Desktop Event Watches',
  watchesAdvTitle: 'Watch limits & cooldown',
  watchesActiveHeading: 'Active watches',
  timelineTitle: 'Recent Timeline',
};

export const ENVIRONMENT_TEXT: Readonly<Record<Language, EnvironmentStrings>> = {
  zh,
  en,
  'zh-Hant': zh,
  ja: en,
  ko: en,
  fr: en,
  de: en,
  'es-419': en,
  'pt-BR': en,
  it: en,
  ru: en,
};
