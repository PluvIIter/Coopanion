/**
 * Four-state desktop scene classifier (`entertainment_game` | `deep_work` | `casual` | `away`)
 * and external plugin FocusSignal bus (e.g. Pomodoro focus lock / break notifications).
 *
 * Waterfall priority (zero-cost deterministic signals first, optional AI cache only for unknowns):
 *  0. Hard overrides: AFK (`away`) -> Plugin Focus Lock (`deep_work`) -> User custom rules
 *  1. Hardware & OS strong signals: Gamepad active -> D3D fullscreen / Presentation mode -> Game install path / engine signature
 *  2. Built-in common app & browser tab heuristics
 *  3. Optional cached AI classification for unknown apps -> conservative `casual` fallback
 */
import { randomUUID } from 'node:crypto';
import type { AuxiliaryModelClient } from 'companion-runtime';

export type ActivityScene = 'entertainment_game' | 'deep_work' | 'casual' | 'away';
export type InputIntensityLevel = 'idle' | 'low' | 'medium' | 'intense';
export type SceneRuleMode = 'entertainment_game' | 'deep_work' | 'casual' | 'ignore';
export type FullscreenKind = 'none' | 'd3d_game' | 'presentation' | 'borderless';

export interface SceneAppRule {
  id: string;
  /** Case-insensitive substring matched against processName, processPath, or windowTitle. */
  pattern: string;
  mode: SceneRuleMode;
  note?: string;
}

export interface ForegroundWindowInfo {
  title: string | null;
  processName: string | null;
  processPath: string | null;
  fullscreen: boolean;
  fullscreenKind: FullscreenKind;
}

export interface InputActivitySnapshot {
  /** Combined idle time across keyboard, mouse, and gamepads (ms), or null if unavailable. */
  idleMs: number | null;
  keyboardMouseIdleMs: number | null;
  gamepadIdleMs: number | null;
  /** True when any gamepad reported activity within the recent active window (default 90s). */
  gamepadActive: boolean;
  intensity: InputIntensityLevel;
  /** Number of 1-second buckets with detected input inside `windowSec`. */
  activeTicksInWindow: number;
  windowSec: number;
}

export interface FocusSignal {
  /** Unique plugin/subsystem source identifier, e.g. `'world:pomodoro'`. */
  source: string;
  locked: boolean;
  label?: string;
  expiresAtMs?: number;
}

export type SceneSource =
  | 'afk'
  | 'focus_lock'
  | 'user_rule'
  | 'hardware_signal'
  | 'builtin_rule'
  | 'ai_cache'
  | 'fallback';

export interface SceneAssessment {
  scene: ActivityScene;
  reason: string;
  source: SceneSource;
  processName: string | null;
  title: string | null;
  fullscreen: boolean;
  gamepadActive: boolean;
  intensity: InputIntensityLevel;
  idleMs: number | null;
}

/** Plugin-facing focus lock & milestone bus (decouples Pomodoro / calendar plugins from ProactiveEngine internals). */
export class FocusSignalBus {
  private readonly locks = new Map<string, FocusSignal>();
  private readonly listeners = new Set<(event: { source: string; kind: 'focus_started' | 'focus_ended' | 'break_started'; label?: string }) => void>();

  setFocusLock(source: string, locked: boolean, opts?: { label?: string; expiresAtMs?: number }): void {
    const key = source.trim();
    if (!key) return;
    const prev = this.locks.get(key)?.locked === true;
    if (!locked) {
      this.locks.delete(key);
      if (prev) this.emit({ source: key, kind: 'focus_ended', label: opts?.label });
      return;
    }
    this.locks.set(key, {
      source: key,
      locked: true,
      label: opts?.label,
      expiresAtMs: opts?.expiresAtMs,
    });
    if (!prev) this.emit({ source: key, kind: 'focus_started', label: opts?.label });
  }

  notifyBreakStarted(source: string, label?: string): void {
    this.emit({ source: source.trim() || 'plugin', kind: 'break_started', label });
  }

  getActiveLock(nowMs = Date.now()): FocusSignal | null {
    for (const [key, sig] of this.locks) {
      if (sig.expiresAtMs !== undefined && sig.expiresAtMs <= nowMs) {
        this.locks.delete(key);
        continue;
      }
      if (sig.locked) return { ...sig };
    }
    return null;
  }

  onEvent(listener: (event: { source: string; kind: 'focus_started' | 'focus_ended' | 'break_started'; label?: string }) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: { source: string; kind: 'focus_started' | 'focus_ended' | 'break_started'; label?: string }): void {
    for (const fn of this.listeners) {
      try { fn(event); } catch { /* isolate plugin listener error */ }
    }
  }
}

/* ---------- Built-in Heuristics (Level 1 & Level 2) ---------- */

