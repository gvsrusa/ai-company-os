import { describe, expect, it } from 'vitest';
import {
  choiceValue,
  copySlug,
  initials,
  installedHref,
  move,
  readChoice,
  readQuery,
  readSuggestions,
  resolvedText,
  suggestionSlots,
} from './model';

const A = '00000000-0000-4000-8000-0000000000AA';

describe('installed assistants model (ADR-0222)', () => {
  it('reads only UUID query values', () => {
    expect(readQuery({ agent: A, project: 'nope', duplicated: ['x'] })).toEqual({
      agent: A.toLowerCase(),
      project: undefined,
      duplicated: undefined,
    });
  });

  it('builds links to an assistant and destination', () => {
    expect(installedHref('t', 'c')).toBe('/t/t/c/c/agents/installed');
    expect(installedHref('t', 'c', { agent: 'a', project: 'p' }, 'defaults-h')).toBe(
      '/t/t/c/c/agents/installed?agent=a&project=p#defaults-h',
    );
  });

  it('moves one place at a time and ignores moves off the ends', () => {
    expect(move(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c']);
    expect(move(['a', 'b', 'c'], 2, -1)).toEqual(['a', 'c', 'b']);
    expect(move(['a', 'b'], 0, -1)).toEqual(['a', 'b']);
    expect(move(['a', 'b'], 1, 1)).toEqual(['a', 'b']);
  });

  it('offers one blank suggestion slot up to the limit and reads non-blank ones in order', () => {
    expect(suggestionSlots([])).toEqual(['']);
    expect(suggestionSlots(['a', 'b'])).toEqual(['a', 'b', '']);
    expect(suggestionSlots(Array(6).fill('x'))).toHaveLength(6);
    const fd = new FormData();
    fd.set('suggestion-0', '  Plan the launch ');
    fd.set('suggestion-1', '   ');
    fd.set('suggestion-2', 'Summarize orders');
    expect(readSuggestions(fd)).toEqual(['Plan the launch', 'Summarize orders']);
  });

  it('proposes a free copy slug', () => {
    expect(copySlug('ada', [])).toBe('ada-copy');
    expect(copySlug('ada', ['ada-copy', 'ada-copy-2'])).toBe('ada-copy-3');
    expect(copySlug('x'.repeat(63), []).length).toBeLessThanOrEqual(63);
  });

  it('shows initials, and encodes choices for a select', () => {
    expect(initials('Ada Lovelace')).toBe('AL');
    expect(initials('rex')).toBe('RE');
    expect(choiceValue({ mode: 'fixed', value: 'ollama:qwen3:4b' })).toBe('fixed:ollama:qwen3:4b');
    expect(readChoice('fixed:ollama:qwen3:4b')).toEqual({
      mode: 'fixed',
      value: 'ollama:qwen3:4b',
    });
    expect(readChoice('lastUsed')).toEqual({ mode: 'lastUsed' });
    expect(readChoice('anything')).toBeNull();
  });

  it('says why a remembered choice needs review', () => {
    expect(
      resolvedText({ state: 'ready', value: 'ollama:qwen3:4b', source: 'employee' }).text,
    ).toContain('first allowed route');
    expect(resolvedText({ state: 'needsReview', reason: 'routeRemoved', detail: 'Gone.' })).toEqual(
      { attention: true, text: 'Gone.' },
    );
    expect(
      resolvedText({ state: 'unavailable', reason: 'capabilityUnknown', detail: 'Unknown.' })
        .attention,
    ).toBe(false);
  });
});
