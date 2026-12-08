'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  decisionsLive,
  type TurnCommandInstance,
  type TurnDecisions,
  type TurnInvocation,
  type TurnQuestion,
} from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import {
  answerQuestionAction,
  decideInvocationAction,
  declineQuestionAction,
  stopCommandAction,
  turnDecisionsAction,
  type DecisionWrite,
} from './actions';
import {
  STATUS_SAY,
  STOP_SAY,
  answerSay,
  cards,
  commandSay,
  refreshAfter,
  refusalSay,
  selectionValid,
  textValid,
} from './model';

const POLL_MS = 3000;

const stamp = (iso: string) => (
  <time dateTime={iso} className="tabular-nums">
    {new Date(iso).toLocaleTimeString()}
  </time>
);

type Ctx = {
  tenantId: string;
  sessionId: string;
  turnId: string;
  apply: (r: DecisionWrite) => void;
};

/** One client decision ID per card attempt: a retry after a lost reply is recognized once. */
function useAttempt() {
  const key = useRef<string>(crypto.randomUUID());
  return {
    get: () => key.current,
    next: () => {
      key.current = crypto.randomUUID();
    },
  };
}

function useSubmit(ctx: Ctx) {
  const attempt = useAttempt();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (send: (clientDecisionId: string) => Promise<DecisionWrite>) => {
    setBusy(true);
    setError(null);
    const r = await send(attempt.get()).catch((): DecisionWrite => ({
      ok: false,
      status: 0,
      code: null,
      error: 'No answer came back.',
    }));
    setBusy(false);
    // Keep the same ID after a lost reply so the retry is the same decision.
    if (r.ok || r.status !== 0) attempt.next();
    if (!r.ok) setError(refusalSay(r.code, r.error));
    ctx.apply(r);
  };
  return { busy, error, run };
}

function Expiry({ at, status }: { at: string; status: string }) {
  if (status !== 'pending') return null;
  return <span className="text-xs text-muted-foreground">Expires at {stamp(at)}</span>;
}