const GAME_PATH_RE = /[\\/](?:steamapps[\\/]common|epic games|wegameapps|hoyoplay|mihoyo|riot games|ubisoft game launcher|ea games|origin games|xboxgames|gog galaxy[\\/]games|battle\.net|blizzard|games)[\\/]/i;
const GAME_ENGINE_EXE_RE = /(?:-win64-shipping|-win32-shipping|unitycrashhandler|unrealengine|godot|yuzu|ryujinx|pcsx2|rpcs3|dolphin|retroarch|cemu|ppsspp|mumuplayer|ldplayer|bluestacks)\.exe$/i;

const DEEP_WORK_EXES = new Set([
  // Windows
  'code.exe', 'cursor.exe', 'windsurf.exe', 'antigravity.exe',
  'idea64.exe', 'pycharm64.exe', 'webstorm64.exe', 'goland64.exe', 'clion64.exe', 'rider64.exe', 'datagrip64.exe', 'studio64.exe',
  'devenv.exe', 'sublime_text.exe', 'zed.exe', 'neovide.exe', 'windowsterminal.exe', 'powershell.exe', 'pwsh.exe', 'wt.exe',
  'winword.exe', 'excel.exe', 'powerpnt.exe', 'onenote.exe', 'wps.exe', 'et.exe', 'wpp.exe', 'soffice.bin',
  'obsidian.exe', 'notion.exe', 'typora.exe', 'logseq.exe', 'figma.exe', 'blender.exe', 'photoshop.exe', 'illustrator.exe', 'premiere.exe', 'afterfx.exe', 'davinci resolve.exe', 'acad.exe',
  'wemeetapp.exe', 'zoom.exe', 'ms-teams.exe', 'teams.exe', 'webexmta.exe',
  'lark.exe', 'feishu.exe', 'dingtalk.exe', 'wxwork.exe', 'slack.exe',
  // macOS / Linux executables & bundle names
  'code', 'visual studio code', 'cursor', 'windsurf', 'antigravity', 'xcode',
  'idea', 'intellij idea', 'pycharm', 'webstorm', 'goland', 'clion', 'rider', 'datagrip', 'android studio',
  'sublime text', 'sublime_text', 'zed', 'neovide', 'nvim', 'vim', 'emacs',
  'terminal', 'iterm2', 'alacritty', 'kitty', 'wezterm', 'ghostty', 'gnome-terminal', 'konsole',
  'microsoft word', 'microsoft excel', 'microsoft powerpoint', 'pages', 'numbers', 'keynote', 'libreoffice',
  'obsidian', 'notion', 'typora', 'logseq', 'figma', 'blender', 'adobe photoshop', 'adobe illustrator', 'adobe premiere pro', 'final cut pro', 'davinci resolve',
  'zoom.us', 'zoom', 'microsoft teams', 'teams', 'tencentmeeting', 'wemeet', 'feishu', 'lark', 'dingtalk', 'slack', 'wecom',
]);

const ENTERTAINMENT_EXES = new Set([
  // Windows
  'steam.exe', 'steamwebhelper.exe', 'epicgameslauncher.exe', 'wegame.exe', 'tgp_daemon.exe',
  'hoyoplay.exe', 'battle.net.exe', 'riotclientux.exe', 'goggalaxy.exe',
  'potplayermini64.exe', 'potplayermini.exe', 'vlc.exe', 'mpv.exe', 'iina', 'plex.exe', 'kodi.exe',
  'bilibili.exe', 'iqiyi.exe', 'qqlive.exe', 'youku.exe', 'douyu.exe', 'huya.exe',
  'yuanshen.exe', 'genshinimpact.exe', 'starrail.exe', 'zenlesszonezero.exe', 'wuthering waves.exe',
  'eldenring.exe', 'cyberpunk2077.exe', 'b1-win64-shipping.exe', 'league of legends.exe', 'valorant.exe',
  'cs2.exe', 'dota2.exe', 'r5apex.exe', 'overwatch.exe', 'minecraft.exe', 'baldursgate3.exe', 'bg3.exe', 'bg3_dx11.exe',
  // macOS / Linux executables & bundle names
  'steam', 'steam_osx', 'epic games launcher', 'vlc', 'mpv', 'plex', 'kodi', 'quicktime player',
  'bilibili', 'iqiyi', 'tencentvideo', 'youku', 'spotify', 'music', 'neteasemusic', 'qqmusic',
  'cs2', 'dota2', 'minecraft', 'minecraft-launcher', 'retroarch', 'dolphin', 'ryujinx', 'rpcs3',
]);

const BROWSER_EXES = new Set([
  'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'arc.exe', 'opera.exe', 'vivaldi.exe',
  'zen.exe', 'floorp.exe', 'waterfox.exe',
  '360chrome.exe', '360se.exe', 'qqbrowser.exe',
  'safari', 'google chrome', 'microsoft edge', 'chrome', 'google-chrome', 'chromium', 'firefox',
  'brave', 'brave browser', 'arc', 'opera', 'vivaldi', 'zen', 'microsoft-edge',
]);

