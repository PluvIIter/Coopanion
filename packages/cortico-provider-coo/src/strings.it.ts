import type { en } from './strings.ts';

export const cooText: Partial<typeof en> = {
  description: (names: readonly string[]) => `Un solo modulo per ${names.join(', ')}; l'URL di base indica quale servizio è e quale protocollo usa. Il ragionamento ha cinque livelli.`,
  tiers: { off: 'Senza ragionamento', low: 'Ragionamento · veloce', medium: 'Ragionamento · medio', high: 'Ragionamento · standard', max: 'Ragionamento · massimo' },
  protocol: 'Protocollo',
  protocolHint: "Non impostato: un servizio elencato usa il proprio protocollo, ogni altro URL usa responses. responses: POST <URL>/responses; chat: POST <URL>/chat/completions; anthropic: la Messages API, con l'URL prima di /v1; gemini: la Gemini API, con l'URL prima di /models.",
  badProtocol: (protocols: string) => `Il protocollo deve essere uno tra ${protocols}`,
  httpRemote: "Un indirizzo remoto deve usare https: http non è cifrato, quindi l'API Key e la conversazione viaggerebbero in chiaro. Gli indirizzi di questo computer o della rete locale possono usare http.",
  gemini: {
    safetyMode: 'Filtro di sicurezza Gemini',
    safetyModeHint: 'default usa il filtro ufficiale; relaxed riduce le soglie per limitare i blocchi errati.',
    mediaResolution: 'Risoluzione media Gemini',
    mediaResolutionHint: 'Livello di risoluzione nativa per immagini e video (low consuma meno token, high mantiene più dettagli).',
    googleSearch: 'Ricerca Google Gemini',
    googleSearchHint: 'Allega googleSearch nei turni principali; riprova senza se gli strumenti combinati vengono rifiutati.',
    urlContext: 'Contesto URL Gemini',
    urlContextHint: 'Consente a Gemini di leggere direttamente i link Web inclusi nella conversazione.',
    badSafetyMode: (modes: string) => `Il filtro di sicurezza deve essere uno tra ${modes}`,
    badMediaResolution: (modes: string) => `La risoluzione media deve essere una tra ${modes}`,
  },
  chatgpt: {
    panel: 'Account ChatGPT',
    description: "Accesso con un account ChatGPT; le richieste rientrano nel piano ChatGPT di quell'account.",
    signedOut: 'Accesso a ChatGPT non effettuato',
    returnToApp: "L'app mostra l'esito dell'accesso. Puoi chiudere questa scheda.",
    reasons: { access_denied: "l'accesso non è stato concesso", plan_not_granted: "l'account non ha consentito l'uso del piano ChatGPT", invalid_token_response: 'il servizio ha risposto, ma il formato della risposta non è compatibile', unsupported_country_region_territory: 'la tua regione non è supportata da questo servizio; regioni supportate: https://developers.openai.com/api/docs/supported-countries', timeout: "l'accesso nel browser è scaduto" },
  },
};
