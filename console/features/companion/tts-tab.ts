/**
 * Tab: 语音合成 (Streaming TTS)
 * - Mode switch: Off / Universal OpenAI-compatible `/audio/speech` (supports relays & local GPT-SoVITS / Fish-Speech / CosyVoice / Kokoro) / Free Edge-TTS
 * - Volume, Speed, Voice presets & custom voice ID, API key stored in `.env.companion`
 * - One-click in-browser live voice preview ("试听音色") with latency readout & instant stop
 */
import type { TtsAudioFormat, TtsConfig, TtsMode, TtsStatusView } from '../../../core/tts-engine.ts';
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';
import { BRAIN_PAGE, errText, runLocked, type RowBuilder } from './shared.ts';

const EDGE_VOICE_PRESETS: Array<{ value: string; label: string }> = [
  { value: 'zh-CN-XiaoxiaoNeural', label: '晓晓（中文女声 · 温柔自然）' },
  { value: 'zh-CN-XiaoyiNeural', label: '晓伊（中文女声 · 活泼轻快）' },
  { value: 'zh-CN-YunxiNeural', label: '云希（中文男声 · 阳光清爽）' },
  { value: 'zh-CN-YunjianNeural', label: '云健（中文男声 · 沉稳大气）' },
  { value: 'zh-TW-HsiaoChenNeural', label: '曉臻（台湾女声 · 温和）' },
  { value: 'ja-JP-NanamiNeural', label: 'Nanami（日语女声）' },
  { value: 'en-US-JennyNeural', label: 'Jenny（英语女声）' },
];

export interface TtsTabHandle {
  el: HTMLElement;
  sync(): Promise<void>;
}

