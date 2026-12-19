/**
 * Unified privacy, sensitivity, AFK, and desktop-context policy store (SSOT).
 *
 * Single source of truth consumed by `companion-context`, `screen-vision`, and `proactive`
 * so sensitive-window rules, privacyMode, and AFK thresholds never drift across modules.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { FileWriteQueue, readFileSafe } from 'companion-runtime';
import { sanitizeSceneRules } from './scene.ts';
import type { DesktopContextConfig, ForegroundWindowInfo } from './types.ts';

export const BUILTIN_SENSITIVE_RE = /(?:1password|bitwarden|keepass|lastpass|dashlane|enpass|keychain|authenticator|two-factor|\b2fa\b|one-time password|钥匙串|密码管理|密码输入|登录验证|安全验证|身份验证|支付宝|微信支付|网银|银行|网上银行|收银台|付款|支付页面|checkout|billing|inprivate|incognito|无痕浏览|隐私窗口|私人浏览)/i;

export function sanitizeSensitivePatterns(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(
    raw
      .filter((x): x is string => typeof x === 'string')
      .map((s) => s.trim().slice(0, 60))
      .filter(Boolean),
  )].slice(0, 40);
}

/** Checks whether a window matches built-in or user-defined sensitive privacy patterns. */
export function isSensitiveWindow(
  info: Pick<ForegroundWindowInfo, 'title' | 'processName'>,
  extraPatterns: readonly string[] = [],
): string | null {
  const hay = `${info.processName ?? ''} ${info.title ?? ''}`.trim();
  if (!hay) return null;
  const hit = BUILTIN_SENSITIVE_RE.exec(hay);
  if (hit) return hit[0];
  const lower = hay.toLowerCase();
  for (const pat of extraPatterns) {
    const needle = pat.trim().toLowerCase();
    if (needle && lower.includes(needle)) return pat;
  }
  return null;
}

/** Checks the foreground window plus any visible top-level windows for sensitive patterns. */
export function findSensitiveWindow(
  primary: Pick<ForegroundWindowInfo, 'title' | 'processName'>,
  extraPatterns: readonly string[] = [],
  visibleWindows?: readonly Pick<ForegroundWindowInfo, 'title' | 'processName'>[],
): string | null {
  const hit = isSensitiveWindow(primary, extraPatterns);
  if (hit) return hit;
  if (visibleWindows) {
    for (const win of visibleWindows) {
      const subHit = isSensitiveWindow(win, extraPatterns);
      if (subHit) return subHit;
    }
  }
  return null;
}

