'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  mergeTurnEvents,
  toolCards,
  turnCopyText,
  type SessionTurnSummary,
  type TurnDetail,
  type TurnEvent,
  type TurnStreamResult,
  type TurnUsage,
} from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import { when } from '@/components/chrome';
import { turnDetailAction, turnEventsAction } from './turn-actions';
import { announce, RESULT_SAY, usd } from './turn-model';
import { turnUsageAction } from './usage/actions';
import { accessLost, followHold, HOLD_REFRESH_MAX, usageChanged } from './usage/model';
import { TurnUsageGauge, type UsageState } from './usage/turn-usage';

const POLL_MS = 1500;
/** Re-read interval of an unsettled hold after the event stream ended (bounded). */
const USAGE_HOLD_MS = 3000;

/**
 * Cowork 14c (ADR-0237): one turn's ordered events. It loads the durable projection, then follows
 * the stream with its cursor while the run is live. A reconnect continues after the last event it
 * shows (never repeating one); an expired cursor reloads the projection; once the person can no
 * longer see the run, delivery stops, what it showed is cleared and it says so. Screen readers
 * hear tool states and the outcome, not every step's text.
 *
 * Batch 7 (08c): with `withUsage`, the card also shows the turn's usage gauge. It reads the
 * authorized `/usage` projection once on load and then only when an event page carries a
 * different `usageWatermark` (an empty page included); after the stream ends it re-reads an
 * unsettled hold within a bound.
 */
