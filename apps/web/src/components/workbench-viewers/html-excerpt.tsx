'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  DISCLOSURE_EXCERPT_MAX,
  HTML_EXCERPT_RANGE_BLOCKS,
  type HtmlBlocksPage,
  type HtmlExcerptPreview,
} from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import {
  attachExcerptAction,
  listDestinationsAction,
  previewExcerptAction,
} from '@/app/workbench-viewer-actions';

type Block = HtmlBlocksPage['blocks'][number];

/** Inclusive range from the anchor to the active block, at most `HTML_EXCERPT_RANGE_BLOCKS`. */
export function rangeOf(anchor: number, active: number) {
  const start = Math.min(anchor, active);
  const end = Math.max(anchor, active);
  return { start, end: Math.min(end, start + HTML_EXCERPT_RANGE_BLOCKS - 1) };
}

const recipientsText = (r: HtmlExcerptPreview['destination']['recipients']) => {
  const others = r.filter((x) => x.role !== 'owner').length;
  return others === 0
    ? 'Only the owner of this conversation'
    : `The owner and ${others} ${others === 1 ? 'person' : 'people'} added to it`;
};

/**
 * Cowork 22e: select part of authorized HTML (shown only as its visible text, numbered blocks the
 * server derived), review exactly what would be attached and where, then attach it once to one
 * conversation as your own message. Attaching calls no model and starts no turn.
 */
