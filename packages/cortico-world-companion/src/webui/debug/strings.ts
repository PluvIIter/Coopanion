import type { Language } from 'cortico/core/language.ts';

export interface DebugStrings {
  triggerTitle: string;
  triggerDesc: string;
  loading: string;
  refreshBtn: string;
  autoRefreshCheck: string;
  previewBtn: string;
  triggerNowBtn: string;
  resetBreakerBtn: string;
  previewRunning: string;
  previewNoModel: string;
  previewCircuitOpen: string;
  pvAction: string;
  pvScore: string;
  pvFrames: string;
  pvPet: string;
  pvVisual: string;
  pvBlocks: string;
  pvLatency: string;
  pvNone: string;
  driverDecision: string;
  driverRule: string;
  modelReady: string;
  modelMissing: string;
  breakerOpen: (sec: number) => string;
  privacyOn: string;
  quietOn: string;
  dndOn: string;
  voiceOn: string;
  busyOn: string;
  cannotDeliver: string;
  petQuietOn: string;
  stateTitle: string;
  stateDesc: string;
  kScene: string;
  kDriver: string;
  kBudget: string;
  kHotChat: string;
  kFlags: string;
  kPendingTurn: string;
  kPendingTransition: string;
  kTriggerQueue: string;
  kLastDispatch: string;
  kMinSilence: string;
  kMicroCd: string;
  kGameHb: string;
  kNormHb: string;
  kBreakProgress: string;
  kAwayAccum: string;
  kBackoff: string;
  kLastActivity: string;
  kLastEval: string;
  kPauseState: string;
  kWaitState: string;
  resumePauseBtn: string;
  cancelWaitBtn: string;
  secPromises: string;
  promisesEmpty: string;
  removePromiseBtn: string;
  envTitle: string;
  envDesc: string;
  secDesktop: string;
  secVision: string;
  secOs: string;
  secWatches: string;
  secTimeline: string;
  secNotifications: string;
  secDialogue: string;
  kRawFg: string;
  kSanitizedFg: string;
  kSensitive: string;
  kBrowser: string;
  kInput: string;
  kBurstPause: string;
  kVisionCaps: string;
  kVisionRings: string;
  kVisionRecorder: string;
  kVisionArchive: string;
  kOsPlatform: string;
  kOsMedia: string;
  kOsAudioBattery: string;
  kOsClipboard: string;
  watchesEmpty: string;
  cancelWatchBtn: string;
  timelineEmpty: string;
  notifEmpty: string;
  dialogueEmpty: string;
  ledgerTitle: string;
  ledgerEmpty: string;
  logsTitle: string;
  logsDesc: string;
  srcAll: string;
  srcProactive: string;
  srcRouter: string;
  srcDiagnostic: string;
  srcProbe: string;
  filterAll: string;
  filterSpeak: string;
  filterReact: string;
  filterRouted: string;
  filterSilent: string;
  filterBlocked: string;
  filterError: string;
  clearLogsBtn: string;
  logsEmpty: string;
  logsLoadFail: (err: string) => string;
  logsClearFail: (err: string) => string;
  loadFailed: (err: string) => string;
  disabledLabel: string;
  noneLabel: string;
  yesLabel: string;
  noLabel: string;
}

