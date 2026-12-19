import type { en } from './strings.ts';

export const cooText: Partial<typeof en> = {
  description: (names: readonly string[]) => `Один модуль для ${names.join(', ')}; по базовому URL определяется, какой это сервис и какой протокол он использует. У рассуждения пять уровней.`,
  tiers: { off: 'Без рассуждения', low: 'Рассуждение · быстро', medium: 'Рассуждение · средне', high: 'Рассуждение · стандартно', max: 'Рассуждение · максимально' },
  protocol: 'Протокол',
  protocolHint: 'Если не задано, сервис из списка использует свой протокол, а любой другой URL использует responses. responses: POST <URL>/responses; chat: POST <URL>/chat/completions; anthropic: Messages API, URL до /v1; gemini: Gemini API, URL до /models.',
  badProtocol: (protocols: string) => `Протокол должен быть одним из: ${protocols}`,
  httpRemote: "Удалённый адрес должен использовать https: http не шифруется, и API Key вместе с разговором пойдут открытым текстом. Адреса этого компьютера и локальной сети могут использовать http.",
  gemini: {
    safetyMode: 'Фильтр безопасности Gemini',
    safetyModeHint: 'default использует стандартный фильтр; relaxed снижает пороги, чтобы уменьшить ложные блокировки.',
    mediaResolution: 'Разрешение медиа Gemini',
    mediaResolutionHint: 'Уровень исходного разрешения изображений и видео (low экономит токены, high сохраняет больше деталей).',
    googleSearch: 'Поиск Google в Gemini',
    googleSearchHint: 'Подключает googleSearch в основных ходах; при отказе совмещать с пользовательскими инструментами повторяет запрос без него.',
    urlContext: 'Контекст URL в Gemini',
    urlContextHint: 'Разрешает Gemini напрямую читать веб-ссылки из разговора.',
    badSafetyMode: (modes: string) => `Фильтр безопасности должен быть одним из: ${modes}`,
    badMediaResolution: (modes: string) => `Разрешение медиа должно быть одним из: ${modes}`,
  },
  chatgpt: {
    panel: 'Аккаунт ChatGPT',
    description: 'Вход через аккаунт ChatGPT; запросы учитываются в тарифе ChatGPT этого аккаунта.',
    signedOut: 'Вход в ChatGPT не выполнен',
    returnToApp: 'Результат входа показан в приложении. Эту вкладку можно закрыть.',
    reasons: { access_denied: 'доступ не предоставлен', plan_not_granted: 'аккаунт не разрешил использовать тариф ChatGPT', invalid_token_response: 'сервис ответил, но формат ответа несовместим', unsupported_country_region_territory: 'ваш регион не поддерживается этим сервисом; поддерживаемые регионы: https://developers.openai.com/api/docs/supported-countries', timeout: 'время входа в браузере истекло' },
  },
};