function QuestionCard({ q, ctx }: { q: TurnQuestion; ctx: Ctx }) {
  const { busy, error, run } = useSubmit(ctx);
  const [ids, setIds] = useState<string[]>([]);
  const [text, setText] = useState('');
  const id = `q-${q.id}`;
  const answered = answerSay(q);
  const valid = q.mode === 'text' ? textValid(q, text) : selectionValid(q, ids);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    void run((clientDecisionId) =>
      answerQuestionAction(ctx.tenantId, ctx.sessionId, ctx.turnId, q.id, {
        clientDecisionId,
        requestDigest: q.requestDigest,
        ...(q.mode === 'text' ? { text } : { optionIds: ids }),
      }),
    );
  };
  return (
    <li className="grid gap-2 rounded-md border p-2" aria-labelledby={id}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h4 id={id} tabIndex={-1} className="m-0 text-xs font-semibold">
          Question from the employee
        </h4>
        <span className="text-xs">{STATUS_SAY[q.status]}</span>
        <Expiry at={q.expiresAt} status={q.status} />
      </div>
      {q.canDecide ? (
        <form onSubmit={submit} className="grid gap-2">
          <fieldset className="m-0 grid gap-1 border-0 p-0">
            <legend className="mb-1 text-sm whitespace-pre-wrap">{q.prompt}</legend>
            {q.mode === 'text' ? (
              <>
                <textarea
                  aria-label="Your answer"
                  className="min-h-20 rounded-md border p-2 text-sm"
                  maxLength={q.maxLength ?? undefined}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
                <span className="text-xs text-muted-foreground">
                  {text.trim().length} of {q.maxLength} characters
                </span>
              </>
            ) : (
              q.options.map((o) => (
                <label key={o.id} className="flex items-start gap-2 text-sm">
                  <input
                    type={q.mode === 'single' ? 'radio' : 'checkbox'}
                    name={`answer-${q.id}`}
                    value={o.id}
                    checked={ids.includes(o.id)}
                    onChange={(e) =>
                      setIds((cur) =>
                        q.mode === 'single'
                          ? [o.id]
                          : e.target.checked
                            ? [...cur, o.id]
                            : cur.filter((x) => x !== o.id),
                      )
                    }
                  />
                  <span>{o.label}</span>
                </label>
              ))
            )}
            {q.mode === 'multiple' && (
              <span className="text-xs text-muted-foreground">
                Choose {q.minSelections} to {q.maxSelections}.
              </span>
            )}
          </fieldset>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={busy || !valid}>
              Send answer
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void run((clientDecisionId) =>
                  declineQuestionAction(ctx.tenantId, ctx.sessionId, ctx.turnId, q.id, {
                    clientDecisionId,
                    requestDigest: q.requestDigest,
                  }),
                )
              }
            >
              Decline to answer
            </Button>
          </div>
        </form>
      ) : (
        <>
          <p className="m-0 text-sm whitespace-pre-wrap">{q.prompt}</p>
          {q.status === 'pending' && (
            <p className="m-0 text-xs text-muted-foreground">
              The person who started this turn, or the session owner or a manager, answers this.
            </p>
          )}
        </>
      )}
      {answered !== null && (
        <p className="m-0 text-sm">
          <span className="font-medium">Answer:</span>{' '}
          <span className="whitespace-pre-wrap">{answered}</span>
        </p>
      )}
      {q.response && (
        <p className="m-0 text-xs text-muted-foreground">
          Decided at {stamp(q.response.decidedAt)}
        </p>
      )}
      {error && (
        <p className="notice error m-0" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}

function InvocationCard({ i, ctx }: { i: TurnInvocation; ctx: Ctx }) {
  const { busy, error, run } = useSubmit(ctx);
  const id = `inv-${i.id}`;
  const decide = (decision: 'allow' | 'deny') =>
    void run((clientDecisionId) =>
      decideInvocationAction(ctx.tenantId, ctx.sessionId, ctx.turnId, i.id, {
        clientDecisionId,
        requestDigest: i.requestDigest,
        decision,
      }),
    );
  return (
    <li className="grid gap-2 rounded-md border p-2" aria-labelledby={id}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h4 id={id} tabIndex={-1} className="m-0 text-xs font-semibold">
          Permission to use <span className="font-mono">{i.tool}</span>
        </h4>
        <span className="text-xs">{STATUS_SAY[i.status]}</span>
        <Expiry at={i.expiresAt} status={i.status} />
      </div>
      <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        <dt className="font-medium">Destination</dt>
        <dd className="m-0">{i.destination}</dd>
        <dt className="font-medium">Scope</dt>
        <dd className="m-0">{i.scope}</dd>
        <dt className="font-medium">If you allow</dt>
        <dd className="m-0">{i.consequences.allow}</dd>
        <dt className="font-medium">If you deny</dt>
        <dd className="m-0">{i.consequences.deny}</dd>
      </dl>
      <details>
        <summary className="cursor-pointer text-xs">Arguments (secrets redacted)</summary>
        <pre className="m-0 max-h-[30vh] overflow-auto text-xs whitespace-pre-wrap">
          {JSON.stringify(i.argumentsRedacted, null, 2)}
        </pre>
        <p className="m-0 text-xs text-muted-foreground">
          An allow applies once, to exactly these arguments. Any change asks again.
        </p>
      </details>
      {i.canDecide && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" disabled={busy} onClick={() => decide('allow')}>
            Allow once
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => decide('deny')}
          >
            Deny
          </Button>
        </div>
      )}
      {!i.canDecide && i.status === 'pending' && (
        <p className="m-0 text-xs text-muted-foreground">
          The person who started this turn, or the session owner or a manager, decides this.
        </p>
      )}
      {i.response && (
        <p className="m-0 text-xs text-muted-foreground">
          {STATUS_SAY[i.status]} at {stamp(i.response.decidedAt)}
          {i.usedAt ? <> · used once at {stamp(i.usedAt)}</> : null}
        </p>
      )}
      {error && (
        <p className="notice error m-0" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}

function CommandCard({ c, ctx }: { c: TurnCommandInstance; ctx: Ctx }) {
  const { busy, error, run } = useSubmit(ctx);
  const id = `cmd-${c.id}`;
  const stop = STOP_SAY[c.stopStatus];
  return (
    <li className="grid gap-1 rounded-md border p-2" aria-labelledby={id}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h4 id={id} tabIndex={-1} className="m-0 text-xs font-semibold">
          Command <span className="font-mono">{c.name}</span>
        </h4>
        <span className="text-xs">{commandSay(c)}</span>
        <span className="text-xs text-muted-foreground">
          started {stamp(c.startedAt)} · instance {c.instanceId}, generation {c.generation}
        </span>
      </div>
      {stop && (
        <p className="m-0 text-sm" role="status">
          {stop}
        </p>
      )}
      {c.canStop && (
        <div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void run((clientDecisionId) =>
                stopCommandAction(ctx.tenantId, ctx.sessionId, ctx.turnId, c.id, {
                  clientDecisionId,
                  generation: c.generation,
                }),
              )
            }
          >
            Stop {c.name}
          </Button>
          <span className="ml-2 text-xs text-muted-foreground">
            Stops only this command; the turn and other commands keep running.
          </span>
        </div>
      )}
      {c.receipts.length > 0 && (
        <ul className="m-0 list-none p-0 text-xs text-muted-foreground">
          {c.receipts.map((r) => (
            <li key={r.kind}>
              {stamp(r.at)} {r.kind.replace('_', ' ')}
              {r.exitCode != null && ` (code ${r.exitCode})`}
              {r.detail && `: ${r.detail}`}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="notice error m-0" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}

/**
 * Cowork 14e: the turn's questions, permission requests and running commands, restored from the
 * API on load and refreshed while anything is pending. Deciding keeps the turn usable; a refused
 * decision says why and refreshes the card. Losing access clears what was shown.
 */
export function TurnDecisionCards({
  tenantId,
  sessionId,
  turnId,
}: {
  tenantId: string;
  sessionId: string;
  turnId: string;
}) {
  const [data, setData] = useState<TurnDecisions | null>(null);
  const [state, setState] = useState<'loading' | 'ok' | 'gone' | 'error'>('loading');
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const r = await turnDecisionsAction(tenantId, sessionId, turnId).catch(() => null);
      if (stop) return;
      if (r?.ok) {
        setData(r.data);
        setState('ok');
        if (decisionsLive(r.data)) timer = setTimeout(load, POLL_MS);
        return;
      }
      if (r && (r.status === 404 || r.status === 403)) {
        setData(null);
        setState('gone');
        return;
      }
      setState((s) => (s === 'loading' ? 'error' : s));
      timer = setTimeout(load, POLL_MS * 2);
    };
    void load();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [tenantId, sessionId, turnId, tick]);

  const apply = useCallback(
    (r: DecisionWrite) => {
      if (r.ok) setData(r.data);
      else if (r.status === 404) {
        setData(null);
        setState('gone');
      } else if (refreshAfter(r.code)) refresh();
    },
    [refresh],
  );

  if (state === 'loading') return null;
  if (state === 'gone')
    return (
      <p className="notice m-0" role="status">
        You can no longer see this turn&apos;s questions and approvals.
      </p>
    );
  if (state === 'error' && !data)
    return (
      <p className="notice error m-0" role="status">
        Questions and approvals could not be read. Trying again…
      </p>
    );
  if (!data) return null;
  const list = cards(data);
  if (list.length === 0) return null;
  const ctx: Ctx = { tenantId, sessionId, turnId, apply };
  const id = `decisions-${turnId}`;
  return (
    <section aria-labelledby={id} className="grid gap-1 [overflow-wrap:anywhere]">
      <h4 id={id} className="m-0 text-xs font-semibold">
        Questions, permissions and commands
      </h4>
      <ol className="m-0 grid max-h-[60vh] list-none gap-2 overflow-y-auto p-0">
        {list.map((c) =>
          c.kind === 'question' ? (
            <QuestionCard key={c.item.id} q={c.item} ctx={ctx} />
          ) : c.kind === 'invocation' ? (
            <InvocationCard key={c.item.id} i={c.item} ctx={ctx} />
          ) : (
            <CommandCard key={c.item.id} c={c.item} ctx={ctx} />
          ),
        )}
      </ol>
    </section>
  );
}