const zh: DebugStrings = {
  triggerTitle: '运行概览与手动触发',
  triggerDesc: '集中查看引擎状态、环境感知快照、计时器、触达记录与决策模型调用日志。',
  loading: '读取中…',
  refreshBtn: '立即刷新',
  autoRefreshCheck: '每 3 秒自动刷新',
  previewBtn: '预览评估',
  triggerNowBtn: '强制评估并投递',
  resetBreakerBtn: '重置熔断',
  previewRunning: '正在调用决策模型评估…',
  previewNoModel: '尚未启用决策模型，请在「决策大脑」页添加并启用。',
  previewCircuitOpen: '决策模型处于熔断冷却中，请稍候或重置熔断。',
  pvAction: '决策动作',
  pvScore: '评分明细',
  pvFrames: '采样帧',
  pvPet: '桌宠微反应',
  pvVisual: '主模型附图',
  pvBlocks: '附加环境块',
  pvLatency: '耗时与模型',
  pvNone: '无',
  driverDecision: '决策大脑驱动',
  driverRule: '规则模式驱动',
  modelReady: '决策模型就绪',
  modelMissing: '未启用决策模型',
  breakerOpen: (sec) => `熔断冷却 ${sec}s`,
  privacyOn: '隐私模式已开启',
  quietOn: '免打扰时段',
  dndOn: '专注勿扰',
  voiceOn: '语音中',
  busyOn: '主循环忙碌',
  cannotDeliver: '暂不可投递',
  petQuietOn: '桌宠静默中',
  stateTitle: '引擎状态与计时器',
  stateDesc: '主动陪伴调度状态、冷却倒计时、预算与 TriggerBus 队列。',
  kScene: '当前场景',
  kDriver: '驱动与预设',
  kBudget: '近 1 小时预算',
  kHotChat: '热聊窗口',
  kFlags: '运行标记',
  kPendingTurn: '待结束主动轮次',
  kPendingTransition: '待处理转折',
  kTriggerQueue: '触发队列',
  kLastDispatch: '最近派发 / 心跳',
  kMinSilence: '最小静默剩余',
  kMicroCd: '微反应冷却剩余',
  kGameHb: '游戏心跳倒计时',
  kNormHb: '日常心跳倒计时',
  kBreakProgress: '久坐累计',
  kAwayAccum: '离席累计',
  kBackoff: '失败退避剩余',
  kLastActivity: '最近互动时间',
  kLastEval: '最近一次评估',
  kPauseState: '口头暂停状态',
  kWaitState: '短时回看倒计时',
  resumePauseBtn: '立即恢复',
  cancelWaitBtn: '取消回看',
  secPromises: '活跃约定 (companion_promise)',
  promisesEmpty: '暂无活跃约定。',
  removePromiseBtn: '删除',
  envTitle: '当前感知环境快照',
  envDesc: '展示当前采集到的原始与脱敏前台、输入强度、视觉缓存、系统状态、活跃订阅与近期对话。',
  secDesktop: '桌面与输入感知',
  secVision: '屏幕视觉与录屏',
  secOs: '系统状态感知',
  secWatches: '活跃事件订阅',
  secTimeline: '近期桌面轨迹',
  secNotifications: '近期系统通知缓存',
  secDialogue: '近期对话上下文',
  kRawFg: '原始前台',
  kSanitizedFg: '脱敏前台',
  kSensitive: '敏感窗口命中',
  kBrowser: '浏览器解析',
  kInput: '输入强度快照',
  kBurstPause: '停手检测状态',
  kVisionCaps: '能力开关与视频支持',
  kVisionRings: '内存帧缓存与变化度',
  kVisionRecorder: '录屏运行状态',
  kVisionArchive: '磁盘截图留档',
  kOsPlatform: '平台与助手状态',
  kOsMedia: '正在播放媒体',
  kOsAudioBattery: '音量与电量',
  kOsClipboard: '剪贴板预览',
  watchesEmpty: '暂无活跃事件订阅。',
  cancelWatchBtn: '取消订阅',
  timelineEmpty: '暂无轨迹记录。',
  notifEmpty: '暂无通知缓存。',
  dialogueEmpty: '暂无近期对话记录。',
  ledgerTitle: '近期主动触达与微反应记录',
  ledgerEmpty: '暂无触达或微反应记录。',
  logsTitle: '决策模型调用日志',
  logsDesc: '保留最近 100 条本地门控拦截与远端决策模型调用记录，点击任意一条展开详情。',
  srcAll: '全部来源',
  srcProactive: '主动观察',
  srcRouter: '聊天路由',
  srcDiagnostic: '预览诊断',
  srcProbe: '连通测试',
  filterAll: '全部结果',
  filterSpeak: '触发开口',
  filterReact: '桌宠微反应',
  filterRouted: '对话路由',
  filterSilent: '保持安静',
  filterBlocked: '拦截跳过',
  filterError: '报错',
  clearLogsBtn: '清空日志',
  logsEmpty: '暂无调用日志。',
  logsLoadFail: (e) => `日志读取失败：${e}`,
  logsClearFail: (e) => `日志清空失败：${e}`,
  loadFailed: (e) => `状态读取失败：${e}`,
  disabledLabel: '已关闭',
  noneLabel: '无',
  yesLabel: '是',
  noLabel: '否',
};

