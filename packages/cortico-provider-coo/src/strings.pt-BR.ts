import type { en } from './strings.ts';

export const cooText: Partial<typeof en> = {
  description: (names: readonly string[]) => `Um único módulo para ${names.join(', ')}; a URL base indica qual serviço é e qual protocolo ele usa. O raciocínio tem cinco níveis.`,
  tiers: { off: 'Sem raciocínio', low: 'Raciocínio · rápido', medium: 'Raciocínio · médio', high: 'Raciocínio · padrão', max: 'Raciocínio · máximo' },
  protocol: 'Protocolo',
  protocolHint: 'Sem definir: um serviço da lista usa o próprio protocolo e qualquer outra URL usa responses. responses: POST <URL>/responses; chat: POST <URL>/chat/completions; anthropic: a Messages API, com a URL antes de /v1; gemini: a Gemini API, com a URL antes de /models.',
  badProtocol: (protocols: string) => `O protocolo deve ser um de ${protocols}`,
  httpRemote: "Um endereço remoto precisa usar https: http não é criptografado, então a API Key e a conversa trafegariam em texto puro. Endereços deste computador ou da rede local podem usar http.",
  gemini: {
    safetyMode: 'Filtro de segurança do Gemini',
    safetyModeHint: 'default usa o filtro oficial; relaxed reduz os limites para diminuir bloqueios indevidos.',
    mediaResolution: 'Resolução de mídia do Gemini',
    mediaResolutionHint: 'Nível de resolução nativa para imagens e vídeos (low economiza tokens, high mantém mais detalhes).',
    googleSearch: 'Pesquisa Google do Gemini',
    googleSearchHint: 'Anexa googleSearch nos turnos principais; tenta novamente sem ela se ferramentas combinadas forem rejeitadas.',
    urlContext: 'Contexto de URL do Gemini',
    urlContextHint: 'Permite que o Gemini leia diretamente os links da Web incluídos na conversa.',
    badSafetyMode: (modes: string) => `O filtro de segurança deve ser um de ${modes}`,
    badMediaResolution: (modes: string) => `A resolução de mídia deve ser uma de ${modes}`,
  },
  chatgpt: {
    panel: 'Conta do ChatGPT',
    description: 'Entra com uma conta do ChatGPT; as solicitações contam no plano do ChatGPT dessa conta.',
    signedOut: 'Sem login no ChatGPT',
    returnToApp: 'O app mostra o resultado do login. Você pode fechar esta aba.',
    reasons: { access_denied: 'o acesso não foi concedido', plan_not_granted: 'a conta não permitiu usar o plano do ChatGPT', invalid_token_response: 'o serviço respondeu, mas o formato da resposta é incompatível', unsupported_country_region_territory: 'sua região não é atendida por este serviço; regiões atendidas: https://developers.openai.com/api/docs/supported-countries', timeout: 'o login no navegador expirou' },
  },
};
