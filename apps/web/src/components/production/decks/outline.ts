/**
 * Cowork 23d: the deck outline a person types beside a criterion, read into slide specs.
 *
 *   # problem | The problem          a slide: key | title
 *   - Teams lose a day a week        a bullet
 *   shape: box | rect | Our answer | 10,60,30,20     key | rect, ellipse or round_rect | text | x,y,w,h (%)
 *   chart: column | Market | 2025=12.5, 2026=20     kind | title | category=value, …
 *   image: Acme logo                 place the criterion's evidence on this slide, with alt text
 *   morph                            Morph into this slide from the previous one
 *
 * Nothing here decides validity beyond the syntax; the contract and the API check the rest.
 */
export type OutlineSlide = {
  key: string;
  title: string;
  bullets: string[];
  shapes: { key: string; kind: string; text: string; x: number; y: number; w: number; h: number }[];
  chart: { kind: string; title: string; categories: string[]; values: string[] } | null;
  image: { input: number; alt: string } | null;
  model3d: null;
  transition: 'morph' | null;
  source: number | null;
};

export type OutlineResult = { ok: true; slides: OutlineSlide[] } | { ok: false; message: string };

const split = (s: string) => s.split('|').map((p) => p.trim());

export function parseOutline(text: string, opts: { source: boolean }): OutlineResult {
  const slides: OutlineSlide[] = [];
  const lines = text.split(/\r?\n/);
  for (const [n, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line) continue;
    const at = `Line ${n + 1}`;
    if (line.startsWith('#')) {
      const [key = '', ...rest] = split(line.slice(1));
      slides.push({
        key,
        title: rest.join(' | ') || key,
        bullets: [],
        shapes: [],
        chart: null,
        image: null,
        model3d: null,
        transition: null,
        source: opts.source ? 0 : null,
      });
      continue;
    }
    const slide = slides.at(-1);
    if (!slide)
      return { ok: false, message: `${at}: start with a slide line such as “# cover | Title”.` };
    if (line.startsWith('- ')) slide.bullets.push(line.slice(2).trim());
    else if (line === 'morph') slide.transition = 'morph';
    else if (line.startsWith('image:')) slide.image = { input: 0, alt: line.slice(6).trim() };
    else if (line.startsWith('shape:')) {
      const [key = '', kind = '', label = '', box = ''] = split(line.slice(6));
      const nums = box.split(',').map((v) => Number(v.trim()));
      if (nums.length !== 4 || nums.some((v) => !Number.isInteger(v)))
        return { ok: false, message: `${at}: a shape ends with its box as x,y,w,h in percent.` };
      const [x, y, w, h] = nums as [number, number, number, number];
      slide.shapes.push({ key, kind, text: label, x, y, w, h });
    } else if (line.startsWith('chart:')) {
      const [kind = '', title = '', data = ''] = split(line.slice(6));
      const pairs = data
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => p.split('=').map((v) => v.trim()));
      if (pairs.length === 0 || pairs.some((p) => p.length !== 2))
        return {
          ok: false,
          message: `${at}: chart data reads category=value, separated by commas.`,
        };
      slide.chart = {
        kind,
        title,
        categories: pairs.map((p) => p[0] ?? ''),
        values: pairs.map((p) => p[1] ?? ''),
      };
    } else
      return {
        ok: false,
        message: `${at}: expected a bullet (“- ”), shape:, chart:, image: or morph.`,
      };
  }
  if (slides.length === 0) return { ok: false, message: 'Add at least one slide line.' };
  return { ok: true, slides };
}
