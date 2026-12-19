/**
 * AST-based release pack manifest guardrail:
 * 1. Every `workspace:` package referenced by the root app or any bundled workspace package MUST be listed in
 *    `scripts/pack.ts`'s `WORKSPACE` array so release packages never crash with `ERR_MODULE_NOT_FOUND`.
 * 2. `scripts/pack.ts` MUST NOT bundle removed upstream `electron-updater` in `DEPS`.
 * 3. `scripts/stage.ts` `WORLD_PACKAGES` and `PANEL_BUNDLES` MUST include every bundled World package
 *    and app-side World panel (`coopanion`, `environment`, `expression`, `memory`, `proactive`, `tts`, `webdav-sync`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function collectWorkspaceDeps(pkgFile: string, out: Set<string>): void {
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  for (const [dep, ver] of Object.entries(pkg.dependencies ?? {})) {
    if (typeof ver === 'string' && ver.startsWith('workspace:')) {
      if (!out.has(dep)) {
        out.add(dep);
        const nested = join(ROOT, 'packages', dep, 'package.json');
        if (existsSync(nested)) collectWorkspaceDeps(nested, out);
      }
    }
  }
}

function parseTsFile(relPath: string): ts.SourceFile {
  const full = join(ROOT, relPath);
  return ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true);
}

function findConstInitializer(sf: ts.SourceFile, name: string): ts.Expression | null {
  let found: ts.Expression | null = null;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      found = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function extractStringArray(expr: ts.Expression | null): string[] {
  if (!expr || !ts.isArrayLiteralExpression(expr)) return [];
  const out: string[] = [];
  for (const el of expr.elements) {
    if (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el)) out.push(el.text);
  }
  return out;
}

function extractObjectKeys(expr: ts.Expression | null): string[] {
  if (!expr || !ts.isObjectLiteralExpression(expr)) return [];
  const out: string[] = [];
  for (const prop of expr.properties) {
    if (ts.isPropertyAssignment(prop)) {
      if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) out.push(prop.name.text);
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      out.push(prop.name.text);
    }
  }
  return out;
}

function collectAllStringLiterals(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      out.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

describe('Release pack & stage manifest AST guardrails', () => {
  it('bundles every workspace dependency in scripts/pack.ts WORKSPACE and omits electron-updater', () => {
    const required = new Set<string>();
    collectWorkspaceDeps(join(ROOT, 'package.json'), required);
    expect(required.size).toBeGreaterThanOrEqual(8);

    const sf = parseTsFile('scripts/pack.ts');
    const listed = new Set(extractStringArray(findConstInitializer(sf, 'WORKSPACE')));

    for (const dep of required) {
      expect(listed.has(dep), `scripts/pack.ts WORKSPACE is missing "${dep}"`).toBe(true);
      expect(existsSync(join(ROOT, 'packages', dep, 'package.json'))).toBe(true);
    }

    const literals = collectAllStringLiterals(sf);
    expect(literals).not.toContain('electron-updater');
  });

  it('accounts for every non-workspace root runtime dependency in scripts/pack.ts DEPS', () => {
    const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const rootRuntimeDeps = Object.entries(rootPkg.dependencies ?? {})
      .filter(([, ver]) => typeof ver === 'string' && !ver.startsWith('workspace:'))
      .map(([name]) => name);
    expect(rootRuntimeDeps).toContain('koffi');

    const sf = parseTsFile('scripts/pack.ts');
    const packedDeps = new Set(extractObjectKeys(findConstInitializer(sf, 'DEPS')));
    for (const dep of rootRuntimeDeps) {
      expect(packedDeps.has(dep), `scripts/pack.ts DEPS is missing root runtime dependency "${dep}"`).toBe(true);
    }
  });

  it('registers all bundled World packages and app panels in scripts/stage.ts', () => {
    const sf = parseTsFile('scripts/stage.ts');
    const worldPackages = new Set(extractStringArray(findConstInitializer(sf, 'WORLD_PACKAGES')));
    for (const expectedPkg of ['cortico-world-desktop-pet', 'cortico-world-web-search', 'cortico-world-pomodoro']) {
      expect(worldPackages.has(expectedPkg), `scripts/stage.ts WORLD_PACKAGES is missing "${expectedPkg}"`).toBe(true);
    }

    const init = findConstInitializer(sf, 'PANEL_BUNDLES');
    expect(init && ts.isArrayLiteralExpression(init)).toBe(true);
    const ids = new Set<string>();
    if (init && ts.isArrayLiteralExpression(init)) {
      for (const el of init.elements) {
        if (!ts.isObjectLiteralExpression(el)) continue;
        for (const prop of el.properties) {
          if (
            ts.isPropertyAssignment(prop)
            && ts.isIdentifier(prop.name)
            && prop.name.text === 'outDir'
            && ts.isCallExpression(prop.initializer)
          ) {
            const lastArg = prop.initializer.arguments.at(-1);
            if (lastArg && ts.isStringLiteral(lastArg)) ids.add(lastArg.text);
          }
        }
      }
    }
    for (const expected of ['aux-models', 'coopanion', 'environment', 'expression', 'memory', 'proactive', 'tts', 'webdav-sync']) {
      expect(ids.has(expected), `scripts/stage.ts PANEL_BUNDLES is missing "${expected}"`).toBe(true);
    }
  });
});
