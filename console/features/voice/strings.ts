import { pick } from '../../base/language.ts';
import { S as zhHant } from './strings.zh-Hant.ts';
import { S as ja } from './strings.ja.ts';
import { S as ko } from './strings.ko.ts';
import { S as fr } from './strings.fr.ts';
import { S as de } from './strings.de.ts';
import { S as es419 } from './strings.es-419.ts';
import { S as ptBR } from './strings.pt-BR.ts';
import { S as it } from './strings.it.ts';
import { S as ru } from './strings.ru.ts';

const zh = {
  nav: '语音',
  inputTab: '语音输入',
  ttsTab: '语音播报',
  inputUnavailableDesc: '桌宠 World 扩展当前未就绪，请稍候或在「World」中查看状态。',
  ttsDisabledDesc: '「语音播报」World 扩展当前已停用；启用后可配置流式人声与音色网关。',
  openWorldsEnable: '前往「World」启用扩展',
};

export const en: typeof zh = {
  nav: 'Voice',
  inputTab: 'Voice input',
  ttsTab: 'Voice playback',
  inputUnavailableDesc: 'The desktop pet World extension is not ready yet. Wait a moment or check its status in World.',
  ttsDisabledDesc: 'The Voice playback World extension is deactivated. Enable it to configure streaming voice and speech gateways.',
  openWorldsEnable: 'Open World to enable',
};

export const S = pick({
  zh, en, 'zh-Hant': zhHant, ja, ko, fr, de, 'es-419': es419, 'pt-BR': ptBR, it, ru,
});
