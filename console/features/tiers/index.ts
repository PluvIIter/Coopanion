/**
 * Dedicated top-level sidebar page: 「辅助模型」 (`#/models`)
 * Configures `memory`, `recognition`, and optional remote `embedding` tiers:
 * - Primary provider status banner (`view.primary`)
 * - Inherit (reuses ANY Cortico primary provider natively) vs Custom OpenAI-compatible endpoint
 * - Per-tier `thinking` (深度思考) toggle
 * - Zero-flicker `saveBtn.hidden = true` dirty tracking
 * - Draft-aware connectivity testing (tests unsaved inputs without mutating live circuit breakers)
 */
import type {
  ChatTierDraftOverride,
  ConnectivityResult,
  EmbeddingTierDraftOverride,
  TierPublicView,
} from 'companion-runtime';
import { invokePanel } from '../../base/api.ts';
import type { Page, PageContext } from '../../base/page.ts';
import { ConsoleInvokeError } from '../../base/protocol.ts';
import { sectionTabs } from '../../base/ui/section-tabs.ts';
import { errText, makeRowBuilder, outlineButton, runLocked } from '../companion/shared.ts';
import { intro } from '../intro.ts';

const TIERS_PRIMARY_PAGE = 'world:companion-brain';
const TIERS_FALLBACK_PAGE = 'world:coopanion';

function shouldFallbackToNotice(err: unknown): boolean {
  if ((err as { name?: unknown } | null)?.name === 'AbortError') return false;
  if (err instanceof ConsoleInvokeError) {
    if (err.status === 404 || err.status === 503) return true;
    return /no panel|not found|unknown page|unavailable|disabled|stopped/i.test(err.message);
  }
  return false;
}

async function invokeTiers<T>(method: string, args: unknown[], opts: { signal: AbortSignal }): Promise<T> {
  try {
    return await invokePanel<T>(TIERS_PRIMARY_PAGE, 'tiers', method, args, opts);
  } catch (err) {
    // Never mask aborts, validation errors, or failed connectivity probes by re-running on the fallback page
    if (opts.signal.aborted || !shouldFallbackToNotice(err)) throw err;
    return await invokePanel<T>(TIERS_FALLBACK_PAGE, 'tiers', method, args, opts);
  }
}

function validateUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return '自定义接口地址不能为空';
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '接口地址必须以 http:// 或 https:// 开头';
    if (u.username || u.password) return '接口地址不能包含内嵌账号密码';
    return null;
  } catch {
    return '接口地址格式不正确';
  }
}

