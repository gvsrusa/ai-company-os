import { randomUUID } from 'node:crypto';
import { DeckProduction, DeckProductionPreview } from '@aicos/contracts';
import type { ApiClient } from './api.js';
import { artifact, CRITERIA, evidence, png, sha, type PreviewWorld } from './criterion-preview.js';
import { base } from './artifact-production.js';

/**
 * Cowork 23d (ADR-0238 addendum) fixtures: a source note (text run evidence) and a PNG
 * screenshot, and deck specs over them — a pitch deck (sections in order, an editable shape, a
 * native chart, the image on the cover) and a Morph deck (a shared shape moved between slides).
 */
export const NOTE = 'Founders lose a day a week reconciling plans.\nPilot: 12 teams, 3 paying.\n';

export async function deckInputs(w: PreviewWorld, run: string) {
  const note = Buffer.from(NOTE);
  const noteId = await artifact(w, note, { run });
  const image = png(16, 9);
  const imageId = await artifact(w, image, { run, kind: 'screenshot', type: 'image/png' });
  return {
    note: await evidence(w, 'run', run, `artifact:${noteId}`, sha(note)),
    image: await evidence(w, 'run', run, `artifact:${imageId}`, sha(image)),
  };
}

const slide = (key: string, title: string, over: Record<string, unknown> = {}) => ({
  key,
  title,
  bullets: [],
  shapes: [],
  chart: null,
  image: null,
  model3d: null,
  transition: null,
  source: 0,
  ...over,
});

export const PITCH = {
  profile: 'pitch',
  title: 'Planwise seed pitch',
  slides: [
    slide('cover', 'Planwise', { image: { input: 1, alt: 'Product screenshot' } }),
    slide('problem', 'The problem', { bullets: ['Founders lose a day a week reconciling plans'] }),
    slide('solution', 'Our answer', {
      shapes: [{ key: 'box', kind: 'round_rect', text: 'One plan', x: 10, y: 40, w: 30, h: 20 }],
    }),
    slide('market', 'Market', {
      chart: { kind: 'column', title: 'Teams', categories: ['2025', '2026'], values: ['12', '40'] },
    }),
    slide('business-model', 'Business model', { bullets: ['Per seat, monthly'] }),
    slide('team', 'Team', { bullets: ['Two founders'] }),
    slide('ask', 'The ask', { bullets: ['Seed round'] }),
  ],
};

export const MORPH = {
  profile: 'morph',
  title: 'Planwise in motion',
  slides: [
    slide('intro', 'Where plans live', {
      shapes: [{ key: 'plan', kind: 'rect', text: 'Plan', x: 10, y: 50, w: 20, h: 20 }],
    }),
    slide('zoom', 'One place', {
      transition: 'morph',
      shapes: [{ key: 'plan', kind: 'rect', text: 'Plan', x: 40, y: 30, w: 50, h: 50 }],
    }),
  ],
};

export function deckRequest(
  w: PreviewWorld,
  version: number,
  inputs: string[],
  deck: Record<string, unknown>,
  over: Record<string, unknown> = {},
) {
  return {
    criterion: { position: 0, criterion: CRITERIA[0]!, taskVersion: version },
    inputs: inputs.map((evidenceId) => ({ evidenceId })),
    agentId: w.agent.id,
    skillKey: null,
    location: 'platform_network_denied',
    limits: null,
    deck,
    ...over,
  };
}

export async function deckPreview(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
) {
  const res = await who.post(`${base(task)}/preview`, body, w.h).expect(200);
  return DeckProductionPreview.parse(res.body);
}

export async function produceDeck(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
) {
  const p = await deckPreview(w, who, task, body);
  const res = await who
    .post(
      base(task),
      { ...body, previewSha256: p.previewSha256 },
      { ...w.h, 'Idempotency-Key': randomUUID() },
    )
    .expect(201);
  return { preview: p, job: DeckProduction.parse(res.body) };
}

type Deck = { slides: { key: string; title: string; shapes: { key: string; text: string }[] }[] };

/** The observation a faithful reader reports after editing `slide/object` to `text` and reopening. */
export function faithfulEdit(
  deck: Deck,
  slide: string,
  object: string,
  text: string,
  transitions: Record<string, string>,
) {
  const keys = deck.slides.map((s) => s.key);
  const texts: Record<string, string> = {};
  for (const s of deck.slides) {
    texts[`${s.key}/title`] = s.title;
    for (const x of s.shapes) texts[`${s.key}/${x.key}`] = x.text;
  }
  texts[`${slide}/${object}`] = text;
  return {
    slideOrder: keys,
    edit: { slide, object, text },
    afterReopen: { slideOrder: keys, texts, transitions },
  };
}
