/**
 * AST-based clean-host guardrails:
 * Verifies that removed upstream telemetry, acquisition survey, seasonal holiday overlays,
 * and automatic GitHub self-updater cannot creep back into runtime code.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');

function walkFiles(dir: string, extRe: RegExp): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full, extRe));
    else if (extRe.test(name)) out.push(full);
  }
  return out;
}

function collectAstTokens(file: string): { identifiers: Set<string>; strings: string[] } {
  const src = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, false);
  const identifiers = new Set<string>();
  const strings: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node)) identifiers.add(node.text);
    else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) strings.push(node.text);
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) strings.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { identifiers, strings };
}

describe('clean host AST guardrails', () => {
  it('deletes telemetry, upstream updater, and survey documentation/server artifacts', () => {
    expect(existsSync(join(ROOT, 'core', 'telemetry.ts'))).toBe(false);
    expect(existsSync(join(ROOT, 'telemetry-server'))).toBe(false);
    expect(existsSync(join(ROOT, 'docs', 'TELEMETRY.md'))).toBe(false);
    expect(existsSync(join(ROOT, 'app', 'updater.cjs'))).toBe(false);
    expect(existsSync(join(ROOT, 'core', 'update-settings.ts'))).toBe(false);
    const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    expect(rootPkg.dependencies?.['electron-updater']).toBeUndefined();
  });

  it('contains zero AST references to telemetry, reportUninstall, electron-updater, or christmasHat across codebases', () => {
    const codeFiles = [
      ...walkFiles(join(ROOT, 'core'), /\.(ts|tsx|js|cjs)$/),
      ...walkFiles(join(ROOT, 'console'), /\.(ts|tsx|js|cjs)$/),
      ...walkFiles(join(ROOT, 'app'), /\.(ts|tsx|js|cjs)$/),
      ...walkFiles(join(ROOT, 'scripts'), /\.(ts|tsx|js|cjs)$/),
    ];
    for (const file of codeFiles) {
      const { identifiers, strings } = collectAstTokens(file);
      expect(identifiers.has('christmasHat'), `${file} must not reference christmasHat`).toBe(false);
      expect(identifiers.has('reportUninstall'), `${file} must not reference reportUninstall`).toBe(false);
      for (const s of strings) {
        expect(s, `${file} must not contain survey.palailab.org`).not.toContain('survey.palailab.org');
        expect(s, `${file} must not import electron-updater`).not.toBe('electron-updater');
        expect(s, `${file} must not reference ./updater.cjs`).not.toBe('./updater.cjs');
        expect(s, `${file} must not reference christmasHat`).not.toContain('christmasHat');
      }
    }

    const installerFiles = walkFiles(join(ROOT, 'installer'), /\.(nsi|nsh|ps1|sh)$/);
    for (const file of installerFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text, `${file} must not reference survey.palailab.org`).not.toContain('survey.palailab.org');
      expect(text, `${file} must not invoke reportUninstall`).not.toContain('reportUninstall');
    }
  });
});
