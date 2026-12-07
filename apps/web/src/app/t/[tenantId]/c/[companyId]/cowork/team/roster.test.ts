import { describe, expect, it } from 'vitest';
import { CoworkRosterEntry } from '@aicos/contracts';
import {
  anyLive,
  planHref,
  rosterFacts,
  rosterGroup,
  rosterLine,
  rosterStatus,
  teamHref,
} from './roster';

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
const wait = () => ({
  kind: 'task_review' as const,
  taskId: id(),
  taskTitle: 'Summarize orders',
  projectId: id(),
  projectName: 'Commerce',
  runId: id(),
  reviewId: id(),
  since: at,
});
const eligible = { state: 'eligible' as const, scope: 'company' as const, projectId: null };
/** Entries go through the contract, so the cases below are shapes the API can return. */
const entry = (over: Partial<CoworkRosterEntry> = {}) =>
  CoworkRosterEntry.parse({
    agentId: id(),
    name: 'Ada',
    roleTitle: 'Analyst',
    status: 'active',
    modelRoute: 'ollama:qwen3:4b',
    execution: 'platform',
    queued: 0,
    running: 0,
    waiting: 0,
    runs: [],
    waits: [],
    eligibility: eligible,
    ...over,
  });

describe('Cowork roster status', () => {
  it('keeps a paused employee’s in-flight run visible', () => {
    const e = entry({
      status: 'paused',
      running: 1,
      runs: [run('running')],
      eligibility: {
        ...eligible,
        state: 'ineligible',
        reason: 'paused',
        detail: 'Ada is paused and cannot take new work.',
      },
    });
    expect(rosterStatus(e)).toEqual({ tone: 'none', word: 'Working' });
    expect(rosterGroup(e)).toBe('Working now');
    expect(rosterFacts(e)).toEqual({
      working: '1 run in progress',
      waiting: 'Nothing waits for a person',
      eligible: 'Ada is paused and cannot take new work.',
    });
    expect(rosterLine(e)).toBe('Analyst · 1 run in progress · paused');
    expect(anyLive([e])).toBe(true);
  });

  it('states two active runs and one human wait separately', () => {
    const e = entry({
      running: 1,
      queued: 1,
      waiting: 1,
      runs: [run('running'), run('queued')],
      waits: [wait()],
    });
    expect(rosterStatus(e).word).toBe('Working');
    expect(rosterFacts(e)).toEqual({
      working: '1 running, 1 queued',
      waiting: '1 result waits for review',
      eligible: 'Can start new work',
    });
    expect(rosterLine(e)).toBe('Analyst · 1 running, 1 queued · 1 result waits for review');
    const two = entry({ running: 2, runs: [run('running'), run('running')] });
    expect(rosterFacts(two).working).toBe('2 runs in progress');
  });

  it('shows a known zero as idle and eligible, never as unknown', () => {
    const e = entry();
    expect(rosterStatus(e)).toEqual({ tone: 'idle', word: 'Idle' });
    expect(rosterGroup(e)).toBe('Can start work');
    expect(rosterFacts(e)).toEqual({
      working: 'Not working now',
      waiting: 'Nothing waits for a person',
      eligible: 'Can start new work',
    });
    expect(anyLive([e])).toBe(false);
  });

  it('never shows an unreadable status as idle', () => {
    expect(rosterStatus(null)).toEqual({ tone: 'none', word: 'Status unavailable' });
    expect(rosterGroup(null)).toBe('Status unavailable');
    expect(Object.values(rosterFacts(null))).toEqual([
      'Status unavailable',
      'Status unavailable',
      'Status unavailable',
    ]);
    expect(anyLive([null])).toBe(false);
  });

  it('says an employee on an offline worker pool cannot run, with the reason', () => {
    const e = entry({
      execution: 'pool',
      eligibility: {
        ...eligible,
        state: 'ineligible',
        reason: 'pool_offline',
        detail: 'No worker of the private worker pool "Mac mini" has been seen recently.',
      },
    });
    expect(rosterStatus(e)).toEqual({ tone: 'fail', word: "Can't run" });
    expect(rosterGroup(e)).toBe("Can't start work");
    expect(rosterLine(e)).toBe('Analyst · worker pool offline');
    expect(rosterFacts(e).eligible).toContain('Mac mini');
  });

  it('waits for a person when idle with a result in review', () => {
    const e = entry({ waiting: 2, waits: [wait(), wait()] });
    expect(rosterStatus(e)).toEqual({ tone: 'wait', word: 'Waiting for review' });
    expect(rosterGroup(e)).toBe('Waiting for a person');
    expect(rosterFacts(e).waiting).toBe('2 results wait for review');
  });

  it('names the project an eligibility was assessed for', () => {
    const p = id();
    const e = entry({ eligibility: { state: 'eligible', scope: 'project', projectId: p } });
    expect(rosterFacts(e, 'Commerce').eligible).toBe('Can start new work in Commerce');
  });

  it('carries only the selected id to the composer and keeps the team view in the URL', () => {
    expect(planHref('t1', 'c1', 'a/1')).toBe('/t/t1/c/c1/cowork?planner=a%2F1');
    expect(teamHref('t1', 'c1')).toBe('/t/t1/c/c1/cowork/team');
    expect(teamHref('t1', 'c1', { agent: 'a', project: 'p', cursor: 'x' })).toBe(
      '/t/t1/c/c1/cowork/team?project=p&cursor=x&agent=a',
    );
  });
});