/** Cache key for AI scene classification: browsers key by `(process, title)` so one tab never poisons the whole browser. */
export function aiSceneCacheKey(info: ForegroundWindowInfo): string | null {
  const procLower = info.processName?.trim().toLowerCase() ?? '';
  if (!procLower) return null;
  if (BROWSER_EXES.has(procLower) || /(?:browser|chrome|edge|firefox|safari)/i.test(procLower)) {
    const titleKey = info.title?.trim().toLowerCase().slice(0, 64) ?? '';
    return titleKey ? `${procLower}::${titleKey}` : null;
  }
  return procLower;
}

const BROWSER_ENTERTAINMENT_TITLE_RE = /(?:哔哩哔哩|bilibili|youtube|twitch|斗鱼|虎牙|netflix|爱奇艺|优酷|腾讯视频|芒果tv|acfun|niconico|disney\+|steam\s*商店|steam\s*community|poki|4399|小游戏|直播间|番剧|电影|动漫)/i;
const BROWSER_WORK_TITLE_RE = /(?:github|gitlab|bitbucket|jira|confluence|linear|飞书文档|飞书云文档|腾讯文档|石墨文档|语雀|google docs|google sheets|google slides|notion|figma|stack overflow|mdn web docs|localhost:\d|127\.0\.0\.1:\d|控制台|pull request|merge request|腾讯云|阿里云|aws management)/i;
const MEETING_TITLE_RE = /(?:腾讯会议|zoom meeting|teams 会议|视频会议|语音通话|屏幕共享|feishu meeting)/i;

export function sanitizeSceneRules(raw: unknown): SceneAppRule[] {
  if (!Array.isArray(raw)) return [];
  const validModes = new Set<SceneRuleMode>(['entertainment_game', 'deep_work', 'casual', 'ignore']);
  const out: SceneAppRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const pattern = typeof rec.pattern === 'string' ? rec.pattern.trim() : '';
    const mode = typeof rec.mode === 'string' && validModes.has(rec.mode as SceneRuleMode)
      ? (rec.mode as SceneRuleMode)
      : null;
    if (!pattern || !mode) continue;
    out.push({
      id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `rule_${randomUUID().slice(0, 8)}`,
      pattern: pattern.slice(0, 80),
      mode,
      ...(typeof rec.note === 'string' && rec.note.trim() ? { note: rec.note.trim().slice(0, 80) } : {}),
    });
    if (out.length >= 60) break;
  }
  return out;
}

export interface ClassifySceneParams {
  windowInfo: ForegroundWindowInfo;
  input: InputActivitySnapshot;
  afkDeferEnabled: boolean;
  afkMinutes: number;
  privacyMode: boolean;
  rules: readonly SceneAppRule[];
  focusLock: FocusSignal | null;
  aiCache?: ReadonlyMap<string, { scene: Exclude<ActivityScene, 'away'>; expiresAtMs: number }>;
  nowMs?: number;
}

