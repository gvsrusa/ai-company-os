import { describe, expect, it } from 'vitest';
import {
  BASELINE_START_FIELDS,
  baselineStartBody,
  intentSourceInputs,
  intentTermFields,
  keptSource,
  renewalTerms,
  renewIntentRequest,
  REPOSITORY_CHANGE_HELP,
  repositoryChangeIntentHelp,
  runIntentRequest,
  type SourceAnswer,
  type StoredSource,
} from './run-terms';

const RUN = '00000000-0000-4000-8000-0000000000a1';
const T = '00000000-0000-4000-8000-0000000000t1';
const stored: StoredSource = {
  runId: RUN,
  terminalSeq: 9,
  manifestDigest: `sha256:${'1'.repeat(64)}`,
  baseSha: 'b'.repeat(40),
};
const source = (over: Partial<Extract<SourceAnswer, { ok: true }>['source']> = {}) =>
  ({
    ok: true,
    source: {
      eligible: true,
      refusal: null,
      terminal: { seq: 9, type: 'BUDGET_EXHAUSTED', recordedAt: '2026-11-01T00:00:00.000Z' },
      baseSha: 'b'.repeat(40),
      repositoryId: null,
      files: [],
      totalBytes: 0,
      manifestDigest: `sha256:${'1'.repeat(64)}`,
      lastTest: null,
      ...over,
    },
  }) as SourceAnswer;
const form = (entries: [string, string][]) => {
  const fd = new FormData();
  for (const [k, v] of entries) fd.set(k, v);
  return fd;
};

describe('keptSource (ADR-0180)', () => {
  it('keeps the stored attempt only when it is exactly what was authorized', () => {
    expect(keptSource(stored, source(), T)).toMatchObject({
      state: 'chosen',
      from: { runId: RUN, href: `/t/${T}/run/${RUN}` },
    });
    for (const changed of [
      source({ terminal: { seq: 10, type: 'RUN_FAILED', recordedAt: '2026-11-01T00:00:00.000Z' } }),
      source({ manifestDigest: `sha256:${'2'.repeat(64)}` }),
      source({ baseSha: 'c'.repeat(40) }),
    ])
      expect(keptSource(stored, changed, T)).toMatchObject({
        state: 'refused',
        runId: RUN,
        message: expect.stringMatching(/no longer the ones.*unchanged/),
      });
    expect(
      keptSource(
        stored,
        source({
          eligible: false,
          refusal: { code: 'digest_mismatch', message: 'Digest differs.' },
        } as never),
        T,
      ),
    ).toMatchObject({ state: 'refused', message: expect.stringMatching(/^Digest differs\./) });
    expect(keptSource(stored, { ok: false, error: 'Could not check.' }, T)).toMatchObject({
      state: 'refused',
      message: expect.stringMatching(/^Could not check\./),
    });
  });
});

describe('intentSourceInputs + runIntentRequest (ADR-0170/0180)', () => {
  const base: [string, string][] = [
    ['agentId', 'agent'],
    ['expiresInDays', '7'],
    ['replacesIntentId', 'intent'],
  ];
  const now = Date.parse('2026-11-29T00:00:00.000Z');
  const chosen = keptSource(stored, source(), T);

  it('a kept source is submitted exactly; a clean start must be explicit', () => {
    const r = runIntentRequest(form([...base, ...intentSourceInputs(chosen, true)]), now);
    expect(r).toEqual({
      body: {
        agentId: 'agent',
        expiresAt: '2026-12-06T00:00:00.000Z',
        replacesIntentId: 'intent',
        startFrom: { runId: RUN, terminalSeq: 9, manifestDigest: stored.manifestDigest },
      },
    });
    const clean = runIntentRequest(
      form([...base, ...intentSourceInputs({ state: 'none' }, true)]),
      now,
    );
    expect(clean).toMatchObject({ body: { agentId: 'agent' } });
    expect('body' in clean && 'startFrom' in clean.body).toBe(false);
    // Opened with a source, submitted with neither the source nor a clean start: refused.
    expect(runIntentRequest(form([...base, ['sourceKept', '1']]), now)).toMatchObject({
      error: expect.stringMatching(/not confirmed/),
    });
  });

  it('a source still being checked, or refused, sends nothing', () => {
    for (const c of [
      { state: 'checking', runId: RUN } as const,
      keptSource(stored, { ok: false, error: 'x' }, T),
    ])
      expect(runIntentRequest(form([...base, ...intentSourceInputs(c, true)]), now)).toMatchObject({
        error: expect.stringMatching(/cannot be used/),
      });
  });

  it('a form without a stored source behaves as before', () => {
    expect(intentSourceInputs({ state: 'none' }, false)).toEqual([]);
    expect(runIntentRequest(form([...base, ['testRepair', 'true']]), now)).toMatchObject({
      body: { testRepair: true },
    });
  });
});

