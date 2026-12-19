/**
 * The app's Core process: Cormini as the Persona, the console, desktop-pet and coopanion Worlds, Coo Pet
 * Provider (DeepSeek and the other model services Coo offers) and its `chatgpt` module (a ChatGPT plan,
 * signed in) next to Cortico's built-in providers, and Worlds or providers installed from npm through
 * the console's extension page.
 *
 * The desktop-pet World is wired to the app: the header of the pet's right-click menu pauses and
 * resumes the run, opens the settings window and quits the app, as the console's rail foot does.
 *
 * The `coopanion` World (`notice.ts`) tells Coo what the app has to say: the release notes after
 * an update, and the settings the person changes.
 *
 * The app language (`config.language`, `language.ts`) picks the text people read and the language of
 * what Coo reads: the bundled Worlds' events, receipts and environment prompts, and the seeded persona
 * file, which is swapped for the other language's while it is still exactly as seeded. Each read takes
 * the language as it is then; the prompt follows at the next prefix rebuild. A change, written on the
 * 「习惯」 page through the WebUI config API, goes out from `watchLanguage` the moment the live
 * config takes it: to the persona file, to Coopanion's config group titles, to the Electron main
 * process (tray menu, settings window), to the pet's pages, and to the settings window's colour scheme names.
 *
 * The settings window's colours follow the pet's look (`console-theme.ts`) whenever the dressing page
 * saves one; a start keeps the saved scheme.
 *
 * First start writes the files in `seed.ts`; after that every value is the operator's, edited in
 * the console. While the active endpoint has no key, event delivery starts paused. The first start
 * runs the introduction (`guide.ts`) in the pet's bubble, the key box included; after it, the pet
 * asks for a missing key in its bubble now and then, for as long as no key is set; with a key, a
 * run of failed model requests is told in the bubble with the upstream's reason. However the
 * introduction ends, the `coopanion` World hands Coo its record; walked through to the end, also
 * that the persona, the names and the rest are now its to settle with the person, and the prompt
 * page is where both of them edit it.
 *
 * The parent (Electron main) gets `{ type: 'companion:ready', port, dataDir, keyMissing, language }` once the
 * console listens, `{ type: 'companion:language', language }` after the app language changes, `{ type: 'companion:open', path }` to show the settings window at a console
 * route, `{ type: 'companion:browse', url }` to open the ChatGPT sign-in page in the system browser,
 * `{ type: 'companion:hide' }` to put it away (the introduction runs again on the desktop),
 * `{ type: 'companion:pet-shown', shown }` when the pet window comes onto the desktop or leaves it,
 * `{ type: 'companion:click-through', on }` when click-through is turned on or off, the pet's own button included,
 * and `{ type: 'companion:quit' }` to quit the whole app; it asks for a clean stop with
 * `{ type: 'companion:shutdown' }`. A start that cannot go on says why before it exits:
 * `{ type: 'companion:locked', pid, file }` when another process holds the data directory, and
 * `{ type: 'companion:ports-busy', from, to }` when every console port Cortico tried could not be listened on.
 */
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { BotDefinition } from 'cortico/bot.ts';
import { createBot } from 'cortico/bot.ts';
import { announceDataDir, consumeBootFlags } from 'cortico/boot.ts';
import type { WakeBus } from 'cortico/core/bus.ts';
import { getByPath, type ConfigGroup } from 'cortico/core/config-schema.ts';
import { LANGUAGES, LANGUAGE_NAMES, isLanguage, type Language } from 'cortico/core/language.ts';
import { GenerationError, type ResponseClient } from 'cortico/core/generation.ts';
import { secretReader } from 'cortico/core/secrets.ts';
import type { Core } from 'cortico/core/core.ts';
import type { CoreConfig, ModelSpec } from 'cortico/core/types.ts';
import { itemText, message } from 'cortico/protocol/open-responses/context.ts';
import { responseRequest } from 'cortico/protocol/open-responses/context-helpers.ts';
import { loadDeployment } from 'cortico/deploy.ts';
import { loadExtensions } from 'cortico/extensions.ts';
import { deploymentRoot, providersRoot, repoRoot } from 'cortico/paths.ts';
import { providerModules, registerProviderModules } from 'cortico/providers/registry.ts';
import { withWorlds, type WorldDefinition, type WorldSection } from 'cortico/world.ts';
import { InstanceLockedError } from 'cortico/core/instance-lock.ts';
import { CONSOLE } from 'cortico/worlds/console/definition.ts';
import { desktopPetDefinition, figurePacks, type DesktopPetWorld } from 'cortico-world-desktop-pet';
import COO, { CHATGPT_PROVIDER, protocolOf, signedIn, usageLimited } from 'cortico-provider-coo';
import { appWebUiAsset, bundledWebUiAssets } from './bundled-panels.ts';
import { followPetLook, refreshFigureSchemes } from './console-theme.ts';
import { askForKey, guideDone, runGuide, type GuideDeps } from './guide.ts';
import { NOTICE_ID, noticeDefinition, type NoticeWorld } from './notice.ts';
import {
  AUX_MODELS_WORLD_ID,
  auxModelsWorldDefinition,
} from './plugins/aux-models-world.ts';
import { createModelSlotsBridge } from './plugins/model-slots-bridge.ts';
import {
  CONTEXT_ATTACH_WORLD_ID,
  contextAttachWorldDefinition,
  type ContextAttachWorld,
} from 'cortico-world-context-attach';
import {
  OS_SENSORS_WORLD_ID,
  osSensorsWorldDefinition,
  type OsSensorsWorld,
} from 'cortico-world-os-sensors';
import {
  DESKTOP_CONTEXT_WORLD_ID,
  desktopContextWorldDefinition,
  type DesktopContextWorld,
} from 'cortico-world-desktop-context';
import {
  SCREEN_VISION_WORLD_ID,
  screenVisionWorldDefinition,
  type ScreenVisionWorld,
} from 'cortico-world-screen-vision';
import {
  EXPRESSION_WORLD_ID,
  expressionWorldDefinition,
  wrapResponseClientForSlop,
  type ExpressionWorld,
} from './plugins/expression-world.ts';
import {
  CompanionGuardrails,
  DEFAULT_PRIVACY_MODE,
  DEFAULT_QUIET_END_HOUR,
  DEFAULT_QUIET_HOURS_ENABLED,
  DEFAULT_QUIET_START_HOUR,
  PRIVACY_MODE_KEY,
  QUIET_END_HOUR_KEY,
  QUIET_HOURS_ENABLED_KEY,
  QUIET_START_HOUR_KEY,
} from './guardrails.ts';
import { coreText } from './i18n/index.ts';
import { petToolDescriber } from './pet-status.ts';
import { appLanguage, modelLanguage, replyLanguage } from './language.ts';
import { CONSOLE_PORT, DEPLOYMENT, DISPLAY_NAME, followLanguage as followPersonaLanguage, seed } from './seed.ts';
import { coopanionPersona, type CoopanionPersona } from './persona.ts';
import type { Cormini } from '../vendor/cortico/bots/cormini/persona/persona.ts';
import type { contextStageConfigGroup } from '../vendor/cortico/bots/cormini/persona/config.ts';
import type { CorminiConfig } from '../vendor/cortico/bots/cormini/index.ts';
import {
  AuxiliaryModelClient,
  CompanionEnvStore,
  FlushRegistry,
  getSharedCompanionServiceBus,
  isModelSlotId,
  ModelPoolStore,
  type ModelProfileUpsertInput,
  type PrimaryChatProviderSnapshot,
  type PrimaryLlmInvoker,
} from 'companion-runtime';
import { DesktopContextEngine, FocusSignalBus, type DesktopContextConfig, type SceneAppRule } from 'companion-context';
import { lookupSystemProxy, setManualProxy } from './system-proxy.ts';
import { normalizeProxyUrl, redactProxyUrl } from './socks5.ts';
import { createDesktopSensors } from './desktop-sensors.ts';
import { createElectronVisionTransport, ScreenVisionController } from './screen-vision.ts';
import { ScreenSnapshotArchive } from './screen-snapshot-archive.ts';
import { createElectronTtsTransport, TtsEngine } from './tts-engine.ts';
import { POMODORO_WORLD_ID, pomodoroWorldDefinition } from 'cortico-world-pomodoro';
import { PROACTIVE_WORLD_ID, proactiveWorldDefinition, type ProactiveWorld } from './plugins/proactive-world.ts';
import { TTS_WORLD_ID, ttsWorldDefinition } from './plugins/tts-world.ts';
import { WebdavSyncEngine } from './webdav-sync.ts';
import { WEBDAV_SYNC_WORLD_ID, webdavSyncWorldDefinition, type WebdavSyncWorld } from './plugins/webdav-sync-world.ts';
import { WEB_SEARCH_WORLD_ID, webSearchWorldDefinition, type ProviderCredentialSnapshot } from 'cortico-world-web-search';

