'use server';

import { randomUUID } from 'node:crypto';
import { redirect, unstable_rethrow } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  CoworkSessionCreated,
  SessionAppended,
  SessionDraft,
  SessionMessagePage,
  type SessionMessage,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { confirmed, fromProblem, text, type FormState } from '@/server/forms';
import { appendOutcome, parseReferences } from './model';

const Nothing = z.null();

const base = (tenantId: string, companyId: string) =>
  `/t/${tenantId}/c/${companyId}/cowork/sessions`;

/**
 * Starts a session in one project. The form's idempotency key is the client session ID: a retry
 * after a lost answer returns the same session; a refusal rotates it.
 */
export async function createSessionAction(
  tenantId: string,
  companyId: string,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { title: text(fd, 'title'), projectId: text(fd, 'projectId') };
  const key = text(fd, 'idempotencyKey');
  let r;
  try {
    r = await api(
      CoworkSessionCreated,
      `/v1/projects/${encodeURIComponent(values.projectId)}/cowork-sessions`,
      {
        method: 'POST',
        tenantId,
        body: { title: values.title.trim(), clientSessionId: key },
        canWriteCookies: true,
      },
    );
  } catch (e) {
    unstable_rethrow(e);
    return {
      nextKey: key, // the same request again: at most one session is created
      error: 'No answer came back, so the session may exist. Start it again: at most one is made.',
      values,
    };
  }
  if (!r.ok) return { ...fromProblem(r.problem, values), nextKey: randomUUID() };
  revalidatePath(base(tenantId, companyId));
  redirect(`${base(tenantId, companyId)}/${encodeURIComponent(r.data.session.id)}`);
}

/**
 * The composer's state. `clientMessageId` is kept until the message is sent, so a retry after a
 * lost answer cannot send it twice. After a stale send, `stale` carries the messages the person
 * has not seen and the revision the next send is checked against; their text is kept.
 */
export type SendState = FormState & {
  clientMessageId: string;
  expectedRevision: number;
  refs: string[];
  stale?: { unseen: SessionMessage[]; revision: number };
  gone?: boolean;
  draftRevision: number;
};

const refValues = (fd: FormData) =>
  fd.getAll('ref').filter((v): v is string => typeof v === 'string');

/** The state without the previous answer's messages, so each answer shows only its own. */
function settled(s: SendState): SendState {
  const rest: SendState = { ...s };
  delete rest.error;
  delete rest.done;
  delete rest.fieldErrors;
  delete rest.stale;
  return rest;
}

/** Keeps the person's text as a draft, so it can be recovered after leaving the page. */
async function keep(
  tenantId: string,
  sessionId: string,
  s: SendState,
  body: string,
  refs: string[],
  baseRevision: number,
): Promise<number> {
  const r = await api(SessionDraft, `/v1/cowork-sessions/${encodeURIComponent(sessionId)}/draft`, {
    method: 'PUT',
    tenantId,
    ifMatch: s.draftRevision,
    body: {
      body,
      clientMessageId: s.clientMessageId,
      baseRevision,
      references: parseReferences(refs),
    },
    canWriteCookies: true,
  }).catch((e: unknown) => {
    unstable_rethrow(e);
    return null;
  });
  return r?.ok ? r.data.revision : s.draftRevision;
}

