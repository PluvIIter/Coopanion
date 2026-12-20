<!-- Owner: app/main.cjs, core/companion.ts, console/index.ts. -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.svg">
    <img src="assets/banner.svg" alt="Coopanion" width="806">
  </picture>
</p>

<p align="center">
  English ｜
  <a href="README_zh.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/Pal-AI-Lab/Coopanion">Upstream: Pal-AI-Lab/Coopanion</a> ｜
  <a href="https://github.com/Pal-AI-Lab/Cortico">Cortico</a> ｜
  <a href="docs/DEVELOPMENT.md">Development</a> ｜
  <a href="LICENSE">AGPL-3.0</a>
</p>

This repository is a secondary-development fork of [Pal-AI-Lab/Coopanion](https://github.com/Pal-AI-Lab/Coopanion). For base features, installation, everyday usage, and FAQ, visit the upstream repository. This document covers only the additions, refactors, and behavioral changes introduced in this fork.

## Package overview

| Package | Role |
| --- | --- |
| `packages/cortico-world-companion` | Unified Emotional Companion World (`companion`, `perception`, and `brain` WebUI tabs) |
| `packages/companion-runtime` | Decision API client, single-model pool store, in-memory ring decision log (last 100 entries), write queue, and host capability interfaces |
| `packages/companion-context` | Privacy policy single source of truth, scene classification, focus signals, activity timeline, and watch subscriptions |
| `packages/companion-proactive` | Proactive engine (`DecisionRouter`, `RuleFallback`, `TriggerBus`, config schema, and activity presets) |
| `packages/companion-expression` | Anti-slop prompt rewriting, habitual phrase radar, user directives, and behavior reviews |
| `packages/cortico-world-expression` | Standalone World wrapper exposing expression guardrails and review panels |
| `packages/cortico-world-tts` | Streaming TTS World (OpenAI-compatible and Edge-TTS) with host audio playback and instant interruption |
| `packages/cortico-world-web-search` | Web search World (Gemini Google Search, DeepSeek/compatible search, Tavily, Bocha, SearXNG) and SSRF-protected page reader |
| `packages/cortico-world-pomodoro` | Pomodoro timer World with focus-lock signaling and daily/weekly statistics |
| `packages/cortico-world-webdav-sync` | Tiered atomic WebDAV backup and pre-boot restore World |
| `packages/cortico-world-desktop-pet` | Extended with window physics, active-window surface sync, and targeted micro-reactions |

`tests/plugin-isolation.test.ts` enforces zero cross-world imports and zero upward imports from World packages into `core/` or `app/`.

## Emotional Companion (`cortico-world-companion`)

Replaces multi-tier auxiliary model slots and static checkbox matrices with a single global Decision Model and three native Console tabs (`packages/cortico-world-companion/src/webui/`):

### 1. Companion (`companion`)

- **Single-driver proactive engine**: Supports `auto` (Decision Model first, rule fallback when unconfigured) and `rule` (manual rule-based scheduling).
- **Presets & view modes**: Activity presets (`quiet`, `balanced`, `lively`) with a persisted Normal / Advanced toggle (`uiAdvancedMode`) exposing Decision and Rule parameters (`packages/companion-proactive/src/config.ts`).
- **Triggers & pacing**: Unifies adaptive heartbeats (`gameHeartbeatSeconds` for high-activity/game/video/fullscreen states and `normalHeartbeatSeconds` for regular desktop states), 16×9 luma-delta `visual_spike` detection, desktop transition events, and user events via `TriggerBus`.
- **Dual-scale visual sampling**: Supplies Decisions with both short-interval rolling frames (`shortFrameCount`) and longer-horizon archive frames (`longFrameCount`, `longSpanMinutes`).
- **Decision calibration & guards**:
  - `parseDecisionAnswers` (`packages/companion-runtime/src/client.ts`) normalizes 0-indexed `0..4` scores and probability keys to `1..5`.
  - Low-confidence `speak` decisions can downgrade to non-verbal `react_only` micro-reactions without waking the main LLM.
  - `isUserBusy()` (`packages/cortico-world-companion/src/world.ts`) marks busy only while voice input is active or the main loop phase is running, so continuous mouse/keyboard input does not suppress proactive heartbeats.
  - Repeated `blocked / min_silence` and budget-exhaustion local-gate logs are deduplicated within the same wait window.
- **Chat & interaction context routing** (`packages/cortico-world-companion/src/attach/context-router.ts`):
  - Visual policies for chat (`decision_auto` / `screenshot` / `recent_video` / `off`), pet touches, and watch events (`decision_auto` / `screenshot` / `off`).
  - Text context routing override: `decision_auto`, `all_authorized`, `manual` (selectable checkboxes for `desktop.foreground`, `desktop.timeline`, `os.media`, `os.hardware`, `os.notifications`, `os.clipboard`), or `none`.
  - Calling `decision_auto` without a configured Decision Model records `blocked / no_decision_model` in the decision log and falls back to foreground window + media only.

### 2. Perception & Privacy (`perception`)

- Global privacy kill switch and sensitive-window blacklist shared across vision, desktop context, OS sensors, and proactive triggers.
- Desktop activity timeline, browser tab title parsing, idle/away detection, and autonomous `desktop_watch_*` event subscriptions.
- OS sensors (Windows): media playback state, system volume/battery, recent toast notifications with keyword blocklist, and in-memory clipboard excerpt.
- Screen vision: single-frame capture, RAM rolling video ring buffer anchored to user turns, and disk snapshot archive.

### 3. Decision Brain & Logs (`brain`)

- Manages the single active Decision Model profile (Decisions API compatible, optional primary Gemini API key reuse).
- Displays live call logs from the `DecisionLogStore` in-memory ring buffer (last 100 entries), including trigger source, selected context blocks, visual frames sent, scores/probabilities, gate outcomes, and latency.

All UI copy for the companion suite is localized across the app's 11 languages.

## Window Physics & Micro-Reactions (`cortico-world-desktop-pet`)

- Adds ledge and wall collision physics plus active-window tracking (`packages/cortico-world-desktop-pet/web/kit/window-physics.js`).
- Reports `onWindow` surface state independently of `rememberPosition` and resets it on page disconnect.
- Decision-driven reactions support targeted `walk_to`, `jump_to_window`, `jump_to_floor`, and `keepExpr` directives. When `cfg.roam === 'off'`, `performReaction()` skips `move-intent` displacement while preserving in-place `act` expressions.

## Privacy, Proxy & Guardrails

- **No telemetry or automatic self-updates**: Removes outbound usage reporting and GitHub auto-update polling. Verified by `tests/no-telemetry.test.ts`.
- **Proxy routing** (`core/socks5.ts`, `core/system-proxy.ts`): Follows the system proxy dynamically and adds hot-reloadable manual proxy overrides (`http://`, `https://`, `socks5://`, `socks5h://`). Loopback traffic always bypasses the proxy.
- **Host guardrails** (`core/guardrails.ts`): Centralizes global privacy mode, quiet-hours suppression, and temporary DND checks exposed to companion Worlds.

## Configuration Migrations

Existing data directories migrate automatically on load:

- `companion-tiers.json`: v3 → v4 (single active Decision Model).
- `proactive/config.json`: normalized from flat legacy v1 to structured v2 single-driver schema.
- `context-attach/config.json`: legacy `contextOverride: "foreground_only"` migrates to `"manual"` with `manualBlocks: ["desktop.foreground"]`.

## Development

Upstream prebuilt installers do not include the additions in this fork. Run or package from source (see [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)):

```powershell
pnpm install
pnpm run dev             # stage and start Electron
pnpm run build:cortico   # rebuild Cortico & console assets (build/cortico, build/console)
pnpm run build:installer # stage and package installer
```

Verification commands:

```powershell
pnpm run test
pnpm run test:worlds
pnpm run typecheck
pnpm run typecheck:web
pnpm run typecheck:worlds
pnpm run console:test
pnpm run console:layout
```

## Upstream & License

Built on [Pal-AI-Lab/Coopanion](https://github.com/Pal-AI-Lab/Coopanion) and [Cortico](https://github.com/Pal-AI-Lab/Cortico). Licensed under [AGPL-3.0-or-later](LICENSE) with the upstream section 7 Steamworks linking permission; third-party notices for bundled assets remain in [packages/cortico-world-desktop-pet/THIRD_PARTY_NOTICES.md](packages/cortico-world-desktop-pet/THIRD_PARTY_NOTICES.md).
