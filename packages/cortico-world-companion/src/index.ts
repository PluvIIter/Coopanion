export {
  COMPANION_WORLD_ID,
  CompanionWorld,
  companionWorldDefinition,
  type CompanionLegacyContextSeed,
  type CompanionWorldAssembly,
} from './world.ts';

export {
  DESKTOP_GET_TIMELINE_TOOL_DECL,
  DESKTOP_WATCH_ADD_TOOL_DECL,
  DESKTOP_WATCH_CANCEL_TOOL_DECL,
  DESKTOP_WATCH_EVENT_TYPE,
  DESKTOP_WATCH_LIST_TOOL_DECL,
  DesktopContextWorld,
} from './context/desktop-context-module.ts';

export {
  OS_GET_STATUS_TOOL_DECL,
  OsSensorsWorld,
  defaultOsSensorsConfig,
  sanitizeOsSensorsConfig,
  type OsSensorsConfig,
  type OsSensorsStatusView,
} from './context/os-sensors-module.ts';

export {
  ClipboardWatcher,
  WinOsHelperClient,
  decodeXmlEntities,
  parseToastXml,
  readBatteryStatus,
  readRecentNotifications,
  sanitizeClipboardText,
  scrubNotificationText,
  shortAppName,
  type AudioEndpointSnapshot,
  type BatteryStatusSnapshot,
  type ClipboardSnapshot,
  type MediaPlaybackSnapshot,
  type ToastNotificationItem,
} from './sensors/win-sensors.ts';

export { createDesktopSensors } from './sensors/desktop-sensors.ts';

export {
  ScreenVisionController,
  VIDEO_FPS_MAX,
  VIDEO_RETENTION_DEFAULT,
  VIDEO_RETENTION_MAX,
  VIDEO_RETENTION_MIN,
  computeLumaDelta,
  defaultScreenVisionConfig,
  findSensitiveWindow,
  isSensitiveWindow,
  type RollingClipResult,
  type ScreenVisionConfig,
  type ScreenVisionTransport,
  type ScreenshotCaptureResult,
  type VisualPulseFrame,
} from './vision/screen-vision.ts';

export {
  ScreenSnapshotArchive,
  type LoadedSnapshotFrame,
  type ScreenSnapshotEntry,
  type SnapshotArchiveStats,
  type SnapshotQueryOptions,
} from './vision/screen-snapshot-archive.ts';

export {
  LOOK_RECENT_VIDEO_TOOL_DECL,
  LOOK_SCREEN_ARCHIVE_TOOL_DECL,
  LOOK_SCREEN_TOOL_DECL,
  ScreenVisionWorld,
  screenVisionWorldDefinition,
} from './vision/screen-vision-module.ts';

export {
  CONTEXT_ROUTER_WORLD_ID,
  ContextRouterWorld,
  DESKTOP_WATCH_EVENT_TYPE_REF,
  defaultContextRouterConfig,
  sanitizeContextRouterConfig,
  type ChatVisualPolicy,
  type ContextRouterConfig,
  type ContextRoutingOverride,
  type SimpleVisualPolicy,
} from './attach/context-router.ts';

export {
  PROACTIVE_EVENT_TYPE,
  ProactiveWorld,
} from './proactive/proactive-module.ts';

export { ModelsModule } from './models/models-module.ts';
export { createInternalCompanionBus, type InternalCompanionBus } from './internal-bus.ts';
