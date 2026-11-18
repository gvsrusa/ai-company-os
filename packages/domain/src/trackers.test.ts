import { describe, expect, it } from 'vitest';
import {
  decideSync,
  issueStateFor,
  projectToIssue,
  type SyncMarks,
  type TrackedIssue,
  type TrackedTask,
} from './trackers.js';
import { TASK_STATES } from './tasks.js';

const task = (over: Partial<TrackedTask> = {}): TrackedTask => ({
  title: 'Add refunds',
  description: 'Refund API',
  state: 'ready',
  source: 'human',
  version: 3,
  ...over,
});
const issue = (over: Partial<TrackedIssue> = {}): TrackedIssue => ({
  title: 'Add refunds',
  body: 'Refund API',
  state: 'open',
  labels: ['bug', 'aicos:source:blueprint'],
  updatedAt: '2026-11-17T10:00:00Z',
  ...over,
});
const marks = (over: Partial<SyncMarks> = {}): SyncMarks => ({
  localVersionSynced: 3,
  externalUpdatedAt: '2026-11-17T10:00:00Z',
  policy: 'manual',
  ...over,
});
const later = '2026-11-17T11:00:00Z';

describe('tracker mapping (WORK-003, INT-006)', () => {
  it('maps accepted and cancelled to closed, everything else to open', () => {
    for (const s of TASK_STATES)
      expect(issueStateFor(s)).toBe(s === 'accepted' || s === 'cancelled' ? 'closed' : 'open');
  });

  it('writes title, body, state and the source label, keeping the tracker’s own labels', () => {
    expect(projectToIssue(task({ state: 'accepted' }), issue())).toEqual({
      title: 'Add refunds',
      body: 'Refund API',
      state: 'closed',
      stateReason: 'completed',
      labels: ['bug', 'aicos:source:human'],
    });
    expect(projectToIssue(task({ state: 'cancelled' }), issue()).stateReason).toBe('not_planned');
  });
});

describe('sync decisions', () => {
  it('nothing changed: in sync', () => {
    expect(decideSync(task(), issue(), marks())).toEqual({ kind: 'in_sync' });
  });

  it('only the platform changed: push', () => {
    const d = decideSync(task({ version: 4, title: 'Refunds v2' }), issue(), marks());
    expect(d).toMatchObject({ kind: 'push', issue: { title: 'Refunds v2', state: 'open' } });
  });

  it('only the tracker changed: pull title and body', () => {
    const d = decideSync(
      task(),
      issue({ title: 'Refunds!', body: 'New', updatedAt: later }),
      marks(),
    );
    expect(d).toEqual({
      kind: 'pull',
      task: { title: 'Refunds!', description: 'New', cancel: false },
    });
  });

  it('a tracker change that differs in nothing mapped is in sync', () => {
    expect(decideSync(task(), issue({ labels: ['x'], updatedAt: later }), marks())).toEqual({
      kind: 'in_sync',
    });
  });

  it('a closed issue cancels a task a person could cancel', () => {
    for (const state of ['proposed', 'ready', 'blocked', 'failed'] as const)
      expect(
        decideSync(task({ state }), issue({ state: 'closed', updatedAt: later }), marks()),
      ).toEqual({ kind: 'pull', task: { cancel: true } });
  });

  it('a closed issue never accepts: in review or running is a conflict', () => {
    expect(
      decideSync(
        task({ state: 'in_review' }),
        issue({ state: 'closed', updatedAt: later }),
        marks(),
      ),
    ).toEqual({ kind: 'conflict', reason: 'closed_in_review' });
    expect(
      decideSync(task({ state: 'running' }), issue({ state: 'closed', updatedAt: later }), marks()),
    ).toEqual({ kind: 'conflict', reason: 'closed_not_cancellable' });
    for (const state of TASK_STATES) {
      const d = decideSync(task({ state }), issue({ state: 'closed', updatedAt: later }), marks());
      if (d.kind === 'pull') expect(d.task).not.toHaveProperty('state');
    }
  });

  it('a reopened or edited issue cannot reopen or rewrite closed work', () => {
    for (const state of ['accepted', 'cancelled'] as const) {
      expect(decideSync(task({ state }), issue({ updatedAt: later }), marks())).toEqual({
        kind: 'conflict',
        reason: 'task_closed',
      });
      expect(
        decideSync(
          task({ state }),
          issue({ state: 'closed', title: 'Edited', updatedAt: later }),
          marks(),
        ),
      ).toEqual({ kind: 'conflict', reason: 'task_closed' });
      expect(
        decideSync(task({ state }), issue({ state: 'closed', updatedAt: later }), marks()),
      ).toEqual({ kind: 'in_sync' });
    }
  });

  it('both changed: the policy decides; manual records a conflict', () => {
    const t = task({ version: 5, title: 'Platform title' });
    const i = issue({ title: 'Tracker title', updatedAt: later });
    expect(decideSync(t, i, marks())).toEqual({ kind: 'conflict', reason: 'both_changed' });
    expect(decideSync(t, i, marks({ policy: 'platform_wins' }))).toMatchObject({
      kind: 'push',
      issue: { title: 'Platform title' },
    });
    expect(decideSync(t, i, marks({ policy: 'tracker_wins' }))).toEqual({
      kind: 'pull',
      task: { title: 'Tracker title', cancel: false },
    });
  });

  it('tracker_wins still never accepts: the state rule applies', () => {
    expect(
      decideSync(
        task({ version: 5, state: 'in_review' }),
        issue({ state: 'closed', updatedAt: later }),
        marks({ policy: 'tracker_wins' }),
      ),
    ).toEqual({ kind: 'conflict', reason: 'closed_in_review' });
  });

  it('a first sync (no marks) counts both sides as changed', () => {
    const first = marks({ localVersionSynced: null, externalUpdatedAt: null });
    expect(decideSync(task(), issue({ title: 'Other' }), first)).toEqual({
      kind: 'conflict',
      reason: 'both_changed',
    });
    // Already equal: nothing to reconcile.
    expect(decideSync(task(), issue(), first)).toEqual({ kind: 'in_sync' });
  });

  it('cuts an issue body to the task description limit', () => {
    const d = decideSync(task(), issue({ body: 'x'.repeat(20_000), updatedAt: later }), marks());
    expect(d.kind === 'pull' && d.task.description?.length).toBe(10_000);
  });
});

describe('both sides changed to the same content', () => {
  it('is in sync under every policy', () => {
    for (const policy of ['manual', 'platform_wins', 'tracker_wins'] as const)
      expect(
        decideSync(
          task({ version: 5, title: 'Same edit' }),
          issue({ title: 'Same edit', labels: ['other'], updatedAt: later }),
          marks({ policy }),
        ),
      ).toEqual({ kind: 'in_sync' });
  });
});
