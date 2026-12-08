'use client';

import { useActionState, useId } from 'react';
import { SESSION_BODY_MAX } from '@aicos/contracts';
import { Field, FormError, Submit, useFocusInvalid } from '@/components/fields';
import { Button } from '@/components/ui/button';
import { saveDraftAction, sendMessageAction, type SendState } from './actions';

export interface ReferenceOption {
  /** `kind:id` */
  value: string;
  label: string;
}

/**
 * Cowork 14 (ADR-0228): write to one session. The client message ID is kept until the message is
 * sent, so a retry after a lost answer appears once. When others wrote first the message is not
 * sent: the new messages are shown here, the text and references are kept (and saved as the
 * person's draft), and only a second, deliberate Send goes out. Folders cannot be attached: no
 * private folder path is qualified on this deployment.
 */
export function SessionComposer({
  tenantId,
  companyId,
  sessionId,
  initial,
  options,
  foldersReason,
  canWrite,
  staleDraft,
}: {
  tenantId: string;
  companyId: string;
  sessionId: string;
  initial: SendState;
  options: ReferenceOption[];
  foldersReason: string;
  canWrite: boolean;
  /** Messages arrived after the recovered draft was written. */
  staleDraft: boolean;
}) {
  const id = useId();
  const [state, act] = useActionState(
    async (prev: SendState, fd: FormData): Promise<SendState> =>
      fd.get('intent') === 'draft'
        ? saveDraftAction(tenantId, sessionId, prev, fd)
        : sendMessageAction(tenantId, companyId, sessionId, prev, fd),
    initial,
  );
  const focusRef = useFocusInvalid(state);
  if (!canWrite)
    return (
      <p className="notice m-0" role="status">
        Read-only: writing in a session needs an owner, admin or member role.
      </p>
    );
  if (state.gone)
    return (
      <p className="notice error m-0" role="alert">
        {state.error} Reload to see the sessions you can open.
      </p>
    );
  const picked = new Set(state.refs);
  return (
    <form
      ref={focusRef}
      action={act}
      noValidate
      aria-labelledby={`${id}-title`}
      className="stack"
      // Keyed by the result so the kept text and references are what the fields show.
      key={`${state.clientMessageId}:${state.expectedRevision}:${state.done ?? ''}`}
    >
      <h2 id={`${id}-title`} className="sr-only">
        Write in this session
      </h2>
      <FormError message={state.error} />
      {staleDraft && !state.stale && !state.done && (
        <p className="notice m-0" role="status">
          Your recovered draft was written before the latest messages above. Read them first; if
          anything else arrived, sending shows it to you before your message goes out.
        </p>
      )}
      {state.stale && state.stale.unseen.length > 0 && (
        <section aria-labelledby={`${id}-new`} className="grid gap-1 border-l-2 border-person pl-3">
          <h3 id={`${id}-new`} className="m-0 text-sm font-semibold">
            Arrived while you were writing ({state.stale.unseen.length})
          </h3>
          <ol className="m-0 grid list-none gap-2 p-0">
            {state.stale.unseen.map((m) => (
              <li key={m.id} className="[overflow-wrap:anywhere] whitespace-pre-wrap">
                <span className="text-muted-foreground tabular-nums">#{m.sequence} </span>
                {m.body}
              </li>
            ))}
          </ol>
        </section>
      )}
      {state.done && (
        <p className="m-0 text-sm text-muted-foreground" role="status">
          {state.done}
        </p>
      )}
      <Field
        id={`${id}-body`}
        name="body"
        label="Message"
        help={`Text only, up to ${SESSION_BODY_MAX.toLocaleString('en-US')} characters. Sending records it in this session; nothing runs.`}
        multiline
        required
        maxLength={SESSION_BODY_MAX}
        defaultValue={state.values?.body}
        error={state.fieldErrors?.body}
      />
      {options.length > 0 && (
        <fieldset className="grid gap-1">
          <legend className="text-sm font-medium">Reference records (optional)</legend>
          <p className="m-0 text-sm text-muted-foreground">
            A reference points at the record; it never starts or resumes work.
          </p>
          {options.map((o) => (
            <label
              key={o.value}
              className="flex items-start gap-2 text-sm [overflow-wrap:anywhere]"
            >
              <input
                type="checkbox"
                name="ref"
                value={o.value}
                defaultChecked={picked.has(o.value)}
              />
              {o.label}
            </label>
          ))}
        </fieldset>
      )}
      <p className="m-0 text-sm text-muted-foreground">Folders: {foldersReason}</p>
      <div className="flex flex-wrap gap-2">
        <Submit pending="Sending…">{state.stale ? 'Send after reading' : 'Send'}</Submit>
        <Button type="submit" name="intent" value="draft" variant="outline" size="lg">
          Save draft
        </Button>
      </div>
    </form>
  );
}
