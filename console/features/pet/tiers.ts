/**
 * 「辅助模型与向量」设置区（简体中文）：
 * 独立配置记忆整理模型（memory）、轻量判定模型（recognition）和可选在线向量模型（embedding），
 * 支持一键测试连通性与维度核验；API Key 仅写后端 .env.companion，界面不回显明文。
 *
 * 表单脏状态保护：用户编辑输入框期间，3 秒后台轮询不会覆盖未保存的输入内容。
 */
import { invokePanel } from '../../base/api.ts';
import type { PageContext } from '../../base/page.ts';

interface ChatTierView {
  mode: 'inherit' | 'custom';
  baseUrl: string;
  model: string;
  thinking: boolean;
  hasApiKey: boolean;
}

interface EmbeddingTierView {
  enabled: boolean;
  baseUrl: string;
  model: string;
  dimensions: number | null;
  hasApiKey: boolean;
}

interface TierPublicView {
  memory: ChatTierView;
  recognition: ChatTierView;
  embedding: EmbeddingTierView;
}

interface ConnectivityResult {
  ok: boolean;
  latencyMs: number;
  model?: string;
  dimensions?: number;
  dimensionsMismatch?: boolean;
  error?: string;
}

type RowFn = (label: string, control: HTMLElement, hint?: string | HTMLElement | readonly string[]) => HTMLElement;

const PAGE = 'world:coopanion';
const PANEL = 'tiers';