export function buildTtsTab(ctx: PageContext, row: RowBuilder): TtsTabHandle {
  const { ui, signal } = ctx;
  const opts = { signal };
  const sheet = ui.sheet({
    title: '语音合成（流式 TTS）',
    desc: '按标点流式切句并发合成，大幅降低首字延迟；你开口说话或打字时瞬间打断闭嘴，自动过滤【动作标签】。',
  });

  let lastDigest = '';
  let inFlight = 0;
  let dirty = false;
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

  const banner = ui.h('div', 'companion-banner');
  const saveMsg = ui.msgline('');
  const previewMsg = ui.msgline('');

  const modeSeg = ui.segmented([
    { value: 'off', label: '原版音效' },
    { value: 'muted', label: '完全静音' },
    { value: 'edge_tts', label: '免费 Edge-TTS' },
    { value: 'openai_compat', label: 'OpenAI 兼容 / 本地网关' },
  ], {
    size: 'sm',
    onSelect: (v) => {
      currentMode = v as TtsMode;
      dirty = true;
      updateVisibility();
    },
  });
  modeSeg.setValue('off');

  const mkFloat = (min: number, max: number, step: string) => {
    const el = ui.input({ type: 'number', onInput: () => { dirty = true; } });
    el.min = String(min);
    el.max = String(max);
    el.step = step;
    el.classList.add('companion-num-input');
    return el;
  };
  const speedIn = mkFloat(0.5, 2.0, '0.05');
  const volIn = mkFloat(0.1, 1.0, '0.05');

  // OpenAI-compatible fields
  const oaUrlIn = ui.input({ placeholder: 'https://api.openai.com/v1 或本地 http://127.0.0.1:8880/v1', onInput: () => { dirty = true; } });
  const oaModelIn = ui.input({ placeholder: 'tts-1 / gpt-4o-mini-tts / cosyvoice / fish-speech', onInput: () => { dirty = true; } });
  const oaVoiceIn = ui.input({ placeholder: 'nova / alloy / 或自定义克隆音色 ID', onInput: () => { dirty = true; } });
  const oaFmtSel = ui.select({
    value: 'mp3',
    options: [
      { value: 'mp3', label: 'MP3（通用低带宽）' },
      { value: 'wav', label: 'WAV（无损低延迟）' },
      { value: 'opus', label: 'Opus（极致轻量）' },
    ],
    onChange: () => { dirty = true; },
  });
  const oaKeyIn = ui.input({
    type: 'password',
    placeholder: 'TTS API Key（本地自建网关可留空）',
    onInput: () => { clearApiKey = false; dirty = true; },
  });
  const clearKeyBtn = ui.button('清除已保存 Key', {
    size: 'sm',
    onClick: () => {
      clearApiKey = true;
      oaKeyIn.value = '';
      oaKeyIn.placeholder = '已标记清除，点击保存后生效';
      dirty = true;
    },
  });
  clearKeyBtn.hidden = true;
  const keyInline = ui.h('div', 'companion-inline');
  keyInline.append(oaKeyIn, clearKeyBtn);
  const oaBox = ui.h('div', 'companion-switchbox');
  oaBox.append(oaUrlIn, oaModelIn, oaVoiceIn, oaFmtSel, keyInline);

  // Edge-TTS fields
  const edgePresetSel = ui.select({
    value: 'zh-CN-XiaoxiaoNeural',
    options: EDGE_VOICE_PRESETS,
    onChange: (v) => { edgeVoiceIn.value = v; dirty = true; },
  });
  const edgeVoiceIn = ui.input({ placeholder: '支持自定义任意 Edge Neural 音色名', onInput: () => { dirty = true; } });
  const edgePitchIn = ui.input({ placeholder: '音调偏移（如 +0Hz / +10Hz / -5Hz）', onInput: () => { dirty = true; } });
  edgePitchIn.classList.add('companion-num-input');
  const edgeBox = ui.h('div', 'companion-switchbox');
  edgeBox.append(edgePresetSel, edgeVoiceIn, edgePitchIn);

  const oaRow = row('OpenAI 兼容参数', oaBox, '自动请求 `<接口地址>/audio/speech`，通吃中转 API 与本地 GPT-SoVITS / Fish-Speech / CosyVoice / Kokoro 网关。');
  const edgeRow = row('Edge-TTS 音色', edgeBox, '零 API Key 开箱即用；如所在网络连不上微软语音接口可切换上方自定义兼容网关。');

  const updateVisibility = () => {
    oaRow.hidden = currentMode !== 'openai_compat';
    edgeRow.hidden = currentMode !== 'edge_tts';
  };
  updateVisibility();

  const buildDraft = (): Partial<TtsConfig> & { apiKey?: string; clearApiKey?: boolean } => ({
    mode: currentMode,
    speed: Number(speedIn.value) || 1.0,
    volume: Number(volIn.value) || 0.85,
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
  });

  const saveBtn = ui.button('保存语音配置', {
    size: 'sm',
    variant: 'primary',
    onClick: () => {
      saveMsg.textContent = '正在保存…';
      inFlight += 1;
      void runLocked(ui, [saveBtn, previewBtn], () =>
        invokePanel<TtsStatusView>(BRAIN_PAGE, 'tts', 'save', [buildDraft()], opts),
      ).then((st) => {
        if (signal.aborted) return;
        dirty = false;
        clearApiKey = false;
        oaKeyIn.value = '';
        applyStatus(st, true);
        saveMsg.textContent = '已保存 TTS 语音配置。';
      }).catch((err) => {
        if (!signal.aborted) saveMsg.textContent = `保存失败：${errText(err)}`;
      }).finally(() => {
        inFlight = Math.max(0, inFlight - 1);
      });
    },
  });

  const sampleIn = ui.input({ value: '你好呀，刚才那波操作太帅啦，今天也一起加油吧！', placeholder: '输入试听台词…' });
  const previewBtn = ui.button('试听当前音色', {
    size: 'sm',
    onClick: () => {
      stopPreviewAudio();
      previewMsg.textContent = '正在合成试听音频…';
      inFlight += 1;
      void runLocked(ui, [previewBtn, saveBtn], () =>
        invokePanel<{ ok: boolean; mime?: string; audioBase64?: string; latencyMs?: number; error?: string }>(
          BRAIN_PAGE, 'tts', 'preview', [sampleIn.value, buildDraft()], opts,
        ),
      ).then((res) => {
        if (signal.aborted) return;
        if (!res.ok || !res.audioBase64) {
          previewMsg.textContent = `试听失败：${res.error ?? '未知错误'}`;
          return;
        }
        const raw = atob(res.audioBase64);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        previewUrl = URL.createObjectURL(new Blob([bytes], { type: res.mime || 'audio/mpeg' }));
        previewAudio = new Audio(previewUrl);
        previewAudio.volume = Math.max(0.1, Math.min(1, Number(volIn.value) || 0.85));
        previewMsg.textContent = `合成成功（耗时 ${res.latencyMs ?? 0} ms），正在播放…`;
        void previewAudio.play().catch((e) => {
          if (!signal.aborted) previewMsg.textContent = `浏览器播放受限：${errText(e)}`;
        });
      }).catch((err) => {
        if (!signal.aborted) previewMsg.textContent = `试听失败：${errText(err)}`;
      }).finally(() => {
        inFlight = Math.max(0, inFlight - 1);
      });
    },
  });

  const stopPlayBtn = ui.button('停止发声', {
    size: 'sm',
    onClick: () => {
      stopPreviewAudio();
      void invokePanel(BRAIN_PAGE, 'tts', 'stop', [], opts).catch(() => {});
    },
  });

  const tuneRow = ui.h('div', 'companion-inline');
  tuneRow.append(ui.h('span', null, '语速（0.5–2.0）'), speedIn, ui.h('span', null, '音量（0.1–1.0）'), volIn);
  const actRow = ui.h('div', 'companion-inline');
  actRow.append(saveBtn, previewBtn, stopPlayBtn);
  const actBox = ui.h('div', 'companion-switchbox');
  actBox.append(sampleIn, actRow, saveMsg, previewMsg);

  sheet.body.append(
    row('语音引擎状态', banner),
    row('语音模式', modeSeg.el),
    row('语速与音量', tuneRow),
    oaRow,
    edgeRow,
    row('保存与试听', actBox, '可直接试听输入框中尚未保存的草稿参数。'),
  );

  function applyStatus(st: TtsStatusView, force = false): void {
    const digest = JSON.stringify(st);
    if (!force && digest === lastDigest) return;
    lastDigest = digest;
    if (!dirty) {
      currentMode = st.config.mode;
      modeSeg.setValue(st.config.mode);
      speedIn.value = String(st.config.speed);
      volIn.value = String(st.config.volume);
      oaUrlIn.value = st.config.openai.baseUrl;
      oaModelIn.value = st.config.openai.model;
      oaVoiceIn.value = st.config.openai.voice;
      oaFmtSel.value = st.config.openai.format;
      oaKeyIn.placeholder = st.hasApiKey ? '已保存 TTS API Key（留空保持不变）' : 'TTS API Key（本地自建网关可留空）';
      clearKeyBtn.hidden = !st.hasApiKey;
      edgeVoiceIn.value = st.config.edge.voice;
      if (EDGE_VOICE_PRESETS.some((p) => p.value === st.config.edge.voice)) {
        edgePresetSel.value = st.config.edge.voice;
      }
      edgePitchIn.value = st.config.edge.pitch;
      updateVisibility();
    }
    banner.className = `companion-banner ${st.lastError ? 'is-warn' : (st.config.mode === 'openai_compat' || st.config.mode === 'edge_tts') ? 'is-ok' : ''}`;
    if (st.lastError) {
      banner.textContent = `最近一次语音合成异常：${st.lastError}`;
    } else if (st.config.mode === 'openai_compat') {
      banner.textContent = `流式 TTS 已开启（OpenAI 兼容 · 音色 ${st.config.openai.voice || '默认'} · ${st.speaking ? '正在播报' : '待命中'}）`;
    } else if (st.config.mode === 'edge_tts') {
      banner.textContent = `流式 TTS 已开启（免费 Edge-TTS · 音色 ${st.config.edge.voice} · ${st.speaking ? '正在播报' : '待命中'}）`;
    } else if (st.config.mode === 'muted') {
      banner.textContent = '完全静音模式（已关闭 TTS 并静音桌宠说话气泡音效）';
    } else {
      banner.textContent = '流式 TTS 当前已关闭（桌宠保留原版音节音效）';
    }
  }

  async function sync(): Promise<void> {
    if (inFlight > 0) return;
    try {
      const st = await invokePanel<TtsStatusView>(BRAIN_PAGE, 'tts', 'status', [], opts);
      if (!signal.aborted && inFlight === 0) applyStatus(st);
    } catch (err) {
      if (!signal.aborted) banner.textContent = `TTS 状态加载失败：${errText(err)}`;
    }
  }

  return { el: sheet.el, sync };
}
