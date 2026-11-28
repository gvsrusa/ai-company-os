import { describe, expect, it } from 'vitest';
import type { Problem } from '@aicos/contracts';
import { fromProblem } from './forms';

const problem = (errors: Problem['errors']): Problem => ({
  type: 'urn:aicos:problem:validation_failed',
  title: 'Bad Request',
  status: 400,
  code: 'validation_failed',
  detail: 'The request body is invalid.',
  correlationId: 'c',
  errors,
});

describe('fromProblem', () => {
  it('keys nested API paths by the form field they belong to', () => {
    const s = fromProblem(problem([{ path: 'blockedTaskIds.0', message: 'Invalid UUID' }]), {
      blockedTaskIds: 'x',
      title: 't',
    });
    expect(s.fieldErrors).toEqual({ blockedTaskIds: 'Choose one of the options.' });
    expect(s.error).toBe('Fix the highlighted fields and try again.');
  });

  it('reports an error no field can show at the form level instead of dropping it', () => {
    const s = fromProblem(
      problem([{ path: 'config.baseUrl', message: 'Too small: expected array to have >=1 items' }]),
      { title: 't' },
    );
    expect(s.fieldErrors).toEqual({});
    expect(s.error).toBe('Choose or add at least one.');
  });
});
