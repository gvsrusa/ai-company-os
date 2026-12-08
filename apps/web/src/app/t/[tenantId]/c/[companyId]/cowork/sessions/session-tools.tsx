'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import {
  exclusionText,
  previewEffective,
  type SessionMcpBackend,
  type SessionMcpCleanupReceipt,
  type SessionMcpMode,
  type SessionMcpSelectionView,
} from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import {
  endSessionToolsAction,
  saveSessionToolsAction,
  sessionCleanupAction,
  sessionToolsAction,
  type Outcome,
} from './session-tools-actions';

/**
 * Cowork 07d: "Tools for this session", beside the composer. One employee at a time: the MCP
 * tools grouped by server with why each is or is not available here, a narrowing selection saved
 * against the revision and basis it was reviewed with, what each backend applied, and the end of
 * the session's MCP configuration with its receipt. The API decides everything again.
 */
const BACKEND: Record<SessionMcpBackend['backend'], string> = {
  hosted: 'Platform worker',
  codex_exec: 'Codex CLI harness',
};
const STATE: Record<SessionMcpBackend['state'], string> = {
  applied: 'Applied',
  pending: 'Pending',
  skipped: 'Skipped',
  incompatible: 'Incompatible',
};
function backendReason(b: SessionMcpBackend): string {
  switch (b.reason) {
    case 'inherited':
      return 'Uses the employee’s grant; each call is checked when it is made.';
    case 'transport_unsupported':
      return 'Its MCP transport (stdio) cannot carry these Streamable HTTP servers; nothing is sent to it.';
    case 'external_sync_disabled':
      return 'External harness sync is not qualified yet; nothing is sent to it.';
    case 'nothing_selected':
      return 'No tool is selected, so there is nothing to configure.';
    default:
      if (b.state === 'applied') return 'Each call is checked against this selection.';
      if (b.state === 'pending')
        return 'Waiting for the backend to confirm; it can use none of these tools until it does.';
      return '';
  }
}
const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '';

type Load =
  | { kind: 'loading' }
  | { kind: 'error'; error: string }
  | { kind: 'ok'; view: SessionMcpSelectionView };

