/**
 * AST-based plugin isolation and internal layering guardrails:
 * 1. Zero inter-world dependencies in `package.json` and zero cross-world imports in `src/`.
 * 2. Zero upward host imports (`core` or `app`) from any `packages/cortico-world-*` source tree.
 * 3. Host purity: extracted plugin engines and `core/plugins` must not remain in `core`.
 * 4. Strict unidirectional internal layers inside `packages/cortico-world-companion`.
 * 5. No global cross-plugin service bus singleton exported by `companion-runtime`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function listWorldPackages(): string[] {
  const pkgRoot = join(ROOT, 'packages');
  return readdirSync(pkgRoot)
    .filter((name) => name.startsWith('cortico-world-') && statSync(join(pkgRoot, name)).isDirectory())
    .sort();
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      collectSourceFiles(full, out);
    } else if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function extractModuleSpecifiers(filePath: string): string[] {
  const content = readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      out.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      out.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      && node.arguments.length >= 1
      && ts.isStringLiteral(node.arguments[0]!)
    ) {
      out.push(node.arguments[0]!.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function toPosixRel(from: string, to: string): string {
  return relative(from, to).split(sep).join('/');
}

describe('Plugin isolation and layering AST guardrails', () => {
  const worlds = listWorldPackages();

  it('has zero inter-world package dependencies and zero cross-world imports', () => {
    expect(worlds.length).toBeGreaterThanOrEqual(7);
    const violations: string[] = [];
    for (const pkg of worlds) {
      const pkgDir = join(ROOT, 'packages', pkg);
      const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies'] as const) {
        for (const dep of Object.keys(manifest[field] ?? {})) {
          if (dep.startsWith('cortico-world-') && dep !== pkg) {
            violations.push(`${pkg}/package.json (${field}) depends on ${dep}`);
          }
        }
      }
      for (const file of collectSourceFiles(join(pkgDir, 'src'))) {
        for (const spec of extractModuleSpecifiers(file)) {
          for (const other of worlds) {
            if (other === pkg) continue;
            if (spec === other || spec.startsWith(`${other}/`)) {
              violations.push(`${toPosixRel(ROOT, file)} imports ${spec}`);
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('has zero upward imports from any World package into core/ or app/', () => {
    const coreDir = resolve(ROOT, 'core');
    const appDir = resolve(ROOT, 'app');
    const violations: string[] = [];
    for (const pkg of worlds) {
      const srcDir = join(ROOT, 'packages', pkg, 'src');
      for (const file of collectSourceFiles(srcDir)) {
        for (const spec of extractModuleSpecifiers(file)) {
          if (!spec.startsWith('.')) continue;
          const target = resolve(dirname(file), spec);
          if (target === coreDir || target.startsWith(`${coreDir}${sep}`) || target === appDir || target.startsWith(`${appDir}${sep}`)) {
            violations.push(`${toPosixRel(ROOT, file)} imports host path ${spec}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps extracted plugin engines and old panels out of core/', () => {
    const forbidden = [
      'core/plugins',
      'core/desktop-sensors.ts',
      'core/screen-vision.ts',
      'core/screen-snapshot-archive.ts',
      'core/tts-engine.ts',
      'core/webdav-sync.ts',
      'core/webdav-client.ts',
      'core/webdav-tar.ts',
      'core/webui/companion-brain',
      'core/webui/expression-client.ts',
      'core/webui/tts-client.ts',
      'core/webui/webdav-sync-client.ts',
    ];
    for (const rel of forbidden) {
      expect(existsSync(join(ROOT, rel)), `${rel} must not remain in host core/`).toBe(false);
    }
  });

  it('enforces strict unidirectional internal layering inside cortico-world-companion/src/', () => {
    const srcDir = join(ROOT, 'packages', 'cortico-world-companion', 'src');
    const forbiddenByLayer: Record<string, string[]> = {
      sensors: ['models', 'context', 'vision', 'attach', 'proactive'],
      models: ['sensors', 'context', 'vision', 'attach', 'proactive'],
      context: ['vision', 'attach', 'proactive'],
      vision: ['attach', 'proactive'],
      attach: ['proactive'],
      proactive: ['attach'],
    };
    const violations: string[] = [];
    for (const [layer, forbiddenTargets] of Object.entries(forbiddenByLayer)) {
      const layerDir = join(srcDir, layer);
      for (const file of collectSourceFiles(layerDir)) {
        for (const spec of extractModuleSpecifiers(file)) {
          if (!spec.startsWith('.')) continue;
          const target = resolve(dirname(file), spec);
          const relTarget = toPosixRel(srcDir, target);
          const targetLayer = relTarget.split('/')[0];
          if (targetLayer && forbiddenTargets.includes(targetLayer)) {
            violations.push(`${toPosixRel(ROOT, file)} (${layer}) illegally imports ${relTarget} (${targetLayer})`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('no longer exports a global cross-plugin service bus from companion-runtime', () => {
    const indexPath = join(ROOT, 'packages', 'companion-runtime', 'src', 'index.ts');
    const sf = ts.createSourceFile(indexPath, readFileSync(indexPath, 'utf8'), ts.ScriptTarget.Latest, true);
    const exportedNames = new Set<string>();
    const visit = (node: ts.Node) => {
      if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) exportedNames.add(el.name.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(exportedNames.has('getSharedCompanionServiceBus')).toBe(false);
    expect(exportedNames.has('createCompanionServiceBus')).toBe(false);
    expect(exportedNames.has('CompanionServiceBus')).toBe(false);
  });
});