export function TurnCard({
  tenantId,
  sessionId,
  turn,
  prompt,
  withUsage = false,
}: {
  tenantId: string;
  sessionId: string;
  turn: SessionTurnSummary;
  prompt: string | null;
  withUsage?: boolean;
}) {
  const [detail, setDetail] = useState<TurnDetail | null>(null);
  const [events, setEvents] = useState<TurnEvent[]>([]);
  const [result, setResult] = useState<TurnStreamResult>('live');
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const [copied, setCopied] = useState('');
  const cursor = useRef<string | null>(null);
  const [usage, setUsage] = useState<TurnUsage | null>(null);
  const [usageState, setUsageState] = useState<UsageState>('loading');

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let holdTimer: ReturnType<typeof setTimeout> | undefined;
    let loaded = false;
    // Batch 7 (08c): the watermark the shown usage was read for; `undefined` before any read.
    let seen: string | null | undefined;
    let lastUsage: TurnUsage | null = null;
    let usageFailed = false;
    let holdReads = 0;
    let holding = false;

    // Access lost: the turn's content and its protected figures are cleared, not left on screen.
    const lose = (message: string) => {
      stop = true;
      clearTimeout(timer);
      clearTimeout(holdTimer);
      cursor.current = null;
      setDetail(null);
      setEvents([]);
      setUsage(null);
      setUsageState('gone');
      setResult('unavailable');
      setError(message);
    };
    /** One authorized `/usage` read; `wm` is the event page's watermark that asked for it. */
    const readUsage = async (wm: string | null | undefined) => {
      const r = await turnUsageAction(tenantId, sessionId, turn.id).catch(() => null);
      if (stop) return;
      if (r?.ok) {
        usageFailed = false;
        lastUsage = r.data;
        seen = wm !== undefined ? wm : r.data.watermark;
        setUsage(r.data);
        setUsageState(r.data.result === 'unavailable' ? 'gone' : 'ok');
        return;
      }
      if (r && accessLost(r.status)) return lose(r.error);
      // `seen` is unchanged, so the next page with this watermark asks again.
      usageFailed = true;
      setUsageState((s) => (s === 'loading' ? 'error' : 'reconnecting'));
    };
    // The event stream ended: an unsettled hold (or a failed read) is re-read, within a bound.
    const afterStream = () => {
      if (!withUsage || stop || holding) return;
      if (!followHold(lastUsage, holdReads) && !(usageFailed && holdReads < HOLD_REFRESH_MAX))
        return;
      holding = true;
      holdTimer = setTimeout(async () => {
        holdReads += 1;
        await readUsage(undefined);
        holding = false;
        afterStream();
      }, USAGE_HOLD_MS);
    };
    const load = async () => {
      const r = await turnDetailAction(tenantId, sessionId, turn.id).catch(() => null);
      if (stop) return;
      if (!r || !r.ok) {
        if (r && accessLost(r.status)) return lose(r.error);
        setError(r?.error ?? 'This turn could not be read. Reload to try again.');
        timer = setTimeout(load, POLL_MS * 4);
        return;
      }
      setError(null);
      setDetail(r.data);
      setEvents((shown) => mergeTurnEvents(shown, r.data.events));
      setResult(r.data.result);
      cursor.current = r.data.cursor;
      if (r.data.result === 'live') timer = setTimeout(follow, POLL_MS);
      // Initial load reads usage once; a cursor recovery reload does not read it again.
      if (withUsage && !loaded) {
        loaded = true;
        await readUsage(undefined);
        if (r.data.result !== 'live') afterStream();
      }
      loaded = true;
    };
    const follow = async () => {
      const r = await turnEventsAction(tenantId, sessionId, turn.id, cursor.current).catch(
        () => null,
      );
      if (stop) return;
      if (!r || !r.ok) {
        if (r && accessLost(r.status)) return lose(r.error);
        // A lost answer: try again from the same cursor; nothing is repeated.
        setError(r?.error ?? 'Reconnecting…');
        timer = setTimeout(follow, POLL_MS * 2);
        return;
      }
      setError(null);
      const page = r.data;
      if (page.result === 'cursorExpired') {
        setResult('cursorExpired');
        return load();
      }
      if (page.result === 'unavailable')
        return lose('You can no longer see this run; nothing more is shown here.');
      setEvents((shown) => mergeTurnEvents(shown, page.items));
      setResult(page.result);
      if (page.items.length || page.result !== 'live') setSaid(announce(page.items, page.result));
      cursor.current = page.cursor;
      if (page.result === 'live') timer = setTimeout(follow, POLL_MS);
      // Ended: reload once for the run's final answer.
      else if (page.result === 'terminal' || page.result === 'interrupted') void load();
      // Usage follows the watermark, even on an empty page; an unchanged one is not read again.
      if (withUsage && usageChanged(seen, page.usageWatermark))
        await readUsage(page.usageWatermark);
      if (page.result !== 'live') afterStream();
    };
    void load();
    return () => {
      stop = true;
      clearTimeout(timer);
      clearTimeout(holdTimer);
    };
  }, [tenantId, sessionId, turn.id, withUsage]);

  const cards = new Map(toolCards(events).map((c) => [c.sequence, c]));
  const run = detail?.run ?? null;
  const output = run?.output ?? null;
  const t = detail?.turn ?? null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(turnCopyText({ prompt: prompt ?? '', events, output }));
      setCopied('Turn copied.');
    } catch {
      setCopied('Copying is not available here; select the text instead.');
    }
  };

  return (
    <>
      {withUsage && <TurnUsageGauge turnId={turn.id} usage={usage} state={usageState} />}
      <article
        aria-labelledby={`turn-${turn.id}`}
        className="grid gap-2 border-l-2 border-border pl-3 [overflow-wrap:anywhere]"
      >
        <p className="sr-only" role="status" aria-live="polite">
          {said}
        </p>
        <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 id={`turn-${turn.id}`} className="m-0 text-sm font-semibold">
            Run from message #{turn.messageSequence}
          </h3>
          <span className="text-xs text-muted-foreground">
            <time dateTime={turn.createdAt}>{when(turn.createdAt)}</time> · {RESULT_SAY[result]} ·
            up to {usd(turn.maximumChargeMicros)}
          </span>
          <Link href={`/t/${tenantId}/run/${turn.runId}`} className="text-sm">
            Open run
          </Link>
        </header>
        {prompt && <p className="m-0 text-sm whitespace-pre-wrap">{prompt}</p>}
        {t && t.pins.length > 0 && (
          <p className="m-0 text-xs text-muted-foreground">
            Pinned:{' '}
            {t.pins
              .map((p) => (p.state === 'qualified' ? p.path : 'a file no longer available'))
              .join(', ')}
          </p>
        )}
        {!detail && !error && (
          <p className="m-0 text-sm text-muted-foreground" role="status">
            Loading the turn…
          </p>
        )}
        {error && (
          <p className={`notice m-0 ${result === 'unavailable' ? '' : 'error'}`} role="status">
            {error}
          </p>
        )}
        {detail && events.length === 0 && (
          <p className="m-0 text-sm text-muted-foreground">Waiting for the employee to start.</p>
        )}
        {events.length > 0 && (
          <ol className="m-0 grid max-h-[60vh] list-none gap-1 overflow-y-auto p-0 text-sm">
            {events.map((e) => {
              const stamp = (
                <time
                  dateTime={e.occurredAt}
                  className="text-xs text-muted-foreground tabular-nums"
                >
                  {new Date(e.occurredAt).toLocaleTimeString()}
                </time>
              );
              if (e.kind === 'text')
                return (
                  <li key={e.sequence} className="grid gap-0.5">
                    {stamp}
                    <p className="m-0 whitespace-pre-wrap">{e.text}</p>
                  </li>
                );
              if (e.kind === 'tool') {
                if (!cards.has(e.sequence)) return null;
                return (
                  <li key={e.sequence} className="rounded-md border p-2">
                    {stamp} <span className="font-mono">{e.tool}</span>: {e.state}
                    {e.detail && (
                      <span className="block text-xs text-muted-foreground">{e.detail}</span>
                    )}
                  </li>
                );
              }
              if (e.kind === 'plan')
                return (
                  <li key={e.sequence}>
                    {stamp} Linked plan revision {e.version}
                  </li>
                );
              if (e.kind === 'terminal')
                return (
                  <li key={e.sequence} className="font-medium">
                    {stamp} Run {e.outcome}
                  </li>
                );
              if (e.kind === 'state' && e.state === 'budget_exhausted')
                return <li key={e.sequence}>{stamp} The maximum charge was reached</li>;
              return null;
            })}
          </ol>
        )}
        {result === 'interrupted' && (
          <p className="notice m-0" role="status">
            The run ended without its last events reaching this turn. Open the run for its record.
          </p>
        )}
        {result === 'unavailable' && !error && (
          <p className="notice m-0" role="status">
            You can no longer see this run; nothing more is shown here.
          </p>
        )}
        {output && (
          <div className="grid gap-0.5">
            <p className="m-0 text-xs font-medium">Final answer</p>
            <p className="m-0 max-h-[40vh] overflow-y-auto text-sm whitespace-pre-wrap">{output}</p>
          </div>
        )}
        {detail && (
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={copy}>
              Copy turn
            </Button>
            <span className="text-xs text-muted-foreground" role="status">
              {copied}
            </span>
          </div>
        )}
      </article>
    </>
  );
}