export async function sendMessageAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  prev: SendState,
  fd: FormData,
): Promise<SendState> {
  const body = text(fd, 'body');
  const refs = refValues(fd);
  const values = { body };
  const keepState: SendState = { ...settled(prev), refs, values };
  if (!body.trim())
    return { ...keepState, fieldErrors: { body: 'Write a message before sending it.' } };
  const s$ = `/v1/cowork-sessions/${encodeURIComponent(sessionId)}`;
  let r;
  try {
    r = await api(SessionAppended, `${s$}/messages`, {
      method: 'POST',
      tenantId,
      body: {
        clientMessageId: prev.clientMessageId,
        expectedRevision: prev.expectedRevision,
        body,
        references: parseReferences(refs),
      },
      canWriteCookies: true,
    });
  } catch (e) {
    unstable_rethrow(e);
    return {
      ...keepState,
      error:
        'No answer came back, so your message may already be in the session. Send again: the same message is sent, and it appears once.',
    };
  }
  const outcome = r.ok ? appendOutcome(r.status) : appendOutcome(r.status, r.problem.code);
  if (r.ok) {
    revalidatePath(`${base(tenantId, companyId)}/${sessionId}`);
    return {
      clientMessageId: randomUUID(),
      expectedRevision: r.data.session.revision,
      refs: [],
      values: { body: '' },
      draftRevision: 0,
      done: outcome === 'replayed' ? 'Your message was already sent; it is shown once.' : 'Sent.',
    };
  }
  if (outcome === 'gone')
    // Access is gone: nothing of the session, including the person's text, stays on screen.
    return {
      clientMessageId: randomUUID(),
      expectedRevision: 0,
      refs: [],
      values: { body: '' },
      draftRevision: 0,
      gone: true,
      error: 'This session is no longer available to you. Nothing was sent.',
    };
  if (outcome === 'stale') {
    const draftRevision = await keep(tenantId, sessionId, prev, body, refs, prev.expectedRevision);
    const page = await api(
      SessionMessagePage,
      `${s$}/messages?after=${prev.expectedRevision}&limit=100`,
      { tenantId },
    ).catch(() => null);
    const unseen = page?.ok ? page.data.items : [];
    const revision = page?.ok ? page.data.revision : prev.expectedRevision;
    return {
      ...keepState,
      draftRevision,
      stale: { unseen, revision },
      // The next send is checked against what is shown now, once the person sends again.
      expectedRevision: revision,
      error:
        'New messages arrived while you were writing, so yours was not sent. Read them below; your text is kept. Send again when you are ready.',
    };
  }
  if (outcome === 'reused')
    return {
      ...keepState,
      clientMessageId: randomUUID(),
      error:
        'This message was already sent with different text. The original stands; send again to add yours as a new message.',
    };
  return { ...keepState, ...fromProblem(r.problem, values) };
}

export async function saveDraftAction(
  tenantId: string,
  sessionId: string,
  prev: SendState,
  fd: FormData,
): Promise<SendState> {
  const body = text(fd, 'body');
  const refs = refValues(fd);
  const r = await api(SessionDraft, `/v1/cowork-sessions/${encodeURIComponent(sessionId)}/draft`, {
    method: 'PUT',
    tenantId,
    ifMatch: prev.draftRevision,
    body: {
      body,
      clientMessageId: prev.clientMessageId,
      baseRevision: prev.expectedRevision,
      references: parseReferences(refs),
    },
    canWriteCookies: true,
  });
  if (!r.ok) {
    if (r.status === 412)
      return {
        ...prev,
        refs,
        values: { body },
        error:
          'Your draft was saved from another tab since. Reload the page to see it; this text is still here.',
      };
    if (r.status === 404)
      return {
        ...prev,
        refs: [],
        values: { body: '' },
        gone: true,
        error: 'This session is no longer available to you.',
      };
    return { ...prev, refs, ...fromProblem(r.problem, { body }) };
  }
  return {
    ...settled(prev),
    refs,
    values: { body },
    draftRevision: r.data.revision,
    done: 'Draft saved.',
  };
}

export async function deleteSessionAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  if (!confirmed(fd))
    return {
      confirm:
        'Delete this session? It disappears for you now and its messages and draft are purged. This cannot be undone.',
    };
  const r = await api(Nothing, `/v1/cowork-sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
    tenantId,
    canWriteCookies: true,
  });
  if (!r.ok && r.status !== 404) return fromProblem(r.problem, {});
  revalidatePath(base(tenantId, companyId));
  redirect(base(tenantId, companyId));
}
