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
import type {
  ActivityScene,
  FocusSignal,
  ForegroundWindowInfo,
  InputActivitySnapshot,
  SceneAppRule,
  SceneAssessment,
  SceneRuleMode,
  SceneSource,
} from './types.ts';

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

export const BROWSER_EXES = new Set([
  'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'arc.exe', 'opera.exe', 'vivaldi.exe',
  'zen.exe', 'floorp.exe', 'waterfox.exe', 'librewolf.exe',
  '360chrome.exe', '360se.exe', 'qqbrowser.exe', 'centbrowser.exe',
  'safari', 'google chrome', 'microsoft edge', 'chrome', 'google-chrome', 'chromium', 'firefox',
  'brave', 'brave browser', 'arc', 'opera', 'vivaldi', 'zen', 'microsoft-edge',
]);

const VIDEO_PLAYER_EXES = new Set([
  'potplayermini64.exe', 'potplayermini.exe', 'vlc.exe', 'mpv.exe',
  'mpc-hc64.exe', 'mpc-hc.exe', 'mpc-be64.exe', 'mpc-be.exe',
  'wmplayer.exe', 'video.ui.exe', 'iina', 'plex.exe', 'kodi.exe',
  'bilibili.exe', 'iqiyi.exe', 'qqlive.exe', 'youku.exe', 'douyu.exe', 'huya.exe',
  'vlc', 'mpv', 'plex', 'kodi', 'quicktime player',
  'bilibili', 'iqiyi', 'tencentvideo', 'youku',
]);

const BROWSER_VIDEO_TITLE_RE = /(?:哔哩哔哩|bilibili|youtube|twitch|斗鱼|虎牙|netflix|爱奇艺|优酷|腾讯视频|芒果tv|acfun|niconico|disney\+|prime\s*video|vimeo|直播间|番剧|电影|动漫)/i;

export interface AfkPolicy {
  afkDeferEnabled: boolean;
  afkMinutes: number;
  afkVideoExtendEnabled?: boolean;
  afkVideoMinutes?: number;
}

export interface VideoPlaybackSignals {
  windowInfo: ForegroundWindowInfo;
  privacyMode: boolean;
  displayKeepAwake?: boolean;
  mediaPlaying?: boolean;
  sessionLocked?: boolean;
}

/** True when the foreground window is a borderless fullscreen surface, dedicated video player, or video/live browser tab. */
export function isForegroundVideoContext(windowInfo: ForegroundWindowInfo, privacyMode: boolean): boolean {
  if (privacyMode) return false;
  if (windowInfo.fullscreenKind === 'borderless') return true;
  const procLower = windowInfo.processName?.trim().toLowerCase() ?? '';
  if (procLower && VIDEO_PLAYER_EXES.has(procLower)) return true;
  const title = windowInfo.title?.trim() ?? '';
  return Boolean(procLower && BROWSER_EXES.has(procLower) && title && BROWSER_VIDEO_TITLE_RE.test(title));
}

/** True when video playback should extend AFK (never true while privacy mode, session lock, or presentation mode is active). */
export function isVideoPlaybackActive(signals: VideoPlaybackSignals): boolean {
  if (signals.privacyMode === true || signals.sessionLocked === true || signals.windowInfo.fullscreenKind === 'presentation') return false;
  if (signals.displayKeepAwake === true) return true;
  return signals.mediaPlaying === true && isForegroundVideoContext(signals.windowInfo, signals.privacyMode);
}

/** Returns effective AFK threshold minutes, extending (never shortening) during active video playback when enabled. */
export function resolveEffectiveAfkMinutes(policy: AfkPolicy, videoPlaybackActive: boolean): number {
  if (videoPlaybackActive && policy.afkVideoExtendEnabled === true && typeof policy.afkVideoMinutes === 'number' && Number.isFinite(policy.afkVideoMinutes)) {
    return Math.max(policy.afkMinutes, policy.afkVideoMinutes);
  }
  return policy.afkMinutes;
}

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
    if (out.length >= 80) break;
  }
  return out;
}

export interface ClassifySceneParams {
  windowInfo: ForegroundWindowInfo;
  input: InputActivitySnapshot;
  afkDeferEnabled: boolean;
  afkMinutes: number;
  afkVideoExtendEnabled?: boolean;
  afkVideoMinutes?: number;
  displayKeepAwake?: boolean;
  mediaPlaying?: boolean;
  sessionLocked?: boolean;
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

  const videoActive = params.afkDeferEnabled
    && params.afkVideoExtendEnabled === true
    && !params.privacyMode
    && isVideoPlaybackActive({
      windowInfo,
      privacyMode: params.privacyMode,
      displayKeepAwake: params.displayKeepAwake,
      mediaPlaying: params.mediaPlaying,
      sessionLocked: params.sessionLocked,
    });
  const effectiveAfkMin = resolveEffectiveAfkMinutes({
    afkDeferEnabled: params.afkDeferEnabled,
    afkMinutes: params.afkMinutes,
    afkVideoExtendEnabled: params.afkVideoExtendEnabled,
    afkVideoMinutes: params.afkVideoMinutes,
  }, videoActive);
  if (params.afkDeferEnabled && input.idleMs !== null && input.idleMs >= effectiveAfkMin * 60_000) {
    const mins = Math.floor(input.idleMs / 60_000);
    return build('away', 'afk', `已连续 ${mins} 分钟无键鼠或手柄输入，暂不打扰`);
  }

  if (focusLock?.locked) {
    return build('deep_work', 'focus_lock', focusLock.label || `专注锁生效（${focusLock.source}）`);
  }

  if (!params.privacyMode && rules.length > 0 && (procLower || pathLower || titleLower)) {
    const hay = `${procLower} ${pathLower} ${titleLower}`;
    for (const rule of rules) {
      const needle = rule.pattern.toLowerCase();
      if (!needle) continue;
      if (hay.includes(needle)) {
        if (rule.mode === 'ignore') break;
        return build(rule.mode, 'user_rule', `命中自定义规则「${rule.pattern}」`);
      }
    }
  }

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
  }

  return build('casual', 'fallback', procName ? `日常使用中（${procName}）` : '日常使用中');
}