/** The active endpoint's key is set in the process environment or the endpoint's `.env`; a ChatGPT plan's endpoint is signed in. */
function hasKey(config: CoreConfig): boolean {
  const entry = config.providers[config.activeProvider];
  if (!entry) return false;
  if (entry.kind === CHATGPT_PROVIDER.id) return signedIn(join(providersRoot(), config.activeProvider));
  if (!entry.secret) return true;
  return secretReader(join(providersRoot(), config.activeProvider, '.env'))(entry.secret) !== '';
}

/** Resolves ANY active Cortico primary provider (Claude, Gemini, ChatGPT OAuth, GLM, DeepSeek, OpenAI, etc.). */
function readPrimaryProvider(config: CoreConfig | null): PrimaryChatProviderSnapshot | null {
  if (!config) return null;
  const entry = config.providers[config.activeProvider];
  if (!entry || !entry.spec?.model) return null;
  return {
    available: hasKey(config),
    model: entry.spec.model,
    kind: entry.kind,
    providerName: config.activeProvider,
    ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
  };
}

/** Resolves saved provider credentials (baseUrl, model, apiKey) matching a search engine family (Gemini or search-capable Chat completions). */
function readSearchProviderCreds(config: CoreConfig | null, family: 'gemini' | 'deepseek'): ProviderCredentialSnapshot | null {
  if (!config) return null;
  const allNames = Object.keys(config.providers);
  const candidates: string[] = [];
  if (config.activeProvider) candidates.push(config.activeProvider);
  for (const name of allNames) candidates.push(name);

  const seen = new Set<string>();
  for (const name of candidates) {
    if (seen.has(name)) continue;
    seen.add(name);
    const entry = config.providers[name];
    if (!entry || !entry.baseUrl || !entry.spec?.model) continue;
    if (entry.kind === CHATGPT_PROVIDER.id) continue;
    const proto = entry.kind === COO.id
      ? protocolOf(entry, name)
      : entry.kind === 'google-genai'
        ? 'gemini'
        : entry.kind === 'anthropic'
          ? 'anthropic'
          : entry.kind === 'openai-chat-compat'
            ? 'chat'
            : entry.kind === 'openai-responses-compat'
              ? 'responses'
              : 'other';
    const isGemini = proto === 'gemini';
    const isAnthropic = proto === 'anthropic';
    if (family === 'gemini') {
      if (!isGemini) continue;
    } else {
      // Only match hosts known to support Chat Completions search flags (DashScope/Bailian, Volcengine Ark, OpenRouter).
      // Official api.deepseek.com and Baidu Qianfan do not support DashScope `enable_search: true`.
      if (isGemini || isAnthropic) continue;
      let host = '';
      try { host = new URL(entry.baseUrl).hostname.toLowerCase(); } catch { continue; }
      const isSearchHost = host === 'dashscope.aliyuncs.com'
        || host === 'dashscope-intl.aliyuncs.com'
        || host === 'openrouter.ai'
        || host.endsWith('.volces.com');
      if (!isSearchHost) continue;
    }
    const apiKey = entry.secret ? secretReader(join(providersRoot(), name, '.env'))(entry.secret) : '';
    if (!apiKey) continue;
    return { baseUrl: entry.baseUrl, model: entry.spec.model, apiKey };
  }
  return null;
}

const ALWAYS_THINKING_PRIMARY_RE = /(?:gemini-(?:2\.5-pro|[3-9]|[1-9]\d+)|claude-(?:opus|sonnet)-(?:4|5)|glm-5\.3|kimi-k3|o[134](?:-|$)|deepseek-r1|deepseek-reasoner)/i;

/** Native multi-provider bridge for `inherit` auxiliary tiers via Cortico's own `ProviderRegistry`. */
function createPrimaryLlmInvoker(getCore: () => Core<CoreConfig> | null): PrimaryLlmInvoker {
  return async (req) => {
    const c = getCore();
    if (!c) throw new Error('Core 尚未就绪');
    const { name } = c.activeProviderEntry();
    const baseSpec = c.activeSpec();
    const needsThinkingFloor = req.thinking || ALWAYS_THINKING_PRIMARY_RE.test(baseSpec.model);
    const spec: ModelSpec = {
      model: baseSpec.model,
      thinking: req.thinking,
      ...(req.thinking ? { reasoningEffort: baseSpec.reasoningEffort ?? 'low' } : {}),
      maxTokens: needsThinkingFloor ? Math.max(req.maxCompletionTokens, 2048) : req.maxCompletionTokens,
    };
    const rawMessages = req.messages.map((m) => ({ role: m.role, content: m.content }));
    if (req.jsonMode && rawMessages.length > 0 && !/json/i.test(rawMessages[0]!.content)) {
      rawMessages[0] = {
        role: rawMessages[0]!.role,
        content: `${rawMessages[0]!.content}\n\nStrictly return a single valid JSON object without Markdown fences or extra prose.`,
      };
    }
    const context = rawMessages.map((m) => message(m.role, m.content));
    const request = responseRequest(spec, context, []);
    const bound = c.providers.bind(name);
    const generation = await bound.respond(request, {
      signal: req.signal,
      context,
      nativeSpec: spec,
      role: `companion-aux.${req.slot}`,
      ...(req.diagnostic ? { diagnostic: true } : {}),
      onEvent: () => {},
    });
    const text = generation.response.output
      .filter((item) => item.type === 'message')
      .map((item) => itemText(item))
      .join('')
      .trim();
    const lastAttempt = generation.attempts.at(-1);
    const resolvedModel = generation.response.model || spec.model;
    if (lastAttempt && !req.diagnostic) {
      try {
        const m = lastAttempt.meters;
        c.usageLog.append({
          ts: new Date().toISOString(),
          sessionId: 'companion-aux',
          role: 'companion-aux',
          label: `辅助模型 (${req.slot})`,
          model: resolvedModel,
          promptTokens: m.input ?? 0,
          completionTokens: m.output ?? 0,
          cacheHitTokens: m.cachedInput ?? 0,
          cacheMissTokens: m.uncachedInput ?? Math.max(0, (m.input ?? 0) - (m.cachedInput ?? 0)),
          reasoningTokens: m.reasoning ?? 0,
          attempt: lastAttempt,
        });
      } catch { /* non-fatal usage ledger failure */ }
    }
    return {
      text,
      model: resolvedModel,
      promptTokens: lastAttempt?.meters.input ?? 0,
      completionTokens: lastAttempt?.meters.output ?? 0,
    };
  };
}

/** The app's version, as the Electron main process passes it; `dev` in a development run. */
const APP_VERSION = process.env.COOPANION_VERSION ?? 'dev';
/** The program directory; crash reports name files relative to it. */
const APP_ROOT = fileURLToPath(new URL('../', import.meta.url));
/** How long the pet page gets to show up on a first start before the settings window opens instead. */
const PET_WAIT_MS = 60_000;
/** Pet events that mean the person is talking to Coo. */
const TALK_EVENTS = new Set(['desktop-pet.message', 'desktop-pet.speech']);
/** After an introduction where the key was put off, the first ask waits this long (talking to Coo asks sooner). */
const ASK_AFTER_GUIDE_MS = 20 * 60_000;
/** Written in the deployment directory once the introduction has run. */
const GUIDE_FILE = 'guide.json';
/** The last version the `coopanion` World told Coo about, in the deployment directory. */
const NOTICE_FILE = 'notice.json';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Notes the person talking to Coo on the bus; the returned check reports it once and resets. */
function watchTalk(bus: WakeBus): () => boolean {
  let heard = false;
  const push = bus.push.bind(bus);
  bus.push = (item, opts) => {
    if (item.event && TALK_EVENTS.has(item.event.type)) heard = true;
    push(item, opts);
  };
  return () => { const was = heard; heard = false; return was; };
}