export function defaultDesktopContextConfig(): DesktopContextConfig {
  return {
    enabled: true,
    privacyMode: false,
    trackWindows: true,
    trackBrowserTitles: true,
    foregroundInjection: true,
    touchAttachVisual: false,
    minDwellSec: 5,
    timelineWindowMinutes: 30,
    maxTimelineEntries: 12,
    habitSummaryEnabled: true,
    watchesEnabled: true,
    allowSelfInitiatedWatches: true,
    maxActiveWatches: 6,
    defaultWatchTtlHours: 6,
    watchAttachScreenshot: true,
    watchCooldownSec: 120,
    afkDeferEnabled: true,
    afkMinutes: 10,
    sensitivePatterns: [],
    sceneRules: [],
  };
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' && typeof val !== 'string') return fallback;
  if (typeof val === 'string' && val.trim() === '') return fallback;
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function strictBool(val: unknown, fallback: boolean): boolean {
  return typeof val === 'boolean' ? val : fallback;
}

export function sanitizeDesktopContextConfig(
  raw: Partial<DesktopContextConfig>,
  base: DesktopContextConfig = defaultDesktopContextConfig(),
): DesktopContextConfig {
  return {
    enabled: strictBool(raw.enabled, base.enabled),
    privacyMode: strictBool(raw.privacyMode, base.privacyMode),
    trackWindows: strictBool(raw.trackWindows, base.trackWindows),
    trackBrowserTitles: strictBool(raw.trackBrowserTitles, base.trackBrowserTitles),
    foregroundInjection: strictBool(raw.foregroundInjection, base.foregroundInjection),
    touchAttachVisual: strictBool(raw.touchAttachVisual, base.touchAttachVisual),
    minDwellSec: clampInt(raw.minDwellSec, 2, 30, base.minDwellSec),
    timelineWindowMinutes: clampInt(raw.timelineWindowMinutes, 5, 120, base.timelineWindowMinutes),
    maxTimelineEntries: clampInt(raw.maxTimelineEntries, 3, 30, base.maxTimelineEntries),
    habitSummaryEnabled: strictBool(raw.habitSummaryEnabled, base.habitSummaryEnabled),
    watchesEnabled: strictBool(raw.watchesEnabled, base.watchesEnabled),
    allowSelfInitiatedWatches: strictBool(raw.allowSelfInitiatedWatches, base.allowSelfInitiatedWatches),
    maxActiveWatches: clampInt(raw.maxActiveWatches, 1, 16, base.maxActiveWatches),
    defaultWatchTtlHours: clampInt(raw.defaultWatchTtlHours, 1, 24, base.defaultWatchTtlHours),
    watchAttachScreenshot: strictBool(raw.watchAttachScreenshot, base.watchAttachScreenshot),
    watchCooldownSec: clampInt(raw.watchCooldownSec, 15, 1800, base.watchCooldownSec),
    afkDeferEnabled: strictBool(raw.afkDeferEnabled, base.afkDeferEnabled),
    afkMinutes: clampInt(raw.afkMinutes, 1, 60, base.afkMinutes),
    sensitivePatterns: raw.sensitivePatterns !== undefined
      ? sanitizeSensitivePatterns(raw.sensitivePatterns)
      : [...base.sensitivePatterns],
    sceneRules: raw.sceneRules !== undefined
      ? sanitizeSceneRules(raw.sceneRules)
      : base.sceneRules.map((r) => ({ ...r })),
  };
}

export class DesktopContextPolicyStore {
  private readonly cfgFile: string;
  private readonly writer = new FileWriteQueue();
  private readonly listeners = new Set<(next: DesktopContextConfig) => void>();
  private config: DesktopContextConfig;
  private loadBlocked = false;
  private saveChain: Promise<void> = Promise.resolve();

  constructor(dir: string, legacySeed?: Partial<DesktopContextConfig>) {
    mkdirSync(dir, { recursive: true });
    this.cfgFile = join(dir, 'context_config.json');
    const defaults = defaultDesktopContextConfig();
    if (existsSync(this.cfgFile)) {
      const read = readFileSafe(this.cfgFile);
      if (read.readError) {
        this.loadBlocked = true;
        console.warn(`[companion-context] refused to overwrite ${this.cfgFile} because startup read failed`);
        this.config = defaults;
      } else if (read.content !== null) {
        try {
          const parsed = JSON.parse(read.content) as Partial<DesktopContextConfig>;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            this.config = sanitizeDesktopContextConfig(parsed, defaults);
          } else {
            this.loadBlocked = true;
            console.warn(`[companion-context] refused to overwrite ${this.cfgFile} because top-level JSON is not an object`);
            this.config = defaults;
          }
        } catch {
          this.loadBlocked = true;
          console.warn(`[companion-context] refused to overwrite ${this.cfgFile} because JSON parse failed`);
          this.config = defaults;
        }
      } else {
        this.config = defaults;
      }
    } else if (legacySeed) {
      this.config = sanitizeDesktopContextConfig(legacySeed, defaults);
      void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(this.config, null, 2)}\n`).catch(() => {});
    } else {
      this.config = defaults;
    }
  }

  getConfig(): DesktopContextConfig {
    return {
      ...this.config,
      sensitivePatterns: [...this.config.sensitivePatterns],
      sceneRules: this.config.sceneRules.map((r) => ({ ...r })),
    };
  }

  isLoadBlocked(): boolean {
    return this.loadBlocked;
  }

  onChange(listener: (next: DesktopContextConfig) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(): void {
    const snap = this.getConfig();
    for (const fn of this.listeners) {
      try { fn(snap); } catch { /* isolate listener error */ }
    }
  }

  update(patch: Partial<DesktopContextConfig>): DesktopContextConfig {
    const next = sanitizeDesktopContextConfig(patch, this.config);
    this.config = next;
    if (!this.loadBlocked) {
      void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(next, null, 2)}\n`).catch(() => {});
    }
    this.notify();
    return this.getConfig();
  }

  /** Serialized, rollback-safe persistence for RPC saves. */
  save(patch: Partial<DesktopContextConfig>): Promise<DesktopContextConfig> {
    const run = this.saveChain.then(async () => {
      if (this.loadBlocked) {
        throw new Error('桌面感知配置文件启动读取失败，已阻止覆盖以保护原有数据');
      }
      const prev = this.getConfig();
      const mark = this.writer.markSeq();
      const next = this.update(patch);
      try {
        await this.writer.flushStrictSince(mark);
        return next;
      } catch (err) {
        this.config = prev;
        const rbMark = this.writer.markSeq();
        void this.writer.writeAtomic(this.cfgFile, `${JSON.stringify(prev, null, 2)}\n`).catch(() => {});
        await this.writer.flushStrictSince(rbMark).catch(() => {});
        this.notify();
        throw err;
      }
    });
    this.saveChain = run.then(() => undefined, () => undefined);
    return run;
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }

  flushStrict(): Promise<void> {
    return this.writer.flushStrict();
  }
}
