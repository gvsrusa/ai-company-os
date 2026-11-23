import { describe, expect, it } from 'vitest';
import { attentionItems } from './attention';

const ME = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const THIRD = '00000000-0000-4000-8000-000000000003';
const PROJECT = '00000000-0000-4000-8000-0000000000aa';
const NOW = Date.parse('2026-11-21T12:00:00Z');
const SINCE = '2026-11-21T10:00:00Z';

type Review = {
  kind: 'task' | 'design_brief';
  id: string;
  title: string;
  reviewerUserId: string | null;
  createdBy: string;
  since: string;
};
const review = (id: string, over: Partial<Review>): Review => ({
  kind: 'task',
  id,
  title: `Task ${id.slice(-2)}`,
  reviewerUserId: null,
  createdBy: OTHER,
  since: SINCE,
  ...over,
});
const dash = (pendingReviews: Review[]) =>
  ({
    pendingReviews,
    blockers: [],
    capabilityRequests: { asConsumer: [], asProvider: [] },
  }) as unknown as Parameters<typeof attentionItems>[0]['dash'];
const items = (reviews: Review[], canAct = true) =>
  attentionItems({
    dash: dash(reviews),
    me: ME,
    canAct,
    projectId: PROJECT,
    base: '/t/x',
    now: NOW,
  });

describe('Needs your attention: reviews (separation of duties)', () => {
  it('never offers creators a review of their own work', () => {
    const ownUnassigned = review('00000000-0000-4000-8000-0000000000b1', { createdBy: ME });
    // Owners/admins may name themselves reviewer; it is still their own work, so not offered.
    const ownNamedSelf = review('00000000-0000-4000-8000-0000000000b2', {
      createdBy: ME,
      reviewerUserId: ME,
    });
    const ownBrief = review('00000000-0000-4000-8000-0000000000b3', {
      kind: 'design_brief',
      createdBy: ME,
    });
    expect(items([ownUnassigned, ownNamedSelf, ownBrief])).toEqual([]);
  });

  it('offers the review to an eligible reviewer who did not create the work', () => {
    const named = review('00000000-0000-4000-8000-0000000000c1', { reviewerUserId: ME });
    const anyReviewer = review('00000000-0000-4000-8000-0000000000c2', { reviewerUserId: null });
    const brief = review('00000000-0000-4000-8000-0000000000c3', { kind: 'design_brief' });
    const got = items([named, anyReviewer, brief]);
    expect(got.map((i) => [i.key, i.owner, i.action])).toEqual([
      [`review-${named.id}`, 'you (named reviewer)', 'Review task'],
      [`review-${anyReviewer.id}`, 'any reviewer', 'Review task'],
      [`review-${brief.id}`, 'any reviewer', 'Review designs'],
    ]);
    expect(got[0]).toMatchObject({
      href: `/t/x/task/${named.id}`,
      status: 'in review for 2 hours',
    });
  });

  it('leaves reviews named for someone else, and offers nothing to read-only roles', () => {
    const forThird = review('00000000-0000-4000-8000-0000000000d1', { reviewerUserId: THIRD });
    expect(items([forThird])).toEqual([]);
    expect(items([review('00000000-0000-4000-8000-0000000000d2', {})], false)).toEqual([]);
  });
});