const en: DebugStrings = {
  triggerTitle: 'Live Overview & Manual Trigger',
  triggerDesc: 'Inspect engine state, perceived environment snapshots, timers, outreach ledger, and Decision Model call logs.',
  loading: 'Loading…',
  refreshBtn: 'Refresh now',
  autoRefreshCheck: 'Auto-refresh every 3s',
  previewBtn: 'Preview evaluation',
  triggerNowBtn: 'Force evaluate & deliver',
  resetBreakerBtn: 'Reset breaker',
  previewRunning: 'Calling Decision Model…',
  previewNoModel: 'No Decision Model is enabled. Add and activate one in Decision Brain.',
  previewCircuitOpen: 'Decision Model circuit breaker is cooling down. Wait or reset it.',
  pvAction: 'Action',
  pvScore: 'Score',
  pvFrames: 'Frames',
  pvPet: 'Pet reaction',
  pvVisual: 'Attached visual',
  pvBlocks: 'Context blocks',
  pvLatency: 'Latency & model',
  pvNone: 'none',
  driverDecision: 'Decision driver',
  driverRule: 'Rule driver',
  modelReady: 'Decision Model ready',
  modelMissing: 'No Decision Model',
  breakerOpen: (sec) => `Breaker open ${sec}s`,
  privacyOn: 'Privacy mode on',
  quietOn: 'Quiet hours',
  dndOn: 'Temporary DND',
  voiceOn: 'Voice active',
  busyOn: 'Main loop busy',
  cannotDeliver: 'Delivery blocked',
  petQuietOn: 'Pet quiet active',
  stateTitle: 'Engine State & Timers',
  stateDesc: 'Proactive scheduler state, cooldown countdowns, hourly budget, and TriggerBus queue.',
  kScene: 'Scene',
  kDriver: 'Driver & preset',
  kBudget: 'Hourly budget',
  kHotChat: 'Hot chat window',
  kFlags: 'Runtime flags',
  kPendingTurn: 'Pending proactive turn',
  kPendingTransition: 'Pending transition',
  kTriggerQueue: 'Trigger queue',
  kLastDispatch: 'Last dispatch / heartbeat',
  kMinSilence: 'Min silence left',
  kMicroCd: 'Micro-reaction cooldown',
  kGameHb: 'Game heartbeat',
  kNormHb: 'Normal heartbeat',
  kBreakProgress: 'Continuous active',
  kAwayAccum: 'Away elapsed',
  kBackoff: 'Backoff left',
  kLastActivity: 'Last timestamps',
  kLastEval: 'Last decision eval',
  kPauseState: 'User pause',
  kWaitState: 'Scheduled wait',
  resumePauseBtn: 'Resume now',
  cancelWaitBtn: 'Cancel wait',
  secPromises: 'Active promises',
  promisesEmpty: 'No active promises.',
  removePromiseBtn: 'Remove',
  envTitle: 'Perceived Environment Snapshot',
  envDesc: 'Raw and sanitized foreground, input intensity, vision ring/archive stats, OS sensors, active watches, and recent dialogue.',
  secDesktop: 'Desktop & Input',
  secVision: 'Screen Vision & Replay',
  secOs: 'OS Sensors',
  secWatches: 'Active Desktop Watches',
  secTimeline: 'Recent Timeline',
  secNotifications: 'Recent Notifications Cache',
  secDialogue: 'Recent Dialogue Buffer',
  kRawFg: 'Raw foreground',
  kSanitizedFg: 'Sanitized foreground',
  kSensitive: 'Sensitive hit',
  kBrowser: 'Browser parse',
  kInput: 'Input intensity',
  kBurstPause: 'Burst-pause state',
  kVisionCaps: 'Capabilities & video support',
  kVisionRings: 'RAM rings & visual delta',
  kVisionRecorder: 'Recorder status',
  kVisionArchive: 'Snapshot archive',
  kOsPlatform: 'Platform & helper',
  kOsMedia: 'Media playing',
  kOsAudioBattery: 'Audio & battery',
  kOsClipboard: 'Clipboard preview',
  watchesEmpty: 'No active watches.',
  cancelWatchBtn: 'Cancel watch',
  timelineEmpty: 'No timeline entries.',
  notifEmpty: 'No cached notifications.',
  dialogueEmpty: 'No recent dialogue.',
  ledgerTitle: 'Recent Outreach & Micro-Reactions',
  ledgerEmpty: 'No outreach or micro-reactions yet.',
  logsTitle: 'Decision Model Call Logs',
  logsDesc: 'Recent 100 local gates and remote Decision Model calls. Click an entry to expand details.',
  srcAll: 'All sources',
  srcProactive: 'Proactive',
  srcRouter: 'Chat router',
  srcDiagnostic: 'Diagnostic',
  srcProbe: 'Probe',
  filterAll: 'All outcomes',
  filterSpeak: 'Speak',
  filterReact: 'React only',
  filterRouted: 'Routed',
  filterSilent: 'Silent',
  filterBlocked: 'Blocked',
  filterError: 'Error',
  clearLogsBtn: 'Clear logs',
  logsEmpty: 'No call logs yet.',
  logsLoadFail: (e) => `Failed to load logs: ${e}`,
  logsClearFail: (e) => `Failed to clear logs: ${e}`,
  loadFailed: (e) => `Failed to load debug snapshot: ${e}`,
  disabledLabel: 'off',
  noneLabel: 'none',
  yesLabel: 'yes',
  noLabel: 'no',
};

