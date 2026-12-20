/** First-run files of the app's deployment. */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultRegion, endpointName, firstVendor, vendorEntry } from 'cortico-provider-coo/src/vendors.ts';
import { LANGUAGES, type Language } from 'cortico/core/language.ts';
import { readTextFile } from 'cortico/core/util.ts';
import { appLanguage } from './language.ts';
import { DEFAULT_QUIET_END_HOUR, DEFAULT_QUIET_START_HOUR } from './guardrails.ts';
import { EARLIER_PERSONAS } from './seed-history.ts';

export const DEPLOYMENT = 'companion';
export const CONSOLE_PORT = 17788;
export const DISPLAY_NAME = 'Coo';
/** When computer use asks first (`worlds.desktop-pet.cua.permission`): new installs get it written out, so a config without it is from before and keeps the default it had. */
const CUA_ASK = 'ask-once';
const OLD_CUA_ASK = 'ask-each-turn';
const SEED_DIR = fileURLToPath(new URL('./seed/', import.meta.url));
/**
 * The self-descriptions Coo can start from, in the order the introduction offers them: Coo as it ships, four
 * after principles of Cultist Simulator, and the whale's (the GitHub build only). Each is in SEED_DIR/persona/
 * as `<id>.<language>.md`, one per app language.
 */
export const PERSONAS = ['coo', 'grail', 'forge', 'heart', 'winter', 'whale'] as const;
export type PersonaId = typeof PERSONAS[number];
/** The workspace file that holds Coo's self-description (Cormini's). */
const CONSTITUTION = 'CONSTITUTION.md';
export const personaFile = (id: PersonaId, language: Language) => join(SEED_DIR, 'persona', `${id}.${language}.md`);

/**
 * Writes the first-run files that are missing. A new deployment config gets `language` and an
 * endpoint without a key: the first model service listed for that language, on its platform for that
 * language (vendors.ts). Existing files are left as the operator made them, except a self-description
 * still exactly as a version seeded it, which becomes the same persona in the config's `language`
 * (`followLanguage`), a config of computer use as its own World (`worlds.cua`), whose section, whether
 * it was on included, moves to `worlds.desktop-pet.cua`, a config without a computer-use `permission`, which
 * keeps the `ask-each-turn` it had before new installs got `ask-once`, the keys Cortico 0.2.0 renamed
 * (`moveTerminalToConsole`), and the cat girl's pack id from 0.2.26 and 0.2.27 (`renameKitten`).
 */
export function seed(home: string, language: Language): void {
  const deploy = join(home, DEPLOYMENT);
  const workspace = join(deploy, 'workspace');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(home, 'providers'), { recursive: true });
  const write = (file: string, value: unknown) => { if (!existsSync(file)) writeFileSync(file, JSON.stringify(value, null, 2) + '\n'); };
  write(join(deploy, 'deployment.json'), { bot: 'cormini' });
  const config = join(deploy, 'config.json');
  const upgrading = existsSync(config);
  if (!upgrading) {
    const vendor = firstVendor(language), region = defaultRegion(language), endpoint = join(home, 'providers', endpointName(vendor, region));
    mkdirSync(endpoint, { recursive: true });
    write(join(endpoint, 'config.json'), vendorEntry(vendor, vendor.model, region));
    write(config, {
      displayName: DISPLAY_NAME,
      language,
      activeProvider: endpointName(vendor, region),
      providerSchemaVersion: 3,
      web: { port: CONSOLE_PORT },
      worlds: { 'desktop-pet': { cua: { permission: CUA_ASK } } },
    });
  }
  const configured = appLanguage((JSON.parse(readTextFile(config)) as { language?: unknown }).language);
  if (!existsSync(join(workspace, CONSTITUTION))) copyFileSync(personaFile('coo', configured), join(workspace, CONSTITUTION));
  // the console shows it as the bot's avatar
  if (!existsSync(join(deploy, 'avatar.png'))) copyFileSync(join(SEED_DIR, 'avatar.png'), join(deploy, 'avatar.png'));
  followLanguage(workspace, configured);
  if (upgrading) {
    moveCuaIntoPet(config);
    keepCuaAsking(config);
    moveTerminalToConsole(deploy, config);
    renameKitten(config);
    migrateAtomicWorldsAndGuardrails(deploy, config);
  }
}

type Section = Record<string, unknown>;
type WorldSections = { worlds?: Record<string, Section | undefined> };

/**
 * Cortico 0.2.0 renamed the `terminal` World to `console` and `logging.console` to `logging.stdout`:
 * `worlds.terminal`, `logging.console` and the deployment's `worlds/terminal/` prompt override move to
 * the new names. A key or folder already at the new name stays as it is.
 */