/** Deterministic 4-level waterfall scene assessment. */
export function classifyScene(params: ClassifySceneParams): SceneAssessment {
  const nowMs = params.nowMs ?? Date.now();
  const { windowInfo, input, rules, focusLock } = params;
  // Defensively scrub window title / process identity when privacyMode is enabled
  const procName = params.privacyMode ? null : (windowInfo.processName?.trim() || null);
  const procLower = procName?.toLowerCase() ?? '';
  const pathLower = params.privacyMode ? '' : (windowInfo.processPath?.toLowerCase() ?? '');
  const title = params.privacyMode ? null : (windowInfo.title?.trim() || null);
  const titleLower = title?.toLowerCase() ?? '';

  const build = (scene: ActivityScene, source: SceneSource, reason: string): SceneAssessment => ({
    scene,
    source,
    reason,
    processName: procName,
    title,
    fullscreen: windowInfo.fullscreen,
    gamepadActive: input.gamepadActive,
    intensity: input.intensity,
    idleMs: input.idleMs,
  });

  // Level 0a: Strict AFK deferral (no mouse/keyboard/gamepad input for >= afkMinutes)
  if (params.afkDeferEnabled && input.idleMs !== null && input.idleMs >= params.afkMinutes * 60_000) {
    const mins = Math.floor(input.idleMs / 60_000);
    return build('away', 'afk', `已连续 ${mins} 分钟无键鼠或手柄输入，暂不打扰`);
  }

  // Level 0b: External plugin focus lock (e.g. Pomodoro focus phase)
  if (focusLock?.locked) {
    return build('deep_work', 'focus_lock', focusLock.label || `专注锁生效（${focusLock.source}）`);
  }

  // Level 0c: User-configured app/window rules (only when process/title info is available)
  if (!params.privacyMode && rules.length > 0 && (procLower || pathLower || titleLower)) {
    const hay = `${procLower} ${pathLower} ${titleLower}`;
    for (const rule of rules) {
      const needle = rule.pattern.toLowerCase();
      if (!needle) continue;
      if (hay.includes(needle)) {
        // `ignore` ("不干预，交给自动判断") stops custom-rule matching and hands off to Level 1/2 automatic detection
        if (rule.mode === 'ignore') break;
        return build(rule.mode, 'user_rule', `命中自定义规则「${rule.pattern}」`);
      }
    }
  }

  // Level 1: Hardware & OS strong signals (zero-config game/presentation detection)
  if (input.gamepadActive) {
    return build('entertainment_game', 'hardware_signal', '检测到手柄输入，自动识别为游戏陪玩态');
  }
  if (windowInfo.fullscreenKind === 'presentation') {
    return build('deep_work', 'hardware_signal', '系统处于演示模式，自动进入专注免打扰');
  }
  if (windowInfo.fullscreenKind === 'd3d_game') {
    return build('entertainment_game', 'hardware_signal', '检测到独占 Direct3D 全屏画面，识别为游戏陪玩态');
  }
  if (!params.privacyMode && (GAME_PATH_RE.test(pathLower) || GAME_ENGINE_EXE_RE.test(procLower))) {
    return build('entertainment_game', 'hardware_signal', `检测到游戏安装路径或引擎特征（${procName ?? '游戏进程'}）`);
  }

  // Level 2: Built-in common apps & browser tab heuristics (requires non-privacy mode)
  if (!params.privacyMode) {
    if (title && MEETING_TITLE_RE.test(title)) {
      return build('deep_work', 'builtin_rule', '检测到语音/视频会议窗口');
    }
    if (procLower && DEEP_WORK_EXES.has(procLower)) {
      return build('deep_work', 'builtin_rule', `检测到工作/开发软件（${procName}）`);
    }
    if (procLower && ENTERTAINMENT_EXES.has(procLower)) {
      return build('entertainment_game', 'builtin_rule', `检测到游戏或娱乐客户端（${procName}）`);
    }
    if (procLower && BROWSER_EXES.has(procLower) && title) {
      if (BROWSER_ENTERTAINMENT_TITLE_RE.test(title)) {
        return build('entertainment_game', 'builtin_rule', '浏览器当前为视频/直播/娱乐页面');
      }
      if (BROWSER_WORK_TITLE_RE.test(title)) {
        return build('deep_work', 'builtin_rule', '浏览器当前为开发/文档工作页面');
      }
    }
    // Level 3a: Cached AI classification for previously seen unknown apps
    const cacheKey = aiSceneCacheKey(windowInfo);
    if (cacheKey && params.aiCache) {
      const cached = params.aiCache.get(cacheKey);
      if (cached && cached.expiresAtMs > nowMs) {
        return build(cached.scene, 'ai_cache', `AI 智能归类缓存（${procName}）`);
      }
    }
  }

  // Borderless fullscreen unknown app without privacy/title info -> default conservative casual
  return build('casual', 'fallback', procName ? `日常使用中（${procName}）` : '日常使用中');
}

/** Optional lightweight `recognition` LLM classification for unknown desktop apps (cached 6h by processName). */
export async function classifyUnknownAppWithAi(
  client: AuxiliaryModelClient,
  info: ForegroundWindowInfo,
  signal?: AbortSignal,
): Promise<Exclude<ActivityScene, 'away'> | null> {
  if (!info.processName && !info.title) return null;
  const parsed = await client.chatJson<{ scene?: string }>({
    tier: 'recognition',
    messages: [
      {
        role: 'system',
        content: [
          '你是桌面场景分类器。根据前台进程名、窗口标题和是否全屏，判断用户当前属于哪一类场景：',
          '- "entertainment_game": 玩游戏、看视频/直播/动漫/电影、听歌放松等娱乐场景',
          '- "deep_work": 编程、写文档、设计建模、会议通话、严肃学习等需要免打扰的工作场景',
          '- "casual": 聊天、逛网页、整理文件等普通日常场景',
          '仅输出 JSON：{"scene":"entertainment_game|deep_work|casual"}',
        ].join('\n'),
      },
      {
        role: 'user',
        content: `进程名：${info.processName ?? '未知'}\n窗口标题：${info.title ?? '未知'}\n全屏：${info.fullscreen ? '是' : '否'}`,
      },
    ],
    maxCompletionTokens: 256,
    timeoutMs: 8_000,
    signal,
  });
  const s = parsed?.scene;
  if (s === 'entertainment_game' || s === 'deep_work' || s === 'casual') return s;
  return null;
}