const zhHant: DebugStrings = {
  ...en,
  triggerTitle: '執行概覽與手動觸發',
  refreshBtn: '立即重新整理',
  autoRefreshCheck: '每 3 秒自動重新整理',
  previewBtn: '預覽評估',
  triggerNowBtn: '強制評估並投遞',
  resetBreakerBtn: '重設熔斷',
  stateTitle: '引擎狀態與計時器',
  envTitle: '目前感知環境快照',
  ledgerTitle: '近期主動觸達與微反應紀錄',
  logsTitle: '決策模型呼叫日誌',
  logsDesc: '保留最近 100 筆本地攔截與遠端決策模型呼叫紀錄，點擊展開詳情。',
  clearLogsBtn: '清空日誌',
  cancelWatchBtn: '取消訂閱',
};

const TABLE: Record<Language, DebugStrings> = {
  zh,
  'zh-Hant': zhHant,
  en,
  ja: { ...en, triggerTitle: '動作概要と手動トリガー', stateTitle: 'エンジン状態とタイマー', envTitle: '感知環境スナップショット', ledgerTitle: '最近の声かけと反応', logsTitle: '判断モデル呼び出しログ' },
  ko: { ...en, triggerTitle: '실행 개요 및 수동 트리거', stateTitle: '엔진 상태 및 타이머', envTitle: '감지 환경 스냅샷', ledgerTitle: '최근 선제 대화 및 반응', logsTitle: '결정 모델 호출 로그' },
  fr: { ...en, triggerTitle: 'Aperçu et déclenchement manuel', stateTitle: 'État du moteur et minuteurs', envTitle: 'Instantané de l’environnement', ledgerTitle: 'Interventions récentes', logsTitle: 'Journaux du modèle de décision' },
  de: { ...en, triggerTitle: 'Übersicht & manueller Trigger', stateTitle: 'Engine-Status & Timer', envTitle: 'Umgebungs-Snapshot', ledgerTitle: 'Letzte Aktivitäten', logsTitle: 'Entscheidungsmodell-Protokolle' },
  'es-419': { ...en, triggerTitle: 'Resumen y disparo manual', stateTitle: 'Estado del motor y temporizadores', envTitle: 'Instantánea del entorno', ledgerTitle: 'Interacciones recientes', logsTitle: 'Registros del modelo de decisión' },
  'pt-BR': { ...en, triggerTitle: 'Visão geral e disparo manual', stateTitle: 'Estado do motor e temporizadores', envTitle: 'Instantâneo do ambiente', ledgerTitle: 'Interações recentes', logsTitle: 'Logs do modelo de decisão' },
  it: { ...en, triggerTitle: 'Panoramica e attivazione manuale', stateTitle: 'Stato motore e timer', envTitle: 'Istantanea ambiente', ledgerTitle: 'Azioni recenti', logsTitle: 'Log del modello decisionale' },
  ru: { ...en, triggerTitle: 'Обзор и ручной запуск', stateTitle: 'Состояние движка и таймеры', envTitle: 'Снимок окружения', ledgerTitle: 'Недавние действия', logsTitle: 'Журнал вызовов модели решений' },
};

export function debugText(lang: Language | undefined): DebugStrings {
  return TABLE[lang ?? 'zh'] ?? en;
}