describe('baselineStartBody (ADR-0180)', () => {
  it('carries the chosen terms with the check id', () => {
    expect(BASELINE_START_FIELDS.map((f) => f.name)).toEqual([
      'testRepair',
      'publishOnlyIfGreen',
      'repositoryChangeRequired',
    ]);
    const ids = { agentId: 'a', repositoryId: 'r', checkId: 'c' };
    expect(baselineStartBody(form([]), ids)).toEqual({
      agentId: 'a',
      expectedRepositoryId: 'r',
      baselineCheckId: 'c',
    });
    expect(
      baselineStartBody(
        form([
          ['testRepair', 'true'],
          ['publishOnlyIfGreen', 'true'],
          ['repositoryChangeRequired', 'true'],
        ]),
        ids,
      ),
    ).toMatchObject({ testRepair: true, publishOnlyIfGreen: true, repositoryChangeRequired: true });
  });
});

describe('repository change required on the authorization form (ADR-0185)', () => {
  const now = Date.parse('2026-11-29T00:00:00.000Z');
  const body = (pairs: [string, string][]) => {
    const r = runIntentRequest(form([['agentId', 'a'], ['expiresInDays', '3'], ...pairs]), now);
    if (!('body' in r)) throw new Error(r.error);
    return r.body;
  };

  it('ticked: required, on a new authorization and on a change', () => {
    expect(body([['repositoryChangeRequired', 'true']]).repositoryChangeRequired).toBe(true);
    expect(
      body([
        ['replacesIntentId', 'i'],
        ['repositoryChangeOffered', '1'],
        ['repositoryChangeRequired', 'true'],
      ]).repositoryChangeRequired,
    ).toBe(true);
  });

  it('unticked on a change or renewal that offered it: an explicit false, never an omission', () => {
    const b = body([
      ['replacesIntentId', 'i'],
      ['repositoryChangeOffered', '1'],
    ]);
    expect(b).toHaveProperty('repositoryChangeRequired', false);
  });

  it('a new authorization, or a form that did not offer it, omits it', () => {
    expect(
      body([
        ['replacesIntentId', ''],
        ['repositoryChangeOffered', '1'],
      ]),
    ).not.toHaveProperty('repositoryChangeRequired');
    expect(body([['replacesIntentId', 'i']])).not.toHaveProperty('repositoryChangeRequired');
  });

  it('the authorization form opens with the stored terms; renewing it unchanged keeps them all', () => {
    expect(intentTermFields(null, false)).toEqual([]);
    const stored = { testRepair: true, publishOnlyIfGreen: false, repositoryChangeRequired: true };
    const fields = intentTermFields(stored, true);
    expect(fields.map((f) => f.name)).toEqual([
      'testRepair',
      'publishOnlyIfGreen',
      'repositoryChangeOffered',
      'repositoryChangeRequired',
    ]);
    // Submitted as rendered (ticked boxes and hidden inputs only), an expiry-only renewal.
    const pairs: [string, string][] = [['replacesIntentId', 'i']];
    for (const f of fields)
      if (f.kind === 'hidden') pairs.push([f.name, f.value]);
      else if (f.kind === 'checkbox' && f.defaultChecked) pairs.push([f.name, 'true']);
    expect(body(pairs)).toMatchObject({ testRepair: true, repositoryChangeRequired: true });
    expect(body(pairs)).not.toHaveProperty('publishOnlyIfGreen');
    // A new authorization opens with every box clear.
    expect(
      intentTermFields(null, true).some((f) => f.kind === 'checkbox' && f.defaultChecked),
    ).toBe(false);
  });

  it('the help shows the stored value and what keeping or clearing it does', () => {
    expect(repositoryChangeIntentHelp(true)).toMatch(
      /requires a repository change now\. Leave it ticked to keep that; untick it to turn the requirement off/,
    );
    expect(repositoryChangeIntentHelp(false)).toMatch(/does not require a repository change now/);
    expect(repositoryChangeIntentHelp(null)).toBe(REPOSITORY_CHANGE_HELP);
  });
});

describe('Renew (ADR-0190)', () => {
  it('sends only the pending intent and a new expiry, whatever else the form carries', () => {
    const fd = new FormData();
    fd.set('intentId', RUN);
    fd.set('expiresInDays', '7');
    fd.set('agentId', 'someone-else');
    fd.set('testRepair', 'true');
    const now = Date.parse('2026-11-29T12:00:00Z');
    expect(renewIntentRequest(fd, now)).toEqual({
      intentId: RUN,
      expiresAt: '2026-12-06T12:00:00.000Z',
    });
  });

  it('lists every kept term, the files, or a clean start', () => {
    const base = {
      agentName: 'Ada',
      testRepair: false,
      publishOnlyIfGreen: false,
      repositoryChangeRequired: false,
      startFrom: null,
    };
    expect(renewalTerms(base, false)).toEqual(['Ada runs it.']);
    expect(renewalTerms(base, true)).toEqual([
      'Ada runs it.',
      'It starts clean from the default branch.',
    ]);
    expect(
      renewalTerms(
        {
          ...base,
          testRepair: true,
          publishOnlyIfGreen: true,
          repositoryChangeRequired: true,
          startFrom: { ...stored, baseSha: 'b'.repeat(40) },
        },
        true,
      ),
    ).toEqual([
      'Ada runs it.',
      'It may repair one failing final test.',
      'It publishes only if the final tests pass.',
      'It must change the repository.',
      `It starts from run ${RUN.slice(0, 8)}’s files at base commit ${'b'.repeat(12)}.`,
    ]);
  });
});
