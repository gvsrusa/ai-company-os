import { describe, expect, it } from 'vitest';
import type { SessionLineage } from '@aicos/contracts';
import { failure, marksFor, originLine, otherEnd } from './model';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = '2026-12-08T10:00:00.000Z';

describe('lineage model', () => {
  it('names every refusal and says nothing happened', () => {
    expect(failure(404, undefined, undefined)).toMatch(/no longer available/);
    expect(failure(412, 'session_fork_review_stale', undefined)).toMatch(/Nothing was created/);
    expect(failure(409, 'session_disclosure_forwarding_refused', undefined)).toMatch(
      /cannot be shared again/,
    );
    expect(failure(412, 'session_disclosure_review_expired', undefined)).toMatch(/expired/);
    expect(failure(403, 'forbidden', undefined)).toMatch(/Your role/);
    expect(failure(500, undefined, 'Boom')).toBe('Boom');
  });

  it('never names a parent the reader cannot read', () => {
    const origin = {
      kind: 'fork' as const,
      parent: { sessionId: id(1), title: null, readable: false, messageId: id(2), sequence: 3 },
      prefixDigest: `sha256:${'a'.repeat(64)}`,
      pins: [],
      referencesDropped: 2,
      createdBy: id(3),
      createdAt: at,
    };
    expect(originLine(origin)).toBe(
      'Forked from a conversation you can no longer read at message #3. 2 references you could not read were left out.',
    );
    expect(originLine(null)).toBeNull();
  });

  it('splits marks by message and hides unreadable ends', () => {
    const mark = (n: number, readable: boolean) => ({
      disclosureId: id(n),
      messageId: id(9),
      actorId: id(3),
      other: readable ? { sessionId: id(5), title: 'Launch', readable, messageId: id(6) } : null,
      deliveredAt: at,
    });
    const lineage: SessionLineage = {
      sessionId: id(1),
      origin: null,
      received: [mark(1, false)],
      sent: [mark(2, true), { ...mark(3, true), messageId: id(8) }],
    };
    const m = marksFor(lineage, id(9));
    expect(m.received).toHaveLength(1);
    expect(m.sent.map((x) => x.disclosureId)).toEqual([id(2)]);
    expect(otherEnd(m.received[0]!)).toBe('a conversation you cannot read');
    expect(otherEnd(m.sent[0]!)).toBe('“Launch”');
    expect(marksFor(null, id(9))).toEqual({ received: [], sent: [] });
  });
});