function moveTerminalToConsole(deploy: string, file: string): void {
  const config = JSON.parse(readTextFile(file)) as WorldSections & { logging?: Section };
  let changed = false;
  const old = config.worlds?.terminal;
  if (config.worlds && old) {
    config.worlds.console = { ...old, ...config.worlds.console };
    delete config.worlds.terminal;
    changed = true;
  }
  const logging = config.logging;
  if (logging && 'console' in logging) {
    logging.stdout ??= logging.console;
    delete logging.console;
    changed = true;
  }
  if (changed) writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  const prompts = join(deploy, 'worlds', 'terminal');
  if (existsSync(prompts) && !existsSync(join(deploy, 'worlds', 'console'))) renameSync(prompts, join(deploy, 'worlds', 'console'));
}

/** The cat girl's pack, `little-gemini` in 0.2.26 and 0.2.27, is `kitten`: skin, saved looks and figureScales follow. */
function renameKitten(file: string): void {
  const config = JSON.parse(readTextFile(file)) as WorldSections;
  const pet = config.worlds?.['desktop-pet'];
  if (!pet) return;
  const skins = [pet.skin, ...(Array.isArray(pet.looks) ? pet.looks.map((l) => (l as { skin?: unknown } | null)?.skin) : [])];
  let changed = false;
  for (const s of skins) if ((s as Section | undefined)?.figure === 'little-gemini') { (s as Section).figure = 'kitten'; changed = true; }
  const scales = pet.figureScales as Section | undefined;
  if (scales && typeof scales === 'object' && 'little-gemini' in scales) { scales.kitten ??= scales['little-gemini']; delete scales['little-gemini']; changed = true; }
  if (changed) writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
}

function readOptionalJsonObject(file: string): Section | null {
  if (!existsSync(file)) return null;
  try {
    const parsed: unknown = JSON.parse(readTextFile(file));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Section) : null;
  } catch {
    return null;
  }
}

function isValidHour(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 23;
}

/**
 * One-time migration from legacy bundled World IDs (`environment`, `companion-brain`, `memory`)
 * to the standalone plugin topology (`desktop-context`, `screen-vision`, `context-attach`, `expression`)
 * and promotes global privacy / quiet-hours guardrails into `config.json`'s `companion` section.
 */
