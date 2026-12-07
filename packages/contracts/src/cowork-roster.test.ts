import { describe, expect, it } from 'vitest';
import { CoworkRosterEntry, CoworkRosterPage, CoworkRosterQuery } from './index.js';

const id = () => crypto.randomUUID();
const at = '2026-12-07T10:00:00.000Z';
const run = (state: 'queued' | 'running') => ({
  runId: id(),
  state,
  taskId: id(),
  taskTitle: 'Export orders',
  projectId: id(),
  projectName: 'Commerce',
  createdAt: at,
});
const wait = {
  kind: 'task_review',
  taskId: id(),
  taskTitle: 'Summarize orders',
  projectId: id(),
  projectName: 'Commerce',
  runId: id(),
  reviewId: id(),
  since: at,
};
const entry = {
  agentId: id(),
  name: 'Ada',
  roleTitle: 'Analyst',
  status: 'paused',
  modelRoute: 'ollama:qwen3:4b',
  execution: 'platform',
  queued: 1,
  running: 1,
  waiting: 1,
  runs: [run('running'), run('queued')],
  waits: [wait],
  eligibility: {
    state: 'ineligible',
    scope: 'company',
    projectId: null,
    reason: 'paused',
    detail: 'Ada is paused and cannot take new work.',
  },
};
const page = {
  companyId: id(),
  projectId: null,
  observedAt: at,
  items: [entry],
  nextCursor: null,
};

describe('CoworkRosterQuery', () => {
  it('defaults the page size and accepts a project filter and cursor', () => {
    expect(CoworkRosterQuery.parse({})).toEqual({ limit: 50 });
    const p = id();
    expect(CoworkRosterQuery.parse({ projectId: p, cursor: 'c', limit: '100' })).toEqual({
      projectId: p,
      cursor: 'c',
      limit: 100,
    });
  });
  it('refuses unknown keys, bad ids and out-of-range limits', () => {
    for (const q of [
      { companyId: id() },
      { projectId: 'nope' },
      { limit: 0 },
      { limit: 101 },
      { limit: 1.5 },
      { cursor: '' },
      { cursor: 'a'.repeat(513) },
    ])
      expect(CoworkRosterQuery.safeParse(q).success, JSON.stringify(q)).toBe(false);
  });
});

describe('CoworkRosterPage', () => {
  it('round-trips a paused employee with runs in flight and a review wait', () => {
    expect(CoworkRosterPage.parse(page)).toEqual(page);
  });
  it('is strict at every level', () => {
    expect(CoworkRosterPage.safeParse({ ...page, tenantId: id() }).success).toBe(false);
    expect(CoworkRosterEntry.safeParse({ ...entry, extra: 1 }).success).toBe(false);
    expect(
      CoworkRosterEntry.safeParse({ ...entry, runs: [{ ...run('queued'), x: 1 }] }).success,
    ).toBe(false);
    expect(CoworkRosterEntry.safeParse({ ...entry, waits: [{ ...wait, x: 1 }] }).success).toBe(
      false,
    );
  });
  it('keeps the three facts apart and counts never negative', () => {
    expect(CoworkRosterEntry.safeParse({ ...entry, queued: -1 }).success).toBe(false);
    expect(CoworkRosterEntry.safeParse({ ...entry, waiting: 0 }).success).toBe(false);
    expect(CoworkRosterEntry.safeParse({ ...entry, runs: [], queued: 0, running: 0 }).success).toBe(
      true,
    );
    expect(
      CoworkRosterEntry.safeParse({ ...entry, runs: [run('queued')], queued: 0, running: 0 })
        .success,
    ).toBe(false);
    // Only live runs are sources of "working now".
    expect(
      CoworkRosterEntry.safeParse({ ...entry, runs: [{ ...run('queued'), state: 'succeeded' }] })
        .success,
    ).toBe(false);
  });
  it('binds eligibility to the scope it assessed', () => {
    const ok = { state: 'eligible', scope: 'company', projectId: null };
    expect(CoworkRosterEntry.safeParse({ ...entry, eligibility: ok }).success).toBe(true);
    expect(
      CoworkRosterEntry.safeParse({ ...entry, eligibility: { ...ok, scope: 'project' } }).success,
    ).toBe(false);
    expect(
      CoworkRosterEntry.safeParse({
        ...entry,
        eligibility: { ...ok, scope: 'project', projectId: id() },
      }).success,
    ).toBe(true);
    // An ineligible verdict always says why; an eligible one carries no reason.
    expect(
      CoworkRosterEntry.safeParse({ ...entry, eligibility: { ...ok, reason: 'paused' } }).success,
    ).toBe(false);
    expect(
      CoworkRosterEntry.safeParse({
        ...entry,
        eligibility: { ...entry.eligibility, reason: 'busy' },
      }).success,
    ).toBe(false);
  });
});
