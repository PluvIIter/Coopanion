/**
 * 11-language UI strings for `core/webui/desktop-context-client.ts`.
 * Simplified Chinese (`zh`) is the primary maintained language for this fork.
 */
import type { ActivityScene, DesktopWatchKind, SceneRuleMode } from 'companion-context';
import type { FullLanguageTable } from './panel-helpers.ts';

export interface DesktopContextText {
  overviewTitle: string;
  overviewDesc: string;
  worldDeactivated: string;
  worldDeactivatedDesc: string;
  goToWorlds: string;
  pillLoading: string;
  pillPrivacy: string;
  pillDisabled: string;
  pillActive: (watchCount: number) => string;
  pillLoadFailed: string;
  loadFailed: (msg: string) => string;
  saveFailed: (msg: string) => string;
  rangeError: (label: string, min: number, max: number) => string;
  statScene: string;
  statForeground: string;
  statToday: string;
  statWatches: string;
  statMinutes: (min: number) => string;
  statWatchCount: (n: number) => string;
  statNone: string;
  scenes: Readonly<Record<ActivityScene, string>>;
  scenePrivacy: string;
  enabledLabel: string;
  enabledCheck: string;
  privacyLabel: string;
  privacyCheck: string;
  privacyHint: string;
  timelineLabel: string;
  timelineEmpty: string;
  timelineNow: string;
  timelineDurSec: (sec: number) => string;
  timelineDurMin: (min: number) => string;
  timelineBrowserPrefix: (browser: string, title: string) => string;

  watchesTitle: string;
  watchesDesc: string;
  watchesEnabledLabel: string;
  watchesEnabledCheck: string;
  allowSelfLabel: string;
  allowSelfCheck: string;
  allowSelfHint: string;
  watchShotLabel: string;
  watchShotCheck: string;
  visionMissingHint: string;
  openVisionBtn: string;
  activeWatchesLabel: string;
  activeWatchesEmpty: string;
  originUser: string;
  originSelf: string;
  shotChip: string;
  repeatChip: string;
  watchRemainMin: (min: number) => string;
  watchCancelBtn: string;
  watchClearAllBtn: string;
  watchMaxLabel: string;
  watchTtlLabel: string;
  watchCooldownLabel: string;
  unitHours: string;
  unitSec: string;
  unitMin: string;
  unitEntries: string;
  unitCount: string;
  watchKinds: Readonly<Record<DesktopWatchKind, string>>;

  sourcesTitle: string;
  sourcesDesc: string;
  trackWindowsLabel: string;
  trackWindowsCheck: string;
  trackBrowserLabel: string;
  trackBrowserCheck: string;
  fgInjectLabel: string;
  fgInjectCheck: string;
  fgInjectHint: string;
  touchShotLabel: string;
  touchShotCheck: string;
  habitLabel: string;
  habitCheck: string;
  habitHintNoMem: string;
  habitHintStatus: (pending: string | null, last: string | null) => string;
  timingFoldTitle: string;
  timingFoldDesc: string;
  minDwellLabel: string;
  timelineWinLabel: string;
  maxEntriesLabel: string;

  policyTitle: string;
  policyDesc: string;
  sensLabel: string;
  sensPlaceholder: string;
  sensAddBtn: string;
  sensEmpty: string;
  sensHint: string;
  sensDeleteTitle: (pat: string) => string;
  afkLabel: string;
  afkCheck: string;
  afkMinutesLabel: string;
  afkHint: string;
  rulesLabel: string;
  rulesPlaceholder: string;
  rulesAddBtn: string;
  rulesEmpty: string;
  rulesHint: string;
  deleteBtn: string;
  ruleModes: Readonly<Record<SceneRuleMode, string>>;
}

