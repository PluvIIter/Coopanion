import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');

function walkTs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkTs(full));
    else if (/\.(ts|tsx|js|cjs)$/.test(name)) out.push(full);
  }
  return out;
}

describe('clean host guardrails', () => {
  it('removes telemetry module and outbound survey reporting', () => {
    expect(existsSync(join(ROOT, 'core', 'telemetry.ts'))).toBe(false);
    const files = [...walkTs(join(ROOT, 'core')), ...walkTs(join(ROOT, 'console'))];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content, `${file} must not reference survey.palailab.org`).not.toContain('survey.palailab.org');
    }
  });
});
