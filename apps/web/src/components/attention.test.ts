import { describe, expect, it } from 'vitest';
import {
  attentionItems,
  queueActorLabel,
  queueHref,
  queueKindLabel,
  queueReworkLines,
  queueRoutedFrom,
  queueTrackerRef,
} from './attention';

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
  canReview: boolean;
  since: string;
};
const review = (id: string, over: Partial<Review>): Review => ({
  kind: 'task',
  id,
  title: `Task ${id.slice(-2)}`,
  reviewerUserId: null,
  createdBy: OTHER,
  canReview: true,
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
  it('shows only what the server says the person may review (ADR-0061)', () => {
    // Their own work while someone else could review it: the server says no.
    const ownUnassigned = review('00000000-0000-4000-8000-0000000000b1', {
      createdBy: ME,
      canReview: false,
    });
    const ownBrief = review('00000000-0000-4000-8000-0000000000b3', {
      kind: 'design_brief',
      createdBy: ME,
      canReview: false,
    });
    expect(items([ownUnassigned, ownBrief])).toEqual([]);
  });

  it('offers a sole founder the review of their own task, and a self-named reviewer theirs', () => {
    const sole = review('00000000-0000-4000-8000-0000000000b4', { createdBy: ME });
    const namedSelf = review('00000000-0000-4000-8000-0000000000b2', {
      createdBy: ME,
      reviewerUserId: ME,
    });
    expect(items([sole, namedSelf]).map((i) => [i.key, i.owner])).toEqual([
      // Named reviews (`mine`) sort first.
      [`review-${namedSelf.id}`, 'you (named reviewer)'],
      [`review-${sole.id}`, 'you (only reviewer)'],
    ]);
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
    const forThird = review('00000000-0000-4000-8000-0000000000d1', {
      reviewerUserId: THIRD,
      canReview: false,
    });
    expect(items([forThird])).toEqual([]);
    expect(items([review('00000000-0000-4000-8000-0000000000d2', {})], false)).toEqual([]);
  });
});

describe('work-queue rows (ADR-0051)', () => {
  const TENANT = '00000000-0000-4000-8000-0000000000ee';
  const TASK = '00000000-0000-4000-8000-0000000000e1';
  const handoff = {
    kind: 'failed_handoff' as const,
    approvalKind: null,
    record: { type: 'task' as const, id: TASK, title: 'Ship it' },
    detail: 'The run you authorized for Fixer did not start: no dispatch.',
    company: { id: PROJECT, name: 'Acme' },
    project: null,
    actor: { type: 'you' as const },
    runId: null,
    waitingSince: SINCE,
    link: { resource: 'task' as const, id: TASK, tab: null, anchor: 'handoff' as const },
  };
  it('labels a failed handoff and links to the task start action', () => {
    expect(queueKindLabel(handoff)).toBe('Failed handoff');
    expect(queueHref(TENANT, handoff)).toBe(`/t/${TENANT}/task/${TASK}#handoff`);
    expect(queueHref(TENANT, { ...handoff, link: { ...handoff.link, anchor: null } })).toBe(
      `/t/${TENANT}/task/${TASK}`,
    );
  });
  it('labels a production check and links to the deployment’s verification section', () => {
    const DEP = '00000000-0000-4000-8000-0000000000e2';
    const due = {
      ...handoff,
      kind: 'verification_due' as const,
      record: {
        type: 'deployment' as const,
        id: DEP,
        title: 'Orders · aaaaaaaaaaaa in production',
      },
      link: {
        resource: 'deployment' as const,
        id: DEP,
        tab: null,
        anchor: 'verification' as const,
      },
    };
    expect(queueKindLabel(due)).toBe('Production check due');
    expect(queueHref(TENANT, due)).toBe(`/t/${TENANT}/d/${DEP}#verification-h`);
  });
  it('links a staging invalidation to the production check and to the staging evidence', () => {
    const DEP = '00000000-0000-4000-8000-0000000000e4';
    const STAGING = '00000000-0000-4000-8000-0000000000e5';
    const inv = {
      ...handoff,
      kind: 'staging_invalidated' as const,
      record: {
        type: 'deployment' as const,
        id: DEP,
        title: 'Orders · cccccccccccc in production',
      },
      link: {
        resource: 'deployment' as const,
        id: DEP,
        tab: null,
        anchor: 'verification' as const,
      },
      evidenceLink: {
        resource: 'deployment' as const,
        id: STAGING,
        tab: null,
        anchor: 'verification' as const,
      },
    };
    expect(queueKindLabel(inv)).toBe('Staging evidence no longer holds');
    expect(queueHref(TENANT, inv)).toBe(`/t/${TENANT}/d/${DEP}#verification-h`);
    expect(queueHref(TENANT, inv, true)).toBe(`/t/${TENANT}/d/${STAGING}#verification-h`);
  });
  it('labels a failed production check and links to the deployment’s recovery section', () => {
    const DEP = '00000000-0000-4000-8000-0000000000e3';
    const failed = {
      ...handoff,
      kind: 'verification_due' as const,
      record: {
        type: 'deployment' as const,
        id: DEP,
        title: 'Orders · bbbbbbbbbbbb in production',
      },
      link: { resource: 'deployment' as const, id: DEP, tab: null, anchor: 'recovery' as const },
    };
    expect(queueKindLabel(failed)).toBe('Production check failed');
    expect(queueHref(TENANT, failed)).toBe(`/t/${TENANT}/d/${DEP}#recovery-h`);
  });
  it('labels a migration to close and links to its row on the interface lifecycle tab', () => {
    const IFACE = '00000000-0000-4000-8000-0000000000e4';
    const MIG = '00000000-0000-4000-8000-0000000000e5';
    const ready = {
      ...handoff,
      kind: 'migration_ready' as const,
      record: { type: 'consumer_migration' as const, id: MIG, title: 'Web off Orders 1.0.0' },
      actor: { type: 'role' as const, role: 'member' as const },
      link: {
        resource: 'interface' as const,
        id: IFACE,
        tab: 'lifecycle' as const,
        anchor: 'migration' as const,
      },
    };
    expect(queueKindLabel(ready)).toBe('Migration to close');
    expect(queueActorLabel(ready)).toBe('Any member');
    expect(queueHref(TENANT, ready)).toBe(`/t/${TENANT}/i/${IFACE}?tab=lifecycle#migration-${MIG}`);
  });
  it('names whose stranded work an item that fell to admins is (ADR-0098)', () => {
    const failed = {
      ...handoff,
      kind: 'failed_run' as const,
      actor: { type: 'role' as const, role: 'admin' as const },
      link: { ...handoff.link, anchor: null },
    };
    const name = (id: string) => (id === OTHER ? 'Dave (suspended)' : 'someone');
    expect(queueRoutedFrom(failed, name)).toBeNull();
    expect(
      queueRoutedFrom(
        { ...failed, routedFrom: { userId: OTHER, as: 'run_initiator', reason: 'suspended' } },
        name,
      ),
    ).toBe('Run started by Dave (suspended)');
    expect(
      queueRoutedFrom(
        {
          ...failed,
          kind: 'blocked_task',
          routedFrom: { userId: OTHER, as: 'blocker', reason: 'suspended' },
        },
        name,
      ),
    ).toBe('Blocked by Dave (suspended)');
    expect(queueActorLabel(failed)).toBe('Admins and owners');
  });
});

