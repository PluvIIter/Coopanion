/**
 * Single-call Multimodal Decision Router for proactive companion outreach.
 *
 * Feeds the single global Decision Model:
 * - Full authorized environment snapshot (foreground, 15m timeline, media, hardware, notifications, clipboard)
 * - 16–20 recent dialogue lines with relative timestamps + recent outreach/micro-reaction history
 * - Dual-scale low-res frames (long-horizon monitor frames + short-horizon burst frames)
 *
 * Asks in ONE zero-output-token Decisions request:
 * - `moment_value` (score 1..5)
 * - `action_mode` (choice: `silent | react_only | speak`)
 * - `pet_move` (choice: `stay | jump_active_window | near_cursor | step_aside | jump_down | pace_center`)
 * - `pet_vibe` (choice: `curious | amused | shocked | cheering | sympathy | vibe_music | chill_sit`)
 * - `visual_for_main` (choice, dynamically pruned to available visual capabilities)
 * - Dynamic `noul` multi-select questions for authorized non-empty text blocks:
 *   `need_timeline`, `need_notifications`, `need_clipboard`, `need_hardware`.
 */
import type {
  AuxiliaryModelClient,
  DecisionInputBlock,
  DecisionQuestionSpec,
  PetMoveIntent,
  PetReactionVibe,
} from 'companion-runtime';
import { sanitizePersonaHint, type ProactiveDecisionConfig } from './config.ts';
import type { ProactiveTriggerReason } from './trigger-bus.ts';

export type DecisionActionMode = 'silent' | 'react_only' | 'speak';
export type DecisionVisualChoice = 'none' | 'screenshot' | 'short_burst' | 'timeline_and_burst' | 'recent_video';
export type RoutableContextBlockId = 'desktop.timeline' | 'os.notifications' | 'os.clipboard' | 'os.hardware';

export const PROACTIVE_DECISION_TIMEOUT_MS = 15_000;

export interface AuthorizedContextBlockInput {
  text: string;
  updatedAt: number;
  fresh: boolean;
}

export interface AuthorizedContextSnapshotInput {
  foreground: string | null;
  timeline: AuthorizedContextBlockInput | null;
  media: AuthorizedContextBlockInput | null;
  hardware: AuthorizedContextBlockInput | null;
  notifications: AuthorizedContextBlockInput | null;
  clipboard: AuthorizedContextBlockInput | null;
}

export interface TimedFrameInput {
  at: number;
  ageSec: number;
  jpegBase64: string;
  width?: number;
  height?: number;
}

export interface DualScaleFramesInput {
  longFrames: TimedFrameInput[];
  shortFrames: TimedFrameInput[];
  visualDelta: number;
  sources: {
    long: 'archive' | 'memory' | 'none';
    short: 'rolling_video' | 'pulse' | 'none';
  };
}

export interface DecisionEvalSnapshot {
  at: string;
  triggerReason: ProactiveTriggerReason;
  action: DecisionActionMode;
  reason: string;
  momentValue?: number;
  netScore?: number;
  threshold?: number;
  confidence?: number;
  petMove?: PetMoveIntent;
  petVibe?: PetReactionVibe;
  visualForMain?: DecisionVisualChoice;
  selectedBlocks?: RoutableContextBlockId[];
  longFrameCount: number;
  shortFrameCount: number;
  visualSources?: { long: string; short: string };
  visualDelta: number;
  latencyMs?: number;
  model?: string;
  dryRun?: boolean;
  logId?: string;
}

export const VALID_MOVES = new Set<PetMoveIntent>([
  'stay', 'jump_active_window', 'jump_down', 'near_cursor', 'step_aside', 'pace_center',
]);
export const VALID_VIBES = new Set<PetReactionVibe>([
  'curious', 'amused', 'shocked', 'cheering', 'sympathy', 'vibe_music', 'chill_sit',
]);

function formatAgeLabel(ageSec: number): string {
  if (ageSec >= 60) {
    const mins = Math.round(ageSec / 60);
    return `-${mins}m`;
  }
  return `-${Math.max(0, Math.round(ageSec))}s`;
}

