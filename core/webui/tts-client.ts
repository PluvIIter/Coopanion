/**
 * Native World panel for `world:tts`.
 * Mounted directly under the World page and embedded into Settings.
 */
import type { WebUiClientBundle, WebUiPanel } from 'cortico/web/shared/client-panel.ts';
import { scaleSlider } from 'cortico-world-desktop-pet/web/scale-slider.js';
import type { TtsAudioFormat, TtsConfig, TtsMode, TtsStatusView } from '../tts-engine.ts';
import { errText, makeRow, pickText } from './panel-helpers.ts';
import { TTS_TEXT } from './tts-strings.ts';

const ttsPanel: WebUiPanel = {
  mount(ctx) {
    const { ui, signal } = ctx;
    const doc = ctx.root.ownerDocument;
    const t = pickText(ctx.language, TTS_TEXT);
    const row = makeRow(ui);

    const wrap = ui.h('div', 'companion-section-group companion-wide-inputs');
    const sheet = ui.sheet({
      title: t.title,
      desc: t.desc,
    });
    const statusPill = ui.pill(t.pillLoading, 'off');
    sheet.el.querySelector(':scope > h3')?.append(statusPill);

    let lastStatus: TtsStatusView | null = null;
    let lastDigest = '';
    let inFlight = 0;
    let opSeq = 0;
    let oaDirty = false;
    let clearApiKey = false;
    let currentMode: TtsMode = 'off';
    let currentSpeechLang = '';
    let previewAudio: HTMLAudioElement | null = null;
    let previewUrl: string | null = null;

    if (typeof ctx.guardLeave === 'function') {
      ctx.guardLeave(() => (oaDirty ? t.unsavedLeave : null));
    }

    const defaultOaKeyPlaceholder = (st: TtsStatusView | null) =>
      (st?.hasApiKey ? t.keySavedPlaceholder : t.keyDefaultPlaceholder);

    const stopPreviewAudio = () => {
      if (previewAudio) {
        try { previewAudio.pause(); previewAudio.src = ''; } catch { /* ignore */ }
        previewAudio = null;
      }
      if (previewUrl) {
        try { URL.revokeObjectURL(previewUrl); } catch { /* ignore */ }
        previewUrl = null;
      }
    };
    signal.addEventListener('abort', stopPreviewAudio, { once: true });

    const errNote = ui.h('p', 'home-note bad');
    errNote.hidden = true;

    const savePatch = async (
      patch: Partial<TtsConfig> & { apiKey?: string; clearApiKey?: boolean },
      opts: { clearOaDraft?: boolean; lockEls?: Array<{ disabled: boolean }> } = {},
    ): Promise<boolean> => {
      const seq = ++opSeq;
      inFlight += 1;
      const lock = ui.disable(...(opts.lockEls ?? []));
      try {
        const st = await ctx.invoke<TtsStatusView>('save', [patch]);
        if (signal.aborted) return false;
        if (opts.clearOaDraft) {
          oaDirty = false;
          clearApiKey = false;
          oaKeyIn.value = '';
        }
        errNote.hidden = !st.lastError;
        if (seq === opSeq) applyStatus(st, true);
        if (
          patch.mode !== undefined
          || patch.speechLanguage !== undefined
          || patch.speechStyle !== undefined
          || patch.syncBubbleWithSpeech !== undefined
        ) {
          void ctx.refresh?.().catch(() => {});
        }
        return true;
      } catch (err) {
        if (!signal.aborted) {
          ui.toast(t.saveFailed(errText(err)), 'bad');
          if (seq === opSeq && lastStatus) {
            const touchedModeOrOa = patch.mode !== undefined || patch.openai !== undefined || opts.clearOaDraft === true;
            if (touchedModeOrOa) {
              currentMode = lastStatus.config.mode;
              if (currentMode !== 'openai_compat') {
                oaDirty = false;
                clearApiKey = false;
                oaKeyIn.value = '';
              }
              modeSeg.setValue(currentMode);
            }
            applyStatus(lastStatus, true, true);
          }
        }
        return false;
      } finally {
        lock.dispose();
        inFlight = Math.max(0, inFlight - 1);
      }
    };

    /* ---------- Mode Segmented Control ---------- */
    const modeSeg = ui.segmented([
      { value: 'off', label: t.modeOff },
      { value: 'muted', label: t.modeMuted },
      { value: 'edge_tts', label: t.modeEdge },
      { value: 'openai_compat', label: t.modeOpenAi },
    ], {
      size: 'sm',
      onSelect: (v) => {
        currentMode = v as TtsMode;
        updateVisibility();
        if (currentMode !== 'openai_compat') {
          void savePatch({ mode: currentMode }, { clearOaDraft: true });
        } else if (!oaDirty && oaUrlIn.value.trim()) {
          void savePatch({ mode: 'openai_compat' });
        } else {
          oaDirty = true;
        }
      },
    });
    modeSeg.setValue('off');

    /* ---------- Native scaleSliders with ResizeObserver guard ---------- */
    const speedText = ui.h('span', 'companion-rangeval', '1.00×');
    const speedBox = ui.h('div', 'companion-rangebox');
    const speedSlider = scaleSlider(doc, {
      className: 'companion-scale',
      min: 0.5,
      soft: 2.0,
      max: 2.0,
      step: 0.05,
      label: t.labelSpeed,
      format: (v: number) => `${v.toFixed(2)}×`,
      room: () => speedBox.clientWidth - speedText.offsetWidth - 12,
      onInput: () => { speedText.textContent = `${speedSlider.value.toFixed(2)}×`; },
      onChange: () => {
        speedText.textContent = `${speedSlider.value.toFixed(2)}×`;
        void savePatch({ speed: Number(speedSlider.value.toFixed(2)) });
      },
    });
    speedBox.append(speedSlider.el, speedText);
    if (typeof ResizeObserver !== 'undefined') {
      const speedRo = new ResizeObserver(() => speedSlider.relayout());
      speedRo.observe(speedBox);
      signal.addEventListener('abort', () => speedRo.disconnect(), { once: true });
    }

    const volText = ui.h('span', 'companion-rangeval', '85%');
    const volBox = ui.h('div', 'companion-rangebox');
    const volSlider = scaleSlider(doc, {
      className: 'companion-scale',
      min: 10,
      soft: 100,
      max: 100,
      step: 5,
      label: t.labelVolume,
      format: (v: number) => `${v}%`,
      room: () => volBox.clientWidth - volText.offsetWidth - 12,
      onInput: () => { volText.textContent = `${volSlider.value}%`; },
      onChange: () => {
        volText.textContent = `${volSlider.value}%`;
        void savePatch({ volume: Math.round(volSlider.value) / 100 });
      },
    });
    volBox.append(volSlider.el, volText);
    if (typeof ResizeObserver !== 'undefined') {
      const volRo = new ResizeObserver(() => volSlider.relayout());
      volRo.observe(volBox);
      signal.addEventListener('abort', () => volRo.disconnect(), { once: true });
    }

    /* ---------- Cross-Language Spoken Output Rows ---------- */
    const PRESET_SPEECH_LANGS: ReadonlyArray<{ value: string; label: string }> = [
      { value: '', label: t.speechLangFollow },
      { value: 'ja', label: '日本語 (ja)' },
      { value: 'en', label: 'English (en)' },
      { value: 'ko', label: '한국어 (ko)' },
      { value: 'zh', label: '中文 (zh)' },
      { value: 'fr', label: 'Français (fr)' },
      { value: 'de', label: 'Deutsch (de)' },
      { value: 'es', label: 'Español (es)' },
      { value: 'ru', label: 'Русский (ru)' },
      { value: '__custom__', label: t.speechLangCustom },
    ];
    const PRESET_LANG_VALUES = new Set(PRESET_SPEECH_LANGS.map((o) => o.value).filter((v) => v !== '__custom__'));
    const SAMPLE_BY_LANG: Readonly<Record<string, string>> = {
      ja: 'こんにちは！今日も一緒に頑張ろうね！',
      en: 'Hello! Let us have a great day together!',
      ko: '안녕하세요! 오늘도 함께 힘내요!',
      zh: '你好呀，今天也一起加油吧！',
      'zh-Hant': '你好呀，今天也一起加油吧！',
      fr: 'Bonjour ! Passons une belle journée ensemble !',
      de: 'Hallo! Lass uns heute gemeinsam einen tollen Tag haben!',
      es: '¡Hola! ¡Vamos a tener un gran día juntos!',
      pt: 'Olá! Vamos ter um ótimo dia juntos!',
      it: 'Ciao! Passiamo una splendida giornata insieme!',
      ru: 'Привет! Давай отлично проведём этот день вместе!',
    };
    const ALL_DEFAULT_SAMPLES = new Set([t.sampleDefault, ...Object.values(SAMPLE_BY_LANG)]);
    const sampleForLang = (lang: string): string =>
      (lang && Object.hasOwn(SAMPLE_BY_LANG, lang) ? SAMPLE_BY_LANG[lang]! : t.sampleDefault);

    const speechLangCustomIn = ui.input({ placeholder: t.placeholderSpeechLangCustom });
    speechLangCustomIn.hidden = true;
    speechLangCustomIn.style.flex = '1 1 200px';
    speechLangCustomIn.style.maxWidth = '260px';
    const speechLangSel = ui.select({
      value: '',
      options: PRESET_SPEECH_LANGS,
      onChange: (v) => {
        if (v === '__custom__') {
          speechLangCustomIn.hidden = false;
          speechLangCustomIn.focus();
          updateVisibility();
          return;
        }
        speechLangCustomIn.hidden = true;
        speechLangCustomIn.value = '';
        currentSpeechLang = v;
        if (ALL_DEFAULT_SAMPLES.has(sampleIn.value.trim())) {
          sampleIn.value = sampleForLang(v);
        }
        updateVisibility();
        void savePatch({ speechLanguage: v });
      },
    });
    speechLangSel.style.maxWidth = '100%';
    speechLangCustomIn.addEventListener('change', () => {
      const val = speechLangCustomIn.value.trim();
      currentSpeechLang = val;
      if (!val) {
        speechLangSel.value = '';
        speechLangCustomIn.hidden = true;
        speechLangCustomIn.value = '';
      }
      if (ALL_DEFAULT_SAMPLES.has(sampleIn.value.trim())) {
        sampleIn.value = sampleForLang(val);
      }
      updateVisibility();
      void savePatch({ speechLanguage: val });
    }, { signal });
    speechLangCustomIn.addEventListener('blur', () => {
      if (speechLangSel.value === '__custom__' && !speechLangCustomIn.value.trim()) {
        const saved = lastStatus?.config.speechLanguage ?? '';
        currentSpeechLang = saved;
        if (PRESET_LANG_VALUES.has(saved)) {
          speechLangSel.value = saved;
          speechLangCustomIn.hidden = true;
          speechLangCustomIn.value = '';
        } else {
          speechLangCustomIn.value = saved;
        }
        updateVisibility();
      }
    }, { signal });
    speechLangCustomIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') speechLangCustomIn.blur(); }, { signal });

    const speechLangBox = ui.rowbar();
    speechLangBox.style.marginBottom = '0';
    speechLangBox.append(speechLangSel, speechLangCustomIn);
    const speechLangHintEl = ui.h('p', 'home-note', t.hintSpeechLang);

    const speechStyleIn = ui.input({ placeholder: t.placeholderSpeechStyle });
    speechStyleIn.addEventListener('change', () => {
      void savePatch({ speechStyle: speechStyleIn.value.trim() });
    }, { signal });
    speechStyleIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') speechStyleIn.blur(); }, { signal });

    /* ---------- Optional Playback Reliability Toggles ---------- */
    const reliabilityInputs: Array<{ disabled: boolean }> = [];
    const shortClauseSw = ui.checkbox(t.swShortClause, {
      onChange: (on) => void savePatch({ shortClauseSplit: on }, { lockEls: [...reliabilityInputs, oaSaveBtn] }),
    });
    const vadProtectSw = ui.checkbox(t.swVadProtect, {
      onChange: (on) => void savePatch({ protectInterruptDuringSpeech: on }, { lockEls: [...reliabilityInputs, oaSaveBtn] }),
    });
    const bubbleSyncSw = ui.checkbox(t.swBubbleSync, {
      onChange: (on) => void savePatch({ syncBubbleWithSpeech: on }, { lockEls: [...reliabilityInputs, oaSaveBtn] }),
    });
    reliabilityInputs.push(shortClauseSw.input, vadProtectSw.input, bubbleSyncSw.input);

    /* ---------- Edge-TTS Rows ---------- */
    const edgePresetSel = ui.select({
      value: 'zh-CN-XiaoxiaoNeural',
      options: t.edgePresets,
      onChange: (v) => {
        edgeVoiceIn.value = v;
        void savePatch({ mode: 'edge_tts', edge: { voice: v, pitch: edgePitchIn.value.trim() || '+0Hz' } });
      },
    });
    const edgeVoiceIn = ui.input({ placeholder: t.placeholderEdgeVoice });
    edgeVoiceIn.addEventListener('change', () => {
      const v = edgeVoiceIn.value.trim();
      if (!v) return;
      void savePatch({ mode: 'edge_tts', edge: { voice: v, pitch: edgePitchIn.value.trim() || '+0Hz' } });
    }, { signal });
    edgeVoiceIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') edgeVoiceIn.blur(); }, { signal });

    const edgePitchIn = ui.input({ placeholder: '+0Hz / +10Hz / -5Hz' });
    edgePitchIn.style.maxWidth = '140px';
    edgePitchIn.addEventListener('change', () => {
      const p = edgePitchIn.value.trim() || '+0Hz';
      void savePatch({ mode: 'edge_tts', edge: { voice: edgeVoiceIn.value.trim() || 'zh-CN-XiaoxiaoNeural', pitch: p } });
    }, { signal });
    edgePitchIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') edgePitchIn.blur(); }, { signal });

    /* ---------- OpenAI-Compatible / Local Gateway Rows ---------- */
    const oaUrlIn = ui.input({ placeholder: t.placeholderOaUrl, onInput: () => { oaDirty = true; } });
    const oaModelIn = ui.input({ placeholder: 'tts-1 / gpt-4o-mini-tts / cosyvoice / fish-speech', onInput: () => { oaDirty = true; } });
    const oaVoiceIn = ui.input({ placeholder: t.placeholderOaVoice, onInput: () => { oaDirty = true; } });
    const oaFmtSel = ui.select({
      value: 'mp3',
      options: [
        { value: 'mp3', label: t.formats.mp3 },
        { value: 'pcm', label: t.formats.pcm },
        { value: 'wav', label: t.formats.wav },
        { value: 'opus', label: t.formats.opus },
      ],
      onChange: () => { oaDirty = true; },
    });
    const oaKeyIn = ui.input({
      type: 'password',
      placeholder: t.keyDefaultPlaceholder,
      onInput: () => {
        clearApiKey = false;
        oaKeyIn.placeholder = defaultOaKeyPlaceholder(lastStatus);
        oaDirty = true;
      },
    });
    const clearKeyBtn = ui.button(t.clearKeyBtn, {
      size: 'sm',
      variant: 'danger',
      onClick: () => {
        clearApiKey = true;
        oaKeyIn.value = '';
        oaKeyIn.placeholder = t.keyMarkedClear;
        oaDirty = true;
      },
    });
    clearKeyBtn.hidden = true;
    const oaSaveMsg = ui.msgline('');
    const oaSaveBtn = ui.button(t.saveBtn, {
      size: 'sm',
      variant: 'primary',
      onClick: () => {
        oaSaveMsg.classList.remove('bad');
        oaSaveMsg.textContent = '';
        void savePatch(buildDraft(), { clearOaDraft: true, lockEls: [oaSaveBtn, previewBtn, ...reliabilityInputs] }).then((ok) => {
          if (ok && !signal.aborted) {
            oaSaveMsg.textContent = t.savedMsg;
            ui.toast(t.savedToast, 'ok');
          }
        });
      },
    });
    const oaSaveBar = ui.rowbar();
    oaSaveBar.style.marginBottom = '0';
    oaSaveBar.append(oaSaveBtn, clearKeyBtn, oaSaveMsg);

    /* ---------- Live Voice Preview Row ---------- */
    const sampleIn = ui.input({ value: t.sampleDefault, placeholder: t.samplePlaceholder });
    const previewMsg = ui.msgline('');
    const previewBtn = ui.button(t.previewBtn, {
      size: 'sm',
      onClick: () => {
        stopPreviewAudio();
        previewMsg.classList.remove('bad');
        previewMsg.textContent = t.previewSynth;
        inFlight += 1;
        const lock = ui.disable(previewBtn, oaSaveBtn);
        void ctx.invoke<{ ok: boolean; mime?: string; audioBase64?: string; latencyMs?: number; error?: string }>(
          'preview',
          [sampleIn.value, buildDraft()],
        ).then((res) => {
          if (signal.aborted) return;
          if (!res.ok || !res.audioBase64) {
            previewMsg.classList.add('bad');
            previewMsg.textContent = t.previewFailed(res.error ?? t.unknownError);
            return;
          }
          const raw = atob(res.audioBase64);
          const bytes = new Uint8Array(raw.length);
          for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
          previewUrl = URL.createObjectURL(new Blob([bytes], { type: res.mime || 'audio/mpeg' }));
          previewAudio = new Audio(previewUrl);
          previewAudio.volume = Math.max(0.1, Math.min(1, volSlider.value / 100));
          previewMsg.textContent = t.previewOk(res.latencyMs ?? 0);
          void previewAudio.play().catch((e) => {
            if (!signal.aborted) {
              previewMsg.classList.add('bad');
              previewMsg.textContent = t.previewBlocked(errText(e));
            }
          });
        }).catch((err) => {
          if (!signal.aborted) {
            previewMsg.classList.add('bad');
            previewMsg.textContent = t.previewFailed(errText(err));
          }
        }).finally(() => {
          lock.dispose();
          inFlight = Math.max(0, inFlight - 1);
        });
      },
    });
    previewBtn.classList.add('companion-btn-outline');
    const stopBtn = ui.button(t.stopBtn, {
      size: 'sm',
      onClick: () => {
        stopPreviewAudio();
        void ctx.invoke('stop').catch((err) => {
          if (!signal.aborted) ui.toast(t.stopFailed(errText(err)), 'bad');
        });
      },
    });
    const previewBar = ui.rowbar();
    previewBar.style.marginBottom = '0';
    sampleIn.style.flex = '1 1 220px';
    previewBar.append(sampleIn, previewBtn, stopBtn);

    const speedRow = row(t.labelSpeed, speedBox);
    const volRow = row(t.labelVolume, volBox);
    const shortClauseRow = row(t.labelShortClause, shortClauseSw.el, t.hintShortClause);
    const vadProtectRow = row(t.labelVadProtect, vadProtectSw.el, t.hintVadProtect);
    const bubbleSyncRow = row(t.labelBubbleSync, bubbleSyncSw.el, t.hintBubbleSync);
    const speechLangRow = row(t.labelSpeechLang, speechLangBox, speechLangHintEl);
    const speechStyleRow = row(t.labelSpeechStyle, speechStyleIn, t.hintSpeechStyle);
    const edgePresetRow = row(t.labelEdgePreset, edgePresetSel, t.hintEdgePreset);
    const edgeVoiceRow = row(t.labelEdgeVoice, edgeVoiceIn);
    const edgePitchRow = row(t.labelEdgePitch, edgePitchIn);

    const oaUrlRow = row(t.labelOaUrl, oaUrlIn, t.hintOaUrl);
    const oaModelRow = row(t.labelOaModel, oaModelIn);
    const oaVoiceRow = row(t.labelOaVoice, oaVoiceIn);
    const oaFmtRow = row(t.labelOaFormat, oaFmtSel);
    const oaKeyRow = row(t.labelApiKey, oaKeyIn);
    const oaSaveRow = row('', oaSaveBar);
    const previewRow = row(t.labelPreview, previewBar, previewMsg);

    sheet.body.append(
      errNote,
      row(t.labelMode, modeSeg.el, t.hintMode),
      speechLangRow,
      speechStyleRow,
      speedRow,
      volRow,
      shortClauseRow,
      vadProtectRow,
      bubbleSyncRow,
      edgePresetRow,
      edgeVoiceRow,
      edgePitchRow,
      oaUrlRow,
      oaModelRow,
      oaVoiceRow,
      oaFmtRow,
      oaKeyRow,
      oaSaveRow,
      previewRow,
    );
    wrap.append(sheet.el);
    ctx.root.appendChild(wrap);

    function resolvedSpeechLang(): string {
      return speechLangSel.value === '__custom__' ? speechLangCustomIn.value.trim() : speechLangSel.value;
    }

    function buildDraft(): Partial<TtsConfig> & { apiKey?: string; clearApiKey?: boolean } {
      return {
        mode: currentMode,
        speed: Number(speedSlider.value.toFixed(2)) || 1.0,
        volume: Math.max(0.1, Math.min(1, Math.round(volSlider.value) / 100)) || 0.85,
        speechLanguage: resolvedSpeechLang(),
        speechStyle: speechStyleIn.value.trim(),
        shortClauseSplit: shortClauseSw.input.checked,
        protectInterruptDuringSpeech: vadProtectSw.input.checked,
        syncBubbleWithSpeech: bubbleSyncSw.input.checked,
        openai: {
          baseUrl: oaUrlIn.value.trim(),
          model: oaModelIn.value.trim(),
          voice: oaVoiceIn.value.trim(),
          format: oaFmtSel.value as TtsAudioFormat,
        },
        edge: {
          voice: edgeVoiceIn.value.trim() || 'zh-CN-XiaoxiaoNeural',
          pitch: edgePitchIn.value.trim() || '+0Hz',
        },
        ...(clearApiKey ? { clearApiKey: true } : (oaKeyIn.value.trim() ? { apiKey: oaKeyIn.value.trim() } : {})),
      };
    }

    function updateVisibility(): void {
      const isTts = currentMode === 'edge_tts' || currentMode === 'openai_compat';
      const isEdge = currentMode === 'edge_tts';
      const isOa = currentMode === 'openai_compat';
      const hasSpeechLang = Boolean(currentSpeechLang || speechLangSel.value === '__custom__');
      speechLangRow.hidden = !isTts;
      speechStyleRow.hidden = !isTts || !hasSpeechLang;
      speechLangHintEl.textContent = isEdge && hasSpeechLang
        ? `${t.hintSpeechLang} ${t.hintSpeechLangEdge}`
        : t.hintSpeechLang;
      speedRow.hidden = !isTts;
      volRow.hidden = !isTts;
      shortClauseRow.hidden = !isTts;
      vadProtectRow.hidden = !isTts;
      bubbleSyncRow.hidden = !isTts;
      previewRow.hidden = !isTts;
      edgePresetRow.hidden = !isEdge;
      edgeVoiceRow.hidden = !isEdge;
      edgePitchRow.hidden = !isEdge;
      oaUrlRow.hidden = !isOa;
      oaModelRow.hidden = !isOa;
      oaVoiceRow.hidden = !isOa;
      oaFmtRow.hidden = !isOa;
      oaKeyRow.hidden = !isOa;
      oaSaveRow.hidden = !isOa;
    }
    updateVisibility();

    function applyStatus(st: TtsStatusView, force = false, rollback = false): void {
      const digest = JSON.stringify(st);
      if (!force && digest === lastDigest) return;
      lastDigest = digest;
      lastStatus = st;

      if (!speedSlider.active) {
        speedSlider.set(st.config.speed);
        speedText.textContent = `${speedSlider.value.toFixed(2)}×`;
      }
      if (!volSlider.active) {
        volSlider.set(Math.round(st.config.volume * 100));
        volText.textContent = `${volSlider.value}%`;
      }
      const nextLang = st.config.speechLanguage ?? '';
      if (rollback || (doc.activeElement !== speechLangSel && doc.activeElement !== speechLangCustomIn)) {
        currentSpeechLang = nextLang;
        if (PRESET_LANG_VALUES.has(nextLang)) {
          speechLangSel.value = nextLang;
          speechLangCustomIn.hidden = true;
          speechLangCustomIn.value = '';
        } else {
          speechLangSel.value = '__custom__';
          speechLangCustomIn.hidden = false;
          speechLangCustomIn.value = nextLang;
        }
      }
      if (rollback || doc.activeElement !== speechStyleIn) {
        speechStyleIn.value = st.config.speechStyle ?? '';
      }
      shortClauseSw.input.checked = st.config.shortClauseSplit === true;
      vadProtectSw.input.checked = st.config.protectInterruptDuringSpeech === true;
      bubbleSyncSw.input.checked = st.config.syncBubbleWithSpeech === true;
      if ((rollback || doc.activeElement !== sampleIn) && ALL_DEFAULT_SAMPLES.has(sampleIn.value.trim())) {
        sampleIn.value = sampleForLang(nextLang);
      }
      if (rollback || oaDirty) updateVisibility();
      // Sync Edge fields independently of OpenAI draft state so editing OpenAI fields does not freeze Edge sync
      if (doc.activeElement !== edgeVoiceIn) edgeVoiceIn.value = st.config.edge.voice;
      if (t.edgePresets.some((p) => p.value === st.config.edge.voice)) {
        edgePresetSel.value = st.config.edge.voice;
      }
      if (doc.activeElement !== edgePitchIn) edgePitchIn.value = st.config.edge.pitch;

      if (!oaDirty) {
        currentMode = st.config.mode;
        modeSeg.setValue(st.config.mode);
        if (doc.activeElement !== oaUrlIn) oaUrlIn.value = st.config.openai.baseUrl;
        if (doc.activeElement !== oaModelIn) oaModelIn.value = st.config.openai.model;
        if (doc.activeElement !== oaVoiceIn) oaVoiceIn.value = st.config.openai.voice;
        oaFmtSel.value = st.config.openai.format;
        oaKeyIn.placeholder = defaultOaKeyPlaceholder(st);
        clearKeyBtn.hidden = !st.hasApiKey;
        updateVisibility();
      }

      if (st.lastError) {
        errNote.hidden = false;
        errNote.textContent = t.lastError(st.lastError);
      } else {
        errNote.hidden = true;
      }

      if (st.config.mode === 'off') {
        statusPill.textContent = t.pillOff;
        statusPill.className = 'pill off';
      } else if (st.config.mode === 'muted') {
        statusPill.textContent = t.pillMuted;
        statusPill.className = 'pill off';
      } else if (st.config.mode === 'openai_compat' && !st.config.openai.baseUrl?.trim()) {
        statusPill.textContent = t.pillNeedsUrl;
        statusPill.className = 'pill off';
      } else if (st.speaking) {
        statusPill.textContent = t.pillSpeaking;
        statusPill.className = 'pill on';
      } else {
        statusPill.textContent = st.config.mode === 'edge_tts' ? t.pillEdgeReady : t.pillCustomReady;
        statusPill.className = 'pill on';
      }
    }

    const refresh = async () => {
      if (inFlight > 0) return;
      const seq = opSeq;
      try {
        const st = await ctx.invoke<TtsStatusView>('status');
        if (!signal.aborted && inFlight === 0 && seq === opSeq) applyStatus(st);
      } catch (err) {
        if (!signal.aborted) {
          lastDigest = '';
          statusPill.textContent = t.pillLoadFailed;
          statusPill.className = 'pill off';
          errNote.hidden = false;
          errNote.textContent = t.loadFailed(errText(err));
        }
      }
    };

    void refresh();
    ctx.interval(() => { if (!doc.hidden) void refresh(); }, 8_000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    tts: ttsPanel,
  },
};

export default bundle;