export function SessionTools({
  tenantId,
  sessionId,
  employees,
}: {
  tenantId: string;
  sessionId: string;
  employees: { id: string; name: string }[];
}) {
  const id = useId();
  const [agent, setAgent] = useState(employees[0]?.id ?? '');
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [mode, setMode] = useState<SessionMcpMode>('inherited');
  const [tools, setTools] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [receipt, setReceipt] = useState<SessionMcpCleanupReceipt | null>(null);

  const apply = useCallback((r: Outcome<SessionMcpSelectionView>, keepDraft: boolean) => {
    if (!r.ok) {
      setLoad({ kind: 'error', error: r.error });
      return;
    }
    setLoad({ kind: 'ok', view: r.data });
    if (!keepDraft) {
      setMode(r.data.selection.mode);
      setTools(r.data.selection.tools);
    }
  }, []);
  const refresh = useCallback(
    async (who: string, keepDraft: boolean) =>
      apply(await sessionToolsAction(tenantId, sessionId, who), keepDraft),
    [tenantId, sessionId, apply],
  );

  useEffect(() => {
    if (!agent) return;
    let live = true;
    sessionToolsAction(tenantId, sessionId, agent).then(
      (r) => live && apply(r, false),
      () => live && setLoad({ kind: 'error', error: 'The tools could not be loaded.' }),
    );
    return () => {
      live = false;
    };
  }, [tenantId, sessionId, agent, apply]);
  useEffect(() => {
    let live = true;
    sessionCleanupAction(tenantId, sessionId).then(
      (r) => live && r.ok && setReceipt(r.data),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [tenantId, sessionId]);

  if (employees.length === 0)
    return (
      <p className="m-0 text-muted-foreground">
        This company has no active AI employee, so no session tools apply.
      </p>
    );

  const view = load.kind === 'ok' ? load.view : null;
  const granted = view ? view.servers.flatMap((s) => s.tools).filter((t) => t.granted) : [];
  const after = view ? previewEffective(view, mode, tools) : [];
  const changed =
    view !== null &&
    (mode !== view.selection.mode ||
      (mode === 'explicit' &&
        [...tools].sort().join('\n') !== [...view.selection.tools].sort().join('\n')));
  const ended = receipt?.state === 'ended' || Boolean(view?.ended);
  const stale = view ? view.liveTurns.filter((t) => t.changedSinceReview).length : 0;

  async function save() {
    if (!view) return;
    setBusy(true);
    setError(null);
    setSaved(null);
    const r = await saveSessionToolsAction(tenantId, sessionId, agent, view.version, {
      mode,
      tools: mode === 'explicit' ? tools : [],
      basis: view.basis,
    });
    setBusy(false);
    if (r.ok) {
      setLoad({ kind: 'ok', view: r.data });
      setMode(r.data.selection.mode);
      setTools(r.data.selection.tools);
      setSaved(
        `Saved. ${r.data.effectiveTools.length} MCP tool(s) are available to ${r.data.agent.name} in this session; a removed tool is denied at its next call.`,
      );
    } else {
      setError(r.error);
      // Keep the person's choice; show what holds now so they can review and save again.
      if (r.status === 412 || r.status === 409) await refresh(agent, true);
    }
  }

  async function end() {
    setBusy(true);
    setError(null);
    const r = await endSessionToolsAction(tenantId, sessionId);
    setBusy(false);
    setConfirmEnd(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setReceipt(r.data);
    await refresh(agent, false);
  }

  return (
    <div className="stack">
      <div className="field max-w-sm">
        <label htmlFor={`${id}-agent`}>AI employee</label>
        <select
          id={`${id}-agent`}
          value={agent}
          onChange={(e) => {
            setLoad({ kind: 'loading' });
            setError(null);
            setSaved(null);
            setAgent(e.target.value);
          }}
        >
          {employees.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </div>
      <p className="sr-only" role="status" aria-live="polite">
        {load.kind === 'loading' ? 'Loading tools' : (saved ?? '')}
      </p>
      {error && (
        <p className="notice error m-0" role="alert">
          {error}
        </p>
      )}
      {saved && (
        <p className="notice ok m-0" aria-hidden="true">
          {saved}
        </p>
      )}
      {load.kind === 'loading' && <p className="m-0 text-muted-foreground">Loading tools…</p>}
      {load.kind === 'error' && (
        <div className="grid gap-2">
          <p className="notice error m-0" role="alert">
            {load.error}
          </p>
          <div>
            <Button type="button" variant="outline" onClick={() => void refresh(agent, false)}>
              Try again
            </Button>
          </div>
        </div>
      )}
      {view && (
        <>
          {ended && (
            <p className="notice m-0" role="status">
              The MCP configuration of this session ended
              {view.ended ? ` ${when(view.ended.endedAt)}` : ''}. New MCP calls from its runs are
              denied; its tools cannot change.
            </p>
          )}
          {!view.canEdit && !ended && view.editRefusal && (
            <p className="notice m-0">{view.editRefusal}</p>
          )}
          {view.servers.length === 0 ? (
            <p className="m-0 text-muted-foreground">
              This company has no MCP server yet. Servers and their tools are added on the
              Integrations page and granted per employee.
            </p>
          ) : granted.length === 0 ? (
            <p className="m-0 text-muted-foreground">
              {view.agent.name} is granted no MCP tool, so this session has none to narrow.
            </p>
          ) : null}
          {view.servers.length > 0 && (
            <fieldset disabled={!view.canEdit || busy} className="grid gap-3">
              <legend className="text-sm font-medium">
                MCP tools {view.agent.name} can use in this session
              </legend>
              <div className="grid gap-1" role="radiogroup" aria-label="Selection">
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="radio"
                    name={`${id}-mode`}
                    className="mt-1"
                    checked={mode === 'inherited'}
                    onChange={() => setMode('inherited')}
                  />
                  <span>
                    Everything {view.agent.name} is granted{' '}
                    <span className="text-muted-foreground">(the default)</span>
                  </span>
                </label>
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="radio"
                    name={`${id}-mode`}
                    className="mt-1"
                    checked={mode === 'explicit'}
                    onChange={() => setMode('explicit')}
                  />
                  <span>Only the tools ticked below (none ticked means no MCP tool)</span>
                </label>
              </div>
              {view.servers.map((s) => (
                <section key={s.connectionId} aria-labelledby={`${id}-${s.connectionId}`}>
                  <h3 id={`${id}-${s.connectionId}`} className="m-0 text-sm font-semibold">
                    {s.displayName}{' '}
                    <span className="font-mono font-normal text-muted-foreground">{s.alias}</span>
                    {s.status !== 'active' && (
                      <span className="font-normal text-muted-foreground"> · {s.status}</span>
                    )}
                  </h3>
                  <ul className="m-0 grid list-none p-0">
                    {s.tools.map((t) => {
                      const box = `${id}-${t.toolId}`;
                      const on = mode === 'inherited' ? t.granted : tools.includes(t.toolId);
                      const status =
                        t.exclusion === null ? 'Available' : exclusionText(t.exclusion);
                      return (
                        <li
                          key={t.toolId}
                          className="flex items-start gap-3 border-b py-2 last:border-b-0"
                        >
                          <input
                            id={box}
                            type="checkbox"
                            className="mt-1 size-4 shrink-0"
                            checked={on}
                            disabled={mode === 'inherited' || !t.granted}
                            aria-describedby={`${box}-why`}
                            onChange={(e) => {
                              const v = e.currentTarget.checked;
                              setTools((x) =>
                                v ? [...x, t.toolId] : x.filter((n) => n !== t.toolId),
                              );
                            }}
                          />
                          <label htmlFor={box} className="grid min-w-0 flex-1 gap-0.5">
                            <span className="font-mono text-[13px] break-all">{t.name}</span>
                            {t.description ? (
                              <span className="text-[13px] break-words text-muted-foreground">
                                {t.description}
                              </span>
                            ) : null}
                          </label>
                          <span
                            id={`${box}-why`}
                            className="w-48 shrink-0 text-right text-[13px] max-sm:w-32"
                          >
                            <span
                              className={t.effective ? 'text-success' : 'text-muted-foreground'}
                            >
                              {status}
                            </span>
                            <span className="block text-muted-foreground">
                              {t.risk === 'read' ? 'Read-only' : 'High risk'}
                            </span>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
              {view.canEdit && (
                <div className="flex flex-wrap items-center gap-3">
                  <Button type="button" onClick={() => void save()} disabled={!changed || busy}>
                    {busy ? 'Saving…' : 'Save tools for this session'}
                  </Button>
                  <span className="text-sm text-muted-foreground">
                    {changed
                      ? `After saving: ${after.length} MCP tool(s) available here. The employee’s grant and other sessions do not change.`
                      : 'No change.'}
                  </span>
                </div>
              )}
            </fieldset>
          )}
          {stale > 0 && (
            <p className="notice m-0">
              {stale} queued or running turn(s) were reviewed with other tools; their next MCP call
              follows the selection shown here.
            </p>
          )}
          <section aria-labelledby={`${id}-backends`} className="grid gap-1">
            <h3 id={`${id}-backends`} className="m-0 text-sm font-semibold">
              Where this selection applies
            </h3>
            <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-sm">
              {view.backends.map((b) => (
                <div key={b.backend} className="contents">
                  <dt className="text-muted-foreground">{BACKEND[b.backend]}</dt>
                  <dd className="m-0">
                    <span className="font-medium">{STATE[b.state]}</span>
                    {b.fencedAt ? ' · fenced' : ''}. {backendReason(b)}
                    {b.acknowledgedAt ? ` Confirmed ${when(b.acknowledgedAt)}.` : ''}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        </>
      )}
      {receipt?.state === 'ended' && (
        <section aria-labelledby={`${id}-receipt`} className="grid gap-1">
          <h3 id={`${id}-receipt`} className="m-0 text-sm font-semibold">
            Cleanup receipt
          </h3>
          {receipt.items.length === 0 ? (
            <p className="m-0 text-sm text-muted-foreground">
              No backend had received a configuration from this session; nothing needed removing.
            </p>
          ) : (
            <ul className="m-0 grid list-none gap-1 p-0 text-sm">
              {receipt.items.map((i) => (
                <li key={i.receiptId} className="[overflow-wrap:anywhere]">
                  {BACKEND[i.backend]}, selection {i.generation} ({i.toolCount} tool(s)): new calls
                  denied {when(i.fencedAt)}.{' '}
                  {i.remoteConfiguration === 'none'
                    ? 'No remote configuration existed to remove.'
                    : i.remoteConfiguration === 'removed'
                      ? `Remote configuration removal observed ${when(i.cleanedAt)}.`
                      : i.remoteConfiguration === 'pending'
                        ? 'Removal of remote configuration not yet observed.'
                        : 'Removal of remote configuration failed.'}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {view && !ended && (view.role === 'owner' || view.role === 'manager') && (
        <div className="grid gap-2">
          {!confirmEnd ? (
            <div>
              <Button
                type="button"
                variant="outline"
                onClick={() => setConfirmEnd(true)}
                disabled={busy}
              >
                End MCP tools for this session…
              </Button>
            </div>
          ) : (
            <div
              className="grid gap-2 border-l-2 border-destructive pl-3"
              role="group"
              aria-labelledby={`${id}-end`}
            >
              <p id={`${id}-end`} className="m-0 text-sm">
                Every MCP call from every run of this session is denied at once, for every employee,
                and its tools cannot change again. The platform worker holds no remote
                configuration, so nothing else needs removing. This cannot be undone.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="destructive"
                  onClick={() => void end()}
                  disabled={busy}
                >
                  {busy ? 'Ending…' : 'End MCP tools now'}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setConfirmEnd(false)}
                  disabled={busy}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