async function mount(ctx: PageContext): Promise<void> {
  const { ui, root, signal } = ctx;
  const opts = { signal };
  root.classList.add('home', 'companion-brain-page');

  const heading = intro(ui, '辅助模型', {
    desc: '按职责分配记忆整理、轻量判定与可选在线向量模型；默认直接跟随当前主模型，零额外配置即可开箱使用。',
  });
  const primaryPill = ui.pill('读取主模型中', 'off');
  heading.querySelector('.pagetitle')?.append(primaryPill);
  const primaryNote = ui.h('p', 'home-note');
  root.append(heading, primaryNote);

  const row = makeRowBuilder(ui);

  let latestView: TierPublicView | null = null;

  /* ---------- Chat Tier Sheet Builder (memory / recognition) ---------- */
  const buildChatTierSheet = (
    tierKey: 'memory' | 'recognition',
    title: string,
    desc: string,
    thinkingHint: string,
  ) => {
    const sheet = ui.sheet({ title, desc });
    let dirty = false;
    let clearApiKey = false;
    let currentMode: 'inherit' | 'custom' = 'inherit';

    const modeSeg = ui.segmented([
      { value: 'inherit', label: '跟随主模型' },
      { value: 'custom', label: '自定义接口' },
    ], {
      size: 'sm',
      onSelect: (v) => {
        currentMode = v === 'custom' ? 'custom' : 'inherit';
        markDirty();
        updateCustomVisibility();
      },
    });
    modeSeg.setValue('inherit');

    const thinkingSw = ui.checkbox('开启深度思考（thinking）', {
      onChange: () => markDirty(),
    });

    let defaultKeyPlaceholder = '输入 API Key（部分本地接口可留空）';
    const baseUrlIn = ui.input({ placeholder: 'https://api.example.com/v1', onInput: () => markDirty() });
    const modelIn = ui.input({ placeholder: '例如：gpt-4.1-mini / deepseek-chat / gemini-2.5-flash', onInput: () => markDirty() });
    const apiKeyIn = ui.input({
      type: 'password',
      placeholder: defaultKeyPlaceholder,
      onInput: () => {
        if (clearApiKey) {
          clearApiKey = false;
          apiKeyIn.placeholder = defaultKeyPlaceholder;
        }
        markDirty();
      },
    });
    const clearKeyBtn = ui.button('清除已保存 Key', {
      size: 'sm',
      variant: 'danger',
      onClick: () => {
        clearApiKey = true;
        apiKeyIn.value = '';
        apiKeyIn.placeholder = '已标记清除，点击保存后生效';
        markDirty();
      },
    });
    clearKeyBtn.hidden = true;

    const keyRow = ui.rowbar();
    keyRow.style.marginBottom = '0';
    apiKeyIn.style.flex = '1 1 220px';
    keyRow.append(apiKeyIn, clearKeyBtn);

    const urlFieldRow = row('接口地址', baseUrlIn, '支持标准 OpenAI 兼容 /chat/completions 接口（自动补全路径）。');
    const modelFieldRow = row('模型名称', modelIn);
    const keyFieldRow = row('API Key', keyRow, '密钥单独存放在本地 .env.companion 中，不写入普通配置文件。');

    const msgLine = ui.msgline('');
    const saveBtn = ui.button('保存配置', {
      size: 'sm',
      variant: 'primary',
      onClick: () => void doSave(),
    });
    // Zero flicker: hidden until user edits any field
    saveBtn.hidden = true;

    const testBtn = outlineButton(ui, '测试连通性', () => void doTest());

    const actBar = ui.rowbar();
    actBar.style.marginBottom = '0';
    actBar.append(saveBtn, testBtn, msgLine);

    sheet.body.append(
      row('模型来源', modeSeg.el, '选择「跟随主模型」时直接走 Cortico 原生驱动，兼容 Claude / Gemini / ChatGPT / GLM 等全部主模型。'),
      row('深度思考', thinkingSw.el, thinkingHint),
      urlFieldRow,
      modelFieldRow,
      keyFieldRow,
      row('保存与校验', actBar, '测试会直接检验当前输入框里的草稿参数，无需先保存即可验证。'),
    );

    const updateCustomVisibility = () => {
      const isCustom = currentMode === 'custom';
      urlFieldRow.hidden = !isCustom;
      modelFieldRow.hidden = !isCustom;
      keyFieldRow.hidden = !isCustom;
    };
    updateCustomVisibility();

    const markDirty = () => {
      dirty = true;
      saveBtn.hidden = false;
    };

    const buildDraft = (): ChatTierDraftOverride => {
      const draft: ChatTierDraftOverride = {
        mode: currentMode,
        thinking: thinkingSw.checked,
      };
      if (currentMode === 'custom') {
        draft.baseUrl = baseUrlIn.value.trim();
        draft.model = modelIn.value.trim();
        if (clearApiKey) draft.clearApiKey = true;
        else if (apiKeyIn.value.trim()) draft.apiKey = apiKeyIn.value.trim();
      }
      return draft;
    };

    const validateDraft = (): string | null => {
      if (currentMode === 'custom') {
        const urlErr = validateUrl(baseUrlIn.value);
        if (urlErr) return urlErr;
        if (!modelIn.value.trim()) return '请填写模型名称';
      }
      return null;
    };

    const doSave = async () => {
      const err = validateDraft();
      if (err) { msgLine.textContent = err; return; }
      msgLine.textContent = '正在保存…';
      try {
        const next = await runLocked(ui, [saveBtn, testBtn], () =>
          invokeTiers<TierPublicView>('save', [{ [tierKey]: buildDraft() }], opts),
        );
        if (signal.aborted) return;
        dirty = false;
        clearApiKey = false;
        apiKeyIn.value = '';
        saveBtn.hidden = true;
        msgLine.textContent = '已保存。';
        // Only this sheet cleared `dirty = false`; preserve unsaved drafts on sibling sheets
        applyView(next);
      } catch (e) {
        if (!signal.aborted) msgLine.textContent = `保存失败：${errText(e)}`;
      }
    };

    const doTest = async () => {
      const err = validateDraft();
      if (err) { msgLine.textContent = err; return; }
      msgLine.textContent = dirty ? '正在测试当前草稿连通性…' : '正在测试连通性…';
      try {
        // Unsaved draft passes draft override (isolated from breaker); saved tier passes no draft so breaker can reset on success
        const testArgs = dirty ? [tierKey, buildDraft()] : [tierKey];
        const res = await runLocked(ui, [testBtn, saveBtn], () =>
          invokeTiers<ConnectivityResult>('test', testArgs, opts),
        );
        if (signal.aborted) return;
        msgLine.textContent = res.ok
          ? `连通成功（${res.latencyMs} ms）${res.model ? ` · 模型 ${res.model}` : ''}`
          : `连通失败：${res.error ?? '未知错误'}`;
      } catch (e) {
        if (!signal.aborted) msgLine.textContent = `测试失败：${errText(e)}`;
      }
    };

    const syncFromView = (v: TierPublicView, force = false) => {
      if (dirty && !force) return;
      const cfg = v[tierKey];
      currentMode = cfg.mode;
      modeSeg.setValue(cfg.mode);
      thinkingSw.setChecked(cfg.thinking);
      baseUrlIn.value = cfg.baseUrl;
      modelIn.value = cfg.model;
      defaultKeyPlaceholder = cfg.hasApiKey
        ? '已保存 API Key（留空保持不变，输入新值可覆盖）'
        : '输入 API Key（部分本地接口可留空）';
      apiKeyIn.placeholder = defaultKeyPlaceholder;
      clearKeyBtn.hidden = !cfg.hasApiKey;
      updateCustomVisibility();
      saveBtn.hidden = !dirty;
    };

    return { el: sheet.el, syncFromView };
  };

  /* ---------- Embedding Tier Sheet (Optional Remote OpenAI-Compatible Embeddings) ---------- */
  const buildEmbeddingSheet = () => {
    const sheet = ui.sheet({
      title: '在线向量模型（可选）',
      desc: '关闭时自动降级为纯 BM25 关键词检索，完全不内置离线本地大模型；开启并配置任意 OpenAI 兼容 `/embeddings` 接口后自动升级为「关键词 + 语义向量」混合召回与去重。',
    });

    let dirty = false;
    let clearApiKey = false;

    const enabledSw = ui.checkbox('启用自定义在线向量模型', {
      onChange: () => { markDirty(); updateFieldsVisibility(); },
    });
    const baseUrlIn = ui.input({ placeholder: 'https://api.openai.com/v1', onInput: () => markDirty() });
    const modelIn = ui.input({ placeholder: '例如：text-embedding-3-small / BAAI/bge-m3', onInput: () => markDirty() });
    const dimsIn = ui.input({ type: 'number', placeholder: '默认', onInput: () => markDirty() });
    dimsIn.min = '1';
    dimsIn.max = '16384';
    dimsIn.step = '1';
    const dimsBox = ui.h('div', 'companion-rangebox');
    dimsBox.append(dimsIn, ui.h('span', 'companion-rangeval', '维（留空自动）'));

    let defaultEmbKeyPlaceholder = '输入向量 API Key';
    const apiKeyIn = ui.input({
      type: 'password',
      placeholder: defaultEmbKeyPlaceholder,
      onInput: () => {
        if (clearApiKey) {
          clearApiKey = false;
          apiKeyIn.placeholder = defaultEmbKeyPlaceholder;
        }
        markDirty();
      },
    });
    const clearKeyBtn = ui.button('清除已保存 Key', {
      size: 'sm',
      variant: 'danger',
      onClick: () => {
        clearApiKey = true;
        apiKeyIn.value = '';
        apiKeyIn.placeholder = '已标记清除，点击保存后生效';
        markDirty();
      },
    });
    clearKeyBtn.hidden = true;
    const keyRow = ui.rowbar();
    keyRow.style.marginBottom = '0';
    apiKeyIn.style.flex = '1 1 220px';
    keyRow.append(apiKeyIn, clearKeyBtn);

    const urlRow = row('接口地址', baseUrlIn, '自动请求 <baseUrl>/embeddings。');
    const modelRow = row('向量模型', modelIn);
    const dimsRow = row('向量维度', dimsBox, '留空使用模型默认维度；若模型支持降维（如 512 / 1024）可填写正整数。');
    const keyRowWrap = row('API Key', keyRow);

    const msgLine = ui.msgline('');
    const saveBtn = ui.button('保存向量配置', {
      size: 'sm',
      variant: 'primary',
      onClick: () => void doSave(),
    });
    saveBtn.hidden = true;

    const testBtn = outlineButton(ui, '测试向量连通性', () => void doTest());

    const actBar = ui.rowbar();
    actBar.style.marginBottom = '0';
    actBar.append(saveBtn, testBtn, msgLine);

    sheet.body.append(
      row('启用开关', enabledSw.el),
      urlRow,
      modelRow,
      dimsRow,
      keyRowWrap,
      row('保存与校验', actBar),
    );

    const updateFieldsVisibility = () => {
      const on = enabledSw.checked;
      urlRow.hidden = !on;
      modelRow.hidden = !on;
      dimsRow.hidden = !on;
      keyRowWrap.hidden = !on;
      testBtn.hidden = !on;
    };
    updateFieldsVisibility();

    const markDirty = () => {
      dirty = true;
      saveBtn.hidden = false;
    };

    const parseDims = (): { ok: true; value: number | null } | { ok: false; error: string } => {
      const raw = dimsIn.value.trim();
      if (!raw) return { ok: true, value: null };
      if (!/^\d+$/.test(raw)) return { ok: false, error: '向量维度必须为正整数或留空' };
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 1 || n > 16384) return { ok: false, error: '向量维度须在 1–16384 之间' };
      return { ok: true, value: n };
    };

    const buildDraft = (): { ok: true; draft: EmbeddingTierDraftOverride } | { ok: false; error: string } => {
      if (!enabledSw.checked) {
        return { ok: true, draft: { enabled: false } };
      }
      const dims = parseDims();
      if (!dims.ok) return dims;
      const urlErr = validateUrl(baseUrlIn.value);
      if (urlErr) return { ok: false, error: urlErr };
      if (!modelIn.value.trim()) return { ok: false, error: '请填写向量模型名称' };
      const draft: EmbeddingTierDraftOverride = {
        enabled: true,
        baseUrl: baseUrlIn.value.trim(),
        model: modelIn.value.trim(),
        dimensions: dims.value,
      };
      if (clearApiKey) draft.clearApiKey = true;
      else if (apiKeyIn.value.trim()) draft.apiKey = apiKeyIn.value.trim();
      return { ok: true, draft };
    };

    const doSave = async () => {
      const built = buildDraft();
      if (!built.ok) { msgLine.textContent = built.error; return; }
      msgLine.textContent = '正在保存…';
      try {
        const next = await runLocked(ui, [saveBtn, testBtn], () =>
          invokeTiers<TierPublicView>('save', [{ embedding: built.draft }], opts),
        );
        if (signal.aborted) return;
        dirty = false;
        clearApiKey = false;
        apiKeyIn.value = '';
        saveBtn.hidden = true;
        msgLine.textContent = enabledSw.checked ? '已保存并启用在线向量混合召回。' : '已保存（当前使用纯 BM25 关键词检索）。';
        applyView(next);
      } catch (e) {
        if (!signal.aborted) msgLine.textContent = `保存失败：${errText(e)}`;
      }
    };

    const doTest = async () => {
      const built = buildDraft();
      if (!built.ok) { msgLine.textContent = built.error; return; }
      msgLine.textContent = dirty ? '正在测试当前草稿向量连通性…' : '正在测试向量连通性…';
      try {
        const testArgs = dirty ? ['embedding', built.draft] : ['embedding'];
        const res = await runLocked(ui, [testBtn, saveBtn], () =>
          invokeTiers<ConnectivityResult>('test', testArgs, opts),
        );
        if (signal.aborted) return;
        if (res.ok) {
          const warn = res.dimensionsMismatch ? ' ⚠️ 注意：接口返回维度与填写的目标维度不一致' : '';
          msgLine.textContent = `向量连通成功（${res.latencyMs} ms，返回维度 ${res.dimensions ?? '?'}）${warn}`;
        } else {
          msgLine.textContent = `向量连通失败：${res.error ?? '未知错误'}`;
        }
      } catch (e) {
        if (!signal.aborted) msgLine.textContent = `测试失败：${errText(e)}`;
      }
    };

    const syncFromView = (v: TierPublicView, force = false) => {
      if (dirty && !force) return;
      const cfg = v.embedding;
      enabledSw.setChecked(cfg.enabled);
      baseUrlIn.value = cfg.baseUrl;
      modelIn.value = cfg.model;
      dimsIn.value = cfg.dimensions !== null ? String(cfg.dimensions) : '';
      defaultEmbKeyPlaceholder = cfg.hasApiKey
        ? '已保存 API Key（留空保持不变）'
        : '输入向量 API Key';
      apiKeyIn.placeholder = defaultEmbKeyPlaceholder;
      clearKeyBtn.hidden = !cfg.hasApiKey;
      updateFieldsVisibility();
      saveBtn.hidden = !dirty;
    };

    return { el: sheet.el, syncFromView };
  };

  const memorySheet = buildChatTierSheet(
    'memory',
    '记忆整理模型（memory）',
    '负责后台四层记忆的事实提取、反思归纳、长期印象合并、每周记忆自省与每周行为自省。',
    '开启后，深度合并、矛盾仲裁与每周自省会启用思考推理（支持兼容推理参数的模型）。',
  );
  const recognitionSheet = buildChatTierSheet(
    'recognition',
    '轻量判定模型（recognition）',
    '负责用户禁令快速识别、定期反驳巡检、主动搭话草稿生成等轻快任务，可选用更便宜迅速的小模型。',
    '轻量判定通常无需深度思考，默认关闭以保持低延迟与低成本。',
  );
  const embeddingSheet = buildEmbeddingSheet();

  root.append(memorySheet.el, recognitionSheet.el, embeddingSheet.el);

  heading.append(sectionTabs(root.ownerDocument, signal, root, [
    { value: 'memory', label: '记忆整理', el: memorySheet.el },
    { value: 'recognition', label: '轻量判定', el: recognitionSheet.el },
    { value: 'embedding', label: '在线向量', el: embeddingSheet.el },
  ]).el);

  function applyView(view: TierPublicView, force = false): void {
    latestView = view;
    if (view.primary.available) {
      primaryPill.textContent = '主模型已就绪';
      primaryPill.className = 'pill on';
      const providerLabel = [view.primary.providerName, view.primary.kind].filter(Boolean).join(' · ');
      primaryNote.className = 'home-note';
      primaryNote.textContent = `当前主模型：${providerLabel ? `${providerLabel} / ` : ''}${view.primary.model}（设为「跟随主模型」的槽位将自动复用此通道）。`;
    } else {
      primaryPill.textContent = '未连接主模型';
      primaryPill.className = 'pill off';
      primaryNote.className = 'home-note bad';
      primaryNote.textContent = '尚未连接主模型：请先在「开始」页连接主模型，或为下方辅助槽位配置独立的自定义接口。';
    }
    memorySheet.syncFromView(view, force);
    recognitionSheet.syncFromView(view, force);
    embeddingSheet.syncFromView(view, force);
  }

  async function sync(): Promise<void> {
    try {
      const view = await invokeTiers<TierPublicView>('get', [], opts);
      if (!signal.aborted) applyView(view);
    } catch (err) {
      if (!signal.aborted && !latestView) {
        primaryPill.textContent = '加载失败';
        primaryPill.className = 'pill off';
        primaryNote.className = 'home-note bad';
        primaryNote.textContent = `辅助模型状态加载失败：${errText(err)}`;
      }
    }
  }

  await sync();
  ctx.lifecycle.interval(() => { if (!root.ownerDocument.hidden) void sync(); }, 10_000);
}

export const tiersPage: Page = {
  route: 'models',
  label: '辅助模型',
  icon: 'cpu',
  mount,
};
