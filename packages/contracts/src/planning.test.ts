import { describe, expect, it } from 'vitest';
import { parsePlanOutput, planCycle, PlanDraftUpdate } from './planning.js';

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
          },
          {
            key: 'api',
            title: 'Build the API',
            description: 'REST',
            acceptanceCriteria: [],
            dependsOn: ['schema'],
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