/** Manual outbound proxy override (http://, https://, socks5://, socks5h://); empty follows system proxy. */
const PROXY_URL_KEY = 'companion.proxyUrl';
/** Whether the Chat page shows the context ring; set on the 「习惯」 page. */
const CONTEXT_RING_KEY = 'companion.contextRing';
/** The `x-options` kind of the app language setting: the eleven languages, each named in itself. */
const LANGUAGE_OPTIONS = 'coopanion.language';

interface CompanionAppConfig {
  proxyUrl?: string;
  contextRing?: boolean;
  privacyMode?: boolean;
  quietHoursEnabled?: boolean;
  quietStartHour?: number;
  quietEndHour?: number;
}

/**
 * Coopanion's own settings: the app language, manual proxy override, global guardrails, context ring and round caps.
 */
function companionGroup(language: Language): ConfigGroup {
  const s = coreText(language).settings;
  return {
    id: 'companion',
    owner: 'persona',
    schema: {
      type: 'object',
      title: 'Coopanion',
      properties: {
        language: { type: 'string', title: s.language.title, description: s.language.description, enum: [...LANGUAGES], 'x-options': LANGUAGE_OPTIONS, 'x-hot': true },
        [PROXY_URL_KEY]: {
          type: 'string',
          title: s.proxyUrl.title,
          description: s.proxyUrl.description,
          'x-hot': true,
        },
        [PRIVACY_MODE_KEY]: { type: 'boolean', title: s.privacyMode.title, description: s.privacyMode.description, 'x-hot': true },
        [QUIET_HOURS_ENABLED_KEY]: { type: 'boolean', title: s.quietHoursEnabled.title, description: s.quietHoursEnabled.description, 'x-hot': true },
        [QUIET_START_HOUR_KEY]: { type: 'integer', title: s.quietStartHour.title, description: s.quietStartHour.description, minimum: 0, maximum: 23, 'x-hot': true },
        [QUIET_END_HOUR_KEY]: { type: 'integer', title: s.quietEndHour.title, description: s.quietEndHour.description, minimum: 0, maximum: 23, 'x-hot': true },
        [CONTEXT_RING_KEY]: { type: 'boolean', title: s.contextRing.title, description: s.contextRing.description, 'x-hot': true },
        // Cormini copies `rounds` when the bot is built, so a change applies from the next start
        'rounds.soft': { type: 'integer', title: s.roundsSoft.title, minimum: 1, 'x-suffix': s.roundsSoft.suffix, 'x-hot': false, description: s.roundsSoft.description },
        'rounds.hard': { type: 'integer', title: s.roundsHard.title, minimum: 1, 'x-suffix': s.roundsHard.suffix, 'x-hot': false, description: s.roundsHard.description },
      },
    },
  };
}

/** Watches `config.companion.proxyUrl` so changes apply immediately without restarting Core. */
function watchManualProxy(config: { companion: { proxyUrl?: string } }): void {
  const apply = (raw: string) => {
    if (raw && !normalizeProxyUrl(raw)) {
      console.warn(`[proxy] 无效的手动代理地址「${redactProxyUrl(raw)}」（需以 http://、https://、socks5:// 或 socks5h:// 开头），已退回系统代理`);
    }
    setManualProxy(raw);
  };
  let value = typeof config.companion.proxyUrl === 'string' ? config.companion.proxyUrl.trim() : '';
  apply(value);
  Object.defineProperty(config.companion, 'proxyUrl', {
    enumerable: true,
    configurable: true,
    get: () => value,
    set: (next: unknown) => {
      value = typeof next === 'string' ? next.trim() : '';
      apply(value);
    },
  });
}

/**
 * Makes `config.language` an accessor on the live config object, so `onChange` runs right after any write
 * that changes the app language: the WebUI config API and a World's persist both set it there.
 * `config.json` is written by those paths from their own values, so the accessor only watches.
 */
function watchLanguage(config: CoreConfig, onChange: (language: Language) => void): void {
  let value: unknown = config.language;
  Object.defineProperty(config, 'language', {
    enumerable: true,
    configurable: true,
    get: () => value,
    set: (next: unknown) => {
      const was = appLanguage(value);
      value = next;
      if (appLanguage(next) !== was) onChange(appLanguage(next));
    },
  });
}

/** Model requests failed in a row before the pet says so: Cortico's own alert threshold (`STALL_ALERT_THRESHOLD` in src/core/loop.ts), where the run of failures only reaches the log. */
const FAILURES_BEFORE_HINT = 5;
/** The upstream's reason is cut to this many characters: a gateway's error page is a whole HTML document. */
const REASON_MAX = 200;
/** What Cortico's Responses provider appends to a 400 that asks for reasoning while `sendSyntheticReasoning` is off. */
const SYNTHETIC_REASONING_OFF = 'sendSyntheticReasoning is off';

/**
 * The upstream's own words: `error.message` of a JSON body, else the body; without a body (no
 * connection, a timeout), the message of the innermost cause, such as `getaddrinfo ENOTFOUND <host>`.
 */
function failureOf(err: unknown): { status: number; reason: string } {
  let root = err;
  while (root instanceof Error && root.cause instanceof Error) root = root.cause;
  let said = err instanceof GenerationError ? err.body.trim() : '';
  try {
    const body = JSON.parse(said) as { error?: { message?: unknown }; message?: unknown };
    const message = body.error?.message ?? body.message;
    if (typeof message === 'string') said = message;
  } catch { /* not JSON: the body as it came */ }
  const reason = said || (root instanceof Error ? root.message : String(root));
  // the line it goes into ends the sentence itself
  return { status: err instanceof GenerationError ? err.status : 0, reason: reason.slice(0, REASON_MAX).replace(/[\s.,!?;:。．，！？；：、]+$/, '') };
}

/**
 * After `FAILURES_BEFORE_HINT` model requests in a row fail, the pet says why in its bubble, once
 * per run of failures. The last failure's status picks what follows the upstream's reason: 401 and
 * 403 point at the key and 404 at the model name, each with a button to the settings window's home
 * page, where both are set and tested; 429 and 5xx say the service is in trouble or limiting
 * requests; any other status, 0 included, adds nothing. Any answered request ends the run; a
 * request cut off by newer input or by shutdown neither counts nor ends it, and neither does one
 * refused for a ChatGPT plan's usage limit, which only reaches the log. A 400 the vendor preset
 * caused by turning `sendSyntheticReasoning` off is said as that, with no settings button: nothing
 * the person can set fixes it.
 */
export function hintFailures(core: Core<CoreConfig>, config: CoreConfig, pet: () => DesktopPetWorld | null): void {
  const { llm } = core;
  const respond = llm.respond.bind(llm);
  let failures = 0;
  let shown = false;
  llm.respond = async (request, options) => {
    try {
      const answered = await respond(request, options);
      failures = 0;
      shown = false;
      return answered;
    } catch (err) {
      if (!options?.signal?.aborted && !usageLimited(err) && ++failures >= FAILURES_BEFORE_HINT && !shown) {
        const p = pet();
        if (p?.petState().connected) {
          const S = coreText(appLanguage(config.language)).failure;
          const { status, reason } = failureOf(err);
          const replay = err instanceof Error && err.message.includes(SYNTHETIC_REASONING_OFF);
          const advice = status === 401 || status === 403 ? S.advice.key
            : status === 404 ? S.advice.model
            : status === 429 || status >= 500 ? S.advice.later
            : '';
          const settings = status === 401 || status === 403 || status === 404;
          shown = true;
          void p.dialog({
            text: replay ? S.reasoningReplay(failures) : S.text(failures, status, reason, advice), actions: ['sad'], closable: true,
            input: { kind: 'buttons', options: settings ? [{ label: S.open, primary: true }, { label: S.ok }] : [{ label: S.ok, primary: true }] },
          }).answer.then((a) => {
            if (settings && 'index' in a && a.index === 0) process.send?.({ type: 'companion:open', path: '#/home' });
            // the page went away before it showed: the next failure tries again
            if ('unavailable' in a) shown = false;
          });
        }
      }
      throw err;
    }
  };
}

/**
 * The introduction on a first start, then the key asks while no key is set. When no pet page shows
 * up on a first start, the settings window opens at the home page instead, since nothing else would
 * tell the person why Coo stays silent.
 */