const ZH_TEXT: DesktopContextText = {
  overviewTitle: '桌面感知与关注',
  overviewDesc: '统一管理桌面窗口感知、浏览器标题、活动轨迹与自主事件订阅；所有扩展共享同一份隐私与场景规则。',
  worldDeactivated: '扩展已停用',
  worldDeactivatedDesc: '「桌面感知」扩展当前处于停用状态，不会读取前台窗口、记录活动轨迹或触发事件订阅。',
  goToWorlds: '前往 World 管理启用',
  pillLoading: '读取中',
  pillPrivacy: '隐私静默',
  pillDisabled: '已关闭',
  pillActive: (n) => (n > 0 ? `运行中 · ${n} 条关注` : '运行中'),
  pillLoadFailed: '读取失败',
  loadFailed: (msg) => `读取桌面感知状态失败：${msg}`,
  saveFailed: (msg) => `保存失败：${msg}`,
  rangeError: (label, min, max) => `${label}须在 ${min}–${max} 之间`,
  statScene: '当前场景',
  statForeground: '当前前台',
  statToday: '今日活跃',
  statWatches: '活跃关注',
  statMinutes: (min) => `${min} 分钟`,
  statWatchCount: (n) => `${n} 条`,
  statNone: '暂无',
  scenes: {
    deep_work: '专注/工作',
    entertainment_game: '游戏/娱乐',
    casual: '日常',
    away: '离席',
  },
  scenePrivacy: '隐私静默',
  enabledLabel: '桌面感知',
  enabledCheck: '启用桌面感知与活动轨迹记录',
  privacyLabel: '全局隐私模式',
  privacyCheck: '开启隐私模式（统一暂停所有扩展的窗口读取、轨迹、订阅与截屏）',
  privacyHint: '开启后，桌面感知、主动陪伴、屏幕视觉与后台环形录屏将同步进入静默状态。',
  timelineLabel: '近期轨迹',
  timelineEmpty: '暂未记录到达到最小停留时长的窗口活动。',
  timelineNow: '现在',
  timelineDurSec: (sec) => `${sec} 秒`,
  timelineDurMin: (min) => `${min} 分钟`,
  timelineBrowserPrefix: (browser, title) => `${browser} · 网页「${title}」`,

  watchesTitle: 'Coo 正在关注（事件订阅）',
  watchesDesc: '等待阶段零模型开销；满足条件时才唤醒 Coo 判断是否开口。你可以随时查看、取消或限制自主订阅。',
  watchesEnabledLabel: '事件订阅',
  watchesEnabledCheck: '允许创建桌面事件订阅',
  allowSelfLabel: '自主订阅',
  allowSelfCheck: '允许 Coo 根据语境自主发起关注（关闭后仅响应你明确委托的订阅）',
  allowSelfHint: '自主订阅触发时会遵守免打扰时段、冷却间隔，并在不适合打扰时保持安静。',
  watchShotLabel: '触发附带截屏',
  watchShotCheck: '允许订阅在触发瞬间附带一张当前屏幕截图',
  visionMissingHint: '需先在「屏幕视觉」中启用按需截屏后生效。',
  openVisionBtn: '前往屏幕视觉',
  activeWatchesLabel: '活跃列表',
  activeWatchesEmpty: '当前没有活跃的事件订阅。',
  originUser: '你委托的',
  originSelf: 'Coo 自主关注',
  shotChip: '附带截屏',
  repeatChip: '重复',
  watchRemainMin: (min) => `剩余约 ${min} 分钟`,
  watchCancelBtn: '取消',
  watchClearAllBtn: '清空全部',
  watchMaxLabel: '最大活跃数',
  watchTtlLabel: '默认有效期',
  watchCooldownLabel: '触发冷却',
  unitHours: '小时',
  unitSec: '秒',
  unitMin: '分钟',
  unitEntries: '条',
  unitCount: '个',
  watchKinds: {
    app_opened: '打开应用',
    app_closed: '关闭应用',
    window_focus: '切到窗口',
    window_dwell: '窗口停留',
    scene_change: '场景变化',
    idle_for: '持续空闲',
    user_return: '离开归来',
  },

  sourcesTitle: '感知源与习惯沉淀',
  sourcesDesc: '按需控制 Coo 能看到哪些信息，以及是否将每日汇总写入长期 Memory。',
  trackWindowsLabel: '活动轨迹',
  trackWindowsCheck: '记录去抖后的窗口切换轨迹与每日统计',
  trackBrowserLabel: '网页标题',
  trackBrowserCheck: '从浏览器窗口标题解析当前网页名称',
  fgInjectLabel: '顺带注入',
  fgInjectCheck: '对话与互动时附带当前前台与近期轨迹（零额外唤醒）',
  fgInjectHint: '仅在你发消息、语音或轻触桌宠时附带简明文本上下文。',
  touchShotLabel: '轻触附带截屏',
  touchShotCheck: '轻触或拖动桌宠时附带当前屏幕截图',
  habitLabel: '习惯沉淀',
  habitCheck: '每日将桌面活跃摘要沉淀至长期 Memory（不含原始标题明细）',
  habitHintNoMem: '当前未启用「情感与记忆」扩展，摘要沉淀暂不会写入。',
  habitHintStatus: (pending, last) => {
    if (last) return `最近已沉淀：${last}。`;
    if (pending) return `待沉淀日期：${pending}（将在后台自动写入）。`;
    return '每日仅写入汇总时长、活跃时段与常用软件，不保存逐条网页标题。';
  },
  timingFoldTitle: '轨迹采样参数',
  timingFoldDesc: '修改数值后按回车或移开焦点即自动保存。',
  minDwellLabel: '最小停留过滤',
  timelineWinLabel: '注入时间窗口',
  maxEntriesLabel: '最多注入条数',

  policyTitle: '隐私、离席与场景规则（唯一真源）',
  policyDesc: '这里的规则统一作用于「桌面感知」「主动陪伴」与「屏幕视觉」，无需在多处重复填写。',
  sensLabel: '自定义敏感词',
  sensPlaceholder: '填写要避让的窗口关键词（例如：工资表 / 机密）',
  sensAddBtn: '添加',
  sensEmpty: '暂未添加自定义敏感词（内置密码、网银、支付与无痕窗口规则已默认生效）',
  sensHint: '命中内置或自定义关键词的窗口会被跳过，不记录标题、不触发订阅、不截屏且暂停环形录屏。',
  sensDeleteTitle: (pat) => `删除「${pat}」`,
  afkLabel: '离席判定',
  afkCheck: '无键鼠与手柄操作达到阈值后判定为离席',
  afkMinutesLabel: '离席阈值',
  afkHint: '离席期间主动陪伴将延后，后台环形录屏也会自动暂停。',
  rulesLabel: '场景分类规则',
  rulesPlaceholder: '进程或标题关键词（例如：Blender / steam）',
  rulesAddBtn: '添加',
  rulesEmpty: '暂未添加自定义场景规则（使用内置常见应用识别）。',
  rulesHint: '匹配优先级高于内置识别：可指定某应用属于游戏/娱乐、专注/工作、日常或忽略。',
  deleteBtn: '删除',
  ruleModes: {
    entertainment_game: '游戏/娱乐',
    deep_work: '专注/工作',
    casual: '日常',
    ignore: '忽略',
  },
};

export const DESKTOP_CONTEXT_TEXT: FullLanguageTable<DesktopContextText> = {
  zh: ZH_TEXT,
  'zh-Hant': ZH_TEXT,
  en: ZH_TEXT,
  ja: ZH_TEXT,
  ko: ZH_TEXT,
  fr: ZH_TEXT,
  de: ZH_TEXT,
  'es-419': ZH_TEXT,
  'pt-BR': ZH_TEXT,
  it: ZH_TEXT,
  ru: ZH_TEXT,
};
