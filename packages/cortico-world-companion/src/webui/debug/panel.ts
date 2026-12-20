/**
 * `debug` panel (调试):
 * Consolidated observability tab for `cortico-world-companion`:
 *   1. Manual preview / trigger & breaker reset + runtime status pills
 *   2. Engine state, live timers, hourly budget & TriggerBus queue
 *   3. Full perceived environment snapshot (desktop, input, burst-pause, vision rings/archive, OS sensors, watches with cancel, recent dialogue)
 *   4. Recent outreach & micro-reactions ledger
 *   5. Decision Model live call logs (filter, expand, clear)
 */
import type { DecisionEvalSnapshot, ProactiveDriverActive } from 'companion-proactive';
import type { DecisionCallSource, DecisionLogEntry, DecisionLogOutcome } from 'companion-runtime';
import type { WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import { emptyInline, errText, formatLocalTime, outlineButton, runLocked } from '../ui-helpers.ts';
import { debugText } from './strings.ts';

interface DebugSnapshot {
  nowMs: number;
  worldRunning: boolean;
  mainLoopBusy: boolean;
  voiceActive: boolean;
  canDeliverProactive: boolean;
  guardrails: { privacyMode: boolean; quietHoursEnabled: boolean; quietStartHour: number; quietEndHour: number };
  quietHoursActive: boolean;
  temporaryDnd: { active: boolean; label?: string; ownerId?: string };
  petState: { quietActive?: boolean; mood?: string; [k: string]: unknown } | null;
  decisionModel: {
    ready: boolean;
    activeProfileName: string | null;
    activeProfileId: string | null;
    breaker: { open: boolean; remainingMs: number; consecutiveFailures?: number; profileId?: string | null };
  };
  proactive: {
    nowMs: number;
    enabled: boolean;
    activeDriver: ProactiveDriverActive;
    driverMode: string;
    activityPreset: string;
    currentScene: { scene: string; reason: string; source: string; processName: string | null; title: string | null };
    countdown: { effectiveCooldownMinutes: number; remainingMs?: number; [k: string]: unknown };
    pause?: { active: boolean; untilMs: number; remainingMs: number; reason: string | null };
    budget: { usedLastHour: number; limit: number; modelReady: boolean; visualAvailable: boolean };
    flags: {
      inFlight: boolean;
      pendingQueued: boolean;
      pendingProactiveTurn: { kind: string; topicKey: string; deliveredAt: number; ageMs: number; spoke: boolean } | null;
      pendingTransition: { kind: string; summary: string; at: number; ageMs: number } | null;
      startupGreeted: boolean;
      startupGreetingAttempted: boolean;
      inHotChatWindow: boolean;
    };
    timers: {
      sinceLastMs: number;
      lastUserActivityAt: number;
      lastRealChatAt: number;
      lastProactiveAt: number;
      lastBreakAttemptAt: number;
      lastMicroReactionAt: number;
      minSilenceRemainingMs: number;
      microReactionCooldownRemainingMs: number;
      nextGameHeartbeatInMs: number | null;
      nextNormalHeartbeatInMs: number | null;
      continuousActiveMs: number;
      breakTargetMs: number;
      awayAccumMs: number;
      backoffRemainingMs: number;
    };
    triggerBus: {
      pending: { reason: string; at: number; summary: string; ttlRemainingMs: number } | null;
      lastDispatchedAt: number;
      lastHeartbeatAt: number;
    };
    lastDecisionEval: DecisionEvalSnapshot | null;
    recentOutreach: Array<{ text: string; topicKey: string; deliveredAt: string }>;
    recentReactions: Array<{ at: string; move: string; vibe: string; reason: string }>;
  };
  wait?: { active: boolean; fireAtMs: number; remainingMs: number; reason: string | null; attachVisual: string; chainCount: number };
  promises?: Array<{ id: string; condition: string; note: string; createdAt: number; expiresAt: number }>;
  desktop: {
    running: boolean;
    privacyMode: boolean;
    rawForeground: { processName: string | null; title: string | null; fullscreen: boolean } | null;
    sanitizedForeground: { processName: string | null; title: string | null; fullscreen: boolean };
    sensitiveHit: string | null;
    browser: { isBrowser: boolean; browserName: string | null; pageTitle: string | null };
    input: {
      idleMs: number | null;
      keyboardMouseIdleMs: number | null;
      gamepadActive: boolean;
      intensity: string;
      activeTicksInWindow: number;
      windowSec: number;
      intenseThresholdPct: number;
    };
    burstPauseState: { wasIntense: boolean; pauseSince: number; burstPauseFired: boolean };
    timelineText: string | null;
    watches: Array<{ id: string; kind: string; origin: string; reason: string; triggeredCount: number; permanent?: boolean }>;
  };
  vision: {
    running: boolean;
    screenshotAvailable: boolean;
    rollingVideoEnabled: boolean;
    snapshotArchiveEnabled: boolean;
    acceptsVideo: boolean;
    snapshots: { count: number; totalBytes: number };
    stats: {
      pulseRingCount: number;
      macroRingCount: number;
      lastVisualDelta: number;
      lastPulseAt: number | null;
      recorderRunning: boolean;
      recorderError: string | null;
      pausedReason: string | null;
    };
  };
  os: {
    worldRunning: boolean;
    platformSupported: boolean;
    privacyMode: boolean;
    helperRunning: boolean;
    helperNeeded: boolean;
    media: { title?: string; artist?: string; status?: string } | null;
    audio: { volumePct?: number; muted?: boolean; deviceName?: string } | null;
    battery: { percent?: number; charging?: boolean } | null;
    clipboardPreview: string | null;
    notificationCount: number;
    recentNotifications: Array<{ at: number; appId: string; title: string; body: string }>;
  };
  recentDialogue: Array<{ role: 'user' | 'assistant'; text: string; at: number }>;
}

function fmtDur(ms: number | null | undefined, disabledLabel = 'off'): string {
  if (ms === null || ms === undefined) return disabledLabel;
  if (ms <= 0) return '0s';
  if (ms < 60_000) return `${Math.ceil(ms / 1000)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

function fmtClock(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function outcomePillClass(outcome: DecisionLogOutcome): string {
  if (outcome === 'error') return 'pill companion-pill-bad';
  if (outcome === 'speak' || outcome === 'react_only' || outcome === 'routed') return 'pill on';
  return 'pill off';
}

function formatLogDetails(entry: DecisionLogEntry): string {
  const lines: string[] = [];
  if (entry.inputSummary) lines.push(`summary: ${entry.inputSummary}`);
  if (entry.model || entry.latencyMs !== undefined || entry.inputTokens !== undefined) {
    lines.push([
      entry.model ? `model=${entry.model}` : '',
      entry.latencyMs !== undefined ? `latency=${entry.latencyMs}ms` : '',
      entry.inputTokens !== undefined ? `input_tokens=${entry.inputTokens}` : '',
      entry.imageCount !== undefined ? `images=${entry.imageCount}` : '',
      entry.longFrameCount !== undefined || entry.shortFrameCount !== undefined
        ? `dual_frames(long=${entry.longFrameCount ?? 0}, short=${entry.shortFrameCount ?? 0})`
        : '',
    ].filter(Boolean).join(' · '));
  }
  if (entry.routeSelected) lines.push(`route: ${JSON.stringify(entry.routeSelected)}`);
  if (entry.answers && Object.keys(entry.answers).length > 0) {
    const ansParts = Object.entries(entry.answers).map(([k, a]) => {
      if (a.type === 'noul') return `${k}=noul(${a.probability.toFixed(2)}, c=${a.confidence.toFixed(2)})`;
      if (a.type === 'score') return `${k}=score(${a.score.toFixed(2)}, c=${a.confidence.toFixed(2)})`;
      return `${k}=choice(${a.choice}, c=${a.confidence.toFixed(2)})`;
    });
    lines.push(`answers: ${ansParts.join(' | ')}`);
  }
  if (entry.error) lines.push(`error: ${entry.error}`);
  return lines.join('\n') || `${entry.stage} · ${entry.reason}`;
}

export const debugPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = debugText(language);
    const wrap = ui.h('div', 'companion-section-group companion-suite-scope');

    let autoRefresh = true;
    let privacyActive = false;
    let snapSeq = 0;
    let snapMutations = 0;
    let snapNeedResync = false;
    let logSeq = 0;
    let logMutations = 0;
    let logNeedResync = false;
    let logFilter: DecisionLogOutcome | 'all' = 'all';
    let sourceFilter: DecisionCallSource | 'all' = 'all';
    let lastLogsFingerprint = '';
    const expandedLogs = new Set<string>();
    const pendingCancelWatchIds = new Set<string>();
    const pendingRemovePromiseIds = new Set<string>();

    const makeCard = (grid: HTMLElement, key: string, val: string, sub?: string) => {
      const card = ui.h('div', 'companion-debug-card');
      card.append(ui.h('div', 'companion-debug-key', key));
      card.append(ui.h('div', 'companion-debug-val', val));
      if (sub) card.append(ui.h('div', 'companion-debug-sub', sub));
      grid.append(card);
    };

    /* ---------- 1. Live Overview & Manual Trigger ---------- */
    const topSheet = ui.sheet({ title: t.triggerTitle, desc: t.triggerDesc });
    const statusPills = ui.rowbar();
    statusPills.classList.add('companion-guardrails-bar');
    const msgLine = ui.msgline('');

    const refreshBtn = outlineButton(ui, t.refreshBtn, () => {
      lastLogsFingerprint = '';
      if (snapMutations === 0) syncSnapshot();
      else snapNeedResync = true;
      if (logMutations === 0) syncLogs();
      else logNeedResync = true;
    });
    const autoRefSw = ui.checkbox(t.autoRefreshCheck, {
      checked: true,
      onChange: (on) => { autoRefresh = on; },
    });
    const previewBtn = outlineButton(ui, t.previewBtn, () => void runPreview(false));
    const triggerNowBtn = outlineButton(ui, t.triggerNowBtn, () => void runPreview(true));
    const resetBreakerBtn = outlineButton(ui, t.resetBreakerBtn, () => {
      snapMutations += 1;
      const mySeq = ++snapSeq;
      void runLocked(ui, [resetBreakerBtn], () => ctx.invoke<DebugSnapshot>('resetBreaker', []))
        .then((s) => {
          if (signal.aborted) return;
          if (mySeq !== snapSeq) { snapNeedResync = true; return; }
          snapSeq += 1;
          msgLine.classList.remove('bad');
          msgLine.textContent = '';
          renderSnapshot(s);
        })
        .catch((e) => { if (!signal.aborted && mySeq === snapSeq) { msgLine.classList.add('bad'); msgLine.textContent = errText(e); } })
        .finally(() => {
          snapMutations = Math.max(0, snapMutations - 1);
          if (!signal.aborted && snapMutations === 0 && snapNeedResync) {
            snapNeedResync = false;
            syncSnapshot();
          }
        });
    });
    resetBreakerBtn.hidden = true;

    const toolbar = ui.rowbar();
    toolbar.style.marginBottom = '0';
    toolbar.append(refreshBtn, previewBtn, triggerNowBtn, resetBreakerBtn, autoRefSw.el, msgLine);

    const previewBox = ui.h('div', 'companion-preview-box');
    previewBox.hidden = true;
    topSheet.body.append(statusPills, toolbar, previewBox);

    /* ---------- 2. Engine State & Timers ---------- */
    const stateSheet = ui.sheet({ title: t.stateTitle, desc: t.stateDesc });
    const stateGrid = ui.h('div', 'companion-debug-grid');
    const actionRow = ui.rowbar();
    actionRow.style.marginTop = '8px';
    actionRow.style.marginBottom = '0';
    const runSimpleSnapMutation = (btn: HTMLButtonElement, method: string, args: unknown[] = []) => {
      snapMutations += 1;
      const mySeq = ++snapSeq;
      void runLocked(ui, [btn], () => ctx.invoke<DebugSnapshot>(method, args))
        .then((next) => {
          if (signal.aborted) return;
          if (mySeq !== snapSeq) { snapNeedResync = true; return; }
          snapSeq += 1;
          msgLine.classList.remove('bad');
          msgLine.textContent = '';
          renderSnapshot(next);
        })
        .catch((e) => {
          if (!signal.aborted && mySeq === snapSeq) {
            msgLine.classList.add('bad');
            msgLine.textContent = errText(e);
          }
        })
        .finally(() => {
          snapMutations = Math.max(0, snapMutations - 1);
          if (!signal.aborted && snapMutations === 0 && snapNeedResync) {
            snapNeedResync = false;
            syncSnapshot();
          }
        });
    };
    const resumePauseBtn = outlineButton(ui, t.resumePauseBtn, () => runSimpleSnapMutation(resumePauseBtn, 'cancelPause'));
    resumePauseBtn.hidden = true;
    const cancelWaitBtn = outlineButton(ui, t.cancelWaitBtn, () => runSimpleSnapMutation(cancelWaitBtn, 'cancelWait'));
    cancelWaitBtn.hidden = true;
    actionRow.append(resumePauseBtn, cancelWaitBtn);
    const promisesHead = ui.h('div', 'companion-debug-subhead', t.secPromises);
    const promisesList = ui.h('div', 'companion-card-list');
    stateSheet.body.append(stateGrid, actionRow, promisesHead, promisesList);

    /* ---------- 3. Perceived Environment Snapshot ---------- */
    const envSheet = ui.sheet({ title: t.envTitle, desc: t.envDesc });
    const desktopHead = ui.h('div', 'companion-debug-subhead', t.secDesktop);
    const desktopGrid = ui.h('div', 'companion-debug-grid');
    const visionHead = ui.h('div', 'companion-debug-subhead', t.secVision);
    const visionGrid = ui.h('div', 'companion-debug-grid');
    const osHead = ui.h('div', 'companion-debug-subhead', t.secOs);
    const osGrid = ui.h('div', 'companion-debug-grid');
    const watchesHead = ui.h('div', 'companion-debug-subhead', t.secWatches);
    const watchesList = ui.h('div', 'companion-card-list');
    const timelineHead = ui.h('div', 'companion-debug-subhead', t.secTimeline);
    const timelinePre = ui.h('pre', 'companion-debug-pre', t.timelineEmpty);
    const notifHead = ui.h('div', 'companion-debug-subhead', t.secNotifications);
    const notifPre = ui.h('pre', 'companion-debug-pre', t.notifEmpty);
    const dialogueHead = ui.h('div', 'companion-debug-subhead', t.secDialogue);
    const dialoguePre = ui.h('pre', 'companion-debug-pre', t.dialogueEmpty);

    envSheet.body.append(
      desktopHead, desktopGrid,
      visionHead, visionGrid,
      osHead, osGrid,
      watchesHead, watchesList,
      timelineHead, timelinePre,
      notifHead, notifPre,
      dialogueHead, dialoguePre,
    );

    /* ---------- 4. Recent Outreach & Micro-Reactions ---------- */
    const ledgerSheet = ui.foldSheet('debug-outreach-ledger', { title: t.ledgerTitle });
    const ledgerList = ui.h('div', 'companion-card-list');
    ledgerSheet.body.append(ledgerList);

    /* ---------- 5. Decision Model Call Logs ---------- */
    const logsSheet = ui.sheet({ title: t.logsTitle, desc: t.logsDesc });
    const sourceSel = ui.select({
      value: 'all',
      options: [
        { value: 'all', label: t.srcAll },
        { value: 'proactive', label: t.srcProactive },
        { value: 'context-router', label: t.srcRouter },
        { value: 'diagnostic', label: t.srcDiagnostic },
        { value: 'probe', label: t.srcProbe },
      ],
      onChange: (v) => {
        sourceFilter = v as DecisionCallSource | 'all';
        lastLogsFingerprint = '';
        if (logMutations === 0) syncLogs();
        else logNeedResync = true;
      },
    });
    const filterSel = ui.select({
      value: 'all',
      options: [
        { value: 'all', label: t.filterAll },
        { value: 'speak', label: t.filterSpeak },
        { value: 'react_only', label: t.filterReact },
        { value: 'routed', label: t.filterRouted },
        { value: 'silent', label: t.filterSilent },
        { value: 'blocked', label: t.filterBlocked },
        { value: 'error', label: t.filterError },
      ],
      onChange: (v) => {
        logFilter = v as DecisionLogOutcome | 'all';
        lastLogsFingerprint = '';
        if (logMutations === 0) syncLogs();
        else logNeedResync = true;
      },
    });
    const logMsg = ui.msgline('');
    const clearBtn = outlineButton(ui, t.clearLogsBtn, () => {
      logMutations += 1;
      const mySeq = ++logSeq;
      void runLocked(ui, [clearBtn], () => ctx.invoke<DecisionLogEntry[]>('clearDecisionLogs', []))
        .then(() => {
          if (signal.aborted) return;
          if (mySeq !== logSeq) { logNeedResync = true; return; }
          logSeq += 1;
          logMsg.classList.remove('bad');
          logMsg.textContent = '';
          expandedLogs.clear();
          lastLogsFingerprint = '';
          renderLogs([]);
        })
        .catch((e) => {
          if (!signal.aborted && mySeq === logSeq) {
            logMsg.classList.add('bad');
            logMsg.textContent = t.logsClearFail(errText(e));
          }
        })
        .finally(() => {
          logMutations = Math.max(0, logMutations - 1);
          if (!signal.aborted && logMutations === 0 && logNeedResync) {
            logNeedResync = false;
            syncLogs();
          }
        });
    });
    const logToolbar = ui.rowbar();
    logToolbar.append(sourceSel, filterSel, clearBtn, logMsg);
    const logsList = ui.h('div', 'companion-card-list');
    logsSheet.body.append(logToolbar, logsList);

    const renderSnapshot = (s: DebugSnapshot) => {
      // Status pills
      statusPills.replaceChildren();
      const isDec = s.proactive.activeDriver === 'decision';
      statusPills.append(ui.pill(isDec ? t.driverDecision : t.driverRule, isDec ? 'on' : 'off'));
      statusPills.append(ui.pill(
        s.decisionModel.ready ? (s.decisionModel.activeProfileName || t.modelReady) : t.modelMissing,
        s.decisionModel.ready ? 'on' : 'off',
      ));
      const br = s.decisionModel.breaker;
      resetBreakerBtn.hidden = !br.open;
      if (br.open) {
        const p = ui.pill(t.breakerOpen(Math.max(1, Math.ceil(br.remainingMs / 1000))), 'off');
        p.classList.add('companion-pill-bad');
        statusPills.append(p);
      }
      privacyActive = s.guardrails.privacyMode;
      if (privacyActive) {
        const p = ui.pill(t.privacyOn, 'off');
        p.classList.add('companion-pill-bad');
        statusPills.append(p);
        previewBox.hidden = true;
        previewBox.textContent = '';
        lastLogsFingerprint = '';
        renderLogs([]);
      }
      if (s.quietHoursActive) statusPills.append(ui.pill(t.quietOn, 'off'));
      if (s.temporaryDnd.active) statusPills.append(ui.pill(s.temporaryDnd.label || t.dndOn, 'on'));
      if (s.voiceActive) statusPills.append(ui.pill(t.voiceOn, 'on'));
      if (s.mainLoopBusy) statusPills.append(ui.pill(t.busyOn, 'off'));
      if (!s.canDeliverProactive) statusPills.append(ui.pill(t.cannotDeliver, 'off'));
      if (s.petState?.quietActive) statusPills.append(ui.pill(t.petQuietOn, 'off'));

      // Engine state & timers
      stateGrid.replaceChildren();
      const p = s.proactive;
      const tm = p.timers;
      makeCard(stateGrid, t.kScene, p.currentScene.scene, `${p.currentScene.reason} (${p.currentScene.source})`);
      makeCard(stateGrid, t.kDriver, `${p.activeDriver} / ${p.activityPreset}`, `mode=${p.driverMode} · enabled=${p.enabled ? t.yesLabel : t.noLabel}`);
      makeCard(stateGrid, t.kBudget, p.budget.limit > 0 ? `${p.budget.usedLastHour} / ${p.budget.limit}` : `${p.budget.usedLastHour} / ∞`);
      makeCard(stateGrid, t.kHotChat, p.flags.inHotChatWindow ? t.yesLabel : t.noLabel);
      makeCard(
        stateGrid,
        t.kFlags,
        `inFlight=${p.flags.inFlight ? t.yesLabel : t.noLabel} · queued=${p.flags.pendingQueued ? t.yesLabel : t.noLabel}`,
        `startup=${p.flags.startupGreeted ? 'done' : p.flags.startupGreetingAttempted ? 'tried' : 'pending'}`,
      );
      makeCard(
        stateGrid,
        t.kPendingTurn,
        p.flags.pendingProactiveTurn ? `${p.flags.pendingProactiveTurn.kind}` : t.noneLabel,
        p.flags.pendingProactiveTurn
          ? `${p.flags.pendingProactiveTurn.topicKey} · ${fmtDur(p.flags.pendingProactiveTurn.ageMs)} · spoke=${p.flags.pendingProactiveTurn.spoke ? t.yesLabel : t.noLabel}`
          : undefined,
      );
      makeCard(
        stateGrid,
        t.kPendingTransition,
        p.flags.pendingTransition ? p.flags.pendingTransition.kind : t.noneLabel,
        p.flags.pendingTransition ? `${p.flags.pendingTransition.summary} (${fmtDur(p.flags.pendingTransition.ageMs)})` : undefined,
      );
      makeCard(
        stateGrid,
        t.kTriggerQueue,
        p.triggerBus.pending ? p.triggerBus.pending.reason : t.noneLabel,
        p.triggerBus.pending ? `${p.triggerBus.pending.summary} · TTL ${fmtDur(p.triggerBus.pending.ttlRemainingMs)}` : undefined,
      );
      makeCard(stateGrid, t.kLastDispatch, `${fmtClock(p.triggerBus.lastDispatchedAt)} / ${fmtClock(p.triggerBus.lastHeartbeatAt)}`);
      makeCard(stateGrid, t.kMinSilence, fmtDur(tm.minSilenceRemainingMs), `sinceLast=${fmtDur(tm.sinceLastMs)}`);
      makeCard(stateGrid, t.kMicroCd, fmtDur(tm.microReactionCooldownRemainingMs));
      makeCard(stateGrid, t.kGameHb, fmtDur(tm.nextGameHeartbeatInMs, t.disabledLabel));
      makeCard(stateGrid, t.kNormHb, fmtDur(tm.nextNormalHeartbeatInMs, t.disabledLabel));
      makeCard(stateGrid, t.kBreakProgress, `${fmtDur(tm.continuousActiveMs)} / ${fmtDur(tm.breakTargetMs)}`);
      makeCard(stateGrid, t.kAwayAccum, fmtDur(tm.awayAccumMs));
      makeCard(stateGrid, t.kBackoff, fmtDur(tm.backoffRemainingMs));
      makeCard(
        stateGrid,
        t.kLastActivity,
        `user ${fmtClock(tm.lastUserActivityAt)} · pro ${fmtClock(tm.lastProactiveAt)}`,
        `chat ${fmtClock(tm.lastRealChatAt)} · brk ${fmtClock(tm.lastBreakAttemptAt)} · micro ${fmtClock(tm.lastMicroReactionAt)}`,
      );
      makeCard(
        stateGrid,
        t.kLastEval,
        p.lastDecisionEval ? `${p.lastDecisionEval.action} (${p.lastDecisionEval.reason})` : t.noneLabel,
        p.lastDecisionEval && p.lastDecisionEval.netScore !== undefined
          ? `score=${p.lastDecisionEval.netScore} / ${p.lastDecisionEval.threshold} · Δ${p.lastDecisionEval.visualDelta.toFixed(3)}`
          : undefined,
      );
      const pause = p.pause;
      makeCard(
        stateGrid,
        t.kPauseState,
        pause?.active ? fmtDur(pause.remainingMs) : t.noLabel,
        pause?.active ? (pause.reason || undefined) : undefined,
      );
      resumePauseBtn.hidden = !pause?.active;
      const wait = s.wait;
      makeCard(
        stateGrid,
        t.kWaitState,
        wait?.active ? fmtDur(wait.remainingMs) : t.noLabel,
        wait?.active ? [wait.reason || '', `chain=${wait.chainCount}`, wait.attachVisual].filter(Boolean).join(' · ') : (wait ? `chain=${wait.chainCount}` : undefined),
      );
      cancelWaitBtn.hidden = !wait?.active;

      promisesList.replaceChildren();
      const promiseItems = s.promises ?? [];
      if (promiseItems.length === 0) {
        promisesList.append(emptyInline(ui, t.promisesEmpty));
      } else {
        for (const pr of promiseItems) {
          const card = ui.h('div', 'companion-item-card');
          const bar = ui.rowbar();
          bar.style.marginBottom = '0';
          const rmBtn = outlineButton(ui, t.removePromiseBtn, () => {
            if (pendingRemovePromiseIds.has(pr.id)) return;
            pendingRemovePromiseIds.add(pr.id);
            rmBtn.disabled = true;
            snapMutations += 1;
            const mySeq = ++snapSeq;
            void ctx.invoke<DebugSnapshot>('removePromise', [pr.id])
              .then((next) => {
                pendingRemovePromiseIds.delete(pr.id);
                if (signal.aborted) return;
                if (mySeq !== snapSeq) { snapNeedResync = true; return; }
                snapSeq += 1;
                msgLine.classList.remove('bad');
                msgLine.textContent = '';
                renderSnapshot(next);
              })
              .catch((e) => {
                pendingRemovePromiseIds.delete(pr.id);
                if (signal.aborted) return;
                if (mySeq === snapSeq) {
                  msgLine.classList.add('bad');
                  msgLine.textContent = errText(e);
                }
                if (rmBtn.isConnected) rmBtn.disabled = false;
                else snapNeedResync = true;
              })
              .finally(() => {
                snapMutations = Math.max(0, snapMutations - 1);
                if (!signal.aborted && snapMutations === 0 && snapNeedResync) {
                  snapNeedResync = false;
                  syncSnapshot();
                }
              });
          });
          rmBtn.disabled = pendingRemovePromiseIds.has(pr.id);
          bar.append(ui.h('span', 'pill', pr.id), ui.h('span', 'grow'), rmBtn);
          card.append(bar, ui.h('p', 'home-note', `${pr.condition} → ${pr.note}`));
          promisesList.append(card);
        }
      }

      // Desktop & Input
      desktopGrid.replaceChildren();
      const d = s.desktop;
      makeCard(
        desktopGrid,
        t.kRawFg,
        d.rawForeground?.processName || t.noneLabel,
        d.rawForeground?.title || (d.rawForeground?.fullscreen ? 'fullscreen' : undefined),
      );
      makeCard(
        desktopGrid,
        t.kSanitizedFg,
        d.sanitizedForeground.processName || t.noneLabel,
        d.sanitizedForeground.title || undefined,
      );
      makeCard(desktopGrid, t.kSensitive, d.sensitiveHit || t.noneLabel);
      makeCard(
        desktopGrid,
        t.kBrowser,
        d.browser.isBrowser ? (d.browser.browserName || 'browser') : t.noLabel,
        d.browser.pageTitle || undefined,
      );
      makeCard(
        desktopGrid,
        t.kInput,
        `${d.input.intensity} (idle ${fmtDur(d.input.idleMs)})`,
        `ticks=${d.input.activeTicksInWindow} · win=${d.input.windowSec}s · thresh=${d.input.intenseThresholdPct}% · pad=${d.input.gamepadActive ? t.yesLabel : t.noLabel}`,
      );
      makeCard(
        desktopGrid,
        t.kBurstPause,
        d.burstPauseState.wasIntense ? 'intense' : d.burstPauseState.burstPauseFired ? 'fired' : 'idle',
        d.burstPauseState.pauseSince > 0 ? `pauseSince ${fmtClock(d.burstPauseState.pauseSince)}` : undefined,
      );

      // Vision
      visionGrid.replaceChildren();
      const v = s.vision;
      makeCard(
        visionGrid,
        t.kVisionCaps,
        `shot=${v.screenshotAvailable ? t.yesLabel : t.noLabel} · roll=${v.rollingVideoEnabled ? t.yesLabel : t.noLabel}`,
        `archive=${v.snapshotArchiveEnabled ? t.yesLabel : t.noLabel} · acceptsVideo=${v.acceptsVideo ? t.yesLabel : t.noLabel}`,
      );
      makeCard(
        visionGrid,
        t.kVisionRings,
        `pulse=${v.stats.pulseRingCount} · macro=${v.stats.macroRingCount}`,
        `Δ=${v.stats.lastVisualDelta.toFixed(3)} · at=${v.stats.lastPulseAt ? fmtClock(v.stats.lastPulseAt) : '—'}`,
      );
      makeCard(
        visionGrid,
        t.kVisionRecorder,
        v.stats.recorderRunning ? 'running' : 'stopped',
        v.stats.recorderError || v.stats.pausedReason || undefined,
      );
      makeCard(
        visionGrid,
        t.kVisionArchive,
        `${v.snapshots.count}`,
        `${(v.snapshots.totalBytes / (1024 * 1024)).toFixed(2)} MB`,
      );

      // OS Sensors
      osGrid.replaceChildren();
      const o = s.os;
      makeCard(
        osGrid,
        t.kOsPlatform,
        o.platformSupported ? (o.helperRunning ? 'helper running' : 'helper stopped') : 'unsupported',
        `needed=${o.helperNeeded ? t.yesLabel : t.noLabel} · running=${o.worldRunning ? t.yesLabel : t.noLabel}`,
      );
      makeCard(
        osGrid,
        t.kOsMedia,
        o.media?.title || t.noneLabel,
        [o.media?.artist, o.media?.status].filter(Boolean).join(' · ') || undefined,
      );
      makeCard(
        osGrid,
        t.kOsAudioBattery,
        o.audio?.volumePct !== undefined ? (o.audio.muted ? 'muted' : `${o.audio.volumePct}%`) : '—',
        [o.audio?.deviceName, o.battery?.percent !== undefined ? `bat ${o.battery.percent}%${o.battery.charging ? '+' : ''}` : ''].filter(Boolean).join(' · ') || undefined,
      );
      makeCard(osGrid, t.kOsClipboard, o.clipboardPreview || t.noneLabel, `notif=${o.notificationCount}`);

      // Active watches
      watchesList.replaceChildren();
      if (d.watches.length === 0) {
        watchesList.append(emptyInline(ui, t.watchesEmpty));
      } else {
        for (const w of d.watches) {
          const card = ui.h('div', 'companion-item-card');
          const bar = ui.rowbar();
          bar.style.marginBottom = '0';
          const cancelBtn = outlineButton(ui, t.cancelWatchBtn, () => {
            if (pendingCancelWatchIds.has(w.id)) return;
            pendingCancelWatchIds.add(w.id);
            cancelBtn.disabled = true;
            snapMutations += 1;
            const mySeq = ++snapSeq;
            void ctx.invoke<DebugSnapshot>('cancelWatch', [w.id])
              .then((next) => {
                pendingCancelWatchIds.delete(w.id);
                if (signal.aborted) return;
                if (mySeq !== snapSeq) { snapNeedResync = true; return; }
                snapSeq += 1;
                msgLine.classList.remove('bad');
                msgLine.textContent = '';
                renderSnapshot(next);
              })
              .catch((e) => {
                pendingCancelWatchIds.delete(w.id);
                if (signal.aborted) return;
                if (mySeq === snapSeq) {
                  msgLine.classList.add('bad');
                  msgLine.textContent = errText(e);
                }
                if (cancelBtn.isConnected) {
                  cancelBtn.disabled = false;
                } else {
                  snapNeedResync = true;
                }
              })
              .finally(() => {
                snapMutations = Math.max(0, snapMutations - 1);
                if (!signal.aborted && snapMutations === 0 && snapNeedResync) {
                  snapNeedResync = false;
                  syncSnapshot();
                }
              });
          });
          if (pendingCancelWatchIds.has(w.id)) cancelBtn.disabled = true;
          bar.append(
            ui.h('span', null, `[${w.kind}${w.permanent ? ' · permanent' : ''}] ${w.reason} (${w.origin}, ${w.triggeredCount}×)`),
            ui.h('span', 'grow'),
            cancelBtn,
          );
          card.append(bar);
          watchesList.append(card);
        }
      }

      timelinePre.textContent = d.timelineText || t.timelineEmpty;
      notifPre.textContent = o.recentNotifications.length > 0
        ? o.recentNotifications.map((n) => `[${fmtClock(n.at)}] [${n.appId}] ${n.title}${n.body ? ` — ${n.body}` : ''}`).join('\n')
        : t.notifEmpty;
      dialoguePre.textContent = s.recentDialogue.length > 0
        ? s.recentDialogue.map((e) => `[${fmtClock(e.at)}] ${e.role === 'user' ? 'User' : 'Coo'}: ${e.text}`).join('\n')
        : t.dialogueEmpty;

      // Recent outreach & micro-reactions
      ledgerList.replaceChildren();
      const items = [
        ...p.recentOutreach.map((x) => ({ at: x.deliveredAt, text: `[${formatLocalTime(x.deliveredAt)}] ${x.text}` })),
        ...p.recentReactions.map((x) => ({ at: x.at, text: `[${formatLocalTime(x.at)}] ${x.vibe} · ${x.move} (${x.reason})` })),
      ].sort((a, b) => b.at.localeCompare(a.at));
      if (items.length === 0) {
        ledgerList.append(emptyInline(ui, t.ledgerEmpty));
      } else {
        for (const item of items) ledgerList.append(ui.h('div', 'companion-item-card', item.text));
      }
    };

    const renderLogs = (entries: DecisionLogEntry[]) => {
      const fp = entries.map((e) => `${e.id}:${e.outcome}:${e.reason}:${e.latencyMs ?? ''}`).join('|');
      if (fp === lastLogsFingerprint && logsList.childElementCount > 0) return;
      lastLogsFingerprint = fp;
      const activeIds = new Set(entries.map((e) => e.id));
      for (const id of expandedLogs) {
        if (!activeIds.has(id)) expandedLogs.delete(id);
      }
      logsList.replaceChildren();
      if (entries.length === 0) {
        logsList.append(emptyInline(ui, t.logsEmpty));
        return;
      }
      for (const e of entries) {
        const box = ui.h('div', 'companion-log-entry');
        const headBtn = doc.createElement('button');
        headBtn.type = 'button';
        headBtn.className = 'companion-log-summary';
        const timeEl = ui.h('span', 'companion-log-time', formatLocalTime(e.at));
        const srcPill = ui.pill(e.source, 'off');
        const outPill = ui.h('span', outcomePillClass(e.outcome), e.outcome);
        const mainText = ui.h('span', null, `${e.triggerReason} → ${e.reason}`);
        const meta = ui.h('span', 'companion-log-time', [
          e.latencyMs !== undefined ? `${e.latencyMs}ms` : '',
          e.imageCount !== undefined && e.imageCount > 0 ? `${e.imageCount}img` : '',
        ].filter(Boolean).join(' · '));
        headBtn.append(timeEl, srcPill, outPill, mainText, ui.h('span', 'grow'), meta);

        const detail = ui.h('div', 'companion-log-detail', formatLogDetails(e));
        detail.hidden = !expandedLogs.has(e.id);
        headBtn.addEventListener('click', () => {
          if (expandedLogs.has(e.id)) {
            expandedLogs.delete(e.id);
            detail.hidden = true;
          } else {
            expandedLogs.add(e.id);
            detail.hidden = false;
          }
        }, { signal });
        box.append(headBtn, detail);
        logsList.append(box);
      }
    };

    const runPreview = async (live: boolean) => {
      previewBox.hidden = false;
      previewBox.textContent = t.previewRunning;
      try {
        const res = await runLocked(ui, [previewBtn, triggerNowBtn], () =>
          ctx.invoke<DecisionEvalSnapshot>(live ? 'triggerDecision' : 'previewDecision', []),
        );
        if (signal.aborted) return;
        if (privacyActive || res.reason === 'privacy_mode') {
          previewBox.hidden = true;
          previewBox.textContent = '';
          return;
        }
        if (res.reason === 'no_decision_model') {
          previewBox.textContent = t.previewNoModel;
          if (logMutations === 0) syncLogs();
          else logNeedResync = true;
          return;
        }
        if (res.reason === 'circuit_open') {
          previewBox.textContent = t.previewCircuitOpen;
          if (logMutations === 0) syncLogs();
          else logNeedResync = true;
          return;
        }
        const lines = [
          `${t.pvAction}: ${res.action} (${res.reason})`,
          res.momentValue !== undefined ? `${t.pvScore}: ${res.momentValue}/5 · ${res.netScore} / ${res.threshold}` : '',
          `${t.pvFrames}: ${res.longFrameCount} (${res.visualSources?.long ?? t.pvNone}) + ${res.shortFrameCount} (${res.visualSources?.short ?? t.pvNone}) · Δ${res.visualDelta.toFixed(3)}`,
          res.petMove || res.petVibe ? `${t.pvPet}: ${res.petMove ?? 'stay'} · ${res.petVibe ?? '—'}` : '',
          res.visualForMain ? `${t.pvVisual}: ${res.visualForMain}` : '',
          `${t.pvBlocks}: ${res.selectedBlocks && res.selectedBlocks.length > 0 ? res.selectedBlocks.join(', ') : t.pvNone}`,
          res.latencyMs !== undefined ? `${t.pvLatency}: ${res.latencyMs}ms · ${res.model ?? '—'}` : '',
        ].filter(Boolean);
        previewBox.textContent = lines.join('\n');
        if (snapMutations === 0) syncSnapshot();
        else snapNeedResync = true;
        if (logMutations === 0) syncLogs();
        else logNeedResync = true;
      } catch (e) {
        if (!signal.aborted) previewBox.textContent = errText(e);
      }
    };

    const syncSnapshot = () => {
      const mySeq = ++snapSeq;
      void ctx.invoke<DebugSnapshot>('snapshot', [])
        .then((s) => {
          if (signal.aborted || mySeq !== snapSeq) return;
          msgLine.classList.remove('bad');
          msgLine.textContent = '';
          renderSnapshot(s);
        })
        .catch((e) => {
          if (signal.aborted || mySeq !== snapSeq) return;
          msgLine.classList.add('bad');
          msgLine.textContent = t.loadFailed(errText(e));
        });
    };

    const syncLogs = () => {
      const mySeq = ++logSeq;
      const filter: Record<string, unknown> = { limit: 100 };
      if (logFilter !== 'all') filter.outcome = logFilter;
      if (sourceFilter !== 'all') filter.source = sourceFilter;
      void ctx.invoke<DecisionLogEntry[]>('getDecisionLogs', [filter])
        .then((list) => {
          if (signal.aborted || mySeq !== logSeq) return;
          logMsg.classList.remove('bad');
          logMsg.textContent = '';
          renderLogs(privacyActive ? [] : list);
        })
        .catch((e) => {
          if (signal.aborted || mySeq !== logSeq) return;
          logMsg.classList.add('bad');
          logMsg.textContent = t.logsLoadFail(errText(e));
        });
    };

    wrap.append(topSheet.el, stateSheet.el, envSheet.el, ledgerSheet.el, logsSheet.el);
    ctx.root.append(wrap);

    statusPills.append(ui.pill(t.loading, 'off'));
    syncSnapshot();
    syncLogs();
    ctx.interval(() => {
      if (!doc.hidden && autoRefresh) {
        if (snapMutations === 0) syncSnapshot();
        if (logMutations === 0) syncLogs();
      }
    }, 3_000);
  },
};