async function introduce(deps: GuideDeps, run: (deps: GuideDeps) => Promise<void>, keySet: () => boolean, talked: (() => boolean) | null): Promise<void> {
  const first = !guideDone(deps.doneFile);
  if (first) {
    const deadline = Date.now() + PET_WAIT_MS;
    while (!deps.pet()?.petState().connected && Date.now() < deadline) await sleep(1000);
    if (!deps.pet()?.petState().connected) {
      process.send?.({ type: 'companion:open', path: '#/home' });
    }
    await run(deps);
  }
  if (!talked) return;
  // the introduction just asked for the key and the person put it off: the next ask waits
  await askForKey(deps, keySet, talked, first ? ASK_AFTER_GUIDE_MS : 0);
}

/** Cormini's bot definition, its Persona class and its context config group by language, from the staged Cortico. */
async function cormini() {
  const load = <T>(...path: string[]) => import(pathToFileURL(join(repoRoot(), 'bots', 'cormini', ...path)).href) as Promise<T>;
  const [definition, persona, config] = await Promise.all([
    load<{ default: BotDefinition<CorminiConfig> }>('index.ts'),
    load<{ Cormini: typeof Cormini }>('persona', 'persona.ts'),
    load<{ contextStageConfigGroup: typeof contextStageConfigGroup }>('persona', 'config.ts'),
  ]);
  return {
    definition: definition.default,
    Persona: coopanionPersona(persona.Cormini),
    contextGroup: (language: Language) => config.contextStageConfigGroup('cormini', language),
  };
}

