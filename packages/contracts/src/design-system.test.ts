import { describe, expect, it } from 'vitest';
import { flattenDesignTokens, SAFE_CSS_VALUE } from './design-system.js';

describe('design token grammar (DES-005)', () => {
  it('flattens groups into CSS custom properties with inherited types', () => {
    const { tokens, errors } = flattenDesignTokens({
      color: {
        $type: 'color',
        brand: { primary: { $value: '#0B5F5A' }, soft: { $value: 'hsla(176, 79%, 21%, 0.5)' } },
      },
      space: { md: { $type: 'dimension', $value: { value: 1.5, unit: 'rem' } } },
      font: {
        body: { $type: 'fontFamily', $value: ['Inter', 'system-ui'] },
        bold: { $type: 'fontWeight', $value: 700 },
      },
      motion: {
        quick: { $type: 'duration', $value: { value: 200, unit: 'ms' }, $description: 'Fast' },
      },
    });
    expect(errors).toEqual([]);
    expect(tokens.map((t) => [t.name, t.css])).toEqual([
      ['--color-brand-primary', '#0B5F5A'],
      ['--color-brand-soft', 'hsla(176, 79%, 21%, 0.5)'],
      ['--space-md', '1.5rem'],
      ['--font-body', '"Inter", system-ui'],
      ['--font-bold', '700'],
      ['--motion-quick', '200ms'],
    ]);
    for (const t of tokens) expect(t.css).toMatch(SAFE_CSS_VALUE);
  });

  it('reports every problem with its path', () => {
    const { errors } = flattenDesignTokens({
      a: { $type: 'color', $value: 'red;' },
      b: { $type: 'dimension', $value: { value: 1e-9, unit: 'px' } },
      'a-b': { $type: 'color', $value: '#fff' },
      a_: { c: { $type: 'color', $value: '#fff' } },
      x: { $type: 'color', $value: '#fff', $extensions: {} },
    });
    expect(errors.map((e) => e.path)).toEqual([
      'tokens.a.$value',
      'tokens.b.$value',
      'tokens.x.$extensions',
    ]);
  });

  it('refuses duplicate CSS names produced by different paths', () => {
    const { errors } = flattenDesignTokens({
      'a-b': { $type: 'color', $value: '#fff' },
      a: { b: { $type: 'color', $value: '#000' } },
    });
    expect(errors).toEqual([
      { path: 'tokens.a.b', message: 'duplicates the CSS property name --a-b' },
    ]);
  });
});