describe('requested rework rows (ADR-0112)', () => {
  const TENANT = '00000000-0000-4000-8000-0000000000ee';
  const TASK = '00000000-0000-4000-8000-0000000000e1';
  const ev = (n: number) => ({
    id: `00000000-0000-4000-8000-00000000010${n}`,
    evidenceType: 'ci_check',
    origin: `github ${n}`,
    observedAt: null,
  });
  const item = {
    kind: 'rework_requested' as const,
    approvalKind: null,
    record: { type: 'task' as const, id: TASK, title: 'Partial refunds' },
    detail: 'A reviewer sent the run you started back for changes.',
    company: { id: PROJECT, name: 'Acme' },
    project: null,
    actor: { type: 'you' as const },
    runId: null,
    waitingSince: SINCE,
    link: { resource: 'task' as const, id: TASK, tab: null, anchor: 'rework' as const },
    rework: {
      reviewerUserId: OTHER,
      note: 'Totals are wrong',
      reviewedRunId: null,
      agentId: null,
      evidence: [ev(1), ev(2), ev(3), ev(4), ev(5)],
      continueFrom: {
        pullRequestId: THIRD,
        number: 17,
        headSha: '0123456789abcdef0123456789abcdef01234567',
      },
      dispatchRefused: null,
    },
  };
  it('labels it and opens the task’s run preview', () => {
    expect(queueKindLabel(item)).toBe('Requested rework');
    expect(queueHref(TENANT, item)).toBe(`/t/${TENANT}/task/${TASK}#start-run`);
  });
  it('names up to three cited records, then a count, and the continuation', () => {
    expect(queueReworkLines(item)).toEqual([
      'Cites ci check from github 1, ci check from github 2, ci check from github 3 and 2 more',
      'Continues from pull request #17 at 0123456789ab',
    ]);
    expect(
      queueReworkLines({ ...item, rework: { ...item.rework, evidence: [], continueFrom: null } }),
    ).toEqual([]);
    expect(queueReworkLines({ ...item, rework: undefined })).toEqual([]);
  });
});

describe('issue sync conflict rows (ADR-0158)', () => {
  const TENANT = '00000000-0000-4000-8000-0000000000ee';
  const TASK = '00000000-0000-4000-8000-0000000000e1';
  const CONFLICT = '00000000-0000-4000-8000-0000000000c9';
  const item = {
    kind: 'tracker_conflict' as const,
    approvalKind: null,
    record: { type: 'tracker_conflict' as const, id: CONFLICT, title: 'Add refunds' },
    detail: 'Both the task and the linked issue changed since the last sync.',
    company: { id: PROJECT, name: 'Acme' },
    project: { id: PROJECT, name: 'Commerce' },
    actor: { type: 'role' as const, role: 'admin' as const },
    runId: null,
    waitingSince: SINCE,
    link: {
      resource: 'task' as const,
      id: TASK,
      tab: 'evidence' as const,
      anchor: 'tracker_conflict' as const,
    },
    tracker: {
      conflictId: CONFLICT,
      conflictVersion: 1,
      linkId: OTHER,
      taskId: TASK,
      issueNumber: 12,
      issueUrl: 'https://github.com/acme/orders/issues/12',
      repository: 'acme/orders',
      reason: 'both_changed' as const,
    },
  };
  it('labels it, names the issue and opens that conflict on the task’s evidence tab', () => {
    expect(queueKindLabel(item)).toBe('Issue sync conflict');
    expect(queueActorLabel(item)).toBe('Admins and owners');
    expect(queueTrackerRef(item)).toBe('acme/orders#12');
    expect(queueTrackerRef({ ...item, tracker: undefined })).toBeNull();
    expect(queueHref(TENANT, item)).toBe(
      `/t/${TENANT}/task/${TASK}?tab=evidence#conflict-${CONFLICT}`,
    );
  });
});
