import { describe, expect, it } from 'vitest';
import {
  TeamMailAttachmentRef,
  TeamMailMailboxQuery,
  TeamMailMessage,
  TeamMailRevoke,
  TeamMailSend,
} from './index.js';

const id = () => crypto.randomUUID();
const digest = `sha256:${'a'.repeat(64)}`;
const send = (over: Record<string, unknown> = {}) =>
  TeamMailSend.safeParse({
    draftId: id(),
    senderKey: 'schema',
    recipientKey: 'api',
    clientMessageId: 'msg-00000001',
    body: 'Use the v2 schema.',
    ...over,
  }).success;

describe('team mail contracts', () => {
  it('addresses another assignment of the plan with a bounded body', () => {
    expect(send()).toBe(true);
    expect(send({ recipientKey: 'schema' })).toBe(false);
    expect(send({ body: '   ' })).toBe(false);
    expect(send({ body: 'x'.repeat(8001) })).toBe(false);
    expect(send({ clientMessageId: 'short' })).toBe(false);
    expect(send({ clientMessageId: 'has space ok?' })).toBe(false);
    expect(send({ senderKey: 'Schema' })).toBe(false);
    expect(send({ employeeId: id() })).toBe(false);
    expect(send({ relatedApprovalId: null })).toBe(true);
  });

  it('references only artifacts and run-file writes, at most five', () => {
    expect(TeamMailAttachmentRef.safeParse({ kind: 'artifact', artifactId: id() }).success).toBe(
      true,
    );
    expect(TeamMailAttachmentRef.safeParse({ kind: 'run_file', runId: id(), seq: 3 }).success).toBe(
      true,
    );
    for (const bad of [
      { kind: 'run_file', runId: id(), seq: 0 },
      { kind: 'artifact', artifactId: id(), path: 'a.md' },
      { kind: 'private_pin', pinId: id() },
      { kind: 'artifact' },
    ])
      expect(TeamMailAttachmentRef.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    const six = Array.from({ length: 6 }, () => ({ kind: 'artifact', artifactId: id() }));
    expect(send({ attachments: six })).toBe(false);
    expect(send({ attachments: six.slice(0, 5) })).toBe(true);
  });

  it('parses the mailbox query strictly', () => {
    expect(TeamMailMailboxQuery.safeParse({ assignment: 'api', before: '7' }).success).toBe(true);
    expect(TeamMailMailboxQuery.safeParse({ before: '0' }).success).toBe(false);
    expect(TeamMailMailboxQuery.safeParse({ box: 'sent' }).success).toBe(false);
    expect(TeamMailRevoke.safeParse({ reason: '' }).success).toBe(false);
  });

  it('distinguishes delivery, receipt, authority and attachment access', () => {
    const message = {
      id: id(),
      objectiveId: id(),
      draftId: id(),
      projectId: id(),
      sender: {
        assignment: { key: 'schema', taskId: id(), title: 'Design the schema' },
        employee: { id: id(), name: 'Ada' },
        runId: null,
        actingPrincipal: { type: 'user', id: id() },
        authority: { kind: 'membership', mandateId: null, membershipVersion: 1, status: 'current' },
      },
      recipient: {
        assignment: { key: 'api', taskId: id(), title: 'Build the API' },
        employee: { id: id(), name: 'Ada' },
        runId: null,
        mandateId: null,
      },
      clientMessageId: 'msg-00000001',
      requestDigest: digest,
      sequence: 1,
      body: 'Use the v2 schema.',
      relatedApprovalId: null,
      sentAt: '2026-12-07T10:00:00.000Z',
      delivery: { state: 'delivered', reason: null, deliveredAt: '2026-12-07T10:00:00.000Z' },
      acknowledgement: null,
      status: 'delivered',
      attachments: [
        {
          position: 0,
          kind: 'run_file',
          artifactId: id(),
          runId: id(),
          seq: 4,
          path: 'docs/schema.md',
          revision: 'run:x@4',
          digest,
          sizeBytes: 10,
          contentType: 'text/plain; charset=utf-8',
          access: 'revoked',
          revocation: { at: '2026-12-07T10:01:00.000Z', reason: 'Superseded' },
        },
      ],
      viewer: { isRecipient: true, isSender: false, canAcknowledge: true, canRevoke: false },
    };
    expect(TeamMailMessage.safeParse(message).success).toBe(true);
    expect(TeamMailMessage.safeParse({ ...message, status: 'read' }).success).toBe(false);
    expect(
      TeamMailMessage.safeParse({
        ...message,
        delivery: { state: 'undelivered', reason: 'no_employee', deliveredAt: null },
        status: 'undelivered',
      }).success,
    ).toBe(true);
  });
});
