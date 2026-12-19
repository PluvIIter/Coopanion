/**
 * Unified sensitivity, AFK, and desktop-context policy store (SSOT for `world:environment`).
 * Global `privacyMode` is owned by Layer-0 `CompanionGuardrails`.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SerializedJsonStore } from 'companion-runtime';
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
    trackWindows: true,
    trackBrowserTitles: true,
    foregroundInjection: true,
    touchAttachVisual: false,
    smartVisualAttachEnabled: false,
    minDwellSec: 5,
    timelineWindowMinutes: 30,
    maxTimelineEntries: 12,
    habitSummaryEnabled: true,
    watchesEnabled: true,
    allowSelfInitiatedWatches: true,
    maxActiveWatches: 6,
    maxPermanentWatches: 3,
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
    trackWindows: strictBool(raw.trackWindows, base.trackWindows),
    trackBrowserTitles: strictBool(raw.trackBrowserTitles, base.trackBrowserTitles),
    foregroundInjection: strictBool(raw.foregroundInjection, base.foregroundInjection),
    touchAttachVisual: strictBool(raw.touchAttachVisual, base.touchAttachVisual),
    smartVisualAttachEnabled: strictBool(raw.smartVisualAttachEnabled, base.smartVisualAttachEnabled),
    minDwellSec: clampInt(raw.minDwellSec, 2, 30, base.minDwellSec),
    timelineWindowMinutes: clampInt(raw.timelineWindowMinutes, 5, 120, base.timelineWindowMinutes),
    maxTimelineEntries: clampInt(raw.maxTimelineEntries, 3, 30, base.maxTimelineEntries),
    habitSummaryEnabled: strictBool(raw.habitSummaryEnabled, base.habitSummaryEnabled),
    watchesEnabled: strictBool(raw.watchesEnabled, base.watchesEnabled),
    allowSelfInitiatedWatches: strictBool(raw.allowSelfInitiatedWatches, base.allowSelfInitiatedWatches),
    maxActiveWatches: clampInt(raw.maxActiveWatches, 1, 16, base.maxActiveWatches),
    maxPermanentWatches: clampInt(raw.maxPermanentWatches, 0, 20, base.maxPermanentWatches),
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

function cloneConfig(cfg: DesktopContextConfig): DesktopContextConfig {
  return {
    ...cfg,
    sensitivePatterns: [...cfg.sensitivePatterns],
    sceneRules: cfg.sceneRules.map((r) => ({ ...r })),
  };
}

export class DesktopContextPolicyStore {
  private readonly store: SerializedJsonStore<DesktopContextConfig>;
  private readonly listeners = new Set<(next: DesktopContextConfig) => void>();

  constructor(dir: string, legacySeed?: Partial<DesktopContextConfig>) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'context_config.json');
    const hadFile = existsSync(file);
    this.store = new SerializedJsonStore<DesktopContextConfig>({
      file,
      label: 'companion-context',
      createDefault: () => defaultDesktopContextConfig(),
      parse: (raw) => sanitizeDesktopContextConfig(raw as Partial<DesktopContextConfig>, defaultDesktopContextConfig()),
      serialize: (cfg) => `${JSON.stringify(cfg, null, 2)}\n`,
    });
    if (!hadFile && legacySeed) {
      const seeded = sanitizeDesktopContextConfig(legacySeed, defaultDesktopContextConfig());
      this.store.set(seeded);
      void this.store.enqueueSave(cloneConfig(seeded)).catch(() => {});
    }
  }

  getConfig(): DesktopContextConfig {
    return cloneConfig(this.store.get());
  }

  isLoadBlocked(): boolean {
    return this.store.isLoadBlocked();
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
    const next = sanitizeDesktopContextConfig(patch, this.store.get());
    this.store.set(next);
    if (!this.store.isLoadBlocked()) {
      void this.store.enqueueSave(cloneConfig(next)).catch(() => {});
    }
    this.notify();
    return this.getConfig();
  }

  /** Serialized, targeted rollback-safe persistence for RPC saves. */
  save(patch: Partial<DesktopContextConfig>): Promise<DesktopContextConfig> {
    const patchKeys = Object.keys(patch) as Array<keyof DesktopContextConfig>;
    return this.store.transact((cur) => {
      const prev = cloneConfig(cur);
      const next = sanitizeDesktopContextConfig(patch, cur);
      Object.assign(cur, next);
      this.notify();
      return {
        result: cloneConfig(cur),
        snapshot: (live) => cloneConfig(live),
        rollback: (live) => {
          const mutable = live as unknown as Record<string, unknown>;
          const prevRec = prev as unknown as Record<string, unknown>;
          for (const key of patchKeys) {
            if (key in prevRec) mutable[key] = prevRec[key];
          }
          this.notify();
        },
      };
    });
  }

  flush(): Promise<void> {
    return this.store.flush();
  }

  flushStrict(): Promise<void> {
    return this.store.flushStrict();
  }
}
