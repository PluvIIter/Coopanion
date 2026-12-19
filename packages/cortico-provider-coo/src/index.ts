/**
 * Coo Pet Provider: one Cortico provider module for the model services Coo can talk through. Which
 * service and platform an endpoint is comes from its base URL (`locate`), and the platform decides
 * the protocol (`Site.protocol`): OpenAI-compatible Responses (stateless, past reasoning replayed as
 * plain text, or as the signed blocks for `encryptedReasoning` services) or Chat Completions,
 * Anthropic's Messages API, or the Gemini API. `options.protocol` overrides it; an endpoint on any
 * other URL uses Responses without it. An endpoint is plain Cortico config and nothing else is stored.
 *
 * Thinking is a five-step choice: off sends `reasoning.effort = none`, the others low / medium /
 * high / max, each rewritten to the value a service documents where it takes other ones (`effortOf`); the
 * Messages and Gemini APIs get the levels in their own form. Images are sent only when the endpoint
 * is marked multimodal, and on the Gemini API so are audio, video and documents, on Responses services marked `audioInput` audio,
 * which stays in the message or tool result that carries it; tool results may carry images too, which move to a user message after the
 * results on Chat and for `toolOutputText` services on Responses. Every attachment in the context goes out with each request;
 * a request the service rejects for its attachments is sent again without them (Cortico's `AttachmentFallback`). Prices are built in for DeepSeek, OpenAI, Anthropic, Gemini and xAI.
 * Streamed reasoning from services marked `lenientReasoning` is rewritten into standard events
 * (`LenientReasoningAssembly`). `nonStreamingResponses` services use a non-streaming fallback so
 * tools execute only after the complete response has been read and validated. `assistantTextRequired`
 * services are sent no assistant message without text.
 */
import type { BaseProvider, ProviderModule, ProviderInstance } from 'cortico/providers/base.ts';
import type { LLMProviderEntry, ReasoningTier } from 'cortico/core/types.ts';
import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import type { Language } from 'cortico/core/language.ts';
import { isContextOverflow } from 'cortico/providers/transport/errors.ts';
import { AttachmentFallback } from 'cortico/providers/transport/attachment-fallback.ts';
import { ModelCatalog } from 'cortico/providers/openai-responses-compat/native.ts';
import { ClaudeProvider } from './anthropic/client.ts';
import { VendorChat } from './chat.ts';
import { GeminiProvider, listGeminiModels } from './gemini/client.ts';
import { geminiInlineMime } from './gemini/wire.ts';
import { vendorPrices } from './pricing.ts';
import { VendorResponses, responsesAudioMime } from './responses.ts';
import { cooText } from './strings.ts';
import { plainRemote } from './address.ts';
import {
  GEMINI_MEDIA_RESOLUTIONS,
  GEMINI_SAFETY_MODES,
  PROTOCOLS,
  VENDORS,
  effortOf,
  locate,
  locateByName,
  siteOf,
  vendorOf,
  vendorName,
  type GeminiMediaResolution,
  type GeminiSafetyMode,
  type Language as VendorLanguage,
  type Protocol,
} from './vendors.ts';

/** vendors.ts spells out Cortico's `Language`; this stops compiling when the two differ. */
const SAME_LANGUAGES: [Language, VendorLanguage] extends [VendorLanguage, Language] ? true : never = true;

type CooText = ReturnType<typeof cooText>;

/** The five thinking levels, labelled from `t`. */
const tiers = (t: CooText['tiers']): ReasoningTier[] => [
  { id: 'off', label: t.off, thinking: false },
  { id: 'low', label: t.low, thinking: true, effort: 'low' },
  { id: 'medium', label: t.medium, thinking: true, effort: 'medium' },
  { id: 'high', label: t.high, thinking: true, effort: 'high' },
  { id: 'max', label: t.max, thinking: true, effort: 'max' },
];

export interface CooOptions {
  /** Unset: the listed service's own protocol, Responses for any other URL. */
  protocol?: Protocol;
  /** Gemini native safety filter preset (`default` | `relaxed`). */
  safetyMode?: GeminiSafetyMode;
  /** Gemini native media resolution preset (`default` | `low` | `medium` | `high`). */
  mediaResolution?: GeminiMediaResolution;
  /** Gemini native Google Search Grounding (inline with main request). */
  googleSearch?: boolean;
  /** Gemini native URL Context tool (inline with main request). */
  urlContext?: boolean;
}

