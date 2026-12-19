/**
 * Unified console panel bundle for `world:desktop-context` (`context`),
 * built by `scripts/stage.ts` into `build/panels/desktop-context/`.
 */
import type {
  DesktopContextConfig,
  DesktopContextSnapshot,
  DesktopWatch,
  SceneAppRule,
  SceneRuleMode,
} from 'companion-context';
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import './companion-brain/styles.css';
import { DESKTOP_CONTEXT_TEXT } from './desktop-context-strings.ts';
import { errText, makeRow, pickText } from './panel-helpers.ts';

export interface DesktopContextStatusView extends DesktopContextSnapshot {
  worldRunning: boolean;
  visionAvailable: boolean;
  memoryAvailable: boolean;
  pendingHabitDate: string | null;
  lastDigestDate: string | null;
}

function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function openHash(doc: Document, hash: string): void {
  const win = doc.defaultView;
  if (win) win.location.hash = hash;
}

export const desktopContextPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal, language } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = pickText(language, DESKTOP_CONTEXT_TEXT);
    const row = makeRow(ui);

    const wrap = ui.h('div', 'companion-section-group companion-wide-inputs');

    /* ---------- Deactivated notice ---------- */
    const deactivatedCard = ui.sheet({
      title: t.worldDeactivated,
      desc: t.worldDeactivatedDesc,
    });
    const goWorldsBar = ui.rowbar();
    goWorldsBar.style.marginBottom = '0';
    goWorldsBar.append(ui.button(t.goToWorlds, {
      size: 'sm',
      variant: 'primary',
      onClick: () => openHash(doc, '#/world'),
    }));
    deactivatedCard.body.append(goWorldsBar);
    deactivatedCard.el.hidden = true;
    wrap.append(deactivatedCard.el);

    /* ---------- Shared state & concurrency guard ---------- */
    let lastStatus: DesktopContextStatusView | null = null;
    let lastDigest = '';
    let inFlight = 0;
    let opSeq = 0;
    let syncInFlight = false;
    let syncSeq = 0;
    let patternBusy = false;
    let ruleBusy = false;

    const callRpc = async <T>(
      fn: () => Promise<T>,
      lockEls: Array<{ disabled: boolean }> = [],
      onOk?: (res: T) => void,
    ): Promise<boolean> => {
      const seq = ++opSeq;
      inFlight += 1;
      const lock = ui.disable(...lockEls);
      try {
        const res = await fn();
        if (signal.aborted) return false;
        syncErrNote.hidden = true;
        if (seq === opSeq) onOk?.(res);
        return true;
      } catch (err) {
        if (!signal.aborted) {
          ui.toast(t.saveFailed(errText(err)), 'bad');
          if (seq === opSeq && lastStatus) applyStatus(lastStatus, true);
        }
        return false;
      } finally {
        lock.dispose();
        inFlight = Math.max(0, inFlight - 1);
      }
    };

    const callSave = (
      patch: Partial<DesktopContextConfig>,
      lockEls: Array<{ disabled: boolean }> = [],
    ) => callRpc<DesktopContextStatusView>(
      () => ctx.invoke<DesktopContextStatusView>('savePolicy', [patch]),
      lockEls,
      (next) => applyStatus(next, true),
    );

    const makeNumRow = (
      label: string,
      key: keyof Pick<
        DesktopContextConfig,
        'maxActiveWatches' | 'defaultWatchTtlHours' | 'watchCooldownSec' | 'minDwellSec' | 'timelineWindowMinutes' | 'maxTimelineEntries' | 'afkMinutes'
      >,
      min: number,
      max: number,
      unit: string,
      hint?: string,
    ) => {
      const inp = ui.input({ type: 'number' });
      inp.min = String(min);
      inp.max = String(max);
      inp.step = '1';
      inp.addEventListener('change', () => {
        const n = Math.round(Number(inp.value));
        if (inp.value === '' || !Number.isFinite(n) || n < min || n > max) {
          inp.value = inp.dataset.saved ?? '';
          ui.toast(t.rangeError(label, min, max), 'bad');
          return;
        }
        inp.value = String(n);
        if (inp.value === inp.dataset.saved) return;
        void callSave({ [key]: n }, [inp]).then((ok) => {
          if (!signal.aborted) {
            if (ok) inp.dataset.saved = String(n);
            else inp.value = inp.dataset.saved ?? '';
          }
        });
      }, { signal });
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); }, { signal });
      const box = ui.h('div', 'companion-rangebox');
      box.append(inp, ui.h('span', 'companion-rangeval', unit));
      return { el: row(label, box, hint), inp };
    };

    /* ---------- Section 1: Overview & Live Timeline ---------- */
    const overviewSheet = ui.sheet({ title: t.overviewTitle, desc: t.overviewDesc });
    const statusPill = ui.pill(t.pillLoading, 'off');
    overviewSheet.el.querySelector(':scope > h3')?.append(statusPill);

    const syncErrNote = ui.h('p', 'home-note bad');
    syncErrNote.hidden = true;

    const sceneStat = ui.h('span', null, '—');
    const fgStat = ui.h('span', null, '—');
    const todayStat = ui.h('span', null, '—');
    const watchStat = ui.h('span', null, '—');
    const statGrid = ui.statgrid([
      { k: t.statScene, v: sceneStat, accent: true },
      { k: t.statForeground, v: fgStat },
      { k: t.statToday, v: todayStat },
      { k: t.statWatches, v: watchStat },
    ]);

    const enabledSw = ui.checkbox(t.enabledCheck, {
      onChange: (on) => void callSave({ enabled: on }, [enabledSw.input]),
    });
    const privacySw = ui.checkbox(t.privacyCheck, {
      onChange: (on) => void callSave({ privacyMode: on }, [privacySw.input]),
    });
    const timelineList = ui.h('div', 'companion-card-list');

    overviewSheet.body.append(
      syncErrNote,
      statGrid,
      row(t.enabledLabel, enabledSw.el),
      row(t.privacyLabel, privacySw.el, t.privacyHint),
      row(t.timelineLabel, timelineList),
    );

    /* ---------- Section 2: Active Watches & Watch Controls ---------- */
    const watchSheet = ui.sheet({ title: t.watchesTitle, desc: t.watchesDesc });
    const watchesEnabledSw = ui.checkbox(t.watchesEnabledCheck, {
      onChange: (on) => void callSave({ watchesEnabled: on }, [watchesEnabledSw.input]),
    });
    const allowSelfSw = ui.checkbox(t.allowSelfCheck, {
      onChange: (on) => void callSave({ allowSelfInitiatedWatches: on }, [allowSelfSw.input]),
    });
    const watchShotSw = ui.checkbox(t.watchShotCheck, {
      onChange: (on) => void callSave({ watchAttachScreenshot: on }, [watchShotSw.input]),
    });
    const visionHintRow = ui.rowbar();
    visionHintRow.style.marginBottom = '0';
    visionHintRow.append(
      ui.h('span', 'home-note', t.visionMissingHint),
      ui.button(t.openVisionBtn, {
        size: 'sm',
        onClick: () => openHash(doc, '#/provider/world%3Ascreen-vision'),
      }),
    );
    visionHintRow.hidden = true;
    const watchShotHintWrap = ui.h('div');
    watchShotHintWrap.append(visionHintRow);

    const watchMaxRow = makeNumRow(t.watchMaxLabel, 'maxActiveWatches', 1, 16, t.unitCount);
    const watchTtlRow = makeNumRow(t.watchTtlLabel, 'defaultWatchTtlHours', 1, 24, t.unitHours);
    const watchCooldownRow = makeNumRow(t.watchCooldownLabel, 'watchCooldownSec', 15, 1800, t.unitSec);

    const clearWatchesBtn = ui.button(t.watchClearAllBtn, {
      size: 'sm',
      variant: 'danger',
      onClick: () => void callRpc<DesktopContextStatusView>(
        () => ctx.invoke<DesktopContextStatusView>('clearWatches', []),
        [clearWatchesBtn],
        (next) => applyStatus(next, true),
      ),
    });
    clearWatchesBtn.hidden = true;
    const watchHeaderBar = ui.rowbar();
    watchHeaderBar.style.marginBottom = '0';
    watchHeaderBar.append(clearWatchesBtn);
    const watchList = ui.h('div', 'companion-card-list');
    const watchListBox = ui.h('div');
    watchListBox.append(watchHeaderBar, watchList);

    const allowSelfRow = row(t.allowSelfLabel, allowSelfSw.el, t.allowSelfHint);
    const watchShotRow = row(t.watchShotLabel, watchShotSw.el, watchShotHintWrap);

    watchSheet.body.append(
      row(t.watchesEnabledLabel, watchesEnabledSw.el),
      allowSelfRow,
      watchShotRow,
      watchMaxRow.el,
      watchTtlRow.el,
      watchCooldownRow.el,
      row(t.activeWatchesLabel, watchListBox),
    );

    /* ---------- Section 3: Perception Sources & Habit Digest ---------- */
    const sourcesSheet = ui.sheet({ title: t.sourcesTitle, desc: t.sourcesDesc });
    const trackWindowsSw = ui.checkbox(t.trackWindowsCheck, {
      onChange: (on) => void callSave({ trackWindows: on }, [trackWindowsSw.input]),
    });
    const trackBrowserSw = ui.checkbox(t.trackBrowserCheck, {
      onChange: (on) => void callSave({ trackBrowserTitles: on }, [trackBrowserSw.input]),
    });
    const fgInjectSw = ui.checkbox(t.fgInjectCheck, {
      onChange: (on) => void callSave({ foregroundInjection: on }, [fgInjectSw.input]),
    });
    const touchShotSw = ui.checkbox(t.touchShotCheck, {
      onChange: (on) => void callSave({ touchAttachVisual: on }, [touchShotSw.input]),
    });
    const touchShotHint = ui.rowbar();
    touchShotHint.style.marginBottom = '0';
    touchShotHint.append(
      ui.h('span', 'home-note', t.visionMissingHint),
      ui.button(t.openVisionBtn, {
        size: 'sm',
        onClick: () => openHash(doc, '#/provider/world%3Ascreen-vision'),
      }),
    );
    touchShotHint.hidden = true;
    const habitSw = ui.checkbox(t.habitCheck, {
      onChange: (on) => void callSave({ habitSummaryEnabled: on }, [habitSw.input]),
    });
    const habitHint = ui.h('p', 'home-note');

    const timingFold = ui.foldSheet('desktop-context-timing', {
      title: t.timingFoldTitle,
      desc: t.timingFoldDesc,
    });
    const minDwellRow = makeNumRow(t.minDwellLabel, 'minDwellSec', 2, 30, t.unitSec);
    const timelineWinRow = makeNumRow(t.timelineWinLabel, 'timelineWindowMinutes', 5, 120, t.unitMin);
    const maxEntriesRow = makeNumRow(t.maxEntriesLabel, 'maxTimelineEntries', 3, 30, t.unitEntries);
    timingFold.body.append(minDwellRow.el, timelineWinRow.el, maxEntriesRow.el);

    sourcesSheet.body.append(
      row(t.trackWindowsLabel, trackWindowsSw.el),
      row(t.trackBrowserLabel, trackBrowserSw.el),
      row(t.fgInjectLabel, fgInjectSw.el, t.fgInjectHint),
      row(t.touchShotLabel, touchShotSw.el, touchShotHint),
      row(t.habitLabel, habitSw.el, habitHint),
    );

    /* ---------- Section 4: Unified Privacy, AFK & Scene Rules (SSOT) ---------- */
    const policySheet = ui.sheet({ title: t.policyTitle, desc: t.policyDesc });

    // Sensitive keywords
    const sensIn = ui.input({ placeholder: t.sensPlaceholder });
    const sensChips = ui.h('div', 'companion-chip-list');
    const mutatePatterns = async (next: string[], clearInput = false) => {
      if (patternBusy || !lastStatus) return;
      patternBusy = true;
      const tagBtns = [...sensChips.querySelectorAll('button')];
      try {
        const ok = await callSave({ sensitivePatterns: next }, [sensAddBtn, sensIn, ...tagBtns]);
        if (ok && clearInput && !signal.aborted) sensIn.value = '';
      } finally {
        patternBusy = false;
        if (!signal.aborted) sensAddBtn.disabled = !lastStatus;
      }
    };
    const sensAddBtn = ui.button(t.sensAddBtn, {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        if (!lastStatus) return;
        const kw = sensIn.value.trim();
        if (!kw) return;
        const prev = lastStatus.policy.sensitivePatterns ?? [];
        if (prev.includes(kw)) { sensIn.value = ''; return; }
        void mutatePatterns([...prev, kw], true);
      },
    });
    sensAddBtn.disabled = true;
    sensIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !sensAddBtn.disabled) sensAddBtn.click(); }, { signal });
    const sensBar = ui.rowbar();
    sensIn.style.flex = '1 1 200px';
    sensBar.append(sensIn, sensAddBtn);
    const sensBox = ui.h('div');
    sensBox.append(sensBar, sensChips);

    // Unified AFK
    const afkSw = ui.checkbox(t.afkCheck, {
      onChange: (on) => void callSave({ afkDeferEnabled: on }, [afkSw.input]),
    });
    const afkMinRow = makeNumRow(t.afkMinutesLabel, 'afkMinutes', 1, 60, t.unitMin, t.afkHint);

    // Unified scene rules
    const ruleModeOptions: Array<{ value: SceneRuleMode; label: string }> = [
      { value: 'entertainment_game', label: t.ruleModes.entertainment_game },
      { value: 'deep_work', label: t.ruleModes.deep_work },
      { value: 'casual', label: t.ruleModes.casual },
      { value: 'ignore', label: t.ruleModes.ignore },
    ];
    const rulePatternIn = ui.input({ placeholder: t.rulesPlaceholder });
    const ruleModeSel = ui.select({ value: 'entertainment_game', options: ruleModeOptions });
    const rulesList = ui.h('div', 'companion-card-list');
    const mutateRules = async (nextRules: SceneAppRule[], clearInput = false) => {
      if (ruleBusy || !lastStatus) return;
      ruleBusy = true;
      const delBtns = [...rulesList.querySelectorAll('button')];
      try {
        const ok = await callSave({ sceneRules: nextRules }, [ruleAddBtn, rulePatternIn, ruleModeSel, ...delBtns]);
        if (ok && clearInput && !signal.aborted) rulePatternIn.value = '';
      } finally {
        ruleBusy = false;
        if (!signal.aborted) ruleAddBtn.disabled = !lastStatus;
      }
    };
    const ruleAddBtn = ui.button(t.rulesAddBtn, {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        if (!lastStatus) return;
        const pattern = rulePatternIn.value.trim();
        if (!pattern) { rulePatternIn.focus(); return; }
        const mode = ruleModeSel.value as SceneRuleMode;
        const existing = lastStatus.policy.sceneRules ?? [];
        const deduped = existing.filter((r) => r.pattern.toLowerCase() !== pattern.toLowerCase());
        void mutateRules([...deduped, { id: `rule-${Date.now()}`, pattern, mode }], true);
      },
    });
    ruleAddBtn.disabled = true;
    rulePatternIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !ruleAddBtn.disabled) ruleAddBtn.click(); }, { signal });
    const ruleBar = ui.rowbar();
    rulePatternIn.style.flex = '1 1 200px';
    ruleBar.append(rulePatternIn, ruleModeSel, ruleAddBtn);
    const ruleBox = ui.h('div');
    ruleBox.append(ruleBar, rulesList);

    policySheet.body.append(
      row(t.sensLabel, sensBox, t.sensHint),
      row(t.afkLabel, afkSw.el),
      afkMinRow.el,
      row(t.rulesLabel, ruleBox, t.rulesHint),
    );

    wrap.append(overviewSheet.el, watchSheet.el, sourcesSheet.el, timingFold.el, policySheet.el);
    ctx.root.appendChild(wrap);

    /* ---------- Renderers ---------- */
    function renderTimeline(st: DesktopContextStatusView): void {
      timelineList.replaceChildren();
      const sessions = st.recentSessions ?? [];
      if (!sessions.length) {
        timelineList.append(ui.h('div', 'companion-empty-inline', t.timelineEmpty));
        return;
      }
      const reversed = [...sessions].reverse().slice(0, 12);
      for (let i = 0; i < reversed.length; i++) {
        const s = reversed[i]!;
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        const label = s.browserPageTitle
          ? t.timelineBrowserPrefix(s.appLabel, s.browserPageTitle)
          : [s.appLabel, s.title].filter(Boolean).join(' · ');
        head.append(ui.h('div', 'companion-item-title', label || s.appLabel));
        const meta = ui.h('div', 'companion-item-meta');
        const endLabel = s.isActive ? t.timelineNow : formatClock(s.endedAt);
        const durLabel = s.durationSec >= 60 ? t.timelineDurMin(Math.max(1, Math.round(s.durationSec / 60))) : t.timelineDurSec(Math.max(1, s.durationSec));
        meta.append(
          ui.h('span', null, `${formatClock(s.startedAt)}–${endLabel}`),
          ui.chip(t.scenes[s.scene] ?? s.scene, s.scene === 'entertainment_game' ? 'accent' : s.scene === 'deep_work' ? 'warn' : undefined),
          ui.h('span', null, durLabel),
        );
        item.append(head, meta);
        timelineList.append(item);
      }
    }

    function formatWatchSummary(w: DesktopWatch): string {
      const bits: string[] = [t.watchKinds[w.kind] ?? w.kind];
      if (w.match.processPattern) bits.push(w.match.processPattern);
      if (w.match.titlePattern) bits.push(`「${w.match.titlePattern}」`);
      if (w.match.scene) bits.push(t.scenes[w.match.scene] ?? w.match.scene);
      if (typeof w.match.dwellSeconds === 'number' && w.match.dwellSeconds > 0) bits.push(t.timelineDurSec(w.match.dwellSeconds));
      return bits.join(' · ');
    }

    function renderWatches(list: DesktopWatch[]): void {
      watchList.replaceChildren();
      clearWatchesBtn.hidden = list.length === 0;
      if (!list.length) {
        watchList.append(ui.h('div', 'companion-empty-inline', t.activeWatchesEmpty));
        return;
      }
      const now = Date.now();
      for (const w of list) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        const left = ui.h('div', 'companion-item-inline');
        left.append(
          ui.chip(w.origin === 'user_requested' ? t.originUser : t.originSelf, w.origin === 'user_requested' ? 'accent' : undefined),
          ui.h('span', 'companion-item-title', formatWatchSummary(w)),
        );
        if (w.attachScreenshot) left.append(ui.chip(t.shotChip));
        if (!w.once) left.append(ui.chip(t.repeatChip));
        const cancelBtn = ui.button(t.watchCancelBtn, {
          size: 'sm',
          variant: 'danger',
          onClick: () => void callRpc<DesktopContextStatusView>(
            () => ctx.invoke<DesktopContextStatusView>('cancelWatch', [w.id]),
            [cancelBtn],
            (next) => applyStatus(next, true),
          ),
        });
        head.append(left, cancelBtn);
        const remainMin = Math.max(0, Math.round((w.expiresAt - now) / 60_000));
        const meta = ui.h('div', 'companion-item-meta');
        meta.append(ui.h('span', null, w.reason), ui.h('span', null, t.watchRemainMin(remainMin)));
        item.append(head, meta);
        watchList.append(item);
      }
    }

    function renderSensitive(list: string[]): void {
      sensChips.replaceChildren();
      if (!list.length) {
        sensChips.append(ui.h('span', 'companion-empty-inline', t.sensEmpty));
        return;
      }
      for (const pat of list) {
        const tag = ui.h('span', 'companion-tag');
        tag.append(ui.h('span', null, pat));
        const x = ui.h('button', 'companion-tag-x', '×');
        x.type = 'button';
        x.title = t.sensDeleteTitle(pat);
        x.addEventListener('click', () => {
          if (!lastStatus) return;
          const next = (lastStatus.policy.sensitivePatterns ?? []).filter((p) => p !== pat);
          void mutatePatterns(next);
        }, { signal });
        tag.append(x);
        sensChips.append(tag);
      }
    }

    function renderRules(rules: SceneAppRule[]): void {
      rulesList.replaceChildren();
      if (!rules.length) {
        rulesList.append(ui.h('div', 'companion-empty-inline', t.rulesEmpty));
        return;
      }
      for (const r of rules) {
        const item = ui.h('div', 'companion-item-row');
        const head = ui.h('div', 'companion-item-head');
        const left = ui.h('div', 'companion-item-inline');
        left.append(
          ui.h('span', 'companion-item-title', r.pattern),
          ui.chip(t.ruleModes[r.mode] ?? r.mode, r.mode === 'entertainment_game' ? 'accent' : r.mode === 'deep_work' ? 'warn' : undefined),
        );
        const delBtn = ui.button(t.deleteBtn, {
          size: 'sm',
          variant: 'danger',
          onClick: () => {
            if (!lastStatus) return;
            const nextRules = (lastStatus.policy.sceneRules ?? []).filter(
              (x) => x.pattern.toLowerCase() !== r.pattern.toLowerCase(),
            );
            void mutateRules(nextRules);
          },
        });
        head.append(left, delBtn);
        item.append(head);
        rulesList.append(item);
      }
    }

    function applyStatus(st: DesktopContextStatusView, force = false): void {
      const digest = JSON.stringify(st);
      if (!force && digest === lastDigest) return;
      lastDigest = digest;
      lastStatus = st;
      if (!patternBusy) sensAddBtn.disabled = false;
      if (!ruleBusy) ruleAddBtn.disabled = false;

      deactivatedCard.el.hidden = st.worldRunning !== false;

      const p = st.policy;
      enabledSw.setChecked(p.enabled);
      privacySw.setChecked(p.privacyMode);
      watchesEnabledSw.setChecked(p.watchesEnabled);
      allowSelfSw.setChecked(p.allowSelfInitiatedWatches);
      watchShotSw.setChecked(p.watchAttachScreenshot);
      trackWindowsSw.setChecked(p.trackWindows);
      trackBrowserSw.setChecked(p.trackBrowserTitles);
      fgInjectSw.setChecked(p.foregroundInjection);
      touchShotSw.setChecked(p.touchAttachVisual);
      habitSw.setChecked(p.habitSummaryEnabled);
      afkSw.setChecked(p.afkDeferEnabled);

      const watchOff = !p.watchesEnabled;
      allowSelfRow.hidden = watchOff;
      watchShotRow.hidden = watchOff;
      watchMaxRow.el.hidden = watchOff;
      watchTtlRow.el.hidden = watchOff;
      watchCooldownRow.el.hidden = watchOff;
      afkMinRow.el.hidden = !p.afkDeferEnabled;

      visionHintRow.hidden = st.visionAvailable;
      touchShotHint.hidden = st.visionAvailable;
      habitHint.textContent = st.memoryAvailable
        ? t.habitHintStatus(st.pendingHabitDate, st.lastDigestDate)
        : t.habitHintNoMem;

      const active = doc.activeElement;
      const setNum = (inp: HTMLInputElement, val: number) => {
        inp.dataset.saved = String(val);
        if (active !== inp) inp.value = String(val);
      };
      setNum(watchMaxRow.inp, p.maxActiveWatches);
      setNum(watchTtlRow.inp, p.defaultWatchTtlHours);
      setNum(watchCooldownRow.inp, p.watchCooldownSec);
      setNum(minDwellRow.inp, p.minDwellSec);
      setNum(timelineWinRow.inp, p.timelineWindowMinutes);
      setNum(maxEntriesRow.inp, p.maxTimelineEntries);
      setNum(afkMinRow.inp, p.afkMinutes);

      // Status pill & live stats
      const watchCount = (st.watches ?? []).length;
      if (st.worldRunning === false) {
        statusPill.textContent = t.worldDeactivated;
        statusPill.className = 'pill off';
        sceneStat.textContent = t.worldDeactivated;
      } else if (p.privacyMode) {
        statusPill.textContent = t.pillPrivacy;
        statusPill.className = 'pill off';
        sceneStat.textContent = t.scenePrivacy;
      } else if (!p.enabled) {
        statusPill.textContent = t.pillDisabled;
        statusPill.className = 'pill off';
        sceneStat.textContent = t.pillDisabled;
      } else {
        statusPill.textContent = t.pillActive(watchCount);
        statusPill.className = 'pill on';
        sceneStat.textContent = t.scenes[st.scene.scene] ?? st.scene.scene;
      }

      if (p.privacyMode || !p.enabled || st.worldRunning === false || (!st.scene.processName && !st.scene.title)) {
        fgStat.textContent = t.statNone;
      } else if (st.browser.isBrowser) {
        fgStat.textContent = p.trackBrowserTitles && st.browser.pageTitle
          ? st.browser.pageTitle.slice(0, 26)
          : (st.browser.browserName || st.scene.processName || t.statNone).slice(0, 26);
      } else {
        fgStat.textContent = (st.scene.title || st.scene.processName || t.statNone).slice(0, 26);
      }
      todayStat.textContent = st.todayStats && st.todayStats.totalTrackedSec >= 60
        ? t.statMinutes(Math.round(st.todayStats.totalTrackedSec / 60))
        : t.statNone;
      watchStat.textContent = t.statWatchCount(watchCount);

      renderTimeline(st);
      renderWatches(st.watches ?? []);
      renderSensitive(p.sensitivePatterns ?? []);
      renderRules(p.sceneRules ?? []);
    }

    const refresh = async () => {
      if (inFlight > 0 || syncInFlight) return;
      syncInFlight = true;
      const seq = opSeq;
      const mySync = ++syncSeq;
      try {
        const st = await ctx.invoke<DesktopContextStatusView>('status');
        if (!signal.aborted && inFlight === 0 && seq === opSeq && mySync === syncSeq) {
          syncErrNote.hidden = true;
          applyStatus(st);
        }
      } catch (err) {
        if (!signal.aborted && inFlight === 0 && seq === opSeq && mySync === syncSeq) {
          lastDigest = '';
          statusPill.textContent = t.pillLoadFailed;
          statusPill.className = 'pill off';
          syncErrNote.hidden = false;
          syncErrNote.textContent = t.loadFailed(errText(err));
        }
      } finally {
        if (mySync === syncSeq) syncInFlight = false;
      }
    };

    void refresh();
    ctx.interval(() => { if (!doc.hidden) void refresh(); }, 4_000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    context: desktopContextPanel,
  },
};

export default bundle;