function migrateAtomicWorldsAndGuardrails(deploy: string, file: string): void {
  const config = JSON.parse(readTextFile(file)) as WorldSections & { companion?: Section };
  let changed = false;

  if (config.worlds && typeof config.worlds === 'object') {
    const oldEnv = config.worlds.environment;
    if (oldEnv !== undefined) {
      const enabled = oldEnv && typeof oldEnv === 'object' && typeof oldEnv.enabled === 'boolean'
        ? oldEnv.enabled
        : undefined;
      if (enabled !== undefined) {
        if (config.worlds['desktop-context'] === undefined) {
          config.worlds['desktop-context'] = { enabled };
        }
        if (config.worlds['screen-vision'] === undefined) {
          config.worlds['screen-vision'] = { enabled };
        }
      }
      delete config.worlds.environment;
      changed = true;
    }

    if (config.worlds.memory !== undefined) {
      delete config.worlds.memory;
      changed = true;
    }

    const oldBrain = config.worlds['companion-brain'];
    if (oldBrain !== undefined) {
      const enabled = oldBrain && typeof oldBrain === 'object' && typeof oldBrain.enabled === 'boolean'
        ? oldBrain.enabled
        : undefined;
      if (config.worlds.expression === undefined && enabled !== undefined) {
        config.worlds.expression = { enabled };
      }
      delete config.worlds['companion-brain'];
      changed = true;
    }

    const oldCompanionIds = ['aux-models', 'desktop-context', 'screen-vision', 'context-attach', 'os-sensors', 'proactive'] as const;
    const foundOldCompanion = oldCompanionIds.filter((id) => config.worlds![id] !== undefined);
    if (foundOldCompanion.length > 0) {
      if (config.worlds.companion === undefined) {
        const allDisabled = foundOldCompanion.every((id) => {
          const entry = config.worlds![id];
          return entry && typeof entry === 'object' && entry.enabled === false;
        });
        if (allDisabled) config.worlds.companion = { enabled: false };
      }
      for (const id of foundOldCompanion) {
        delete config.worlds[id];
      }
      changed = true;
    }
  }

  const oldProPrompts = join(deploy, 'worlds', 'proactive');
  const newCompPrompts = join(deploy, 'worlds', 'companion');
  if (existsSync(oldProPrompts)) {
    if (existsSync(newCompPrompts)) {
      console.warn('[seed] both worlds/proactive and worlds/companion exist; keeping worlds/companion and leaving worlds/proactive untouched');
    } else {
      try {
        renameSync(oldProPrompts, newCompPrompts);
      } catch (err) {
        console.warn('[seed] failed to migrate worlds/proactive to worlds/companion:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  const ctxFile = readOptionalJsonObject(join(deploy, 'context', 'context_config.json'));
  const proFile = readOptionalJsonObject(join(deploy, 'proactive', 'proactive_config.json'));
  const existingComp = config.companion && typeof config.companion === 'object' ? { ...config.companion } : {};
  let compChanged = false;

  if ('foregroundContext' in existingComp) {
    delete existingComp.foregroundContext;
    compChanged = true;
  }
  if ('touchAttachVisual' in existingComp) {
    delete existingComp.touchAttachVisual;
    compChanged = true;
  }

  if (typeof existingComp.privacyMode !== 'boolean') {
    const hasCtx = typeof ctxFile?.privacyMode === 'boolean';
    const hasPro = typeof proFile?.privacyMode === 'boolean';
    // Safe OR: if either legacy store enabled privacyMode, keep it enabled after migration.
    const migratedPrivacy = ctxFile?.privacyMode === true || proFile?.privacyMode === true
      ? true
      : (hasCtx || hasPro ? false : undefined);
    if (migratedPrivacy !== undefined) {
      existingComp.privacyMode = migratedPrivacy;
      compChanged = true;
    }
  }
  if (!isValidHour(existingComp.quietStartHour) && isValidHour(proFile?.quietStartHour)) {
    existingComp.quietStartHour = proFile.quietStartHour;
    compChanged = true;
  }
  if (!isValidHour(existingComp.quietEndHour) && isValidHour(proFile?.quietEndHour)) {
    existingComp.quietEndHour = proFile.quietEndHour;
    compChanged = true;
  }
  // Preserve legacy equal-hour quiet-hours-off state before Cortico deepMerge applies default `true`.
  if (
    typeof existingComp.quietHoursEnabled !== 'boolean'
    && (isValidHour(existingComp.quietStartHour) || isValidHour(existingComp.quietEndHour))
  ) {
    const effStart = isValidHour(existingComp.quietStartHour) ? existingComp.quietStartHour : DEFAULT_QUIET_START_HOUR;
    const effEnd = isValidHour(existingComp.quietEndHour) ? existingComp.quietEndHour : DEFAULT_QUIET_END_HOUR;
    if (effStart === effEnd) {
      existingComp.quietHoursEnabled = false;
      compChanged = true;
    }
  }

  if (compChanged) {
    config.companion = existingComp;
    changed = true;
  }

  if (changed) writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
}

/** `worlds.cua` becomes `worlds.desktop-pet.cua`; a key already there stays as it is. */
function moveCuaIntoPet(file: string): void {
  const config = JSON.parse(readTextFile(file)) as WorldSections;
  const old = config.worlds?.cua;
  if (!config.worlds || !old) return;
  const pet = config.worlds['desktop-pet'] ?? {};
  config.worlds['desktop-pet'] = { ...pet, cua: { ...old, ...pet.cua as Section | undefined } };
  delete config.worlds.cua;
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
}

function keepCuaAsking(file: string): void {
  const config = JSON.parse(readTextFile(file)) as WorldSections;
  const pet = config.worlds?.['desktop-pet'];
  const cua = pet?.cua as Section | undefined;
  if (cua?.permission !== undefined) return;
  config.worlds = { ...config.worlds, 'desktop-pet': { ...pet, cua: { ...cua, permission: OLD_CUA_ASK } } };
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
}

/** SHA-256 of a file's text with line endings as LF; null when it is missing. */
const hashOf = (file: string) => (existsSync(file) ? createHash('sha256').update(readTextFile(file).replaceAll('\r\n', '\n')).digest('hex') : null);

/** Each shipped self-description by the SHA-256 of its text; computed on first use. */
let shipped: Map<string, PersonaId> | null = null;

/**
 * The persona whose shipped self-description the workspace's is, in any language, exactly; null for one
 * the person or Coo changed. Self-descriptions earlier versions shipped (seed-history.ts) count as theirs.
 */
export function personaOf(workspace: string): PersonaId | null {
  const hash = hashOf(join(workspace, CONSTITUTION));
  shipped ??= new Map(PERSONAS.flatMap((id) => LANGUAGES.map((l) => [hashOf(personaFile(id, l))!, id] as const)));
  return hash === null ? null : shipped.get(hash) ?? EARLIER_PERSONAS[hash] ?? null;
}

/** Puts persona `id` in `language` in place of the workspace's self-description; the bot reads it from its next prefix on. */
export function applyPersona(workspace: string, id: PersonaId, language: Language): void {
  copyFileSync(personaFile(id, language), join(workspace, CONSTITUTION));
}

/**
 * Puts the same persona in `language` in place of a self-description still exactly as a version shipped it;
 * one the person or Coo changed stays. The bot reads the new one from its next session on.
 */
export function followLanguage(workspace: string, language: Language): void {
  const id = personaOf(workspace);
  if (id && hashOf(join(workspace, CONSTITUTION)) !== hashOf(personaFile(id, language))) applyPersona(workspace, id, language);
}
