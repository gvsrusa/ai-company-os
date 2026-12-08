import { describe, expect, it } from 'vitest';
import {
  SessionAppend,
  SessionAttachmentRef,
  SessionDraftSave,
  SessionMessagesQuery,
  SessionRecentQuery,
  interveningAfter,
  type SessionMessagePage,
} from './cowork-sessions.js';

const id = '0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b';
const other = '1c9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b';

describe('Cowork session contracts (ADR-0228)', () => {
  it('accepts an append with a client ID, expected revision, text and distinct references', () => {
    const ok = SessionAppend.parse({
      clientMessageId: id,
      expectedRevision: 0,
      body: 'Plan the export work',
      references: [
        { kind: 'task', id },
        { kind: 'run', id: other },
      ],
    });
    expect(ok.references).toHaveLength(2);
  });

  it('refuses blank text, duplicate or unknown references, extra keys and negative revisions', () => {
    const base = { clientMessageId: id, expectedRevision: 1, body: 'x' };
    for (const bad of [
      { ...base, body: '   ' },
      { ...base, body: 'x'.repeat(20_001) },
      { ...base, expectedRevision: -1 },
      { ...base, references: [{ kind: 'folder', id }] },
      {
        ...base,
        references: [
          { kind: 'task', id },
          { kind: 'task', id: id.toUpperCase() },
        ],
      },
      { ...base, references: Array.from({ length: 11 }, () => ({ kind: 'task', id })) },
      { ...base, startRun: true },
    ])
      expect(SessionAppend.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(false);
  });

  it('discloses a title only for a retained reference', () => {
    expect(
      SessionAttachmentRef.safeParse({
        kind: 'task',
        id,
        status: 'retained',
        title: 'Rank markets',
        state: 'ready',
      }).success,
    ).toBe(true);
    expect(
      SessionAttachmentRef.safeParse({
        kind: 'task',
        id,
        status: 'inaccessible',
        title: null,
        state: null,
      }).success,
    ).toBe(true);
    expect(
      SessionAttachmentRef.safeParse({
        kind: 'task',
        id,
        status: 'inaccessible',
        title: 'Hidden name',
        state: null,
      }).success,
    ).toBe(false);
  });

  it('keeps query and draft shapes strict', () => {
    expect(SessionRecentQuery.parse({}).limit).toBe(20);
    expect(SessionRecentQuery.safeParse({ limit: '51' }).success).toBe(false);
    expect(SessionMessagesQuery.parse({ after: '3' }).after).toBe(3);
    expect(SessionMessagesQuery.safeParse({ after: '3', cursor: 'abc' }).success).toBe(false);
    expect(
      SessionDraftSave.safeParse({ body: '', clientMessageId: id, baseRevision: 0 }).success,
    ).toBe(true);
  });

  it('shows only the unseen messages after a stale append and the revision to resend against', () => {
    const msg = (sequence: number) => ({
      id,
      sessionId: id,
      sequence,
      authorId: id,
      clientMessageId: id,
      body: `m${sequence}`,
      contentDigest: 'sha256:' + 'a'.repeat(64),
      createdAt: '2026-12-07T10:00:00.000Z',
      references: [],
    });
    const page: SessionMessagePage = {
      sessionId: id,
      revision: 4,
      items: [msg(2), msg(3), msg(4)],
      olderCursor: null,
      hasNewer: false,
    };
    const r = interveningAfter(2, page);
    expect(r.unseen.map((m) => m.sequence)).toEqual([3, 4]);
    expect(r.nextExpectedRevision).toBe(4);
  });
});
