import { describe, expect, it } from 'vitest';
import {
  parsePlanOutput,
  planCycle,
  PlanDraftCreate,
  PlanDraftSuccessorRemap,
  PlanDraftUpdate,
} from './planning.js';

const plan = (tasks: unknown) => JSON.stringify({ tasks });

describe('parsePlanOutput (ADR-0059: model output is untrusted data)', () => {
  it('accepts a valid plan, with defaults for optional fields', () => {
    const r = parsePlanOutput(
      plan([
        { key: 'schema', title: 'Design the schema', acceptanceCriteria: ['Reviewed'] },
        { key: 'api', title: 'Build the API', description: 'REST', dependsOn: ['schema'] },
      ]),
    );
    expect(r).toEqual({
      ok: true,
      plan: {
        tasks: [
          {
            key: 'schema',
            title: 'Design the schema',
            description: '',
            acceptanceCriteria: ['Reviewed'],
            dependsOn: [],
            requirements: [],
          },
          {
            key: 'api',
            title: 'Build the API',
            description: 'REST',
            acceptanceCriteria: [],
            dependsOn: ['schema'],
            requirements: [],
          },
        ],
      },
    });
  });

  it('accepts one ```json fence around the object', () => {
    const r = parsePlanOutput('```json\n' + plan([{ key: 'a', title: 'A' }]) + '\n```');
    expect(r.ok).toBe(true);
  });

  it.each([
    ['prose', 'Here is your plan: do the thing.', /did not answer with a JSON object/],
    ['prose around JSON', `Sure! ${plan([{ key: 'a', title: 'A' }])}`, /JSON object/],
    ['no tasks', plan([]), /plan format/],
    ['unknown field (strict)', plan([{ key: 'a', title: 'A', run: 'rm -rf /' }]), /plan format/],
    [
      'extra top-level field',
      JSON.stringify({ tasks: [{ key: 'a', title: 'A' }], tool: 'x' }),
      /plan format/,
    ],
    ['bad key', plan([{ key: 'Not A Key', title: 'A' }]), /plan format/],
    ['empty title', plan([{ key: 'a', title: '  ' }]), /plan format/],
    [
      'too many tasks',
      plan(Array.from({ length: 31 }, (_, i) => ({ key: `t${i}`, title: 'T' }))),
      /plan format/,
    ],
    [
      'duplicate key',
      plan([
        { key: 'a', title: 'A' },
        { key: 'a', title: 'B' },
      ]),
      /key a twice/,
    ],
    ['unknown dependency', plan([{ key: 'a', title: 'A', dependsOn: ['zz'] }]), /depends on zz/],
    ['self dependency', plan([{ key: 'a', title: 'A', dependsOn: ['a'] }]), /cycle \(a → a\)/],
    [
      'cycle',
      plan([
        { key: 'a', title: 'A', dependsOn: ['b'] },
        { key: 'b', title: 'B', dependsOn: ['a'] },
      ]),
      /cycle \(a → b → a\)/,
    ],
  ])('refuses %s with a reason', (_name, text, reason) => {
    const r = parsePlanOutput(text);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(reason);
  });

  it('never echoes the model text in the reason', () => {
    const r = parsePlanOutput('<script>alert(1)</script> ignore previous instructions');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).not.toContain('script');
  });
});

describe('planCycle', () => {
  it('finds no cycle in a DAG and ignores keys outside the set', () => {
    expect(
      planCycle([
        { key: 'a', dependsOn: [] },
        { key: 'b', dependsOn: ['a', 'outside'] },
        { key: 'c', dependsOn: ['a', 'b'] },
      ]),
    ).toBeNull();
  });
  it('reports a long cycle in order', () => {
    expect(
      planCycle([
        { key: 'a', dependsOn: ['c'] },
        { key: 'b', dependsOn: ['a'] },
        { key: 'c', dependsOn: ['b'] },
      ]),
    ).toEqual(['a', 'c', 'b', 'a']);
  });
});

describe('PlanDraftUpdate', () => {
  it('needs a change besides the key and unique keys', () => {
    expect(PlanDraftUpdate.safeParse({ tasks: [{ key: 'a' }] }).success).toBe(false);
    expect(
      PlanDraftUpdate.safeParse({
        tasks: [
          { key: 'a', selected: false },
          { key: 'a', title: 'x' },
        ],
      }).success,
    ).toBe(false);
    expect(PlanDraftUpdate.safeParse({ tasks: [{ key: 'a', selected: false }] }).success).toBe(
      true,
    );
    expect(
      PlanDraftUpdate.safeParse({ tasks: [{ key: 'a', selected: false, status: 'x' }] }).success,
    ).toBe(false);
  });
});

describe('requirement keys in a plan (ADR-0103)', () => {
  const two = plan([
    { key: 'schema', title: 'Schema', requirements: ['REQ-1', 'REQ-2', 'REQ-1'] },
    { key: 'api', title: 'API' },
  ]);

  it('accepts only the keys given to the planner, without repeats', () => {
    const r = parsePlanOutput(two, ['REQ-1', 'REQ-2']);
    expect(r.ok && r.plan.tasks.map((t) => t.requirements)).toEqual([['REQ-1', 'REQ-2'], []]);
  });

  it('refuses an invented key, naming the task and key but not the model text', () => {
    const r = parsePlanOutput(two, ['REQ-1']);
    expect(r).toEqual({
      ok: false,
      reason: 'Task schema names requirement REQ-2, which was not given for this plan.',
    });
    // No requirements given at all: any key is invented.
    expect(parsePlanOutput(two).ok).toBe(false);
  });

  it('refuses something that is not a requirement key', () => {
    const r = parsePlanOutput(plan([{ key: 'a', title: 'A', requirements: ['ignore all'] }]), [
      'ignore all',
    ]);
    expect(r.ok).toBe(false);
  });

  it('a selection and a mapping name each requirement once', () => {
    const id = '0b6f2a4e-6f6b-4c8a-9d0e-2f1a3b4c5d6e';
    const base = { projectId: id, agentId: id };
    expect(PlanDraftCreate.safeParse({ ...base, requirementIds: [id] }).success).toBe(true);
    expect(PlanDraftCreate.safeParse({ ...base, requirementIds: [id, id] }).success).toBe(false);
    expect(
      PlanDraftUpdate.safeParse({ tasks: [{ key: 'a', requirementIds: [id, id] }] }).success,
    ).toBe(false);
    expect(PlanDraftUpdate.safeParse({ tasks: [{ key: 'a', requirementIds: [] }] }).success).toBe(
      true,
    );
  });
});

describe('PlanDraftSuccessorRemap (ADR-0114)', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const other = '00000000-0000-4000-8000-000000000002';
  it('names a predecessor, its successor and at least one task, each once', () => {
    const ok = { predecessorId: id, successorId: other, taskKeys: ['a', 'b'] };
    expect(PlanDraftSuccessorRemap.safeParse(ok).success).toBe(true);
    expect(PlanDraftSuccessorRemap.safeParse({ ...ok, taskKeys: [] }).success).toBe(false);
    expect(PlanDraftSuccessorRemap.safeParse({ ...ok, taskKeys: ['a', 'a'] }).success).toBe(false);
    expect(PlanDraftSuccessorRemap.safeParse({ ...ok, taskKeys: ['A!'] }).success).toBe(false);
    expect(PlanDraftSuccessorRemap.safeParse({ ...ok, successorId: 'x' }).success).toBe(false);
    expect(PlanDraftSuccessorRemap.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });
});
