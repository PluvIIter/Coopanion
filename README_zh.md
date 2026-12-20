<!-- Owner: app/main.cjs, core/companion.ts, console/index.ts. -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.svg">
    <img src="assets/banner.svg" alt="Coopanion" width="806">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> ｜
  简体中文
</p>

<p align="center">
  <a href="https://github.com/Pal-AI-Lab/Coopanion">上游仓库：Pal-AI-Lab/Coopanion</a> ｜
  <a href="https://github.com/Pal-AI-Lab/Cortico">Cortico</a> ｜
  <a href="docs/DEVELOPMENT.md">开发文档</a> ｜
  <a href="LICENSE">AGPL-3.0</a>
</p>

本仓库是基于 [Pal-AI-Lab/Coopanion](https://github.com/Pal-AI-Lab/Coopanion) 的二次开发分支。原项目的基础功能、安装步骤、日常使用与常见问题请直接查看上游仓库；本文档仅说明本分支的新增内容、架构重构与行为变更。

## 包结构总览

| 包名 | 职责 |
| --- | --- |
| `packages/cortico-world-companion` | 统一的情感陪伴 World，提供「陪伴方式」「感知与隐私」「决策大脑与日志」三个设置标签页 |
| `packages/companion-runtime` | 决策 API 客户端、单模型池存储、内存环形决策日志（最近 100 条）、串行写入队列与宿主能力接口 |
| `packages/companion-context` | 隐私策略单一来源、场景分类、专注信号、活动轨迹与事件订阅 |
| `packages/companion-proactive` | 主动陪伴引擎（`DecisionRouter`、`RuleFallback`、`TriggerBus`、配置结构与活跃度预设） |
| `packages/companion-expression` | 去模板化提示词改写、口头禅监测、用户指令约束与行为复盘 |
| `packages/cortico-world-expression` | 表达护栏与复盘面板的独立 World 封装 |
| `packages/cortico-world-tts` | 流式语音播报 World（兼容 OpenAI 接口与 Edge-TTS），经宿主播放器播放并支持即时打断 |
| `packages/cortico-world-web-search` | 实时联网搜索 World（Gemini Google Search、DeepSeek/兼容接口、Tavily、Bocha、SearXNG）与带 SSRF 防护的网页读取 |
| `packages/cortico-world-pomodoro` | 番茄钟 World，提供专注锁信号与日/周统计 |
| `packages/cortico-world-webdav-sync` | 分层原子 WebDAV 备份与启动前恢复 World |
| `packages/cortico-world-desktop-pet` | 补充窗口物理碰撞、活跃窗口表面同步与定向微动作执行 |

`tests/plugin-isolation.test.ts` 约束各 World 包之间无跨插件依赖，且不向上引用 `core/` 或 `app/`。

## 情感陪伴（`cortico-world-companion`）

移除原有的多档位辅助模型槽位与静态勾选矩阵，改为单一全局决策模型与三个原生设置标签页（`packages/cortico-world-companion/src/webui/`）：

### 1. 陪伴方式（`companion`）

- **单驱动主动陪伴引擎**：支持 `auto`（决策模型优先，未配置时回退规则模式）与 `rule`（强制使用规则调度）。
- **预设与模式切换**：提供 `quiet`、`balanced`、`lively` 三档活跃度预设，以及持久化的通用/高级参数开关（`uiAdvancedMode`），在高级模式下开放全部决策与规则参数（`packages/companion-proactive/src/config.ts`）。
- **触发总线与节奏**：通过 `TriggerBus` 统一调度自适应心跳（高动态/游戏/视频/全屏使用 `gameHeartbeatSeconds`，常规桌面使用 `normalHeartbeatSeconds`）、16×9 亮度变化 `visual_spike` 探测、桌面切换事件与用户事件。
- **双尺度视觉采样**：同时向决策模型提供短间隔滚动帧（`shortFrameCount`）与长跨度归档帧（`longFrameCount`、`longSpanMinutes`）。
- **决策校准与保护**：
  - `parseDecisionAnswers`（`packages/companion-runtime/src/client.ts`）将 0 基评分（`0..4`）与对应概率键位统一归一至 `1..5`。
  - 置信度不足的 `speak` 判定可按条件降级为不唤醒主模型的 `react_only` 微动作。
  - `isUserBusy()`（`packages/cortico-world-companion/src/world.ts`）仅在语音活跃或主循环非空闲阶段返回忙碌，避免正常键鼠或游戏操作拦截主动心跳。
  - 同一静默等待窗口或预算耗尽窗口内重复触发的 `blocked / min_silence` 等本地门控日志仅记录一次。
- **聊天与互动上下文附带**（`packages/cortico-world-companion/src/attach/context-router.ts`）：
  - 画面策略分别配置发消息与语音（`decision_auto` / `screenshot` / `recent_video` / `off`）、互动桌宠与桌面事件订阅（`decision_auto` / `screenshot` / `off`）。
  - 文本上下文策略支持 `decision_auto`、`all_authorized`、`manual`（可分别勾选 `desktop.foreground`、`desktop.timeline`、`os.media`、`os.hardware`、`os.notifications`、`os.clipboard` 六项）与 `none`。
  - 选择 `decision_auto` 但未配置决策模型时，在决策日志写入 `blocked / no_decision_model`，并退回为仅附带前台窗口与正在播放媒体。

### 2. 感知与隐私（`perception`）

- 全局隐私总开关与敏感窗口黑名单，统一作用于屏幕视觉、桌面轨迹、系统感知与主动陪伴。
- 桌面活动轨迹、浏览器标签页标题解析、离席判定与 `desktop_watch_*` 自主事件订阅。
- 系统感知（Windows）：正在播放媒体状态、系统音量与电量、带屏蔽词过滤的近期通知摘要，以及仅保存在内存中的剪贴板摘录。
- 屏幕视觉：单帧截图、锚定用户对话轮次的内存滚动录像环与磁盘截图归档。

### 3. 决策大脑与日志（`brain`）

- 维护单一活跃决策模型配置（兼容 Decisions API，支持复用主模型 Gemini 密钥）。
- 展示 `DecisionLogStore` 内存环形缓冲（最近 100 条）中的实时调用日志，包含触发来源、所选上下文块、附带帧数、评分与概率分布、门控结果及耗时。

情感陪伴套件全部界面文案已同步至应用支持的 11 种语言。

## 窗口物理与定向微动作（`cortico-world-desktop-pet`）

- 新增窗口边缘与墙体碰撞及活跃窗口追踪（`packages/cortico-world-desktop-pet/web/kit/window-physics.js`）。
- 窗口表面状态（`onWindow`）独立于 `rememberPosition` 上报，并在页面断开连接时重置。
- 决策微动作支持 `walk_to`、`jump_to_window`、`jump_to_floor` 与 `keepExpr`；当 `cfg.roam === 'off'` 时，`performReaction()` 跳过 `move-intent` 位移指令，保留原地 `act` 表情动作。

## 隐私清理、代理与护栏

- **移除遥测与自动更新**：删除匿名使用统计上报与 GitHub 自动更新轮询，由 `tests/no-telemetry.test.ts` 守卫。
- **代理路由**（`core/socks5.ts`、`core/system-proxy.ts`）：动态跟随系统代理，并新增热生效的手动代理覆盖（支持 `http://`、`https://`、`socks5://`、`socks5h://`）；本机回环流量始终直连。
- **宿主护栏**（`core/guardrails.ts`）：集中管理全局隐私模式、免打扰时段与临时免打扰判定，供各 Companion World 调用。

## 配置迁移

已有数据目录在加载时自动迁移：

- `companion-tiers.json`：v3 迁移至 v4（单一活跃决策模型）。
- `proactive/config.json`：规范化为 v2 单驱动配置结构（兼容旧版扁平 v1 单向迁移）。
- `context-attach/config.json`：旧值 `contextOverride: "foreground_only"` 单向迁移为 `"manual"` 且 `manualBlocks: ["desktop.foreground"]`。

## 开发与验证

上游预构建安装包不包含本分支新增功能，请从源码启动或打包（详见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)）：

```powershell
pnpm install
pnpm run dev             # 构建阶段产物并启动 Electron
pnpm run build:cortico   # 重新构建 Cortico 与设置窗口产物（build/cortico、build/console）
pnpm run build:installer # 构建阶段产物并打包安装程序
```

校验命令：

```powershell
pnpm run test
pnpm run test:worlds
pnpm run typecheck
pnpm run typecheck:web
pnpm run typecheck:worlds
pnpm run console:test
pnpm run console:layout
```

## 上游与许可

基于 [Pal-AI-Lab/Coopanion](https://github.com/Pal-AI-Lab/Coopanion) 与 [Cortico](https://github.com/Pal-AI-Lab/Cortico) 构建。许可协议遵循上游 [AGPL-3.0-or-later](LICENSE) 及第 7 条 Steamworks 链接附加许可；随附素材的第三方声明见 [packages/cortico-world-desktop-pet/THIRD_PARTY_NOTICES.md](packages/cortico-world-desktop-pet/THIRD_PARTY_NOTICES.md)。
