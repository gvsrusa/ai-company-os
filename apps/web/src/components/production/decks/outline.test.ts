import { describe, expect, it } from 'vitest';
import { DeckSpec } from '@aicos/contracts';
import { parseOutline } from './outline';

const MORPH = `# solution | Our answer
- One place for the plan
shape: box | round_rect | Plan | 10,60,30,20

# solution-zoom | Zoomed
shape: box | round_rect | Plan | 50,40,40,30
morph
chart: column | Growth | 2025=12.5, 2026=20`;

describe('deck outline', () => {
  it('reads slides, bullets, shapes, charts and Morph into a valid spec', () => {
    const r = parseOutline(MORPH, { source: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.slides.map((s) => s.key)).toEqual(['solution', 'solution-zoom']);
    expect(r.slides[1]).toMatchObject({
      transition: 'morph',
      source: 0,
      shapes: [{ key: 'box', kind: 'round_rect', text: 'Plan', x: 50, y: 40, w: 40, h: 30 }],
      chart: { kind: 'column', categories: ['2025', '2026'], values: ['12.5', '20'] },
    });
    const spec = DeckSpec.safeParse({ profile: 'morph', title: 'Deck', slides: r.slides });
    expect(spec.success).toBe(true);
  });

  it('names the line it cannot read', () => {
    expect(parseOutline('- orphan bullet', { source: false })).toEqual({
      ok: false,
      message: 'Line 1: start with a slide line such as “# cover | Title”.',
    });
    const bad = parseOutline('# a | A\nshape: box | rect | x | 1,2', { source: false });
    expect(bad).toMatchObject({ ok: false, message: expect.stringContaining('Line 2') });
    expect(parseOutline('', { source: false })).toMatchObject({ ok: false });
  });

  it('leaves a Morph without a shared object for the contract to refuse', () => {
    const r = parseOutline('# a | A\nshape: x | rect | X | 1,1,5,5\n# b | B\nmorph', {
      source: false,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(DeckSpec.safeParse({ profile: 'morph', title: 'D', slides: r.slides }).success).toBe(
      false,
    );
  });
});
