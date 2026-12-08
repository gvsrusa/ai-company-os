import { describe, expect, it } from 'vitest';
import { profilesFor, reasonText } from './profiles';

describe('workbench viewer profiles', () => {
  it('chooses viewers by path, and HTML by type', () => {
    expect(profilesFor('docs/a.MD', 'text/plain; charset=utf-8')).toEqual([
      'math-v1',
      'mermaid-v1',
      'wavedrom-v1',
    ]);
    expect(profilesFor('f.mmd', null)).toEqual(['mermaid-v1']);
    expect(profilesFor('t.wavejson', null)).toEqual(['wavedrom-v1']);
    expect(profilesFor('x.tex', null)).toEqual(['math-v1']);
    expect(profilesFor(null, 'text/html; charset=utf-8')).toEqual(['html-excerpt-v1']);
    expect(profilesFor('a.png', 'image/png')).toEqual([]);
    expect(profilesFor(null, null)).toEqual([]);
  });

  it('explains every fallback, naming the bound', () => {
    expect(reasonText('exceeds_limits', 'cycles')).toBe(
      'The source is larger than this viewer draws. (cycles)',
    );
    expect(reasonText('something_new')).toBe('This could not be drawn.');
  });
});
