/**
 * Guardrail test: every `workspace:` package referenced by the root app or any bundled
 * workspace package MUST be listed in `scripts/pack.ts`'s `WORKSPACE` array so release
 * packages (`build:installer` / `build:portable`) never crash with `ERR_MODULE_NOT_FOUND`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

describe('Release pack manifest guardrail', () => {
  it('bundles every workspace dependency in scripts/pack.ts WORKSPACE', () => {
    const required = new Set<string>();
    collectWorkspaceDeps(join(ROOT, 'package.json'), required);
    expect(required.size).toBeGreaterThanOrEqual(6);

    const packSrc = readFileSync(join(ROOT, 'scripts', 'pack.ts'), 'utf8');
    const match = /const\s+WORKSPACE\s*=\s*\[([\s\S]*?)\]/.exec(packSrc);
    expect(match).not.toBeNull();
    const listed = new Set(
      Array.from(match![1]!.matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1]!),
    );

    for (const dep of required) {
      expect(listed.has(dep), `scripts/pack.ts WORKSPACE is missing "${dep}"`).toBe(true);
      expect(existsSync(join(ROOT, 'packages', dep, 'package.json'))).toBe(true);
    }
  });
});
