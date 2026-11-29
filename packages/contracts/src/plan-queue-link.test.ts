import { describe, expect, it } from 'vitest';
import { queueLinkPath } from './notifications.js';
import { WorkQueueLink } from './operations.js';

const t = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const o = 'ad44e648-19bf-4822-83b2-1f88e0a228fb';
const d = '0b3458fd-f972-435a-b84a-9a83876b2bc1';

describe('plan-ready queue links (ADR-0095)', () => {
  it('open the exact draft on its objective, at the task plan', () => {
    const link = WorkQueueLink.parse({
      resource: 'objective',
      id: o,
      tab: null,
      anchor: 'plan',
      draftId: d,
    });
    expect(queueLinkPath(t, link, d)).toBe(`/t/${t}/o/${o}?draft=${d}#plan-h`);
  });

  it('refuse a draft id that is not a UUID', () => {
    expect(
      WorkQueueLink.safeParse({
        resource: 'objective',
        id: o,
        tab: null,
        anchor: 'plan',
        draftId: 'latest',
      }).success,
    ).toBe(false);
  });
});