export function HtmlExcerptSelector({
  tenantId,
  projectId,
  taskId,
  selection,
  blocks,
}: {
  tenantId: string;
  projectId: string;
  taskId: string;
  selection: Record<string, string>;
  blocks: Block[];
}) {
  const [anchor, setAnchor] = useState(0);
  const [active, setActive] = useState(0);
  const [dest, setDest] = useState('');
  const [dests, setDests] = useState<{ id: string; title: string }[] | null>(null);
  const [destError, setDestError] = useState('');
  const [preview, setPreview] = useState<HtmlExcerptPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const listRef = useRef<HTMLDivElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  /** One client request per reviewed preview, kept across retries of that preview. */
  const request = useRef<string | null>(null);
  const range = rangeOf(anchor, active);
  const uid = `hx-${taskId.slice(0, 8)}`;

  useEffect(() => {
    let live = true;
    void listDestinationsAction({ tenantId, projectId }).then((r) => {
      if (!live) return;
      if (r.ok) {
        setDests(r.items);
        setDest((d) => d || (r.items[0]?.id ?? ''));
      } else setDestError(r.message);
    });
    return () => {
      live = false;
    };
  }, [tenantId, projectId]);

  useEffect(() => {
    if (preview) confirmRef.current?.focus();
  }, [preview]);

  const backToList = () => listRef.current?.focus();

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    const last = blocks.length - 1;
    const to =
      e.key === 'ArrowDown'
        ? Math.min(active + 1, last)
        : e.key === 'ArrowUp'
          ? Math.max(active - 1, 0)
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? last
              : null;
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      setAnchor(active);
      return;
    }
    if (to === null) return;
    e.preventDefault();
    setActive(to);
    if (!e.shiftKey) setAnchor(to);
    setPreview(null);
  }

  async function review() {
    if (!dest) return;
    setBusy(true);
    setError('');
    setNotice('');
    const r = await previewExcerptAction({ tenantId, taskId, selection, range, sessionId: dest });
    setBusy(false);
    if (r.ok) {
      request.current = crypto.randomUUID();
      setPreview(r.preview);
    } else {
      setError(r.message);
      backToList();
    }
  }

  function cancel() {
    setPreview(null);
    request.current = null;
    backToList();
  }

  async function attach() {
    if (!preview || !request.current) return;
    setBusy(true);
    setError('');
    const r = await attachExcerptAction({
      tenantId,
      taskId,
      selection,
      clientRequestId: request.current,
      preview,
    });
    setBusy(false);
    if (r.ok) {
      setNotice(
        r.replayed
          ? `Already attached to “${preview.destination.title}”. Nothing was sent twice.`
          : `Attached to “${preview.destination.title}” as your message.`,
      );
      setPreview(null);
      request.current = null;
      backToList();
      return;
    }
    // A refusal keeps the selection; a stale or expired review must be reviewed again.
    setError(
      r.status === 412
        ? `${r.message} Review it again to see what would be attached now.`
        : r.message,
    );
    if (r.status === 412 || r.status === 409) {
      setPreview(null);
      request.current = null;
      backToList();
    }
  }

  const activeId = `${uid}-b${active}`;
  return (
    <div className="grid gap-2">
      <p className="m-0 text-[13px] text-muted-foreground" id={`${uid}-help`}>
        Visible text only: forms and their values, scripts, hidden content, images and links’
        targets were removed. Use the arrow keys to move, Shift with an arrow to extend, up to{' '}
        {HTML_EXCERPT_RANGE_BLOCKS} blocks and {DISCLOSURE_EXCERPT_MAX.toLocaleString('en')}{' '}
        characters.
      </p>
      <div
        ref={listRef}
        role="listbox"
        tabIndex={0}
        aria-label="HTML text blocks"
        aria-multiselectable="true"
        aria-activedescendant={activeId}
        aria-describedby={`${uid}-help`}
        onKeyDown={onKey}
        className="max-h-80 overflow-y-auto border border-border p-1 outline-none focus-visible:outline-2 focus-visible:outline-ring"
      >
        {blocks.map((b) => {
          const on = b.index >= range.start && b.index <= range.end;
          return (
            <div
              key={b.index}
              id={`${uid}-b${b.index}`}
              role="option"
              aria-selected={on}
              onClick={(e) => {
                setActive(b.index);
                if (!e.shiftKey) setAnchor(b.index);
                setPreview(null);
              }}
              className={`grid grid-cols-[3rem_1fr] gap-2 border-l-2 px-2 py-1 text-[13px] whitespace-pre-wrap break-words ${on ? 'border-accent-mark bg-muted' : 'border-transparent'} ${b.index === active ? 'underline decoration-dotted' : ''}`}
            >
              <span className="text-muted-foreground">
                {b.index + 1} · {b.tag}
              </span>
              <span>
                {b.text}
                {b.truncated && (
                  <span className="text-muted-foreground"> (cut at 2,000 characters)</span>
                )}
              </span>
            </div>
          );
        })}
      </div>
      <p role="status" className="m-0 text-[13px] text-muted-foreground">
        Selected blocks {range.start + 1} to {range.end + 1}.
      </p>
      {destError ? (
        <p role="alert" className="m-0 text-[13px] text-destructive">
          {destError}
        </p>
      ) : dests === null ? (
        <p role="status" className="m-0 text-[13px] text-muted-foreground">
          Loading your conversations…
        </p>
      ) : dests.length === 0 ? (
        <p className="m-0 text-[13px] text-muted-foreground">
          You have no conversation in this project to attach to. Start one, then come back.
        </p>
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1 text-[13px]">
            Attach to conversation
            <select
              value={dest}
              onChange={(e) => {
                setDest(e.target.value);
                setPreview(null);
              }}
            >
              {dests.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.title}
                </option>
              ))}
            </select>
          </label>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void review()}
            disabled={busy || !dest}
          >
            {busy && !preview ? 'Reviewing…' : 'Review excerpt'}
          </Button>
        </div>
      )}
      {preview && (
        <section
          aria-label="Excerpt to attach"
          className="grid gap-2 border-l-2 border-border-strong pl-4"
        >
          <dl className="kv">
            <dt>To</dt>
            <dd className="min-w-0 break-words">
              {preview.destination.title} · {preview.destination.projectName}
            </dd>
            <dt>Who will see it</dt>
            <dd>{recipientsText(preview.destination.recipients)}</dd>
            <dt>From</dt>
            <dd className="min-w-0 break-words">
              Blocks {preview.range.start + 1}–{preview.range.end + 1} of the reviewed revision
              <span className="digest"> {preview.source.sha256.slice(7, 19)}</span>
            </dd>
            <dt>Review open until</dt>
            <dd>{new Date(preview.expiresAt).toLocaleTimeString()}</dd>
          </dl>
          <p className="m-0 text-[13px] font-medium">Exactly this text will be attached:</p>
          <pre className="m-0 max-h-60 overflow-y-auto border border-border bg-background p-2 text-[13px] whitespace-pre-wrap break-words">
            {preview.excerpt}
          </pre>
          <p className="m-0 text-[13px] text-muted-foreground">
            It becomes your message in that conversation. No assistant reply or run starts.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              ref={confirmRef}
              type="button"
              size="sm"
              onClick={() => void attach()}
              disabled={busy}
            >
              {busy ? 'Attaching…' : 'Attach to conversation'}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={cancel} disabled={busy}>
              Cancel
            </Button>
          </div>
        </section>
      )}
      <p role="status" className="m-0 text-[13px] text-muted-foreground">
        {notice}
      </p>
      {error && (
        <p role="alert" className="m-0 text-[13px] text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
