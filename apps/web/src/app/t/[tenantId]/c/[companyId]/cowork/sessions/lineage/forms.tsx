'use client';

import { useId, useRef, useState, useTransition } from 'react';
import type { DisclosurePreview, ForkPreview } from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import { discloseAction, forkAction, previewDisclosureAction } from './actions';

/**
 * Cowork 14f (ADR-0244): confirm a reviewed fork, and review then confirm an @@ excerpt. The
 * request ID is chosen once per review, so a retry or double click never creates twice. A refusal
 * keeps everything typed; a stale review is re-reviewed, never silently applied.
 */
export function ForkConfirm({
  tenantId,
  companyId,
  sessionId,
  preview,
}: {
  tenantId: string;
  companyId: string;
  sessionId: string;
  preview: ForkPreview;
}) {
  const uid = useId();
  const [title, setTitle] = useState(preview.suggestedTitle);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const request = useRef(crypto.randomUUID());
  const status = useRef<HTMLDivElement>(null);
  const confirm = () =>
    start(async () => {
      setError(null);
      const r = await forkAction(tenantId, companyId, sessionId, {
        clientRequestId: request.current,
        messageId: preview.parent.messageId,
        messageSequence: preview.parent.sequence,
        prefixDigest: preview.prefixDigest,
        reviewDigest: preview.reviewDigest,
        title,
      });
      if (r && !r.ok) {
        setError(r.error);
        status.current?.focus();
      }
    });
  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        confirm();
      }}
    >
      <div className="field">
        <label htmlFor={`${uid}-title`}>Title of the new conversation</label>
        <input
          id={`${uid}-title`}
          value={title}
          maxLength={200}
          required
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={pending || title.trim() === ''}>
          {pending ? 'Forking…' : 'Fork into a private conversation'}
        </Button>
        <span className="text-[13px] text-muted-foreground">
          Only you will be in it. The original conversation does not change.
        </span>
      </div>
      <div ref={status} tabIndex={-1} role="status" aria-live="polite" className="outline-none">
        {error && <p className="notice error m-0">{error}</p>}
      </div>
    </form>
  );
}

export type Destination = { id: string; title: string };

export function ShareExcerpt({
  tenantId,
  companyId,
  sessionId,
  messageId,
  body,
  destinations,
}: {
  tenantId: string;
  companyId: string;
  sessionId: string;
  messageId: string;
  body: string;
  destinations: Destination[];
}) {
  const uid = useId();
  const [excerpt, setExcerpt] = useState(body);
  const [dest, setDest] = useState(destinations[0]?.id ?? '');
  const [review, setReview] = useState<DisclosurePreview | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const request = useRef(crypto.randomUUID());
  const status = useRef<HTMLDivElement>(null);
  const changed = () => {
    setReview(null);
    setDone(null);
  };
  const say = (e: string | null) => {
    setError(e);
    status.current?.focus();
  };
  const preview = () =>
    start(async () => {
      setError(null);
      const r = await previewDisclosureAction(tenantId, sessionId, {
        messageId,
        excerpt,
        destination: { kind: 'session', sessionId: dest },
      });
      if (!r.ok) return say(r.error);
      request.current = crypto.randomUUID();
      setReview(r.data);
      status.current?.focus();
    });
  const confirm = (v: DisclosurePreview) =>
    start(async () => {
      setError(null);
      const r = await discloseAction(tenantId, companyId, sessionId, {
        clientRequestId: request.current,
        messageId,
        excerpt,
        destination: { kind: 'session', sessionId: v.destination.sessionId },
        recipientRevision: v.destination.recipientRevision,
        expiresAt: v.expiresAt,
        reviewDigest: v.reviewDigest,
      });
      if (!r.ok) {
        // A stale or expired review is never applied: the text stays, the review goes.
        if (r.status === 412) setReview(null);
        return say(r.error);
      }
      setReview(null);
      setDone(r.data.disclosure.destination.sessionId);
      status.current?.focus();
    });

  if (destinations.length === 0)
    return (
      <p className="notice m-0" role="status">
        No other conversation in this project is open to you, so there is nowhere to share to.
      </p>
    );
  return (
    <div className="grid gap-4">
      <div className="field">
        <label htmlFor={`${uid}-dest`}>Share into</label>
        <select
          id={`${uid}-dest`}
          value={dest}
          onChange={(e) => {
            changed();
            setDest(e.target.value);
          }}
        >
          {destinations.map((d) => (
            <option key={d.id} value={d.id}>
              {d.title}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={`${uid}-excerpt`}>Text to share (keep only what they need)</label>
        <textarea
          id={`${uid}-excerpt`}
          rows={6}
          maxLength={4000}
          value={excerpt}
          onChange={(e) => {
            changed();
            setExcerpt(e.target.value);
          }}
          aria-describedby={`${uid}-excerpt-hint`}
        />
        <p id={`${uid}-excerpt-hint`} className="m-0 text-[13px] text-muted-foreground">
          Delete text around the part to share; what remains must appear in the message exactly.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          onClick={preview}
          disabled={pending || excerpt.trim() === '' || !dest}
        >
          {pending && !review ? 'Reviewing…' : 'Review what will be shared'}
        </Button>
        <span className="text-[13px] text-muted-foreground">Reviewing shares nothing.</span>
      </div>
      <div ref={status} tabIndex={-1} role="status" aria-live="polite" className="outline-none">
        {error && <p className="notice error m-0">{error}</p>}
        {done && (
          <p className="notice m-0">
            Shared once. It appears in that conversation as your message, marked as shared from
            here.{' '}
            <a href={`/t/${tenantId}/c/${companyId}/cowork/sessions/${encodeURIComponent(done)}`}>
              Open that conversation
            </a>
          </p>
        )}
        {review && (
          <section className="grid gap-3" aria-label="What will be shared">
            <h2 className="m-0 text-base font-semibold">
              Into “{review.destination.title}” ({review.destination.projectName})
            </h2>
            <blockquote className="m-0 whitespace-pre-wrap border-l-2 border-border pl-3 [overflow-wrap:anywhere]">
              {review.excerpt}
            </blockquote>
            <p className="m-0 text-sm">
              {review.destination.recipients.length} people can read it there. It cannot be shared
              onward from there. This review expires at{' '}
              <time dateTime={review.expiresAt}>
                {new Date(review.expiresAt).toLocaleTimeString()}
              </time>
              .
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" onClick={() => confirm(review)} disabled={pending}>
                {pending ? 'Sharing…' : 'Share exactly this'}
              </Button>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
