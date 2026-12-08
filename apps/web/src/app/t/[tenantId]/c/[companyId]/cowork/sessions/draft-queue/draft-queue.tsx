'use client';

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useRouter } from 'next/navigation';
import {
  SESSION_BODY_MAX,
  isUnsent,
  type DraftQueue,
  type DraftQueueCreate,
  type InterjectionTarget,
  type QueuedDraft,
  type QueuedDraftResult,
  type TurnActions,
  type TurnPreview,
} from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import { previewTurnAction } from '../turn-actions';
import { usd } from '../turn-model';
import {
  addDraftAction,
  clearQueueAction,
  editDraftAction,
  readQueueAction,
  removeDraftAction,
  reorderAction,
  submitDraftAction,
} from './actions';
import { isEditable, isRemovable, moved, recovery, status, targetLabel } from './model';

type Mode = 'message' | 'run' | 'interject';

/**
 * Cowork 14d (ADR-0242): the person's own queue of drafts for this session. Unsent drafts are
 * edited, reordered (Move up/down, or Alt+↑/↓ on a draft), removed or cleared; sent ones show
 * where they went and whether the turn acknowledged them. An interjection goes only to the turn
 * it names, and only to a turn whose backend takes interjections; when that turn ends first, the
 * draft comes back here to be retargeted. On a narrow screen the queue opens as a sheet. The page
 * keys this component by person and session, so nobody else's drafts are ever in it.
 */
