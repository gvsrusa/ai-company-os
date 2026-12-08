import { describe, expect, it } from 'vitest';
import { BROWSER_SESSION_STATES } from '@aicos/contracts';
import { STATE_TEXT, STATE_TONE, receiptText } from './model';

describe('browser session wording', () => {
  it('names every state distinctly', () => {
    const words = BROWSER_SESSION_STATES.map((s) => STATE_TEXT[s]);
    expect(new Set(words).size).toBe(BROWSER_SESSION_STATES.length);
    for (const s of BROWSER_SESSION_STATES) expect(STATE_TONE[s]).toBeTruthy();
  });

  it('reports the worker’s cleanup result, not an assumption', () => {
    const base = {
      kind: 'clear' as const,
      generation: 2,
      requestedBy: '11111111-1111-4111-8111-111111111111',
      requestedAt: '2026-12-08T10:00:00.000Z',
      profileDisposed: null,
      runtime: null,
      reason: null,
      confirmedAt: null,
    };
    expect(receiptText({ ...base, disposition: 'pending' })).toBe(
      'Clear data: waiting for the worker to confirm',
    );
    expect(receiptText({ ...base, disposition: 'cleanup_unconfirmed' })).toContain('quarantined');
  });
});
