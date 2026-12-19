import type { en } from './strings.ts';

export const cooText: Partial<typeof en> = {
  description: (names: readonly string[]) => `Ein Modul für ${names.join(', ')}; die Basis-URL bestimmt, welcher Dienst es ist und welches Protokoll er nutzt. Denken hat fünf Stufen.`,
  tiers: { off: 'Kein Denken', low: 'Denken · schnell', medium: 'Denken · mittel', high: 'Denken · Standard', max: 'Denken · maximal' },
  protocol: 'Protokoll',
  protocolHint: 'Nicht gesetzt: Ein aufgeführter Dienst nutzt sein eigenes Protokoll, jede andere URL nutzt responses. responses: POST <URL>/responses; chat: POST <URL>/chat/completions; anthropic: die Messages API, mit der URL vor /v1; gemini: die Gemini API, mit der URL vor /models.',
  badProtocol: (protocols: string) => `Das Protokoll muss eines von ${protocols} sein`,
  httpRemote: "Eine entfernte Adresse muss https verwenden: http ist unverschlüsselt, API Key und Unterhaltung gingen im Klartext übers Netz. Adressen auf diesem Computer oder im lokalen Netz dürfen http verwenden.",
  gemini: {
    safetyMode: 'Gemini-Sicherheitsfilter',
    safetyModeHint: 'default nutzt den offiziellen Filter; relaxed senkt die Schwellenwerte gegen Fehlblockierungen.',
    mediaResolution: 'Gemini-Medienauflösung',
    mediaResolutionHint: 'Native Auflösungsstufe für Bilder und Videos (low spart Token, high bewahrt mehr Details).',
    googleSearch: 'Gemini Google-Suche',
    googleSearchHint: 'Aktiviert googleSearch in Hauptzügen; wiederholt ohne sie, falls kombinierte Tools abgelehnt werden.',
    urlContext: 'Gemini-URL-Kontext',
    urlContextHint: 'Erlaubt Gemini, Weblinks im Gespräch direkt zu lesen.',
    badSafetyMode: (modes: string) => `Der Sicherheitsfilter muss eines von ${modes} sein`,
    badMediaResolution: (modes: string) => `Die Medienauflösung muss eines von ${modes} sein`,
  },
  chatgpt: {
    panel: 'ChatGPT-Konto',
    description: 'Anmeldung mit einem ChatGPT-Konto; Anfragen zählen zum ChatGPT-Tarif dieses Kontos.',
    signedOut: 'Nicht bei ChatGPT angemeldet',
    returnToApp: 'Das Ergebnis der Anmeldung steht in der App. Dieser Tab kann geschlossen werden.',
    reasons: { access_denied: 'der Zugriff wurde nicht erlaubt', plan_not_granted: 'das Konto hat die Nutzung seines ChatGPT-Tarifs nicht erlaubt', invalid_token_response: 'der Dienst hat geantwortet, aber das Antwortformat ist nicht kompatibel', unsupported_country_region_territory: 'deine Region wird von diesem Dienst nicht unterstützt; unterstützte Regionen: https://developers.openai.com/api/docs/supported-countries', timeout: 'die Anmeldung im Browser ist abgelaufen' },
  },
};