export function tiersSection(ctx: PageContext, row: RowFn): { el: HTMLElement; sync: () => Promise<void> } {
  const { ui, lifecycle } = ctx;
  const signal = lifecycle.signal;
  const opts = { signal };
  const sheet = ui.sheet({ title: '辅助模型与向量' });

  function makeChatBlock(
    tierKey: 'memory' | 'recognition',
    title: string,
    desc: string,
  ) {
    let dirty = false;
    let currentMode: 'inherit' | 'custom' = 'inherit';

    const mode = ui.segmented([
      { value: 'inherit', label: '跟随主模型' },
      { value: 'custom', label: '自定义接口' },
    ], {
      size: 'sm',
      onSelect: (v) => {
        currentMode = v === 'custom' ? 'custom' : 'inherit';
        customWrap.hidden = currentMode !== 'custom';
        saveBtn.hidden = currentMode !== 'custom';
        if (currentMode === 'inherit') {
          dirty = false;
          void savePatch({ [tierKey]: { mode: 'inherit' } });
        } else {
          // Wait for user to fill baseUrl/model and click Save instead of breaking resolveChat immediately
          dirty = true;
          status.textContent = '填写接口地址与模型名后点击「保存配置」。';
        }
      },
    });
    const baseUrl = ui.input({ placeholder: 'https://api.example.com/v1' });
    const model = ui.input({ placeholder: '例如 deepseek-chat / gpt-4o-mini / gemini-2.5-flash' });
    const apiKey = ui.input({ type: 'password', placeholder: '输入 API Key（留空保持不变）' });
    for (const inp of [baseUrl, model, apiKey]) {
      inp.addEventListener('input', () => { dirty = true; }, { signal });
    }
    const keyBadge = ui.h('span', 'home-note');
    const saveBtn = ui.button('保存配置', { variant: 'primary', size: 'sm', onClick: () => void commit() });
    const testBtn = ui.button('测试连通性', { variant: 'plain', size: 'sm', onClick: () => void runTest() });
    const status = ui.h('p', 'home-note');

    const customWrap = ui.h('div', 'companion-switchbox');
    customWrap.append(baseUrl, model, apiKey, keyBadge);
    customWrap.hidden = true;

    const actions = ui.h('div', 'companion-inline');
    actions.append(saveBtn, testBtn);

    const wrap = ui.h('div', 'companion-switchbox');
    wrap.append(mode.el, customWrap, actions, status);

    async function savePatch(patch: Record<string, unknown>): Promise<boolean> {
      try {
        const view = await invokePanel<TierPublicView>(PAGE, PANEL, 'save', [patch], opts);
        dirty = false;
        render(view[tierKey], true);
        status.textContent = '已保存并热生效。';
        return true;
      } catch (err) {
        if (!signal.aborted) status.textContent = `保存失败：${err instanceof Error ? err.message : String(err)}`;
        return false;
      }
    }

    async function commit(): Promise<void> {
      if (currentMode === 'inherit') {
        await savePatch({ [tierKey]: { mode: 'inherit' } });
        return;
      }
      const urlVal = baseUrl.value.trim();
      const modelVal = model.value.trim();
      if (!urlVal || !modelVal) {
        status.textContent = '自定义模式必须填写接口地址和模型名。';
        return;
      }
      const payload: Record<string, unknown> = { mode: 'custom', baseUrl: urlVal, model: modelVal };
      if (apiKey.value.trim()) payload.apiKey = apiKey.value.trim();
      if (await savePatch({ [tierKey]: payload })) {
        apiKey.value = '';
      }
    }

    async function runTest(): Promise<void> {
      status.textContent = '正在测试连通性…';
      try {
        const res = await invokePanel<ConnectivityResult>(PAGE, PANEL, 'test', [tierKey], opts);
        status.textContent = res.ok
          ? `连接成功（${res.model ?? ''}，${res.latencyMs} ms）`
          : `连接失败：${res.error ?? '未知错误'}`;
      } catch (err) {
        if (!signal.aborted) status.textContent = `测试出错：${err instanceof Error ? err.message : String(err)}`;
      }
    }

    function render(v: ChatTierView, force = false): void {
      if (dirty && !force) return;
      currentMode = v.mode;
      mode.setValue(v.mode);
      customWrap.hidden = v.mode !== 'custom';
      saveBtn.hidden = v.mode !== 'custom';
      if (force || document.activeElement !== baseUrl) baseUrl.value = v.baseUrl;
      if (force || document.activeElement !== model) model.value = v.model;
      keyBadge.textContent = v.hasApiKey ? '密钥状态：已保存' : '密钥状态：未设置';
    }

    return { rowEl: row(title, wrap, desc), render };
  }

  const memoryBlock = makeChatBlock(
    'memory',
    '记忆整理模型',
    '用于后台事实提取、反思合成、人格升格与每周自省。默认跟随主对话模型，也可单独指定更实惠的模型。',
  );
  const recognitionBlock = makeChatBlock(
    'recognition',
    '轻量判定模型',
    '用于用户禁令识别、口头禅判定与主动搭话前快速筛选。默认跟随主对话模型。',
  );

  // Embedding block
  let embDirty = false;
  const embEnabled = ui.checkbox('启用在线向量模型 API（关闭时自动使用纯 BM25 关键词检索）', {
    onChange: (on) => {
      embFields.hidden = !on;
      if (!on) {
        embDirty = false;
        void saveEmb({ enabled: false });
      } else {
        embDirty = true;
        embStatus.textContent = '填写向量接口地址与模型名后点击「保存向量配置」。';
      }
    },
  });
  const embUrl = ui.input({ placeholder: 'OpenAI 兼容地址，如 https://api.siliconflow.cn/v1' });
  const embModel = ui.input({ placeholder: '模型名，如 BAAI/bge-m3 / text-embedding-3-small' });
  const embDims = ui.input({ type: 'number', placeholder: '可选输出维度（留空使用模型默认）' });
  const embKey = ui.input({ type: 'password', placeholder: '输入 API Key（留空保持不变）' });
  for (const inp of [embUrl, embModel, embDims, embKey]) {
    inp.addEventListener('input', () => { embDirty = true; }, { signal });
  }
  const embKeyBadge = ui.h('span', 'home-note');
  const embStatus = ui.h('p', 'home-note');
  const embSaveBtn = ui.button('保存向量配置', { variant: 'primary', size: 'sm', onClick: () => void commitEmb() });
  const embTestBtn = ui.button('测试向量连通性', { variant: 'plain', size: 'sm', onClick: () => void testEmb() });
  const embActions = ui.h('div', 'companion-inline');
  embActions.append(embSaveBtn, embTestBtn);

  const embFields = ui.h('div', 'companion-switchbox');
  embFields.append(embUrl, embModel, embDims, embKey, embKeyBadge, embActions);
  embFields.hidden = true;

  const embWrap = ui.h('div', 'companion-switchbox');
  embWrap.append(embEnabled.el, embFields, embStatus);

  function renderEmb(v: EmbeddingTierView, force = false): void {
    if (embDirty && !force) return;
    embEnabled.setChecked(v.enabled);
    embFields.hidden = !v.enabled;
    if (force || document.activeElement !== embUrl) embUrl.value = v.baseUrl;
    if (force || document.activeElement !== embModel) embModel.value = v.model;
    if (force || document.activeElement !== embDims) embDims.value = v.dimensions ? String(v.dimensions) : '';
    embKeyBadge.textContent = v.hasApiKey ? '密钥状态：已保存' : '密钥状态：未设置';
  }

  async function saveEmb(patch: Record<string, unknown>): Promise<boolean> {
    try {
      const view = await invokePanel<TierPublicView>(PAGE, PANEL, 'save', [{ embedding: patch }], opts);
      embDirty = false;
      renderEmb(view.embedding, true);
      embStatus.textContent = '向量配置已保存并热生效。';
      return true;
    } catch (err) {
      if (!signal.aborted) embStatus.textContent = `保存失败：${err instanceof Error ? err.message : String(err)}`;
      return false;
    }
  }

  async function commitEmb(): Promise<void> {
    const dimText = embDims.value.trim();
    let dims: number | null = null;
    if (dimText) {
      const dimNum = Number(dimText);
      if (!Number.isInteger(dimNum) || dimNum < 1 || dimNum > 16384) {
        embStatus.textContent = '输出维度必须为 1–16384 的整数（或留空）。';
        return;
      }
      dims = dimNum;
    }
    const urlVal = embUrl.value.trim();
    const modelVal = embModel.value.trim();
    if (embEnabled.checked && (!urlVal || !modelVal)) {
      embStatus.textContent = '启用向量模型时必须填写接口地址和模型名。';
      return;
    }
    const payload: Record<string, unknown> = {
      enabled: embEnabled.checked,
      baseUrl: urlVal,
      model: modelVal,
      dimensions: dims,
    };
    if (embKey.value.trim()) payload.apiKey = embKey.value.trim();
    if (await saveEmb(payload)) {
      embKey.value = '';
    }
  }

  async function testEmb(): Promise<void> {
    embStatus.textContent = '正在测试向量接口…';
    try {
      const res = await invokePanel<ConnectivityResult>(PAGE, PANEL, 'test', ['embedding'], opts);
      if (!res.ok) {
        embStatus.textContent = `连接失败：${res.error ?? '未知错误'}`;
      } else if (res.dimensionsMismatch) {
        embStatus.textContent = `连接成功（实际维度 ${res.dimensions} 与所填维度不一致，请检查；${res.latencyMs} ms）`;
      } else {
        embStatus.textContent = `连接成功（模型 ${res.model ?? ''}，维度 ${res.dimensions}，${res.latencyMs} ms）`;
      }
    } catch (err) {
      if (!signal.aborted) embStatus.textContent = `测试出错：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  sheet.body.append(
    memoryBlock.rowEl,
    recognitionBlock.rowEl,
    row('在线向量模型', embWrap, '完全可选，零本地模型体积。启用后记忆召回与去重自动升级为「BM25 关键词 + 向量语义」混合模式。'),
  );

  async function sync(): Promise<void> {
    try {
      const view = await invokePanel<TierPublicView>(PAGE, PANEL, 'get', [], opts);
      memoryBlock.render(view.memory);
      recognitionBlock.render(view.recognition);
      renderEmb(view.embedding);
    } catch { /* Core panel may be unavailable in static layout tests */ }
  }

  return { el: sheet.el, sync };
}
