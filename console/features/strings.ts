import { pick } from '../base/language.ts';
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
  // advanced/features/prompts/index.ts
  button: "清空对话并重开",
  title: "清空当前对话并重开？",
  body: "将先保存本页修改，再清空 Coo 当前对话的上下文，使用更新后的系统提示词重新开始。清空无法撤销；Memory 和人设保留。",
  clearing: "正在开始新对话…",
  cleared: "已开始新对话",
  // release.ts
  repoHint: '在 GitHub 上打开 Coopanion 项目',
};

export const en: typeof zh = {
  // advanced/features/prompts/index.ts
  button: "Clear conversation and restart",
  title: "Clear the current conversation and restart?",
  body: "Save edits on this page, then clear Coo’s current conversation context and restart with the updated system prompt. Clearing cannot be undone. Memory and persona are kept.",
  clearing: "Starting a new conversation…",
  cleared: "New conversation started",
  // release.ts
  repoHint: 'Open the Coopanion project on GitHub',
};

export const S = pick({
  zh, en, 'zh-Hant': zhHant, ja, ko, fr, de, 'es-419': es419, 'pt-BR': ptBR, it, ru,
});
