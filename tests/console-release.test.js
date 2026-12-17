// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountRelease } from '../console/features/release.ts';
import { S } from '../console/features/strings.ts';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('title-bar version link', () => {
  it('renders a static version link with zero outbound update checks or updater status elements', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const container = document.createElement('div');
    const life = new AbortController();
    mountRelease(document, container, life.signal);

    const link = container.querySelector('a.companion-version');
    expect(link).not.toBeNull();
    expect(link.textContent).toMatch(/^v\d+/);
    expect(link.title).toBe(S.repoHint);
    expect(container.querySelector('.companion-update')).toBeNull();
    expect(container.querySelector('.release-hint')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    life.abort();
  });
});