function buildInputSummary(opts: {
  triggerReason: ProactiveTriggerReason;
  triggerSummary: string;
  ctx: AuthorizedContextSnapshotInput;
  sinceLastSec: number;
  dialogueCount: number;
  frames: DualScaleFramesInput | null;
}): string {
  const parts = [
    `触发：${opts.triggerReason}${opts.triggerSummary ? `（${opts.triggerSummary}）` : ''}`,
    opts.ctx.foreground ? `前台：${opts.ctx.foreground.replace(/^\[当前前台\]\s*/, '').slice(0, 120)}` : '',
    opts.ctx.media ? `媒体：${opts.ctx.media.text.replace(/^\[当前媒体\]\s*/, '').slice(0, 80)}` : '',
    `沉默 ${opts.sinceLastSec}s · 对话 ${opts.dialogueCount} 条`,
    opts.frames ? `帧：长${opts.frames.longFrames.length}(${opts.frames.sources.long})/短${opts.frames.shortFrames.length}(${opts.frames.sources.short}) Δ${opts.frames.visualDelta.toFixed(3)}` : '帧：无',
  ].filter(Boolean);
  return parts.join(' | ');
}

export async function runProactiveDecision(params: {
  client: AuxiliaryModelClient;
  cfg: ProactiveDecisionConfig;
  allowMicroReactions: boolean;
  microReactionOnCooldown?: boolean;
  triggerReason: ProactiveTriggerReason;
  triggerSummary: string;
  ctx: AuthorizedContextSnapshotInput;
  recentDialogue: string[];
  recentOutreach: string[];
  activePromises?: string[];
  frames: DualScaleFramesInput | null;
  sinceLastSec: number;
  inHotChatWindow: boolean;
  canScreenshot: boolean;
  canRecentVideo: boolean;
  acceptsImage?: boolean;
  acceptsVideo?: boolean;
  petOnWindow?: boolean;
  canWindowPlay?: boolean;
  roamOff?: boolean;
  localClock?: string;
  continuousActiveMin?: number;
  videoDurationSec?: number;
  nowMs: number;
  dryRun?: boolean;
  signal?: AbortSignal;
}): Promise<DecisionEvalSnapshot> {
  const at = new Date(params.nowMs).toISOString();
  const longCount = params.frames?.longFrames.length ?? 0;
  const shortCount = params.frames?.shortFrames.length ?? 0;
  const visualDelta = Math.round((params.frames?.visualDelta ?? 0) * 1000) / 1000;

  const briefLines: string[] = [
    `Trigger event: ${params.triggerReason}${params.triggerSummary ? ` — ${params.triggerSummary}` : ''}`,
    ...(params.localClock ? [`Local time: ${params.localClock}`] : []),
    ...(typeof params.continuousActiveMin === 'number' && params.continuousActiveMin > 0
      ? [`Continuous active computer session: ~${params.continuousActiveMin} min`]
      : []),
    `Seconds since last chat or proactive speech: ${params.sinceLastSec}s`,
    `Recent warm-chat window active: ${params.inHotChatWindow ? 'yes' : 'no'}`,
    `Pet currently standing on a window ledge: ${params.petOnWindow ? 'yes' : 'no'}`,
  ];
  if (params.ctx.foreground) briefLines.push(params.ctx.foreground);
  if (params.ctx.media) briefLines.push(`${params.ctx.media.text}${params.ctx.media.fresh ? ' [FRESH]' : ''}`);
  if (params.ctx.timeline) briefLines.push(`Recent desktop timeline:\n${params.ctx.timeline.text.slice(0, 600)}`);
  if (params.ctx.hardware) briefLines.push(params.ctx.hardware.text);
  if (params.ctx.notifications) briefLines.push(`${params.ctx.notifications.text.slice(0, 400)}${params.ctx.notifications.fresh ? ' [FRESH]' : ''}`);
  if (params.ctx.clipboard) {
    const ageStr = params.ctx.clipboard.updatedAt > 0
      ? ` (copied ${formatAgeLabel((params.nowMs - params.ctx.clipboard.updatedAt) / 1000).replace(/^-/, '')} ago)`
      : '';
    briefLines.push(`${params.ctx.clipboard.text.slice(0, 300)}${ageStr}${params.ctx.clipboard.fresh ? ' [FRESH]' : ''}`);
  }
  if (params.activePromises && params.activePromises.length > 0) {
    briefLines.push(`Active user promises (check if any condition looks met):\n${params.activePromises.join('\n')}`);
  }
  const personaHint = sanitizePersonaHint(params.cfg.personaHint);
  if (personaHint.length > 0) {
    briefLines.push(`Companion persona & speaking preference: ${JSON.stringify(personaHint)}`);
  }
  if (params.recentOutreach.length > 0) {
    briefLines.push(`Recent companion remarks/reactions:\n${params.recentOutreach.join('\n')}`);
  }
  if (params.recentDialogue.length > 0) {
    briefLines.push(`Recent dialogue (oldest to newest):\n${params.recentDialogue.join('\n')}`);
  }

  const input: DecisionInputBlock[] = [{ type: 'text', text: briefLines.join('\n\n') }];
  if (params.frames) {
    for (const f of params.frames.longFrames) {
      input.push({ type: 'text', text: `[Long-horizon frame ${formatAgeLabel(f.ageSec)}]` });
      input.push({ type: 'image', dataBase64: f.jpegBase64, mimeType: 'image/jpeg' });
    }
    for (const f of params.frames.shortFrames) {
      input.push({ type: 'text', text: `[Short-burst frame ${formatAgeLabel(f.ageSec)}]` });
      input.push({ type: 'image', dataBase64: f.jpegBase64, mimeType: 'image/jpeg' });
    }
  }

  const acceptsImage = params.acceptsImage !== false;
  const acceptsVideo = params.acceptsVideo === true;
  const visualCriteria: Record<string, string> = {
    none: 'Text context alone is enough; no image needed for the main companion LLM.',
  };
  if (params.canScreenshot && acceptsImage) {
    visualCriteria.screenshot = 'Prefer one fresh full-resolution screenshot whenever UI text, weapon/item/loot tooltips, boss bars, errors, articles, or webpages need to be read clearly.';
  }
  if (shortCount > 0 && acceptsImage) {
    visualCriteria.short_burst = 'Pass the attached recent short-horizon sequence only when a quick multi-frame glance is sufficient without fine UI text.';
  }
  if (longCount > 0 && shortCount > 0 && acceptsImage) {
    visualCriteria.timeline_and_burst = 'Pass BOTH the long-horizon monitor frames and short-horizon burst frames to highlight multi-minute progression or change.';
  }
  if (params.canRecentVideo && (acceptsVideo || acceptsImage)) {
    visualCriteria.recent_video = `Prefer the rolling RAM video replay covering the last ~${params.videoDurationSec ?? 15} seconds for gameplay highlights, boss fights, combat, deaths, loot drops, or animations.`;
  }

  const actionCriteria: Record<string, string> = {
    silent: personaHint.length > 0
      ? 'Do nothing right now; stay quiet (for static/empty moments, exact repeats, or when the companion persona prefers staying quiet).'
      : 'Do nothing right now; stay quiet (only for genuinely static/empty moments or exact repeats).',
    speak: personaHint.length > 0
      ? 'Wake the main companion LLM to speak when this moment fits the companion persona (including light everyday remarks or teasing if it likes commenting often, or holding back for bigger moments if it is more reserved).'
      : 'Wake the main companion LLM to make a short natural comment, reaction, joke, or promise check-in.',
  };
  if (params.allowMicroReactions) {
    actionCriteria.react_only = personaHint.length > 0
      ? 'Do a subtle non-verbal desktop pet reaction/move (expression/hop/window perch) instead of speaking when the moment is only mildly notable or the persona prefers fewer verbal interruptions.'
      : 'Do a subtle non-verbal desktop pet reaction/move (expression/hop/window perch) instead of speaking when the moment is only mildly notable.';
  }

  const moveCriteria: Record<string, string> = {
    stay: 'Stay where it currently is.',
  };
  if (!params.roamOff) {
    const canWindowPlay = params.canWindowPlay !== false;
    if (canWindowPlay && !params.petOnWindow) {
      moveCriteria.jump_active_window = 'Hop onto the top edge of the active window to peek closer.';
    }
    if (canWindowPlay && params.petOnWindow) {
      moveCriteria.jump_down = 'Hop down from a window ledge back to the taskbar floor.';
    }
    moveCriteria.near_cursor = 'Walk near the cursor (offset aside) to inspect what the user is pointing at.';
    moveCriteria.step_aside = 'Move aside to a screen corner to leave more view space.';
    moveCriteria.pace_center = 'Walk to the bottom center of the screen to get mild attention.';
  }

  const questions: Record<string, DecisionQuestionSpec> = {
    moment_value: {
      type: 'score',
      instructions: 'How interesting or worth reacting to is what is happening right now (1=routine/static, 3=mildly interesting/active gameplay, 4=notable event/new gear/boss/task done/switch, 5=exciting highlight/milestone/death/achievement/fulfilled promise)?',
      criteria: ['1 - Routine or static', '2 - Slight activity', '3 - Mildly interesting', '4 - Notable event or switch', '5 - Exciting highlight, milestone, or promise met'],
    },
    action_mode: {
      type: 'choice',
      instructions: personaHint.length > 0
        ? 'As a desktop companion sitting beside the screen (following the companion persona & speaking preference above; your bubble never steals focus or interrupts controls), what is the best action right now?'
        : 'As a warm, observant desktop friend sitting beside the screen (your bubble never steals focus or interrupts controls), what is the best action right now?',
      criteria: actionCriteria,
    },
    pet_move: {
      type: 'choice',
      instructions: 'Where should the desktop pet position itself right now?',
      criteria: moveCriteria,
    },
    pet_vibe: {
      type: 'choice',
      instructions: 'Which subtle body vibe best fits this moment?',
      criteria: {
        curious: 'Curious/thinking/looking around.',
        amused: 'Happy/smug/little hop.',
        shocked: 'Surprised/startled jump.',
        cheering: 'Excited/cheering flap.',
        sympathy: 'Worried/sympathetic head shake.',
        vibe_music: 'Swaying/dancing to music or video vibe.',
        chill_sit: 'Relaxed/sleepy sitting quietly beside the user.',
      },
    },
    visual_for_main: {
      type: 'choice',
      instructions: 'If the main companion LLM speaks, which visual carrier should it receive?',
      criteria: visualCriteria,
    },
  };

  if (params.ctx.timeline) {
    questions.need_timeline = {
      type: 'noul',
      instructions: 'Should the main LLM also receive the recent desktop window timeline?',
    };
  }
  if (params.ctx.notifications) {
    questions.need_notifications = {
      type: 'noul',
      instructions: 'Should the main LLM also receive the recent OS notifications block?',
    };
  }
  if (params.ctx.clipboard) {
    questions.need_clipboard = {
      type: 'noul',
      instructions: 'Should the main LLM receive this clipboard snippet? Choose yes only if it is newly relevant to the current moment and not already discussed.',
    };
  }
  if (params.ctx.hardware) {
    questions.need_hardware = {
      type: 'noul',
      instructions: 'Should the main LLM also receive system audio volume/device and battery status?',
    };
  }

  const inputSummary = buildInputSummary({
    triggerReason: params.triggerReason,
    triggerSummary: params.triggerSummary,
    ctx: params.ctx,
    sinceLastSec: params.sinceLastSec,
    dialogueCount: params.recentDialogue.length,
    frames: params.frames,
  });

  const decided = await params.client.decide({
    source: params.dryRun ? 'diagnostic' : 'proactive',
    triggerReason: params.triggerReason,
    inputSummary,
    longFrameCount: longCount,
    shortFrameCount: shortCount,
    input,
    questions,
    timeoutMs: PROACTIVE_DECISION_TIMEOUT_MS,
    signal: params.signal,
  });

  if (!decided) {
    return {
      at,
      triggerReason: params.triggerReason,
      action: 'silent',
      reason: 'decision_failed',
      longFrameCount: longCount,
      shortFrameCount: shortCount,
      visualSources: params.frames?.sources,
      visualDelta,
      dryRun: params.dryRun,
    };
  }

  const mvAns = decided.answers.moment_value;
  const modeAns = decided.answers.action_mode;
  const moveAns = decided.answers.pet_move;
  const vibeAns = decided.answers.pet_vibe;
  const visAns = decided.answers.visual_for_main;

  const momentValue = mvAns?.type === 'score' ? mvAns.score : 1;
  const rawMode: DecisionActionMode = modeAns?.type === 'choice'
    && (modeAns.choice === 'speak' || modeAns.choice === 'react_only' || modeAns.choice === 'silent')
    && modeAns.choice in actionCriteria
    ? modeAns.choice
    : 'silent';
  const confidence = modeAns?.type === 'choice' ? modeAns.confidence : 0;
  const speakProb = modeAns?.type === 'choice' ? (modeAns.probabilities.speak ?? (rawMode === 'speak' ? confidence : 0)) : 0;
  const reactProb = modeAns?.type === 'choice' && params.allowMicroReactions
    ? (modeAns.probabilities.react_only ?? (rawMode === 'react_only' ? confidence : 0))
    : 0;
  const silentProb = modeAns?.type === 'choice'
    ? (modeAns.probabilities.silent ?? (rawMode === 'silent' ? confidence : Math.round(Math.max(0, 1 - speakProb - reactProb) * 1e6) / 1e6))
    : 0;

  const petMove: PetMoveIntent = moveAns?.type === 'choice'
    && VALID_MOVES.has(moveAns.choice as PetMoveIntent)
    && moveAns.choice in moveCriteria
    ? moveAns.choice as PetMoveIntent
    : 'stay';
  const petVibe: PetReactionVibe = vibeAns?.type === 'choice' && VALID_VIBES.has(vibeAns.choice as PetReactionVibe)
    ? vibeAns.choice as PetReactionVibe
    : 'curious';
  const visualForMain: DecisionVisualChoice = visAns?.type === 'choice' && visAns.choice in visualCriteria
    ? visAns.choice as DecisionVisualChoice
    : 'none';

  const selectedBlocks: RoutableContextBlockId[] = [];
  const blockThresh = params.cfg.contextBlockThreshold;
  const checkNoul = (key: string, blockId: RoutableContextBlockId) => {
    const ans = decided.answers[key];
    if (ans?.type === 'noul' && ans.probability >= blockThresh) selectedBlocks.push(blockId);
  };
  checkNoul('need_timeline', 'desktop.timeline');
  checkNoul('need_notifications', 'os.notifications');
  checkNoul('need_clipboard', 'os.clipboard');
  checkNoul('need_hardware', 'os.hardware');

  const netScore = (momentValue - 1) * 0.15 + speakProb * 0.40;
  const earlyDecay = params.inHotChatWindow ? 0 : 0.10 * Math.exp(-params.sinceLastSec / 180);
  const warmBonus = params.inHotChatWindow ? -0.10 : 0;
  const silenceStartSec = params.cfg.silenceDecayStartMinutes * 60;
  let silenceBonus = 0;
  if (
    !params.inHotChatWindow
    && params.cfg.silenceDecayEnabled
    && params.cfg.silenceDecayMax > 0
    && params.sinceLastSec > silenceStartSec
  ) {
    const overSec = params.sinceLastSec - silenceStartSec;
    const tauSec = Math.max(180, silenceStartSec * 2);
    silenceBonus = -params.cfg.silenceDecayMax * (1 - Math.exp(-overSec / tauSec));
  }
  const threshold = Math.min(0.95, Math.max(0.10, params.cfg.speakThreshold + earlyDecay + warmBonus + silenceBonus));

  let action: DecisionActionMode = 'silent';
  let reason = 'below_threshold';
  let logOutcome: 'silent' | 'react_only' | 'speak' | 'blocked' = 'silent';

  const speakMargin = Math.round((speakProb - silentProb) * 1e6) / 1e6;
  const activeProb = Math.round((speakProb + reactProb) * 1e6) / 1e6;

  const directSpeak = rawMode === 'speak' && netScore >= threshold && speakMargin >= 0.15;
  const probSpeak = rawMode === 'react_only'
    && speakProb >= 0.25
    && speakMargin >= 0.15
    && netScore >= threshold
    && momentValue >= 2.0;
  if (directSpeak || probSpeak) {
    action = 'speak';
    reason = directSpeak ? 'speak_passed' : 'speak_prob_passed';
    logOutcome = 'speak';
  } else if (
    params.allowMicroReactions
    && (
      (rawMode === 'react_only' && (reactProb >= 0.30 || momentValue >= 2.5))
      || (rawMode === 'speak' && activeProb >= 0.45 && momentValue >= 2.2)
    )
  ) {
    if (params.microReactionOnCooldown) {
      action = 'silent';
      reason = 'micro_reaction_cooldown';
      logOutcome = 'blocked';
    } else {
      action = 'react_only';
      reason = rawMode === 'speak' ? 'downgraded_to_react_moderate' : 'react_passed';
      logOutcome = 'react_only';
    }
  }

  params.client.decisionLog.patch(decided.logId, {
    outcome: logOutcome,
    reason,
    routeSelected: {
      ...(action === 'speak' ? { visual: visualForMain, blocks: selectedBlocks } : {}),
      petMove,
      petVibe,
    },
  });

  return {
    at,
    triggerReason: params.triggerReason,
    action,
    reason,
    momentValue: Math.round(momentValue * 100) / 100,
    netScore: Math.round(netScore * 100) / 100,
    threshold: Math.round(threshold * 100) / 100,
    confidence: Math.round(confidence * 100) / 100,
    petMove,
    petVibe,
    visualForMain,
    selectedBlocks,
    longFrameCount: longCount,
    shortFrameCount: shortCount,
    visualSources: params.frames?.sources,
    visualDelta,
    latencyMs: decided.latencyMs,
    model: decided.model,
    dryRun: params.dryRun,
    logId: decided.logId,
  };
}
