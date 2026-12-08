import { describe, expect, it } from 'vitest';
import {
  DraftQueueCreate,
  DraftQueueOrder,
  DraftQueueSubmit,
  DraftQueueUpdate,
  InterjectionCreate,
  QueuedDraft,
  RunInterjectionAcknowledge,
  isUnsent,
} from './session-draft-queue.js';

const digest = `sha256:${'a'.repeat(64)}`;
const uuid = '0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b';
const other = '1b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b';
const identity = { sessionId: uuid, turnId: other, runId: uuid, toolRevision: digest };

describe('session draft queue contracts (14d)', () => {
  it('accepts queued sends, commands and interjections', () => {
    const base = { clientSendId: uuid, expectedRevision: 0, body: 'Then chart it.' };
    expect(DraftQueueCreate.parse({ ...base, deliveryMode: 'queue' }).deliveryMode).toBe('queue');
    expect(
      DraftQueueCreate.parse({
        ...base,
        deliveryMode: 'queue',
        command: { name: 'run', taskId: uuid, agentId: other },
      }).command?.name,
    ).toBe('run');
    expect(
      DraftQueueCreate.parse({ ...base, deliveryMode: 'interject', target: identity }).target,
    ).toEqual(identity);
  });

  it('refuses incoherent, blank or unknown input', () => {
    const base = { clientSendId: uuid, expectedRevision: 0, body: 'x' };
    for (const bad of [
      { ...base, deliveryMode: 'interject' },
      { ...base, deliveryMode: 'interject', target: null },
      {
        ...base,
        deliveryMode: 'interject',
        target: identity,
        command: { name: 'run', taskId: uuid, agentId: uuid },
      },
      { ...base, deliveryMode: 'queue', target: identity },
      {
        ...base,
        deliveryMode: 'queue',
        pins: [{ rootHandle: uuid, manifestId: uuid, entryId: 'e' }],
      },
      { ...base, deliveryMode: 'queue', body: '   ' },
      { ...base, deliveryMode: 'later' },
      { ...base, deliveryMode: 'queue', userId: uuid },
      { ...base, deliveryMode: 'interject', target: { ...identity, toolRevision: 'x' } },
    ])
      expect(DraftQueueCreate.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('needs a change, a once-only order and digests where they bind', () => {
    expect(DraftQueueUpdate.safeParse({}).success).toBe(false);
    expect(DraftQueueUpdate.parse({ target: null }).target).toBeNull();
    expect(DraftQueueOrder.safeParse({ expectedRevision: 1, order: [uuid, uuid] }).success).toBe(
      false,
    );
    expect(DraftQueueOrder.parse({ expectedRevision: 1, order: [uuid, other] }).order).toHaveLength(
      2,
    );
    expect(
      DraftQueueSubmit.safeParse({ expectedRevision: 1, effectDigest: 'sha256:x' }).success,
    ).toBe(false);
    expect(
      InterjectionCreate.safeParse({ clientSendId: uuid, body: 'x', runId: uuid }).success,
    ).toBe(false);
    expect(
      RunInterjectionAcknowledge.safeParse({
        payloadDigest: digest,
        outcome: 'delivered',
        reason: 'no',
      }).success,
    ).toBe(false);
    expect(
      RunInterjectionAcknowledge.parse({
        payloadDigest: digest,
        outcome: 'rejected',
        reason: 'busy',
      }).outcome,
    ).toBe('rejected');
  });

  it('parses a stored draft and tells unsent ones apart', () => {
    const d = QueuedDraft.parse({
      id: uuid,
      sessionId: uuid,
      position: 1,
      revision: 2,
      clientSendId: other,
      body: 'Also check totals.',
      deliveryMode: 'interject',
      target: identity,
      targetState: 'running',
      command: null,
      pins: [],
      payloadDigest: digest,
      state: 'outcome_unknown',
      turnId: null,
      messageId: null,
      acknowledgementId: null,
      failure: { code: 'session_interjection_outcome_unknown', detail: 'It may have been seen.' },
      createdAt: '2026-12-08T10:00:00.000Z',
      updatedAt: '2026-12-08T10:00:00.000Z',
      submittedAt: '2026-12-08T10:00:00.000Z',
      acknowledgedAt: null,
    });
    expect(isUnsent(d)).toBe(false);
    expect(isUnsent({ state: 'failed' })).toBe(true);
    expect(isUnsent({ state: 'queued' })).toBe(true);
    expect(isUnsent({ state: 'acknowledged' })).toBe(false);
  });
});
