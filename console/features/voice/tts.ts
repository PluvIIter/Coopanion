/**
 * 「语音播报 (TTS)」, a section of the 「语音」 page (`#/voice`), paired right below 「语音输入」.
 * Strictly follows Coopanion's native `.companion-row`, `scaleSlider`, `ui.segmented`, `ui.pill`,
 * `actionProblem`, and auto-save conventions.
 */
import { scaleSlider } from 'cortico-world-desktop-pet/web/scale-slider.js';
import type { TtsAudioFormat, TtsConfig, TtsMode, TtsStatusView } from '../../../core/tts-engine.ts';
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';
import { actionProblem } from '../../base/ui/problem.ts';

const BRAIN_PAGE = 'world:companion-brain';

const EDGE_VOICE_PRESETS: Array<{ value: string; label: string }> = [
  { value: 'zh-CN-XiaoxiaoNeural', label: '晓晓（中文女声 · 温柔自然）' },
  { value: 'zh-CN-XiaoyiNeural', label: '晓伊（中文女声 · 活泼轻快）' },
  { value: 'zh-CN-YunxiNeural', label: '云希（中文男声 · 阳光清爽）' },
  { value: 'zh-CN-YunjianNeural', label: '云健（中文男声 · 沉稳大气）' },
  { value: 'zh-TW-HsiaoChenNeural', label: '曉臻（台湾女声 · 温和）' },
  { value: 'ja-JP-NanamiNeural', label: 'Nanami（日语女声）' },
  { value: 'en-US-JennyNeural', label: 'Jenny（英语女声）' },
];