export function DraftQueuePane({
  tenantId,
  companyId,
  sessionId,
  initial,
  aids,
  canWrite,
}: {
  tenantId: string;
  companyId: string;
  sessionId: string;
  initial: DraftQueue;
  aids: TurnActions | null;
  canWrite: boolean;
}) {
  const id = useId();
  const router = useRouter();
  const [queue, setQueue] = useState(initial);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');
  const [mode, setMode] = useState<Mode>('message');
  const [sendId, setSendId] = useState(() => crypto.randomUUID());
  const supported = queue.targets.filter((t) => t.interjection === 'supported');
  const [target, setTarget] = useState(supported[0]?.identity.turnId ?? '');
  const canRun = !!aids?.actions.find((a) => a.name === 'run')?.eligible;
  const [task, setTask] = useState(aids?.tasks[0]?.id ?? '');
  const [agent, setAgent] = useState(aids?.employees[0]?.id ?? '');
  const [editing, setEditing] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [removing, setRemoving] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [review, setReview] = useState<{ draft: string; preview: TurnPreview } | null>(null);
  const focusAfter = useRef<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);

  // A server refresh brings a newer queue: show it (render-time sync, no effect).
  const [seen, setSeen] = useState(initial);
  if (seen !== initial) {
    setSeen(initial);
    setQueue(initial);
  }
  // After a move, focus stays on the moved draft's button.
  useEffect(() => {
    if (!focusAfter.current) return;
    document.getElementById(focusAfter.current)?.focus();
    focusAfter.current = null;
  }, [queue]);

  /** Show a written draft at once, at its new revision: the next action on it must not wait for
   *  the server refresh, or it would send the old revision and be refused as stale. */
  const applyDraft = (r: QueuedDraftResult) =>
    setQueue((q) => ({
      ...q,
      revision: r.queueRevision,
      items: q.items.map((x) => (x.id === r.draft.id ? r.draft : x)),
    }));

  const unsent = queue.items.filter(isUnsent);
  const sent = queue.items.filter((d) => !isUnsent(d));

  async function act<T>(
    what: string,
    run: () => Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }>,
    done?: (data: T) => void,
  ) {
    setBusy(true);
    setError(null);
    try {
      const r = await run();
      if (!r.ok) {
        setError(r.error);
        // A conflict means another tab changed the queue: show it as it is now.
        if (r.status === 412 || r.status === 409) {
          const now = await readQueueAction(tenantId, sessionId);
          if (now.ok) setQueue(now.data);
        }
        return false;
      }
      done?.(r.data);
      setSaid(what);
      router.refresh();
      return true;
    } finally {
      setBusy(false);
    }
  }

  async function add() {
    const body: DraftQueueCreate = {
      clientSendId: sendId,
      expectedRevision: queue.revision,
      body: text,
      deliveryMode: mode === 'interject' ? 'interject' : 'queue',
      ...(mode === 'interject'
        ? { target: supported.find((t) => t.identity.turnId === target)?.identity ?? null }
        : {}),
      ...(mode === 'run'
        ? { command: { name: 'run' as const, taskId: task, agentId: agent } }
        : {}),
    };
    const submitted = text;
    const ok = await act(
      'Added to your queue.',
      () => addDraftAction(tenantId, companyId, sessionId, body),
      (r) => {
        setQueue((q) => ({
          ...q,
          revision: r.queueRevision,
          items: q.items.some((d) => d.id === r.draft.id) ? q.items : [...q.items, r.draft],
        }));
        // Clear in the same commit that shows the new draft, and only if the box still holds
        // what was sent: text typed while the add was in flight is never discarded.
        setText((t) => (t === submitted ? '' : t));
        setSendId(crypto.randomUUID());
      },
    );
    if (ok) area.current?.focus();
  }

  async function move(d: QueuedDraft, delta: number, button: 'up' | 'down') {
    const order = moved(
      unsent.map((x) => x.id),
      d.id,
      delta,
    );
    if (order.join() === unsent.map((x) => x.id).join()) return;
    await act(
      `Moved ${delta < 0 ? 'up' : 'down'}.`,
      () => reorderAction(tenantId, companyId, sessionId, queue.revision, order),
      (q) => {
        setQueue(q);
        // A button that is now disabled (first or last place) cannot hold focus: use the other.
        const at = order.indexOf(d.id);
        const which = at === 0 ? 'down' : at === order.length - 1 ? 'up' : button;
        focusAfter.current = `${id}-${d.id}-${which}`;
      },
    );
  }

  function onItemKey(e: KeyboardEvent<HTMLLIElement>, d: QueuedDraft) {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    void move(d, e.key === 'ArrowUp' ? -1 : 1, e.key === 'ArrowUp' ? 'up' : 'down');
  }

  async function send(d: QueuedDraft) {
    if (d.command) {
      const r = await previewTurnAction(tenantId, sessionId, d.command, d.pins);
      if (!r.ok) return setError(r.error);
      setError(null);
      setReview({ draft: d.id, preview: r.data });
      return;
    }
    await act(
      d.deliveryMode === 'interject' ? 'Sent to the turn.' : 'Sent as a message.',
      () =>
        submitDraftAction(tenantId, companyId, sessionId, d.id, {
          expectedRevision: d.revision,
          ...(d.deliveryMode === 'queue' ? { sessionRevision: queue.sessionRevision } : {}),
        }),
      applyDraft,
    );
  }

  async function confirm(d: QueuedDraft, p: TurnPreview) {
    const ok = await act(
      'Started as a run.',
      () =>
        submitDraftAction(tenantId, companyId, sessionId, d.id, {
          expectedRevision: d.revision,
          sessionRevision: p.sessionRevision,
          effectDigest: p.effectDigest,
        }),
      applyDraft,
    );
    if (ok) setReview(null);
  }

  const retarget = (d: QueuedDraft, t: InterjectionTarget | null) =>
    act(
      t ? 'Retargeted.' : 'Now queued as an ordinary message.',
      () =>
        editDraftAction(
          tenantId,
          companyId,
          sessionId,
          d.id,
          d.revision,
          t ? { target: t.identity } : { deliveryMode: 'queue', target: null },
        ),
      applyDraft,
    );

  const where = (d: QueuedDraft) => {
    if (d.deliveryMode === 'interject') {
      const t = queue.targets.find((x) => x.identity.turnId === d.target?.turnId);
      return t
        ? `Interjection into ${targetLabel(t)}`
        : `Interjection into an earlier turn${d.targetState ? ` (${d.targetState})` : ''}`;
    }
    if (d.command) {
      const title = aids?.tasks.find((x) => x.id === d.command?.taskId)?.title;
      return title ? `Runs “${title}”` : 'Runs a task';
    }
    return 'Message to this session';
  };

  const toneClass = (tone: string) =>
    tone === 'attention' ? 'font-medium text-destructive' : 'text-muted-foreground';

  return (
    <div className="grid gap-3">
      <p className="sr-only" role="status" aria-live="polite">
        {said}
      </p>
      <Button
        type="button"
        variant="outline"
        className="justify-self-start md:hidden"
        aria-expanded={open}
        aria-controls={`${id}-sheet`}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? 'Hide your queue' : `Show your queue (${unsent.length} unsent)`}
      </Button>
      <div id={`${id}-sheet`} className={`gap-4 ${open ? 'grid' : 'hidden'} md:grid`}>
        <p className="m-0 max-w-[80ch] text-sm text-muted-foreground">
          Only you see these drafts. Line up what to send next; nothing goes until you send it. An
          interjection reaches only the running turn you choose.
        </p>
        {error && (
          <p className="notice error m-0" role="alert">
            {error}
          </p>
        )}
        {unsent.length === 0 ? (
          <p className="m-0 text-muted-foreground">No unsent drafts.</p>
        ) : (
          <ol className="m-0 grid list-none gap-3 p-0" aria-label="Unsent drafts, in order">
            {unsent.map((d, n) => {
              const s = status(d);
              const help = recovery(d);
              return (
                <li
                  key={d.id}
                  className="grid gap-1 border-l-2 border-border pl-3"
                  onKeyDown={(e) => onItemKey(e, d)}
                  aria-describedby={`${id}-reorder-help`}
                >
                  <p className="m-0 text-xs text-muted-foreground">
                    <span className="tabular-nums">{n + 1}.</span> {where(d)} ·{' '}
                    <span className={toneClass(s.tone)}>{s.label}</span>
                  </p>
                  {editing === d.id ? (
                    <div className="field">
                      <label htmlFor={`${id}-${d.id}-edit`}>Edit draft</label>
                      <textarea
                        id={`${id}-${d.id}-edit`}
                        value={editText}
                        maxLength={SESSION_BODY_MAX}
                        onChange={(e) => setEditText(e.target.value)}
                      />
                    </div>
                  ) : (
                    <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{d.body}</p>
                  )}
                  {help && <p className="m-0 text-sm">{help}</p>}
                  {review?.draft === d.id && (
                    <section
                      aria-labelledby={`${id}-${d.id}-effect`}
                      className="grid gap-1 border-l-2 border-primary pl-3 text-sm"
                    >
                      <h3 id={`${id}-${d.id}-effect`} className="m-0 text-sm font-semibold">
                        What starting this does
                      </h3>
                      <p className="m-0">
                        {review.preview.effect.scope.agentName} works on “
                        {review.preview.effect.scope.taskTitle}”, up to{' '}
                        <span className="tabular-nums">
                          {usd(review.preview.effect.maximumChargeMicros)}
                        </span>
                        .
                      </p>
                      {review.preview.refusal && (
                        <p className="notice error m-0" role="alert">
                          {review.preview.refusal.detail}
                        </p>
                      )}
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          size="sm"
                          disabled={busy || !review.preview.startable}
                          onClick={() => confirm(d, review.preview)}
                        >
                          Start this run
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => setReview(null)}
                        >
                          Not now
                        </Button>
                      </div>
                    </section>
                  )}
                  {canWrite && (
                    <div className="flex flex-wrap items-center gap-2">
                      {editing === d.id ? (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy || !editText.trim()}
                            onClick={async () => {
                              if (
                                await act(
                                  'Draft saved.',
                                  () =>
                                    editDraftAction(
                                      tenantId,
                                      companyId,
                                      sessionId,
                                      d.id,
                                      d.revision,
                                      { body: editText },
                                    ),
                                  applyDraft,
                                )
                              )
                                setEditing(null);
                            }}
                          >
                            Save
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => setEditing(null)}
                          >
                            Cancel
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy || review?.draft === d.id}
                            onClick={() => send(d)}
                          >
                            {d.command ? 'Review and send' : 'Send now'}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setEditing(d.id);
                              setEditText(d.body);
                            }}
                          >
                            Edit
                          </Button>
                          <Button
                            id={`${id}-${d.id}-up`}
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy || n === 0}
                            aria-label={`Move draft ${n + 1} up`}
                            onClick={() => move(d, -1, 'up')}
                          >
                            Move up
                          </Button>
                          <Button
                            id={`${id}-${d.id}-down`}
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy || n === unsent.length - 1}
                            aria-label={`Move draft ${n + 1} down`}
                            onClick={() => move(d, 1, 'down')}
                          >
                            Move down
                          </Button>
                          {removing === d.id ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="destructive"
                              disabled={busy}
                              onClick={() =>
                                act('Draft removed.', () =>
                                  removeDraftAction(
                                    tenantId,
                                    companyId,
                                    sessionId,
                                    d.id,
                                    d.revision,
                                  ),
                                ).then(() => setRemoving(null))
                              }
                            >
                              Confirm remove
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => setRemoving(d.id)}
                            >
                              Remove
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                  {canWrite && d.deliveryMode === 'interject' && help && (
                    <div className="flex flex-wrap items-end gap-2">
                      {supported.filter((t) => t.identity.turnId !== d.target?.turnId).length >
                        0 && (
                        <div className="field">
                          <label htmlFor={`${id}-${d.id}-to`}>Send to another turn</label>
                          <select
                            id={`${id}-${d.id}-to`}
                            defaultValue=""
                            onChange={(e) => {
                              const t = supported.find((x) => x.identity.turnId === e.target.value);
                              if (t) void retarget(d, t);
                            }}
                          >
                            <option value="" disabled>
                              Choose a running turn
                            </option>
                            {supported
                              .filter((t) => t.identity.turnId !== d.target?.turnId)
                              .map((t) => (
                                <option key={t.identity.turnId} value={t.identity.turnId}>
                                  {targetLabel(t)}
                                </option>
                              ))}
                          </select>
                        </div>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => retarget(d, null)}
                      >
                        Queue as a message instead
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
        <p id={`${id}-reorder-help`} className="sr-only">
          Alt and the up or down arrow move this draft.
        </p>
        {canWrite && unsent.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {clearing ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={() =>
                    act(
                      'Unsent drafts removed.',
                      () => clearQueueAction(tenantId, companyId, sessionId, queue.revision),
                      (q) => setQueue(q),
                    ).then(() => setClearing(false))
                  }
                >
                  Remove {unsent.length} unsent {unsent.length === 1 ? 'draft' : 'drafts'}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setClearing(false)}
                >
                  Keep them
                </Button>
              </>
            ) : (
              <Button type="button" size="sm" variant="outline" onClick={() => setClearing(true)}>
                Clear unsent drafts…
              </Button>
            )}
          </div>
        )}
        {sent.length > 0 && (
          <div className="grid gap-2">
            <h3 className="m-0 text-sm font-semibold">Sent from your queue</h3>
            <ul className="m-0 grid list-none gap-2 p-0" aria-label="Sent drafts">
              {sent.map((d) => {
                const s = status(d);
                const help = recovery(d);
                return (
                  <li key={d.id} className="grid gap-1 text-sm">
                    <p className="m-0 text-xs text-muted-foreground">
                      {where(d)} · <span className={toneClass(s.tone)}>{s.label}</span>
                      {d.acknowledgementId && (
                        <>
                          {' '}
                          · acknowledgement{' '}
                          <span className="font-mono">{d.acknowledgementId.slice(0, 8)}</span>
                        </>
                      )}
                    </p>
                    <p className="m-0 whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
                      {d.body}
                    </p>
                    {help && <p className="m-0">{help}</p>}
                    {canWrite && (
                      <div className="flex flex-wrap gap-2">
                        {d.state === 'outcome_unknown' && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setText(d.body);
                              setMode('message');
                              area.current?.focus();
                            }}
                          >
                            Copy into a new draft
                          </Button>
                        )}
                        {isRemovable(d) && !isEditable(d) && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() =>
                              act('Removed from your queue.', () =>
                                removeDraftAction(tenantId, companyId, sessionId, d.id, d.revision),
                              )
                            }
                          >
                            Dismiss
                          </Button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {canWrite ? (
          <form
            className="stack"
            aria-labelledby={`${id}-add`}
            onSubmit={(e) => {
              e.preventDefault();
              void add();
            }}
          >
            <h3 id={`${id}-add`} className="m-0 text-sm font-semibold">
              Add a draft
            </h3>
            <div className="field">
              <label htmlFor={`${id}-text`}>Draft</label>
              <textarea
                ref={area}
                id={`${id}-text`}
                value={text}
                maxLength={SESSION_BODY_MAX}
                onChange={(e) => setText(e.target.value)}
              />
            </div>
            <fieldset className="grid gap-1">
              <legend className="text-sm font-medium">Send it as</legend>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name={`${id}-mode`}
                  checked={mode === 'message'}
                  onChange={() => setMode('message')}
                />
                A message to this session, when you send it
              </label>
              {canRun && aids && aids.tasks.length > 0 && (
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name={`${id}-mode`}
                    checked={mode === 'run'}
                    onChange={() => setMode('run')}
                  />
                  A run of a ready task (reviewed before it starts)
                </label>
              )}
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name={`${id}-mode`}
                  checked={mode === 'interject'}
                  disabled={supported.length === 0}
                  aria-describedby={`${id}-interject-help`}
                  onChange={() => setMode('interject')}
                />
                An interjection into one running turn
              </label>
              <span className="help" id={`${id}-interject-help`}>
                {supported.length === 0
                  ? 'No running turn here takes interjections; queue it as a message instead.'
                  : 'Only the turn you choose receives it. If that turn ends first, it comes back here.'}
              </span>
            </fieldset>
            {mode === 'interject' && supported.length > 0 && (
              <div className="field">
                <label htmlFor={`${id}-target`}>Turn</label>
                <select
                  id={`${id}-target`}
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                >
                  {supported.map((t) => (
                    <option key={t.identity.turnId} value={t.identity.turnId}>
                      {targetLabel(t)}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {mode === 'run' && aids && (
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="field">
                  <label htmlFor={`${id}-task`}>Ready task</label>
                  <select id={`${id}-task`} value={task} onChange={(e) => setTask(e.target.value)}>
                    {aids.tasks.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor={`${id}-agent`}>AI employee</label>
                  <select
                    id={`${id}-agent`}
                    value={agent}
                    onChange={(e) => setAgent(e.target.value)}
                  >
                    {aids.employees.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}
            <div>
              <Button
                type="submit"
                disabled={
                  busy ||
                  !text.trim() ||
                  unsent.length >= queue.limit ||
                  (mode === 'interject' && !target)
                }
              >
                {busy ? 'Adding…' : 'Add to queue'}
              </Button>
            </div>
          </form>
        ) : (
          <p className="m-0 text-sm text-muted-foreground">Your role cannot queue drafts here.</p>
        )}
      </div>
    </div>
  );
}
