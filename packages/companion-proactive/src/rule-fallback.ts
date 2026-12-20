/**
 * Pure Rule-Based Candidate Decider (`activeDriver === 'rule'`).
 *
 * Completely isolated from the Decision Brain: runs ONLY when no Decision Model is
 * configured or when the operator explicitly selects `driverMode: 'rule'`. Preserves
 * every customizable rule parameter (interval, natural rhythm jitter, recovery buffer,
 * break reminder, startup greeting, game companion pacing, deep-work quiet, transitions).
 */
import type { DesktopTransitionEvent } from 'companion-context';
import type { ProactiveConfig, ProactiveRuleConfig } from './config.ts';
import type { ActivityScene, SceneAssessment } from './scene.ts';

export type RuleCandidateKind = 'startup_greeting' | 'break_reminder' | 'gentle_checkin';

export interface RuleCandidate {
  kind: RuleCandidateKind;
  topicKey: string;
  topicCooldownMs: number;
  contextHint: string;
  scene: ActivityScene;
  isGameCompanion?: boolean;
  isTransition?: boolean;
}

export function computeEffectiveCooldownMinutes(params: {
  rule: ProactiveRuleConfig;
  scene: ActivityScene;
  unansweredStreak: number;
  cycleJitterFactor: number;
}): number {
  const { rule, scene, unansweredStreak, cycleJitterFactor } = params;
  const streakMult = Math.min(4, 1 + unansweredStreak * 0.5);
  let base = rule.intervalMinutes * streakMult;
  if (rule.sceneAwareEnabled && rule.gameCompanionEnabled && scene === 'entertainment_game') {
    const floor = Math.max(1, rule.gameMinIntervalMinutes);
    base = Math.max(floor, rule.intervalMinutes * rule.gameCooldownMultiplier) * Math.min(2, 1 + unansweredStreak * 0.35);
  }
  const jitter = rule.naturalRhythm ? cycleJitterFactor : 1;
  return Math.max(1, Math.round(base * jitter * 10) / 10);
}

export function pickRuleCandidate(params: {
  cfg: ProactiveConfig;
  scene: SceneAssessment;
  nowMs: number;
  launchedAt: number;
  startupGreeted: boolean;
  continuousActiveMs: number;
  lastUserActivityAt: number;
  lastProactiveAt: number;
  unansweredStreak: number;
  cycleJitterFactor: number;
  pendingTransition: DesktopTransitionEvent | null;
  lastBreakAttemptAt?: number;
  breakRetryCooldownMs?: number;
  isTopicOnCooldown: (topicKey: string, cooldownMs: number, nowMs: number) => boolean;
}): RuleCandidate | null {
  const { cfg, scene, nowMs } = params;
  const rule = cfg.rule;
  const dateKey = new Date(nowMs).toISOString().slice(0, 10);

  if (cfg.startupGreeting && !params.startupGreeted && nowMs - params.launchedAt >= 15_000) {
    return {
      kind: 'startup_greeting',
      topicKey: `startup:${dateKey}`,
      topicCooldownMs: 6 * 3600_000,
      contextHint: `App just started; current scene: ${scene.scene}`,
      scene: scene.scene,
    };
  }

  if (
    rule.transitionTriggersEnabled
    && params.pendingTransition
    && nowMs - params.pendingTransition.at <= 10 * 60_000
  ) {
    const tr = params.pendingTransition;
    const topicKey = `transition:${tr.kind}:${Math.floor(tr.at / 1_800_000)}`;
    if (!params.isTopicOnCooldown(topicKey, 30 * 60_000, nowMs)) {
      return {
        kind: 'gentle_checkin',
        topicKey,
        topicCooldownMs: 30 * 60_000,
        contextHint: tr.summary,
        scene: scene.scene,
        isTransition: true,
      };
    }
  }

  if (
    cfg.breakReminder
    && params.continuousActiveMs >= cfg.breakMinutes * 60_000
    && !(
      params.lastBreakAttemptAt
      && params.breakRetryCooldownMs
      && nowMs - params.lastBreakAttemptAt < params.breakRetryCooldownMs
    )
    && !params.isTopicOnCooldown(`break:${dateKey}`, cfg.breakMinutes * 60_000, nowMs)
  ) {
    const mins = Math.round(params.continuousActiveMs / 60_000);
    return {
      kind: 'break_reminder',
      topicKey: `break:${dateKey}`,
      topicCooldownMs: cfg.breakMinutes * 60_000,
      contextHint: `Continuously active at the computer for ~${mins} minutes`,
      scene: scene.scene,
    };
  }

  const cooldownMin = computeEffectiveCooldownMinutes({
    rule,
    scene: scene.scene,
    unansweredStreak: params.unansweredStreak,
    cycleJitterFactor: params.cycleJitterFactor,
  });
  const lastRef = Math.max(params.lastUserActivityAt, params.lastProactiveAt);
  if (nowMs - lastRef < cooldownMin * 60_000) return null;

  const isGame = rule.sceneAwareEnabled && rule.gameCompanionEnabled && scene.scene === 'entertainment_game';
  const appHint = [scene.title, scene.processName ? `(${scene.processName})` : ''].filter(Boolean).join(' ');
  return {
    kind: 'gentle_checkin',
    topicKey: `${isGame ? 'game' : 'checkin'}:${Math.floor(nowMs / 1_800_000)}`,
    topicCooldownMs: 20 * 60_000,
    contextHint: isGame
      ? `Gaming/entertainment${appHint ? `: ${appHint}` : ''}`
      : `Routine check-in${appHint ? ` · foreground: ${appHint}` : ''}`,
    scene: scene.scene,
    isGameCompanion: isGame,
  };
}