export async function main(): Promise<void> {
  let pet: DesktopPetWorld | null = null;
  /** Set once the bot exists; the pet's menu reads it only after the pet page connects. */
  let bus: WakeBus | null = null;
  /** Set once the bot exists. */
  let core: Core<CoreConfig> | null = null;
  /** Set once the console listens. */
  let guide: GuideDeps | null = null;
  let config: CoreConfig | null = null;
  let notice: NoticeWorld | null = null;
  let desktopContextWorld: DesktopContextWorld | null = null;
  let screenVisionWorld: ScreenVisionWorld | null = null;
  let contextAttachWorld: ContextAttachWorld | null = null;
  let osSensorsWorld: OsSensorsWorld | null = null;
  let expressionWorld: ExpressionWorld | null = null;
  let proactiveWorld: ProactiveWorld | null = null;
  let webdavWorld: WebdavSyncWorld | null = null;
  let requestRestartFn: (() => boolean) | null = null;
  let coo: CoopanionPersona | null = null;
  /** The introduction is running: the settings it makes are not told as changes. */
  let guiding = false;
  const guideRun = async (deps: GuideDeps) => {
    guiding = true;
    try { await runGuide(deps); } finally { guiding = false; }
  };
  /** The app language as the live config has it, Chinese before the config is loaded. */
  const language = () => appLanguage(config?.language);
  /** Figure pack directories besides the data directory's `figures/`, from the main process (the Steam Workshop's, app/steam.cjs). */
  const packRoots = (process.env.COOPANION_PACK_ROOTS ?? '').split(delimiter).filter(Boolean);
  const home = deploymentRoot();
  const deployDir = join(home, DEPLOYMENT);
  const contextDir = join(deployDir, 'context');
  const readLegacyContextSeed = (): { seed: Partial<DesktopContextConfig>; legacyProactiveAttachVisual?: boolean } => {
    const seed: Partial<DesktopContextConfig> = {};
    let legacyProactiveAttachVisual: boolean | undefined;
    try {
      const rawCfg = JSON.parse(readFileSync(join(deployDir, 'config.json'), 'utf8')) as { companion?: Record<string, unknown> };
      const comp = rawCfg.companion;
      if (comp && typeof comp === 'object') {
        if (typeof comp.foregroundContext === 'boolean') seed.foregroundInjection = comp.foregroundContext;
        if (typeof comp.touchAttachVisual === 'boolean') seed.touchAttachVisual = comp.touchAttachVisual;
      }
    } catch { /* missing or unreadable config.json */ }
    try {
      const rawPro = JSON.parse(readFileSync(join(deployDir, 'proactive', 'proactive_config.json'), 'utf8')) as {
        afkDeferEnabled?: unknown;
        afkMinutes?: unknown;
        sceneRules?: unknown;
      };
      if (typeof rawPro.afkDeferEnabled === 'boolean') seed.afkDeferEnabled = rawPro.afkDeferEnabled;
      if (typeof rawPro.afkMinutes === 'number' && Number.isFinite(rawPro.afkMinutes)) seed.afkMinutes = rawPro.afkMinutes;
      if (Array.isArray(rawPro.sceneRules)) seed.sceneRules = rawPro.sceneRules as SceneAppRule[];
    } catch { /* no legacy proactive config */ }
    try {
      const rawVis = JSON.parse(readFileSync(join(deployDir, 'vision', 'vision_config.json'), 'utf8')) as {
        foregroundContextEnabled?: unknown;
        touchAttachVisual?: unknown;
        proactiveAttachVisual?: unknown;
        sensitivePatterns?: unknown;
      };
      if (seed.foregroundInjection === undefined && typeof rawVis.foregroundContextEnabled === 'boolean') {
        seed.foregroundInjection = rawVis.foregroundContextEnabled;
      }
      if (seed.touchAttachVisual === undefined && typeof rawVis.touchAttachVisual === 'boolean') {
        seed.touchAttachVisual = rawVis.touchAttachVisual;
      }
      if (typeof rawVis.proactiveAttachVisual === 'boolean') legacyProactiveAttachVisual = rawVis.proactiveAttachVisual;
      if (Array.isArray(rawVis.sensitivePatterns)) seed.sensitivePatterns = rawVis.sensitivePatterns.filter((x): x is string => typeof x === 'string');
    } catch { /* no legacy vision config */ }
    return { seed, legacyProactiveAttachVisual };
  };
  // Read legacy keys BEFORE seed() runs migrateAtomicWorldsAndGuardrails() and deletes them from config.json.
  const legacyContext = readLegacyContextSeed();
  // the system's language, as the Electron main process read it; Chinese when the Core runs without it
  const system = process.env.COOPANION_SYSTEM_LANGUAGE;
  seed(home, isLanguage(system) ? system : 'zh');
  let resolvedMemoryDir: string | null = null;
  const envStore = new CompanionEnvStore(deployDir);
  const modelPool = new ModelPoolStore(
    deployDir,
    () => readPrimaryProvider(config),
    envStore,
    () => {
      const creds = readSearchProviderCreds(config, 'gemini');
      return creds ? { baseUrl: creds.baseUrl, apiKey: creds.apiKey } : null;
    },
  );
  const auxClient = new AuxiliaryModelClient({
    store: modelPool,
    primaryInvoker: createPrimaryLlmInvoker(() => core),
    onUsage: (u) => {
      if (u.diagnostic || !core) return;
      try {
        core.usageLog.append({
          ts: new Date().toISOString(),
          sessionId: 'companion-aux',
          role: 'companion-aux',
          label: `辅助模型 (${u.slot})`,
          model: u.model,
          promptTokens: u.promptTokens,
          completionTokens: u.completionTokens,
          cacheHitTokens: 0,
          cacheMissTokens: u.promptTokens,
          reasoningTokens: 0,
        });
      } catch { /* non-fatal usage ledger failure */ }
    },
  });
  const tiersRpc = {
    get: () => modelPool.getPublicView(),
    savePrimaryThinking: async (thinking: unknown) => {
      const marks = modelPool.markSeq();
      const view = modelPool.setPrimaryThinking(Boolean(thinking));
      await modelPool.flushStrictSince(marks);
      return view;
    },
    upsertProfile: async (input: unknown) => {
      if (!input || typeof input !== 'object') throw new Error('无效的模型档案参数');
      const marks = modelPool.markSeq();
      const { view, profile } = modelPool.upsertProfile(input as ModelProfileUpsertInput);
      await modelPool.flushStrictSince(marks);
      return { view, profile };
    },
    deleteProfile: async (id: unknown) => {
      if (typeof id !== 'string' || !id.trim()) throw new Error('无效的模型档案 ID');
      const marks = modelPool.markSeq();
      const view = modelPool.deleteProfile(id);
      await modelPool.flushStrictSince(marks);
      return view;
    },
    bindSlot: async (slot: unknown, profileId: unknown) => {
      if (!isModelSlotId(slot)) throw new Error(`未知的模型槽位: ${String(slot)}`);
      const marks = modelPool.markSeq();
      const view = modelPool.bindSlot(slot, typeof profileId === 'string' ? profileId : null);
      await modelPool.flushStrictSince(marks);
      return view;
    },
    testProfile: (target: unknown) => {
      if (typeof target === 'string') return auxClient.testProfile(target);
      if (target && typeof target === 'object') return auxClient.testProfile(target as ModelProfileUpsertInput);
      throw new Error('无效的测试目标');
    },
  };
  const guardrails = new CompanionGuardrails();
  const companionBus = getSharedCompanionServiceBus();
  companionBus.guardrails = guardrails;
  companionBus.modelPool = modelPool;
  companionBus.auxClient = auxClient;
  const desktopSensors = createDesktopSensors();
  const focusBus = new FocusSignalBus();
  companionBus.focusBus = focusBus;
  companionBus.isFullscreenActive = () => desktopSensors.isFullscreenActive();
  companionBus.getSystemIdleMs = () => desktopSensors.getSystemIdleMs();
  companionBus.reloadPrefix = async () => { await core?.loop.reloadSystemPrefix(); };
  const desktopContextEngine = new DesktopContextEngine({
    dir: contextDir,
    sensors: desktopSensors,
    focusBus,
    isPrivacyMode: () => guardrails.isPrivacyMode(),
    ...(existsSync(join(contextDir, 'context_config.json')) ? {} : { legacySeed: legacyContext.seed }),
  });
  const screenVision = new ScreenVisionController(join(deployDir, 'vision'), createElectronVisionTransport(), {
    getSensitivePatterns: () => desktopContextEngine.policy.getConfig().sensitivePatterns,
  });
  const screenSnapshots = new ScreenSnapshotArchive(join(contextDir, 'snapshots'));
  const ttsEngine = new TtsEngine({ deployDir, envStore, transport: createElectronTtsTransport() });
  type SayCue = { sayId: string; beatTexts: string[] };
  type SaySlot = { cue: SayCue | null };
  const activeSaySlots: SaySlot[] = [];
  const orphanSayCues: SayCue[] = [];
  const takeSaySlot = (token: unknown): SaySlot | null => {
    if (token && typeof token === 'object') {
      const idx = activeSaySlots.indexOf(token as SaySlot);
      if (idx >= 0) return activeSaySlots.splice(idx, 1)[0]!;
      return null;
    }
    return null;
  };
  ttsEngine.onSpeakingChange((speaking) => (pet as DesktopPetWorld | null)?.setExternalTtsSpeaking(speaking));
  ttsEngine.onCueChange((ev) => (pet as DesktopPetWorld | null)?.sendExternalTtsCue(ev));

  const DESKTOP_PET = desktopPetDefinition({
    // `displayName` of the live config: a rename reaches the menu header, the chat page and computer use's question without a restart
    botName: () => config?.displayName ?? DISPLAY_NAME,
    packRoots: () => packRoots,
    describeTool: petToolDescriber(language),
    // the menu's header lends pause/resume, settings and quit; its dress tile opens the settings window's dress page, the 「我的 World」 hover button its World list, the typing bubble's expand button its chat page
    controls: {
      isPaused: () => bus?.isPaused() ?? false,
      setPaused: (paused) => bus?.setPaused(paused),
      openSettings: () => process.send?.({ type: 'companion:open', path: '' }),
      openChat: () => process.send?.({ type: 'companion:open', path: '#/chat' }),
      openDress: () => process.send?.({ type: 'companion:open', path: '#/dress' }),
      openWorlds: () => process.send?.({ type: 'companion:open', path: '#/world' }),
      openCuaSettings: () => process.send?.({ type: 'companion:open', path: '#/pet?cua=enable' }),
      quit: () => process.send?.({ type: 'companion:quit' }),
      quitLabel: () => coreText(language()).quit,
      guide: () => {
        if (!guide) return;
        process.send?.({ type: 'companion:hide' });
        void guideRun(guide);
      },
    },
    modelLanguage: () => modelLanguage(config?.language),
    replyLanguage: () => replyLanguage(config?.language),
    language,
    onCreate: (world) => { pet = world; },
    onDesktopChange: (shown) => process.send?.({ type: 'companion:pet-shown', shown }),
    onClickThroughChange: (on) => process.send?.({ type: 'companion:click-through', on }),
    onBotChange: () => (notice as NoticeWorld | null)?.acceptCurrent(),
    onSkin: (skin) => followPetLook(join(deploymentRoot(), DEPLOYMENT), skin, (pet as DesktopPetWorld | null)?.packs() ?? [], language()),
    suppressTalkSound: () => ttsEngine.isExternalSpeechActive() || ttsEngine.isSpeechMuted(),
    suppressVadInterrupt: () => ttsEngine.isVadInterruptProtected(),
    syncBubbleWithSpeech: () => ttsEngine.isBubbleSyncActive(),
    onSayDispatched: ({ id, beatTexts }) => {
      if (!ttsEngine.isBubbleSyncActive()) return;
      const cue: SayCue = { sayId: id, beatTexts };
      for (let i = activeSaySlots.length - 1; i >= 0; i--) {
        if (activeSaySlots[i]!.cue === null) {
          activeSaySlots[i]!.cue = cue;
          return;
        }
      }
      if (orphanSayCues.length >= 16) orphanSayCues.shift();
      orphanSayCues.push(cue);
    },
    onBubbleSkipped: () => ttsEngine.interrupt(),
    onTalkKeyDown: () => {
      ttsEngine.interrupt();
      screenVisionWorld?.onSpeechStart();
    },
  });
  const isVoiceActive = () => {
    const voice = (pet as DesktopPetWorld | null)?.voiceState() as {
      enabled?: boolean;
      input?: { mode?: string; open?: boolean; talking?: boolean };
    } | undefined;
    return voice?.enabled === true && (voice.input?.talking === true || (voice.input?.mode !== 'always' && voice.input?.open === true));
  };
  const isDesktopContextVisible = () => Boolean(desktopContextWorld?.isRunning && (!core || core.isWorldVisible(DESKTOP_CONTEXT_WORLD_ID)));
  const isScreenVisionVisible = () => Boolean(screenVisionWorld?.isRunning && (!core || core.isWorldVisible(SCREEN_VISION_WORLD_ID)));
  companionBus.isVoiceActive = isVoiceActive;
  companionBus.isUserBusy = () => {
    if (isVoiceActive()) return true;
    const idleMs = desktopSensors.getSystemIdleMs();
    return idleMs !== null && idleMs < 5_000;
  };
  companionBus.canDeliverProactive = () => {
    const petSt = (pet as DesktopPetWorld | null)?.petState();
    return !(bus?.isPaused() ?? true)
      && (core ? core.isWorldVisible(PROACTIVE_WORLD_ID) : true)
      && petSt?.connected === true
      && petSt?.onDesktop === true;
  };
  guardrails.onChange(() => {
    companionBus.emitGuardrailsChanged();
    proactiveWorld?.onGuardrailsChanged();
  });
  desktopContextEngine.policy.onChange(() => {
    screenVisionWorld?.syncRecorder();
  });

  const recentDialogue: Array<{ role: 'user' | 'assistant'; text: string }> = [];
  const pushDialogueLine = (role: 'user' | 'assistant', raw: string) => {
    if (guardrails.isPrivacyMode()) return;
    const clean = raw.replace(/【[^】]*】|<[^>]*>|＜[^＞]*＞/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    recentDialogue.push({ role, text: clean.slice(0, 200) });
    if (recentDialogue.length > 6) recentDialogue.splice(0, recentDialogue.length - 6);
  };
  const readRecentDialogue = (limit: number): string[] => (
    guardrails.isPrivacyMode()
      ? []
      : recentDialogue.slice(-Math.max(1, limit)).map((e) => `${e.role === 'user' ? 'User' : 'Bot'}: ${e.text}`)
  );
  companionBus.readRecentDialogue = readRecentDialogue;
  guardrails.onChange(() => {
    if (guardrails.isPrivacyMode()) recentDialogue.length = 0;
  });

  const DESKTOP_CONTEXT = desktopContextWorldDefinition({
    engine: desktopContextEngine,
    sensors: desktopSensors,
    bus: companionBus,
    canDeliverWatch: () => {
      const petSt = (pet as DesktopPetWorld | null)?.petState();
      return !(bus?.isPaused() ?? true)
        && (core ? core.isWorldVisible(DESKTOP_CONTEXT_WORLD_ID) : true)
        && petSt?.connected === true
        && petSt?.onDesktop === true;
    },
    onTransition: (ev) => {
      if (isDesktopContextVisible() && proactiveWorld?.isRunning && (!core || core.isWorldVisible(PROACTIVE_WORLD_ID))) {
        proactiveWorld.onDesktopTransition(ev);
      }
    },
    reloadPrefix: async () => { await core?.loop.reloadSystemPrefix(); },
    language,
    onActiveChange: (world) => { desktopContextWorld = world; },
  });
  const SCREEN_VISION = screenVisionWorldDefinition({
    vision: screenVision,
    snapshots: screenSnapshots,
    readVisibleWindows: (includeTitle) => desktopSensors.readVisibleWindows?.(includeTitle) ?? [],
    readForegroundWindowFresh: (includeTitle) => (
      desktopSensors.readForegroundWindowFresh
        ? desktopSensors.readForegroundWindowFresh(includeTitle)
        : Promise.resolve(desktopSensors.readForegroundWindow(includeTitle))
    ),
    bus: companionBus,
    reloadPrefix: async () => { await core?.loop.reloadSystemPrefix(); },
    language,
    onActiveChange: (world) => { screenVisionWorld = world; },
  });
  const CONTEXT_ATTACH = contextAttachWorldDefinition({
    deployDir,
    bus: companionBus,
    reloadPrefix: async () => { await core?.loop.reloadSystemPrefix(); },
    language,
    onActiveChange: (world) => { contextAttachWorld = world; },
  });
  const OS_SENSORS = osSensorsWorldDefinition({
    deployDir,
    bus: companionBus,
    reloadPrefix: async () => { await core?.loop.reloadSystemPrefix(); },
    language,
    onActiveChange: (world) => { osSensorsWorld = world; },
  });
  const EXPRESSION = expressionWorldDefinition({
    deployDir,
    getWorkspaceDir: () => resolvedMemoryDir,
    client: auxClient,
    getSystemIdleMs: () => desktopSensors.getSystemIdleMs(),
    reloadPrefix: async () => { await core?.loop.reloadSystemPrefix(); },
    language,
    onActiveChange: (world) => { expressionWorld = world; },
  });
  const PROACTIVE = proactiveWorldDefinition({
    deployDir,
    client: auxClient,
    guardrails,
    isEnvironmentAvailable: isDesktopContextVisible,
    getAfkPolicy: () => (isDesktopContextVisible() && companionBus.desktopContext ? companionBus.desktopContext.getAfkPolicy() : { afkDeferEnabled: false, afkMinutes: 10 }),
    getSceneRules: () => (isDesktopContextVisible() && companionBus.desktopContext ? companionBus.desktopContext.getSceneRules() : []),
    readTimelineSummary: () => (isDesktopContextVisible() && companionBus.desktopContext ? companionBus.desktopContext.readSanitizedTimelineSummary(8) : null),
    readActivitySummary: () => (isDesktopContextVisible() && companionBus.desktopContext ? companionBus.desktopContext.readSanitizedActivitySummary() : null),
    readForegroundWindow: (includeTitle) => (
      isDesktopContextVisible() && companionBus.desktopContext
        ? companionBus.desktopContext.readSanitizedForegroundWindow(includeTitle)
        : { title: null, processName: null, processPath: null, fullscreen: false, fullscreenKind: 'none' }
    ),
    readInputActivity: (windowSec, intenseThresholdPct) => desktopSensors.readInputActivity(windowSec, intenseThresholdPct),
    isFullscreenActive: () => desktopSensors.isFullscreenActive(),
    getSystemIdleMs: () => desktopSensors.getSystemIdleMs(),
    isVoiceActive,
    isUserBusy: () => companionBus.isUserBusy?.() ?? false,
    canDeliverProactive: () => companionBus.canDeliverProactive?.() ?? false,
    focusBus,
    isVisionAvailable: () => Boolean(isScreenVisionVisible() && screenVisionWorld?.isAnyVisualAvailable()),
    isScreenshotAvailable: () => Boolean(isScreenVisionVisible() && screenVisionWorld?.isScreenshotAvailable()),
    sampleVisualPulse: (nowMs, opts) => (isScreenVisionVisible() && screenVisionWorld ? screenVisionWorld.sampleVisualPulse(nowMs, opts) : Promise.resolve(null)),
    readRecentDialogue,
    captureProactiveVisual: async () => (
      isScreenVisionVisible() && screenVisionWorld ? screenVisionWorld.captureDirectProactiveVisual() : null
    ),
    legacyAttachVisual: legacyContext.legacyProactiveAttachVisual,
    reloadPrefix: async () => { await core?.loop.reloadSystemPrefix(); },
    modelSlots: createModelSlotsBridge(modelPool, ['proactive.watch', 'proactive.scene']),
    language,
    onActiveChange: (world) => { proactiveWorld = world; },
  });
  const AUX_MODELS = auxModelsWorldDefinition({
    rpc: tiersRpc,
    language,
  });
  const TTS = ttsWorldDefinition({
    tts: ttsEngine,
    language,
    reloadPrefix: async () => { await core?.loop.reloadSystemPrefix(); },
    isVisible: () => (core ? core.isWorldVisible(TTS_WORLD_ID) : true),
    onConfigChange: () => (pet as DesktopPetWorld | null)?.refresh(),
  });
  const flushRegistry = new FlushRegistry();
  flushRegistry.register('tiers', () => modelPool.flush());
  flushRegistry.register('environment-context', () => desktopContextEngine.flush());
  flushRegistry.register('environment-vision', () => screenVision.flush());
  flushRegistry.register('environment-snapshots', () => screenSnapshots.flush());
  flushRegistry.register('context-attach', () => contextAttachWorld?.flush());
  flushRegistry.register('os-sensors', () => osSensorsWorld?.flush());
  flushRegistry.register('env', () => envStore.flush());
  flushRegistry.register('expression', () => expressionWorld?.expression.flush());
  flushRegistry.register('proactive', () => proactiveWorld?.proactive.flush());
  flushRegistry.register('workspace-git', () => coo?.flushCommits(3_000));
  const webdavEngine = new WebdavSyncEngine({
    homeDir: home,
    deployDir,
    envStore,
    appVersion: APP_VERSION,
    beforeBackup: () => flushRegistry.flushAll(),
    requestRestart: () => requestRestartFn?.() ?? false,
  });
  const WEBDAV_SYNC = webdavSyncWorldDefinition({
    engine: webdavEngine,
    homeDir: home,
    language,
    onCreate: (world) => { webdavWorld = world; },
    onRemoteUpdateFound: (item) => {
      if (!process.send || !process.connected) return;
      try { process.send({ type: 'companion:webdav-update-found', item }); } catch { /* ignore */ }
    },
  });
  const NOTICE = noticeDefinition({
    version: APP_VERSION,
    notesDir: join(APP_ROOT, 'docs', 'releases'),
    stateFile: join(deployDir, NOTICE_FILE),
    alarmsFile: join(deployDir, 'alarms.json'),
    newInstall: () => !guideDone(join(deployDir, GUIDE_FILE)) && (config === null || !hasKey(config)),
    read: (path) => (config ? getByPath(config as unknown as Record<string, unknown>, path) : undefined),
    petConnected: () => (pet as DesktopPetWorld | null)?.petState().connected === true,
    guiding: () => guiding,
    refreshTools: async () => { if (core?.loop.modulePrefixDrift().length) await core.loop.reloadSystemPrefix(); },
    onCreate: (world) => { notice = world; },
    label: () => coreText(language()).noticeLabel,
  });
  /** Coopanion's config group; the console reads this object, retitled in place when the app language changes. */
  const settingsGroup = companionGroup('zh');
  const base = await cormini();
  const definitionBase: BotDefinition<CorminiConfig & { companion: CompanionAppConfig }> = {
    ...base.definition,
    declares: [CONSOLE.id, DESKTOP_PET.id, NOTICE.id, AUX_MODELS_WORLD_ID, DESKTOP_CONTEXT_WORLD_ID, SCREEN_VISION_WORLD_ID, CONTEXT_ATTACH_WORLD_ID, OS_SENSORS_WORLD_ID, EXPRESSION_WORLD_ID, PROACTIVE_WORLD_ID, TTS_WORLD_ID, WEB_SEARCH_WORLD_ID, POMODORO_WORLD_ID, WEBDAV_SYNC_WORLD_ID],
    // Cormini's tools under the same names; the memory differs by PARTNER.md and the version history
    describe: {
      tools: base.definition.describe?.tools ?? [],
      memory: {
        form: {
          zh: '工作区目录里的文本文件,有 Git 时每次改动存为一个版本;CONSTITUTION.md、PARTNER.md 与文件清单进系统前缀,其余按需用文件工具读写。',
          en: 'Text files in a workspace directory, each change kept as a version where Git is available; CONSTITUTION.md, PARTNER.md and the file listing are in the system prefix, the rest is read and written with the file tools.',
        },
      },
    },
    defaults: () => ({
      ...base.definition.defaults(),
      displayName: DISPLAY_NAME,
      web: { port: CONSOLE_PORT, theme: 'mint' },
      // Cormini's 6/12 end a computer-use task partway through; 20/40 are the caps the desktop-pet
      // e2e harnesses give their persona
      rounds: { soft: 20, hard: 40 },
      context: { ...base.definition.defaults().context, maxTokens: 128_000, keepRatio: 0.25 },
      companion: {
        proxyUrl: '',
        contextRing: false,
        privacyMode: DEFAULT_PRIVACY_MODE,
        quietHoursEnabled: DEFAULT_QUIET_HOURS_ENABLED,
        quietStartHour: DEFAULT_QUIET_START_HOUR,
        quietEndHour: DEFAULT_QUIET_END_HOUR,
      },
    }),
    // Cormini's own build with Coo's Persona class; the workspace is snapshotted before Coo can write to it
    build: (loaded, worlds) => {
      const cfg = loaded.config;
      const persona = new base.Persona({
        memoryDir: loaded.memoryDir,
        context: () => cfg.context,
        rounds: { ...cfg.rounds },
        worlds,
        orientationOverrideFile: join(loaded.rootDir, 'prompts', 'ORIENTATION.md'),
        firstTurnDir: join(loaded.rootDir, 'prompts'),
        tickDelayMs: () => (cfg.tick.intervalMinutes === null ? null : cfg.tick.intervalMinutes * 60_000),
      });
      persona.snapshot(APP_VERSION);
      persona.registerHook({
        id: 'tts-speech',
        priority: 10,
        crossLanguageSpeech: () => (!core || core.isWorldVisible(TTS_WORLD_ID) ? ttsEngine.getCrossLanguageSpeech() : null),
        onDelivery: (events) => {
          const interacted = events.some((ev) =>
            ev.type === 'desktop-pet.touch'
            || ev.type === 'desktop-pet.message'
            || ev.type === 'desktop-pet.speech'
            || (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed !== true),
          );
          if (interacted) {
            for (const slot of activeSaySlots) slot.cue = null;
            orphanSayCues.length = 0;
            ttsEngine.interrupt();
          }
        },
        onBeforeSpeak: (ctx) => {
          if (ctx.tool !== 'pet_say') return undefined;
          const slot: SaySlot = { cue: null };
          if (activeSaySlots.length >= 16) activeSaySlots.shift();
          activeSaySlots.push(slot);
          return slot;
        },
        onAfterSpeak: (ctx) => {
          if (!ctx.hasDisplayText || !ctx.speechText.trim()) return;
          const slot = ctx.tool === 'pet_say' ? takeSaySlot(ctx.tokens.get('tts-speech')) : null;
          const cue = slot?.cue ?? (ctx.tool === 'pet_say' ? orphanSayCues.shift() : undefined);
          ttsEngine.speak(ctx.speechText, { append: true, ...(cue ? { cue } : {}) });
        },
        onSpeakFinally: (ctx, dispatchedSpoken) => {
          if (ctx.tool !== 'pet_say' || dispatchedSpoken) return;
          const slot = takeSaySlot(ctx.tokens.get('tts-speech'));
          if (slot?.cue) {
            (pet as DesktopPetWorld | null)?.sendExternalTtsCue({ sayId: slot.cue.sayId, beatIndex: 0, phase: 'fallback' });
          }
        },
      });
      persona.registerHook({
        id: 'dialogue-tracker',
        priority: 15,
        onDelivery: (events) => {
          for (const ev of events) {
            if (ev.type === 'desktop-pet.message' || ev.type === 'desktop-pet.speech' || (ev.type === 'desktop-pet.answer' && ev.meta?.dismissed !== true)) {
              if (typeof ev.text === 'string') pushDialogueLine('user', ev.text);
            }
          }
        },
        onAfterSpeak: (ctx) => {
          if (ctx.displayText.trim()) pushDialogueLine('assistant', ctx.displayText);
        },
      });
      persona.registerHook({
        id: SCREEN_VISION_WORLD_ID,
        priority: 18,
        isActive: () => Boolean(screenVisionWorld?.isRunning && (!core || core.isWorldVisible(SCREEN_VISION_WORLD_ID))),
        onDelivery: (events) => { screenVisionWorld?.handleDelivery(events); },
      });
      persona.registerHook({
        id: CONTEXT_ATTACH_WORLD_ID,
        priority: 20,
        isActive: () => Boolean(contextAttachWorld?.isRunning && (!core || core.isWorldVisible(CONTEXT_ATTACH_WORLD_ID))),
        onDelivery: (events, inject) => contextAttachWorld?.handleDelivery(events, inject),
      });
      persona.registerHook({
        id: DESKTOP_CONTEXT_WORLD_ID,
        priority: 22,
        isActive: () => Boolean(desktopContextWorld?.isRunning && (!core || core.isWorldVisible(DESKTOP_CONTEXT_WORLD_ID))),
        onDelivery: (events, inject) => desktopContextWorld?.handleDelivery(events, inject),
      });
      persona.registerHook({
        id: PROACTIVE_WORLD_ID,
        priority: 30,
        isActive: () => Boolean(proactiveWorld?.isRunning && (!core || core.isWorldVisible(PROACTIVE_WORLD_ID))),
        onDelivery: (events, inject) => proactiveWorld?.handleDelivery(events, inject),
        validateSpeech: (text) => proactiveWorld?.validateProactiveSpeech(text) ?? null,
        onAfterSpeak: (ctx) => {
          if (ctx.displayText.trim()) proactiveWorld?.onAssistantSpeechDelivered(ctx.displayText);
        },
        onBatchOrTurnEnd: () => proactiveWorld?.onBatchOrTurnEnded(),
      });
      persona.registerHook({
        id: EXPRESSION_WORLD_ID,
        priority: 40,
        isActive: () => Boolean(expressionWorld?.isRunning && (!core || core.isWorldVisible(EXPRESSION_WORLD_ID))),
        onDelivery: (events) => expressionWorld?.handleDelivery(events),
        validateSpeech: (text, ctx) => expressionWorld?.validateSpeech(text, ctx) ?? null,
        onAfterSpeak: (ctx) => {
          if (ctx.displayText.trim()) expressionWorld?.onAssistantSpeechDelivered(ctx.displayText);
        },
      });
      coo = persona;
      const primaryLlm: ResponseClient = {
        bind: () => core!.providers.bind(core!.activeProviderEntry().name),
        respond: (request, options) => core!.providers.bind(core!.activeProviderEntry().name).respond(request, options),
      };
      return {
        persona,
        llm: wrapResponseClientForSlop(
          primaryLlm,
          () => expressionWorld,
          () => (core ? core.isWorldVisible(EXPRESSION_WORLD_ID) : true),
        ),
        onStart: () => persona.startRhythm(),
        onStop: () => persona.stopRhythm(),
        webUi: {
          configGroups: (language) => [base.contextGroup(language), settingsGroup],
          status: () => ({ context: { maxTokens: cfg.context.maxTokens, softRatio: cfg.context.softRatio } }),
          configOptions: (kind) => (kind === LANGUAGE_OPTIONS ? LANGUAGES.map((value) => ({ value, label: LANGUAGE_NAMES[value] })) : []),
        },
      };
    },
  };
  const WEB_SEARCH = webSearchWorldDefinition({
    deployDir,
    envStore,
    readGeminiEndpoint: () => readSearchProviderCreds(config, 'gemini'),
    readDeepSeekEndpoint: () => readSearchProviderCreds(config, 'deepseek'),
    lookupProxy: lookupSystemProxy,
    language,
    reloadPrefix: async () => { await core?.loop.reloadSystemPrefix(); },
  });
  const POMODORO = pomodoroWorldDefinition({
    deployDir,
    focusBus,
    language,
    reloadPrefix: async () => { await core?.loop.reloadSystemPrefix(); },
  });
  const bundled = [CONSOLE, DESKTOP_PET, NOTICE, AUX_MODELS, DESKTOP_CONTEXT, SCREEN_VISION, CONTEXT_ATTACH, OS_SENSORS, EXPRESSION, PROACTIVE, TTS, WEB_SEARCH, POMODORO, WEBDAV_SYNC] as WorldDefinition<WorldSection>[];

  // extension providers must be registered before endpoints are resolved
  const extensions = await loadExtensions(repoRoot(), {
    reserved: bundled.map((w) => w.id),
    reservedProviders: [...providerModules.map((m) => m.id), COO.id, CHATGPT_PROVIDER.id],
  });
  registerProviderModules([COO, CHATGPT_PROVIDER, ...extensions.providers]);
  extensions.webUiAssets.push(...bundledWebUiAssets([
    { id: DESKTOP_PET.id, packageName: 'cortico-world-desktop-pet' },
    { id: DESKTOP_CONTEXT_WORLD_ID, packageName: 'cortico-world-desktop-context' },
    { id: SCREEN_VISION_WORLD_ID, packageName: 'cortico-world-screen-vision' },
    { id: CONTEXT_ATTACH_WORLD_ID, packageName: 'cortico-world-context-attach' },
    { id: OS_SENSORS_WORLD_ID, packageName: 'cortico-world-os-sensors' },
    { id: WEB_SEARCH_WORLD_ID, packageName: 'cortico-world-web-search' },
    { id: POMODORO_WORLD_ID, packageName: 'cortico-world-pomodoro' },
  ]), ...appWebUiAsset(NOTICE_ID, join(APP_ROOT, 'build', 'panels', 'coopanion'), APP_VERSION),
  ...appWebUiAsset(AUX_MODELS_WORLD_ID, join(APP_ROOT, 'build', 'panels', 'aux-models'), APP_VERSION),
  ...appWebUiAsset(EXPRESSION_WORLD_ID, join(APP_ROOT, 'build', 'panels', 'expression'), APP_VERSION),
  ...appWebUiAsset(PROACTIVE_WORLD_ID, join(APP_ROOT, 'build', 'panels', 'proactive'), APP_VERSION),
  ...appWebUiAsset(TTS_WORLD_ID, join(APP_ROOT, 'build', 'panels', 'tts'), APP_VERSION),
  ...appWebUiAsset(WEBDAV_SYNC_WORLD_ID, join(APP_ROOT, 'build', 'panels', 'webdav-sync'), APP_VERSION));
  const definition = withWorlds(definitionBase, [...bundled, ...extensions.worlds]);

  const loaded = loadDeployment(definition, deployDir, repoRoot(), join(repoRoot(), 'bots', 'cormini'), providersRoot());
  resolvedMemoryDir = loaded.memoryDir;
  config = loaded.config;
  watchManualProxy(loaded.config);
  guardrails.attachConfig(loaded.config.companion);
  Object.assign(settingsGroup, companionGroup(language()));
  watchLanguage(loaded.config, (next) => {
    Object.assign(settingsGroup, companionGroup(next));
    followPersonaLanguage(loaded.memoryDir, next);
    process.send?.({ type: 'companion:language', language: next });
    (pet as DesktopPetWorld | null)?.refresh();
    refreshFigureSchemes(deployDir, getByPath(loaded.config as unknown as Record<string, unknown>, 'worlds.desktop-pet.skin') as { figure?: string; scheme?: string } | undefined,
      (pet as DesktopPetWorld | null)?.packs() ?? [], next);
  });
  announceDataDir(loaded.dataDir);
  refreshFigureSchemes(deployDir, getByPath(loaded.config as unknown as Record<string, unknown>, 'worlds.desktop-pet.skin') as { figure?: string; scheme?: string } | undefined,
    figurePacks([join(loaded.dataDir, 'figures'), ...packRoots]).packs, language());
  consumeBootFlags(loaded.dataDir);

  const bot = createBot(loaded, definition, { extensions });
  bus = bot.core.bus;
  core = bot.core;
  const syncLivePrefix = () => {};
  bot.core.session.onAppend((rec) => {
    if (rec.item.type === 'message' && rec.item.role === 'system') syncLivePrefix();
    const hasExternalEvent = Boolean(rec.context.frame?.events?.length);
    const isAssistantTurnActivity = (rec.item.type === 'message' && rec.item.role === 'assistant')
      || (rec.item.type === 'function_call' && rec.item.name !== 'external_event_frame' && rec.item.name !== 'end_turn');
    if (hasExternalEvent || isAssistantTurnActivity) {
      webdavWorld?.notifySessionMessage();
    }
  });
  bot.core.session.onReset((records) => {
    if (records.some((r) => r.item.type === 'message' && r.item.role === 'system')) syncLivePrefix();
  });
  hintFailures(bot.core, loaded.config, () => pet);
  // without a key every model call fails: hold events until the home page saves one and resumes
  const keyMissing = !hasKey(loaded.config);
  if (keyMissing) bot.core.bus.setPaused(true);
  const { port } = await bot.start().catch(async (err: unknown) => {
    const tell = (msg: object) => new Promise<void>((done) => { if (!process.send?.(msg, () => done())) done(); });
    // the app says why, rather than restarting this Core into the same wall: another process holds the data
    // directory, or the console found no port to listen on (Cortico throws the last candidate's listen error)
    if (err instanceof InstanceLockedError) await tell({ type: 'companion:locked', pid: err.pid, file: err.file });
    const { code, port: last } = (err ?? {}) as { code?: string; port?: number };
    const from = loaded.config.web.port;
    if ((code === 'EADDRINUSE' || code === 'EACCES') && typeof last === 'number' && last >= from) await tell({ type: 'companion:ports-busy', from, to: last });
    throw err;
  });
  // Hydrate `lastRenderedIds` immediately on normal restarts (existing session.load does not fire onAppend/onReset)
  syncLivePrefix();
  desktopSensors.start();
  process.send?.({ type: 'companion:ready', port, dataDir: loaded.dataDir, keyMissing, language: language() });
  const guideDeps: GuideDeps = {
    pet: () => pet,
    console: `http://127.0.0.1:${port}`,
    doneFile: join(deployDir, GUIDE_FILE),
    workspace: loaded.memoryDir,
    whale: process.env.COOPANION_CHANNEL !== 'steam',
    openDress: () => process.send?.({ type: 'companion:open', path: '#/dress' }),
    onEnd: (end) => (notice as NoticeWorld | null)?.guideEnded(end),
    language,
    modelLanguage: () => modelLanguage(loaded.config.language),
  };
  guide = guideDeps;
  void introduce(guideDeps, guideRun, () => hasKey(loaded.config), keyMissing ? watchTalk(bot.core.bus) : null).catch((err) => {
    bot.core.runlog.logger('process').emit('error', '引导出错', { event: 'guide-error', err });
  });

  let stopping = false;
  const shutdown = async (reason: string) => {
    if (stopping) return;
    stopping = true;
    try {
      if (reason === '应用退出') {
        await flushRegistry.flushAll(5_000);
        await webdavWorld?.backupIfAutoOnShutdown(12_000);
      }
      // Stop all Worlds & their timers FIRST so 1 Hz vision sync can never respawn the hidden recorder mid-shutdown
      const report = await bot.shutdown(reason);
      desktopContextEngine.stop();
      desktopSensors.stop();
      screenVision.stop();
      await ttsEngine.stop();
      await flushRegistry.flushAll(5_000);
      await webdavEngine.flush();
      process.exit(report.complete ? 0 : 1);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  };
  requestRestartFn = () => {
    if (!process.send || !process.connected) return false;
    try {
      process.send({ type: 'cortico:restart' });
    } catch {
      return false;
    }
    setTimeout(() => { void shutdown('WebDAV 云端恢复'); }, 150);
    return true;
  };
  process.on('message', (msg: { type?: string }) => {
    if (msg?.type === 'companion:shutdown') void shutdown('应用退出');
  });
  process.on('disconnect', () => void shutdown('应用进程已退出'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  const log = bot.core.runlog.logger('process');
  process.on('uncaughtException', (err) => {
    log.emit('error', '未捕获异常,正在关机', { event: 'uncaught-exception', err });
    void shutdown('uncaughtException');
  });
  process.on('unhandledRejection', (reason) => {
    log.emit('error', '未处理的 promise 拒绝', { event: 'unhandled-rejection', err: reason });
  });
  // an exited main loop delivers nothing more; the app restarts a Core process that exits on its own
  bot.core.runlog.onWrite((entry) => {
    if (entry.event !== 'loop-exit') return;
    void shutdown('主循环异常退出');
  });
}
