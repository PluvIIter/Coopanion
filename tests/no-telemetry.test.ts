import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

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

describe('clean host guardrails', () => {
  it('removes telemetry module and all outbound survey reporting (including installer & app)', () => {
    expect(existsSync(join(ROOT, 'core', 'telemetry.ts'))).toBe(false);
    const files = [
      ...walkFiles(join(ROOT, 'core'), /\.(ts|tsx|js|cjs)$/),
      ...walkFiles(join(ROOT, 'console'), /\.(ts|tsx|js|cjs)$/),
      ...walkFiles(join(ROOT, 'app'), /\.(ts|tsx|js|cjs)$/),
      ...walkFiles(join(ROOT, 'installer'), /\.(nsi|nsh|ps1|sh|js|cjs|ts)$/),
    ];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content, `${file} must not reference survey.palailab.org`).not.toContain('survey.palailab.org');
      expect(content, `${file} must not invoke reportUninstall`).not.toContain('reportUninstall');
    }
  });

  it('removes hardcoded Christmas hat easter egg from sidebar brand', () => {
    const brandSrc = readFileSync(join(ROOT, 'console', 'rail', 'brand.ts'), 'utf8');
    expect(brandSrc).not.toContain('christmasHat');
  });
});
