/**
 * Helpers for deployment-overridable non-`envPrompt` prompt markdown files.
 * Matches Cortico's `PromptDocDecl.deploymentPath` contract (`vendor/cortico/src/bot.ts`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ResolvedPromptFile {
  path: string;
  deploymentPath?: string;
}

export function resolvePromptFile(
  deployDir: string | undefined,
  worldId: string,
  filename: string,
  defaultPath: string,
): ResolvedPromptFile {
  if (!deployDir) {
    return { path: defaultPath };
  }
  const deploymentPath = join(deployDir, 'worlds', worldId, filename);
  return {
    path: existsSync(deploymentPath) ? deploymentPath : defaultPath,
    deploymentPath,
  };
}

export function readPromptFile(
  deployDir: string | undefined,
  worldId: string,
  filename: string,
  defaultPath: string,
): string {
  const { path } = resolvePromptFile(deployDir, worldId, filename, defaultPath);
  if (!existsSync(path)) return '';
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}
