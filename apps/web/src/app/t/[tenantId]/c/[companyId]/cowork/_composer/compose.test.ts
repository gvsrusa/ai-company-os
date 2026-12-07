import { describe, expect, it } from 'vitest';
import { PlanDraftPreview } from '@aicos/contracts';
import { boundsText, preselect, readComposer } from './compose';

const P = '0b6f2a4e-6f6b-4c8a-9d0e-2f1a3b4c5d6e';
const A = '1c7e3b5f-7a7c-4d9b-8e1f-3a2b4c5d6e7f';
const O = '2d8f4c6a-8b8d-4eac-9f2a-4b3c5d6e7f80';
const basis = {
  objectiveVersion: 2,
  projectVersion: 3,
  agentVersion: 1,
  policyVersion: 0,
  execution: 'platform',
  workerPoolId: null,
  routes: ['ollama:qwen3:4b'],
  limits: { maxTotalTokens: 60000, maxCostMicros: 1000000, maxDurationSeconds: 600 },
  token: 'payload.signature',
};
const form = (over: Record<string, string> = {}) => {
  const fd = new FormData();
  const all = {
    prompt: '  Summarize this week’s orders  ',
    projectId: P,
    agentId: A,
    objectiveId: O,
    basis: JSON.stringify(basis),
    idempotencyKey: 'k-12345678',
    ...over,
  };
  for (const [k, v] of Object.entries(all)) fd.set(k, v);
  return fd;
};

describe('readComposer (ADR-0217)', () => {
  it('sends the trimmed prompt with the reviewed basis', () => {
    const r = readComposer(form());
    expect(r).toEqual({
      ok: true,
      objectiveId: O,
      body: {
        projectId: P,
        agentId: A,
        intent: { prompt: 'Summarize this week’s orders' },
        basis,
      },
    });
  });

  it('keeps what was typed when it refuses (form recovery)', () => {
    const long = 'x'.repeat(4001);
    const r = readComposer(form({ prompt: long }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.fieldErrors.prompt).toMatch(/At most 4000/);
    expect(r.values).toEqual({ prompt: long, projectId: P, agentId: A });
    const blank = readComposer(form({ prompt: '   ' }));
    expect(blank.ok === false && blank.fieldErrors.prompt).toBeTruthy();
  });

  it('asks to link an objective when the project has none', () => {
    const r = readComposer(form({ objectiveId: '' }));
    expect(r.ok === false && r.fieldErrors.projectId).toMatch(/Link this project/);
  });

  it('does not draft without a checked basis', () => {
    for (const b of ['', '{', JSON.stringify({ ...basis, token: '' })]) {
      const r = readComposer(form({ basis: b }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/not been checked/);
    }
  });
});

describe('preselect (?planner= from Team)', () => {
  const planners = [{ id: A }, { id: P }];
  it('keeps an active planner of the company', () => {
    expect(preselect(P, planners)).toEqual({ agentId: P, ignored: false });
  });
  it('ignores a foreign, inactive or malformed id and says so', () => {
    expect(preselect(O, planners)).toEqual({ agentId: A, ignored: true });
    expect(preselect('not-a-uuid', planners)).toEqual({ agentId: A, ignored: true });
    expect(preselect(undefined, planners)).toEqual({ agentId: A, ignored: false });
    expect(preselect(P, [])).toEqual({ agentId: '', ignored: true });
  });
});

describe('boundsText', () => {
  const preview = PlanDraftPreview.parse({
    objectiveId: O,
    objectiveVersion: 2,
    projectId: P,
    agentId: A,
    agentVersion: 1,
    execution: 'platform',
    workerPool: null,
    routes: [{ route: 'ollama:qwen3:4b', state: 'usable', note: null }],
    eligible: true,
    blocking: null,
    projectVersion: 3,
    policyVersion: 0,
    limits: basis.limits,
    projectSpend: null,
    basis,
  });

  it('shows where it runs, the routes and the most it can cost; no estimate', () => {
    const lines = boundsText(preview, 'Commerce', 'Ada');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('on the platform worker with ollama:qwen3:4b');
    expect(lines[1]).toBe(
      'Policy v0 (default) limits the run to 60,000 tokens, 600 seconds and at most $1.00.',
    );
    expect(lines.join(' ')).not.toMatch(/estimate/i);
  });

  it('adds what is left of the project’s hard limit', () => {
    const lines = boundsText(
      {
        ...preview,
        policyVersion: 4,
        projectSpend: { month: '2026-12', limitMicros: 25_000_000, remainingMicros: 12_500_000 },
      },
      'Commerce',
      'Ada',
    );
    expect(lines[1]).toMatch(/^Policy v4 limits/);
    expect(lines[2]).toBe('Charged to Commerce: $12.50 left of its $25.00 hard limit for 2026-12.');
  });
});
