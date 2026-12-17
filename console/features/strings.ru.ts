import type { en } from './strings.ts';

export const S: Partial<typeof en> = {
  // advanced/features/prompts/index.ts
  button: "Очистить разговор и начать заново",
  title: "Очистить текущий разговор и начать заново?",
  body: "Сохраняет правки на этой странице, очищает контекст текущего разговора Coo и начинает заново с обновлённым системным промптом. Очистку нельзя отменить. Memory и личность сохраняются.",
  clearing: "Начинается новый разговор…",
  cleared: "Новый разговор начат",
  // release.ts
  repoHint: 'Открыть проект Coopanion на GitHub',
};