const cooOptions = (entry: LLMProviderEntry): CooOptions => (entry.options ?? {}) as CooOptions;

/** The longest Anthropic model list read; listing stops there. */
const MODELS_MAX = 2000;

/**
 * Unified vendor/site resolution shared by `protocolOf`, `takes`, `prices`, and `create`:
 * official `baseUrl` -> standard endpoint `name` -> standard vendor `secret` (supporting custom relays and custom endpoint names).
 */
function locateEntry(entry: LLMProviderEntry, name?: string) {
  const byUrl = locate(entry.baseUrl);
  if (byUrl) return byUrl;
  if (name) {
    const byName = locateByName(name);
    if (byName) return byName;
  }
  if (entry.secret) {
    const v = VENDORS.find((x) => x.secret && x.secret === entry.secret);
    if (v) return { vendor: v, region: null, site: siteOf(v, 'cn') };
  }
  return null;
}

export const protocolOf = (entry: LLMProviderEntry, name?: string): Protocol =>
  cooOptions(entry).protocol ?? locateEntry(entry, name)?.site.protocol ?? 'responses';

/** The Messages API states an oversized prompt as `prompt is too long`, the Gemini API as a token count over the maximum. */
function contextOverflow(error: { status: number; body: string }): boolean {
  return isContextOverflow(error)
    || (error.status === 400 && /prompt is too long|exceeds? the (model's )?context|input token count.*exceeds the maximum/i.test(error.body));
}

function optionsGroup(name: string, isGemini: boolean, t: CooText): ConfigGroup {
  const properties: ConfigGroup['schema']['properties'] = {
    [`providers.${name}.options.protocol`]: {
      type: 'string', enum: [...PROTOCOLS], title: t.protocol, description: t.protocolHint,
    },
  };
  if (isGemini) {
    properties[`providers.${name}.options.safetyMode`] = {
      type: 'string', enum: [...GEMINI_SAFETY_MODES], title: t.gemini.safetyMode, description: t.gemini.safetyModeHint,
    };
    properties[`providers.${name}.options.mediaResolution`] = {
      type: 'string', enum: [...GEMINI_MEDIA_RESOLUTIONS], title: t.gemini.mediaResolution, description: t.gemini.mediaResolutionHint,
    };
    properties[`providers.${name}.options.googleSearch`] = {
      type: 'boolean', title: t.gemini.googleSearch, description: t.gemini.googleSearchHint,
    };
    properties[`providers.${name}.options.urlContext`] = {
      type: 'boolean', title: t.gemini.urlContext, description: t.gemini.urlContextHint,
    };
  }
  return {
    id: `llm.coo.${name}`,
    owner: 'provider:coo',
    schema: {
      type: 'object', title: name,
      properties,
    },
  };
}

function normalize(entry: LLMProviderEntry): LLMProviderEntry {
  const options: Record<string, unknown> = { ...entry.options };
  if (options.protocol === '') delete options.protocol;
  const explicitProtocol = typeof options.protocol === 'string' ? options.protocol : undefined;
  const officialSite = locate(entry.baseUrl)?.site;
  // Drop Gemini-only options only when the endpoint is explicitly non-Gemini or targets an official non-Gemini host;
  // `normalize` does not receive the endpoint name, so custom Gemini relays with unset `options.protocol` keep them.
  const nonGemini = (explicitProtocol !== undefined && explicitProtocol !== 'gemini')
    || (explicitProtocol === undefined && officialSite !== undefined && officialSite.protocol !== 'gemini');
  if (nonGemini) {
    delete options.safetyMode;
    delete options.mediaResolution;
    delete options.googleSearch;
    delete options.urlContext;
  } else {
    if (options.safetyMode === '' || options.safetyMode === 'default') delete options.safetyMode;
    if (options.mediaResolution === '' || options.mediaResolution === 'default') delete options.mediaResolution;
    if (options.googleSearch === false) delete options.googleSearch;
    if (options.urlContext === false) delete options.urlContext;
  }
  return { ...entry, options };
}

/**
 * Attachment types an endpoint takes: images when it is marked multimodal, on the Gemini API also audio, video and documents,
 * and on an official Responses service with `audioInput` also audio.
 */
function takes(entry: LLMProviderEntry, mime: string, name?: string): boolean {
  const proto = protocolOf(entry, name);
  return entry.multimodal === true && (mime.startsWith('image/')
    || (proto === 'gemini' && geminiInlineMime(mime) !== null)
    || (proto === 'responses' && locate(entry.baseUrl)?.vendor.audioInput === true && responsesAudioMime(mime) !== null));
}

export const COO = {
  id: 'coo',
  title: 'Coo Pet Provider',
  description: 'DeepSeek, Qwen, Kimi, GLM, Doubao, MiniMax, StepFun, Baidu Qianfan, OpenRouter, OpenAI, Anthropic, Gemini and xAI.',
  describe: { protocols: ['openai-responses', 'openai-chat', 'anthropic-messages', 'gemini'], auth: ['api-key'], local: false, input: ['text', 'image', 'audio', 'video'] },
  localize: (language) => {
    const t = cooText(language);
    return { description: t.description(VENDORS.map((v) => vendorName(v, language))), reasoningTiers: tiers(t.tiers) };
  },
  defaultBaseUrl: siteOf(VENDORS[0]!, 'cn').baseUrl,
  baseUrlSuggestions: VENDORS.flatMap((v) => Object.values(v.sites).map((s) => s.baseUrl)),
  reasoningTiers: tiers(cooText('en').tiers),
  serviceTiers: [],
  normalize,
  config: (name, entry, language) => [optionsGroup(name, protocolOf(entry, name) === 'gemini', cooText(language))],
  validateEntry: (entry, language) => {
    const t = cooText(language);
    const { protocol, safetyMode, mediaResolution } = cooOptions(entry);
    if (protocol !== undefined && !PROTOCOLS.includes(protocol))
      throw new Error(t.badProtocol(PROTOCOLS.join(' / ')));
    if (safetyMode !== undefined && !GEMINI_SAFETY_MODES.includes(safetyMode))
      throw new Error(t.gemini.badSafetyMode(GEMINI_SAFETY_MODES.join(' / ')));
    if (mediaResolution !== undefined && !GEMINI_MEDIA_RESOLUTIONS.includes(mediaResolution))
      throw new Error(t.gemini.badMediaResolution(GEMINI_MEDIA_RESOLUTIONS.join(' / ')));
    if (plainRemote(entry.baseUrl)) throw new Error(t.httpRemote);
  },
  accepts: (entry, _spec, mime) => takes(entry, mime),
  prices: (entry, _request, at) => vendorPrices(locateEntry(entry)?.vendor.id, at.startedAt),
  contextOverflow,
  create(name: string, entry: LLMProviderEntry, host): ProviderInstance {
    if (plainRemote(entry.baseUrl)) {
      // an endpoint saved before the rule stays listed; each request fails before anything is sent
      const client = new VendorResponses({ baseUrl: entry.baseUrl, log: host.log }, {});
      client.respond = () => Promise.reject(new Error(cooText('en').httpRemote));
      return { client };
    }
    const apiKey = entry.secret ? host.secret(entry.secret) : undefined;
    const current = () => host.currentEntry?.() ?? entry;
    const official = locate(entry.baseUrl);
    const officialVendor = official?.vendor ?? null;
    const vendor = locateEntry(entry, name)?.vendor ?? null;
    const protocol = protocolOf(entry, name);
    const media = { enabled: () => current().multimodal === true, read: host.readBlob };
    /** `client` behind the attachment fallback, declared so that `ProviderRegistry.bind` adds no second one. */
    const withFallback = (client: BaseProvider) => ({
      client: new AttachmentFallback(client, {
        media, contextOverflow, accepts: (mime) => takes(current(), mime, name), log: host.log,
      }),
      handlesRefusedAttachments: true,
    });
    const compatibilityKey = () => [vendor?.id ?? 'coo', name, ...(protocol === 'responses' ? [] : [protocol])];
    const stated = (model: string) => vendor?.contextWindows?.[model];
    // the listing carries the windows the vendor table states, so the console fills them in instead of asking
    const withStated = <M extends { id: string; contextWindow?: number }>(models: M[]) =>
      models.map((model) => (stated(model.id) ? { ...model, contextWindow: stated(model.id) } : model));

    if (protocol === 'anthropic') {
      const client = new ClaudeProvider({ baseUrl: entry.baseUrl, apiKey, keepThinking: host.keepThinking, log: host.log, media });
      const windows = new Map<string, number | undefined>();
      return {
        ...withFallback(client), compatibilityKey,
        contextWindow: (model) => stated(model) ?? windows.get(model),
        listModels: async () => {
          const models = [];
          for await (const model of client.client().models.list()) {
            // the SDK pages on while the service says there is more
            if (models.length >= MODELS_MAX) break;
            const row = model as typeof model & { max_input_tokens?: number; max_tokens?: number };
            windows.set(model.id, row.max_input_tokens);
            models.push({ id: model.id, displayName: model.display_name,
              ...(row.max_input_tokens ? { contextWindow: row.max_input_tokens } : {}), ...(row.max_tokens ? { maxOutputTokens: row.max_tokens } : {}) });
          }
          return withStated(models);
        },
      };
    }
    if (protocol === 'gemini') {
      const windows = new Map<string, number | undefined>();
      const nativeOptions = () => {
        const o = cooOptions(current());
        return {
          safetyMode: o.safetyMode,
          mediaResolution: o.mediaResolution,
          googleSearch: o.googleSearch === true,
          urlContext: o.urlContext === true,
        };
      };
      return {
        ...withFallback(new GeminiProvider({ baseUrl: entry.baseUrl, apiKey, media, keepThinking: host.keepThinking, nativeOptions, log: host.log })),
        compatibilityKey,
        contextWindow: (model) => stated(model) ?? windows.get(model),
        listModels: async () => {
          const models = await listGeminiModels(entry.baseUrl, apiKey ?? '');
          for (const model of models) windows.set(model.id, model.contextWindow);
          return withStated(models);
        },
      };
    }
    const effort = (model: string) => (official ? effortOf(official.vendor, official.site, model) : undefined);
    const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const catalog = new ModelCatalog(() => ({ baseUrl: entry.baseUrl, headers }));
    return {
      listModels: async () => withStated(await catalog.list()),
      contextWindow: (model) => stated(model) ?? catalog.contextWindow(model),
      compatibilityKey,
      ...withFallback(protocol === 'chat'
        ? new VendorChat({ baseUrl: entry.baseUrl, apiKey, media, keepThinking: host.keepThinking, log: host.log, effort, syntheticReasoning: officialVendor?.syntheticReasoning })
        : new VendorResponses({
          baseUrl: entry.baseUrl,
          apiKey,
          log: host.log,
          media,
          keepThinking: host.keepThinking,
          reasoningReplay: officialVendor?.encryptedReasoning ? 'encrypted' : 'plaintext',
          sendSyntheticReasoning: officialVendor?.syntheticReasoning,
        }, { effort, lenientReasoning: officialVendor?.lenientReasoning, nonStreamingResponses: officialVendor?.nonStreamingResponses, toolOutputText: officialVendor?.toolOutputText,
          assistantTextRequired: officialVendor?.assistantTextRequired,
          ...(officialVendor?.audioInput ? { audio: media } : {}) })),
    };
  },
} satisfies ProviderModule;

export default COO;
export { thinkingConfig as geminiThinkingConfig } from './gemini/wire.ts';
export { OFF_PEAK } from './pricing.ts';
export { plainRemote } from './address.ts';
export {
  CHATGPT, VENDORS, defaultRegion, localized, siteOf, vendorEntry, vendorName, vendorOf, vendorsFor,
  type Language, type Localized, type Protocol, type Region, type Site, type Vendor,
} from './vendors.ts';
export { VENDOR_ICONS } from './icons.ts';
export { CHATGPT_PROVIDER, SIGN_IN_PANEL, USAGE_LIMIT, chatgptModule, signedIn, usageLimited } from './chatgpt/index.ts';