type Row = (label: string, control: HTMLElement, hint?: string | HTMLElement) => HTMLElement;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function ttsSection(ctx: PageContext, row: Row): { el: HTMLElement; sync(): Promise<void> } {
  const { ui, signal } = ctx;
  const opts = { signal };
  const doc = ctx.root.ownerDocument;
  const problem = actionProblem(ui, doc, signal);

  const sheet = ui.sheet({
    title: '语音播报',
    desc: '按标点流式切句并发合成人声，自动过滤【动作标签】；你开口说话或打字时立刻打断。',
  });
  const statusPill = ui.pill('原版音效', 'off');
  sheet.el.querySelector(':scope > h3')?.append(statusPill);

  let lastStatus: TtsStatusView | null = null;
  let lastDigest = '';
  let inFlight = 0;
  let oaDirty = false;
  let clearApiKey = false;
  let currentMode: TtsMode = 'off';
  let previewAudio: HTMLAudioElement | null = null;
  let previewUrl: string | null = null;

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
    anchor: HTMLElement,
    lockEls: Array<{ disabled: boolean }> = [],
  ): Promise<boolean> => {
    inFlight += 1;
    const lock = ui.disable(...lockEls);
    try {
      const st = await invokePanel<TtsStatusView>(BRAIN_PAGE, 'tts', 'save', [patch], opts);
      if (signal.aborted) return false;
      oaDirty = false;
      clearApiKey = false;
      oaKeyIn.value = '';
      applyStatus(st, true);
      return true;
    } catch (err) {
      if (!signal.aborted) {
        problem(anchor, `保存失败：${errText(err)}`);
        if (lastStatus) applyStatus(lastStatus, true);
      }
      return false;
    } finally {
      lock.dispose();
      inFlight = Math.max(0, inFlight - 1);
    }
  };

  /* ---------- Mode Segmented Control ---------- */
  const modeSeg = ui.segmented([
    { value: 'off', label: '原版音效' },
    { value: 'muted', label: '完全静音' },
    { value: 'edge_tts', label: 'Edge-TTS' },
    { value: 'openai_compat', label: 'OpenAI 兼容 / 本地网关' },
  ], {
    size: 'sm',
    onSelect: (v) => {
      currentMode = v as TtsMode;
      updateVisibility();
      // Off / muted / Edge-TTS save right away; OpenAI gateway saves immediately if URL already configured
      if (currentMode !== 'openai_compat' || oaUrlIn.value.trim()) {
        void savePatch(buildDraft(), modeSeg.el);
      } else {
        oaDirty = true;
      }
    },
  });
  modeSeg.setValue('off');

  /* ---------- Native scaleSliders for Speed & Volume ---------- */
  const speedText = ui.h('span', 'companion-rangeval', '1.00×');
  const speedBox = ui.h('div', 'companion-rangebox');
  const speedSlider = scaleSlider(doc, {
    className: 'companion-scale',
    min: 0.5,
    soft: 2.0,
    max: 2.0,
    step: 0.05,
    label: '语速',
    format: (v: number) => `${v.toFixed(2)}×`,
    room: () => speedBox.clientWidth - speedText.offsetWidth - 12,
    onInput: () => { speedText.textContent = `${speedSlider.value.toFixed(2)}×`; },
    onChange: () => {
      speedText.textContent = `${speedSlider.value.toFixed(2)}×`;
      void savePatch({ speed: Number(speedSlider.value.toFixed(2)) }, speedSlider.el);
    },
  });
  speedBox.append(speedSlider.el, speedText);
  new ResizeObserver(() => speedSlider.relayout()).observe(speedBox);

  const volText = ui.h('span', 'companion-rangeval', '85%');
  const volBox = ui.h('div', 'companion-rangebox');
  const volSlider = scaleSlider(doc, {
    className: 'companion-scale',
    min: 10,
    soft: 100,
    max: 100,
    step: 5,
    label: '音量',
    format: (v: number) => `${v}%`,
    room: () => volBox.clientWidth - volText.offsetWidth - 12,
    onInput: () => { volText.textContent = `${volSlider.value}%`; },
    onChange: () => {
      volText.textContent = `${volSlider.value}%`;
      void savePatch({ volume: Math.round(volSlider.value) / 100 }, volSlider.el);
    },
  });
  volBox.append(volSlider.el, volText);
  new ResizeObserver(() => volSlider.relayout()).observe(volBox);

  /* ---------- Edge-TTS Rows (Auto-Save) ---------- */
  const edgePresetSel = ui.select({
    value: 'zh-CN-XiaoxiaoNeural',
    options: EDGE_VOICE_PRESETS,
    onChange: (v) => {
      edgeVoiceIn.value = v;
      void savePatch({ mode: 'edge_tts', edge: { voice: v, pitch: edgePitchIn.value.trim() || '+0Hz' } }, edgePresetSel);
    },
  });
  const edgeVoiceIn = ui.input({ placeholder: '任意 Edge Neural 音色名' });
  edgeVoiceIn.addEventListener('change', () => {
    const v = edgeVoiceIn.value.trim();
    if (!v) return;
    void savePatch({ mode: 'edge_tts', edge: { voice: v, pitch: edgePitchIn.value.trim() || '+0Hz' } }, edgeVoiceIn);
  }, { signal });
  edgeVoiceIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') edgeVoiceIn.blur(); }, { signal });

  const edgePitchIn = ui.input({ placeholder: '+0Hz / +10Hz / -5Hz' });
  edgePitchIn.style.maxWidth = '140px';
  edgePitchIn.addEventListener('change', () => {
    const p = edgePitchIn.value.trim() || '+0Hz';
    void savePatch({ mode: 'edge_tts', edge: { voice: edgeVoiceIn.value.trim() || 'zh-CN-XiaoxiaoNeural', pitch: p } }, edgePitchIn);
  }, { signal });
  edgePitchIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') edgePitchIn.blur(); }, { signal });

  /* ---------- OpenAI-Compatible / Local Gateway Rows ---------- */
  const oaUrlIn = ui.input({ placeholder: 'https://api.openai.com/v1 或 http://127.0.0.1:8880/v1', onInput: () => { oaDirty = true; } });
  const oaModelIn = ui.input({ placeholder: 'tts-1 / gpt-4o-mini-tts / cosyvoice / fish-speech', onInput: () => { oaDirty = true; } });
  const oaVoiceIn = ui.input({ placeholder: 'nova / alloy / 或自定义克隆音色 ID', onInput: () => { oaDirty = true; } });
  const oaFmtSel = ui.select({
    value: 'mp3',
    options: [
      { value: 'mp3', label: 'MP3（通用低带宽）' },
      { value: 'wav', label: 'WAV（无损低延迟）' },
      { value: 'opus', label: 'Opus（极致轻量）' },
    ],
    onChange: () => { oaDirty = true; },
  });
  const oaKeyIn = ui.input({
    type: 'password',
    placeholder: 'API Key（本地自建网关可留空）',
    onInput: () => { clearApiKey = false; oaDirty = true; },
  });
  const clearKeyBtn = ui.button('清除已保存 Key', {
    size: 'sm',
    variant: 'danger',
    onClick: () => {
      clearApiKey = true;
      oaKeyIn.value = '';
      oaKeyIn.placeholder = '已标记清除，点击保存生效';
      oaDirty = true;
    },
  });
  clearKeyBtn.hidden = true;
  const oaSaveMsg = ui.msgline('');
  const oaSaveBtn = ui.button('保存网关配置', {
    size: 'sm',
    variant: 'primary',
    onClick: () => {
      oaSaveMsg.textContent = '';
      void savePatch(buildDraft(), oaSaveBtn, [oaSaveBtn, previewBtn]).then((ok) => {
        if (ok && !signal.aborted) {
          oaSaveMsg.textContent = '已保存语音网关配置。';
          ui.toast('语音网关配置已保存', 'ok');
        }
      });
    },
  });
  const oaSaveBar = ui.rowbar();
  oaSaveBar.append(oaSaveBtn, clearKeyBtn, oaSaveMsg);

  /* ---------- Live Voice Preview Row ---------- */
  const sampleIn = ui.input({ value: '你好呀，刚才那波操作太帅啦，今天也一起加油吧！', placeholder: '输入试听台词…' });
  const previewMsg = ui.msgline('');
  const previewBtn = ui.button('试听音色', {
    size: 'sm',
    onClick: () => {
      stopPreviewAudio();
      previewMsg.classList.remove('bad');
      previewMsg.textContent = '正在合成试听音频…';
      inFlight += 1;
      const lock = ui.disable(previewBtn, oaSaveBtn);
      void invokePanel<{ ok: boolean; mime?: string; audioBase64?: string; latencyMs?: number; error?: string }>(
        BRAIN_PAGE, 'tts', 'preview', [sampleIn.value, buildDraft()], opts,
      ).then((res) => {
        if (signal.aborted) return;
        if (!res.ok || !res.audioBase64) {
          previewMsg.classList.add('bad');
          previewMsg.textContent = `试听失败：${res.error ?? '未知错误'}`;
          return;
        }
        const raw = atob(res.audioBase64);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        previewUrl = URL.createObjectURL(new Blob([bytes], { type: res.mime || 'audio/mpeg' }));
        previewAudio = new Audio(previewUrl);
        previewAudio.volume = Math.max(0.1, Math.min(1, volSlider.value / 100));
        previewMsg.textContent = `合成成功（${res.latencyMs ?? 0} ms），正在播放…`;
        void previewAudio.play().catch((e) => {
          if (!signal.aborted) {
            previewMsg.classList.add('bad');
            previewMsg.textContent = `浏览器播放受限：${errText(e)}`;
          }
        });
      }).catch((err) => {
        if (!signal.aborted) {
          previewMsg.classList.add('bad');
          previewMsg.textContent = `试听失败：${errText(err)}`;
        }
      }).finally(() => {
        lock.dispose();
        inFlight = Math.max(0, inFlight - 1);
      });
    },
  });
  previewBtn.classList.add('companion-btn-outline');
  const stopBtn = ui.button('停止发声', {
    size: 'sm',
    onClick: () => {
      stopPreviewAudio();
      void invokePanel(BRAIN_PAGE, 'tts', 'stop', [], opts).catch(() => {});
    },
  });
  const previewBar = ui.rowbar();
  sampleIn.style.flex = '1 1 220px';
  previewBar.append(sampleIn, previewBtn, stopBtn);

  const speedRow = row('语速', speedBox);
  const volRow = row('音量', volBox);
  const edgePresetRow = row('推荐音色', edgePresetSel, '无需 API Key，开箱即用；网络不通微软语音接口时可切换自定义网关。');
  const edgeVoiceRow = row('音色标识', edgeVoiceIn);
  const edgePitchRow = row('音调偏移', edgePitchIn);

  const oaUrlRow = row('接口地址', oaUrlIn, '自动请求 <接口地址>/audio/speech，兼容中转站与本地 GPT-SoVITS / Fish-Speech / CosyVoice / Kokoro。');
  const oaModelRow = row('模型名称', oaModelIn);
  const oaVoiceRow = row('音色 ID', oaVoiceIn);
  const oaFmtRow = row('音频格式', oaFmtSel);
  const oaKeyRow = row('API Key', oaKeyIn);
  const oaSaveRow = row('', oaSaveBar);
  const previewRow = row('音色试听', previewBar, previewMsg);

  sheet.body.append(
    errNote,
    row('播报模式', modeSeg.el, '选择「原版音效」时由「习惯 → 音效 / 说话声」控制；选择人声模式时自动接管桌宠口播。'),
    speedRow,
    volRow,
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

  function buildDraft(): Partial<TtsConfig> & { apiKey?: string; clearApiKey?: boolean } {
    return {
      mode: currentMode,
      speed: Number(speedSlider.value.toFixed(2)) || 1.0,
      volume: Math.max(0.1, Math.min(1, Math.round(volSlider.value) / 100)) || 0.85,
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
    speedRow.hidden = !isTts;
    volRow.hidden = !isTts;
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

  function applyStatus(st: TtsStatusView, force = false): void {
    const digest = JSON.stringify(st);
    if (!force && digest === lastDigest) return;
    lastDigest = digest;
    lastStatus = st;

    if (!oaDirty) {
      currentMode = st.config.mode;
      modeSeg.setValue(st.config.mode);
      if (!speedSlider.active) {
        speedSlider.set(st.config.speed);
        speedText.textContent = `${speedSlider.value.toFixed(2)}×`;
      }
      if (!volSlider.active) {
        volSlider.set(Math.round(st.config.volume * 100));
        volText.textContent = `${volSlider.value}%`;
      }
      if (doc.activeElement !== oaUrlIn) oaUrlIn.value = st.config.openai.baseUrl;
      if (doc.activeElement !== oaModelIn) oaModelIn.value = st.config.openai.model;
      if (doc.activeElement !== oaVoiceIn) oaVoiceIn.value = st.config.openai.voice;
      oaFmtSel.value = st.config.openai.format;
      oaKeyIn.placeholder = st.hasApiKey ? '已保存 Key（留空保持不变）' : 'API Key（本地自建网关可留空）';
      clearKeyBtn.hidden = !st.hasApiKey;
      if (doc.activeElement !== edgeVoiceIn) edgeVoiceIn.value = st.config.edge.voice;
      if (EDGE_VOICE_PRESETS.some((p) => p.value === st.config.edge.voice)) {
        edgePresetSel.value = st.config.edge.voice;
      }
      if (doc.activeElement !== edgePitchIn) edgePitchIn.value = st.config.edge.pitch;
      updateVisibility();
    }

    if (st.lastError) {
      errNote.hidden = false;
      errNote.textContent = `上次合成异常：${st.lastError}`;
    } else {
      errNote.hidden = true;
    }

    if (st.config.mode === 'off') {
      statusPill.textContent = '原版音效';
      statusPill.className = 'pill off';
    } else if (st.config.mode === 'muted') {
      statusPill.textContent = '已静音';
      statusPill.className = 'pill off';
    } else if (st.speaking) {
      statusPill.textContent = '正在播报';
      statusPill.className = 'pill on';
    } else {
      statusPill.textContent = st.config.mode === 'edge_tts' ? 'Edge-TTS 就绪' : '自定义网关就绪';
      statusPill.className = 'pill on';
    }
  }

  async function sync(): Promise<void> {
    if (inFlight > 0) return;
    try {
      const st = await invokePanel<TtsStatusView>(BRAIN_PAGE, 'tts', 'status', [], opts);
      if (!signal.aborted && inFlight === 0) applyStatus(st);
    } catch {
      /* companion-brain may still be warming up */
    }
  }

  return { el: sheet.el, sync };
}
