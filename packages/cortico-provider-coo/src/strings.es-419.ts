import type { en } from './strings.ts';

export const cooText: Partial<typeof en> = {
  description: (names: readonly string[]) => `Un solo módulo para ${names.join(', ')}; la URL base indica qué servicio es y qué protocolo usa. El razonamiento tiene cinco niveles.`,
  tiers: { off: 'Sin razonamiento', low: 'Razonamiento · rápido', medium: 'Razonamiento · medio', high: 'Razonamiento · estándar', max: 'Razonamiento · máximo' },
  protocol: 'Protocolo',
  protocolHint: 'Sin definir: un servicio de la lista usa su propio protocolo y cualquier otra URL usa responses. responses: POST <URL>/responses; chat: POST <URL>/chat/completions; anthropic: la Messages API, con la URL anterior a /v1; gemini: la Gemini API, con la URL anterior a /models.',
  badProtocol: (protocols: string) => `El protocolo debe ser uno de ${protocols}`,
  httpRemote: "Una dirección remota debe usar https: http no está cifrado, así que la API Key y la conversación viajarían en texto plano. Las direcciones de esta computadora o de la red local pueden usar http.",
  gemini: {
    safetyMode: 'Filtro de seguridad de Gemini',
    safetyModeHint: 'default usa el filtro oficial; relaxed reduce los umbrales para evitar bloqueos falsos.',
    mediaResolution: 'Resolución multimedia de Gemini',
    mediaResolutionHint: 'Nivel de resolución nativa para imágenes y video (low ahorra tokens, high conserva más detalle).',
    googleSearch: 'Búsqueda de Google en Gemini',
    googleSearchHint: 'Adjunta googleSearch en los turnos principales; reintenta sin ella si se rechazan herramientas combinadas.',
    urlContext: 'Contexto de URL de Gemini',
    urlContextHint: 'Permite que Gemini lea directamente los enlaces web incluidos en la conversación.',
    badSafetyMode: (modes: string) => `El filtro de seguridad debe ser uno de ${modes}`,
    badMediaResolution: (modes: string) => `La resolución multimedia debe ser una de ${modes}`,
  },
  chatgpt: {
    panel: 'Cuenta de ChatGPT',
    description: 'Inicia sesión con una cuenta de ChatGPT; las solicitudes cuentan para el plan de ChatGPT de esa cuenta.',
    signedOut: 'Sin sesión en ChatGPT',
    returnToApp: 'La app muestra el resultado del inicio de sesión. Puedes cerrar esta pestaña.',
    reasons: { access_denied: 'no se concedió el acceso', plan_not_granted: 'la cuenta no permitió usar su plan de ChatGPT', invalid_token_response: 'el servicio respondió, pero el formato de la respuesta no es compatible', unsupported_country_region_territory: 'tu región no es compatible con este servicio; regiones admitidas: https://developers.openai.com/api/docs/supported-countries', timeout: 'el inicio de sesión en el navegador expiró' },
  },
};
