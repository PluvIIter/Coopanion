// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sidebarBrand } from '../console/rail/brand.ts';

let life;
beforeEach(() => {
  vi.useFakeTimers();
  life = new AbortController();
});
afterEach(() => {
  life.abort();
  document.body.replaceChildren();
  vi.useRealTimers();
});

function mount() {
  const brand = sidebarBrand(document, life.signal);
  document.body.append(brand);
  return brand;
}

describe('Sidebar brand wordmark', () => {
  it.each([
    [2026, 11, 24],
    [2026, 12, 24],
    [2026, 12, 25],
    [2026, 12, 26],
  ])('renders a clean neutral wordmark without seasonal overlays on %i/%i/%i', (year, month, day) => {
    vi.setSystemTime(new Date(year, month - 1, day, 0, 0, 0));
    const brand = mount();
    expect(brand.getAttribute('aria-label')).toBe('Coopanion');
    expect(brand.querySelector('.companion-brand')).not.toBeNull();
    expect(brand.querySelector('.companion-brand-hat')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
