'use server';
import { TeamMailMessage } from '@aicos/contracts';
import { revalidatePath } from 'next/cache';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

const enc = encodeURIComponent;
const mailPath = (t: string, o: string) => `/t/${t}/o/${o}/team/mail`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ADR-0230: send one message from an assignment the person acts for to another assignment of the
 * same applied plan. The client message id is fixed when the form renders, so a retried submit
 * returns the original delivery instead of sending twice.
 */
export async function sendTeamMailAction(
  tenantId: string,
  objectiveId: string,
  draftId: string,
  clientMessageId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    senderKey: text(fd, 'senderKey'),
    recipientKey: text(fd, 'recipientKey'),
    body: text(fd, 'body'),
    artifactId: text(fd, 'artifactId').trim(),
  };
  if (values.artifactId && !UUID.test(values.artifactId))
    return {
      fieldErrors: { artifactId: 'Paste an artifact id (a UUID), or leave it empty.' },
      values,
    };
  const r = await api(TeamMailMessage, `/v1/objectives/${enc(objectiveId)}/team-mail`, {
    method: 'POST',
    tenantId,
    canWriteCookies: true,
    body: {
      draftId,
      senderKey: values.senderKey,
      recipientKey: values.recipientKey,
      clientMessageId,
      body: values.body,
      ...(values.artifactId
        ? { attachments: [{ kind: 'artifact', artifactId: values.artifactId.toLowerCase() }] }
        : {}),
    },
  });
  revalidatePath(mailPath(tenantId, objectiveId));
  if (!r.ok) return fromProblem(r.problem, values);
  return {
    done:
      r.data.delivery.state === 'delivered'
        ? `Delivered to ${r.data.recipient.assignment.title ?? r.data.recipient.assignment.key}.`
        : 'Recorded, but not delivered: that assignment is closed or held by nobody.',
  };
}

/** Confirm receipt of one delivered message. It starts, charges and approves nothing. */
export async function acknowledgeTeamMailAction(
  tenantId: string,
  objectiveId: string,
  messageId: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(TeamMailMessage, `/v1/team-mail/${enc(messageId)}/acknowledgement`, {
    method: 'POST',
    tenantId,
    body: {},
    canWriteCookies: true,
  });
  revalidatePath(mailPath(tenantId, objectiveId));
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: 'Receipt confirmed.' };
}

/** The sender withdraws one attachment; the message and its delivery stay as they were. */
export async function revokeTeamMailAttachmentAction(
  tenantId: string,
  objectiveId: string,
  messageId: string,
  position: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const reason = text(fd, 'reason');
  const r = await api(
    TeamMailMessage,
    `/v1/team-mail/${enc(messageId)}/attachments/${position}/revocation`,
    { method: 'POST', tenantId, body: { reason }, canWriteCookies: true },
  );
  revalidatePath(mailPath(tenantId, objectiveId));
  if (!r.ok) return fromProblem(r.problem, { reason });
  return { done: 'Attachment revoked. The recipient can no longer open it.' };
}
