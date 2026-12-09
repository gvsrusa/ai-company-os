'use client';

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useRouter } from 'next/navigation';
import {
  SESSION_BODY_MAX,
  TURN_PINS_MAX,
  type FolderExplorerMatch,
  type TurnActions,
  type TurnPreview,
} from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import { createTurnAction, previewTurnAction, searchFilesAction } from './turn-actions';
import {
  dropMention,
  historyStep,
  mentionQuery,
  slashMatches,
  slashQuery,
  usd,
} from './turn-model';

type Pin = { rootHandle: string; manifestId: string; entryId: string; path: string; label: string };

/**
 * Cowork 14c (ADR-0237): compose a governed turn. `/` completes the commands this person may run
 * here, `@` pins a file of the project's granted folders, ↑/↓ at the start of an empty draft walk
 * their own earlier messages of this session, and a suggestion fills the draft for editing. Review
 * shows the exact effect (scope, employee, maximum charge, tools, plan revision, pins); only
 * Start runs it, bound to that review. The send ID is kept until the turn is recorded, so a retry
 * never runs twice, and the unsent text stays until the turn is recorded. The page keys this
 * component by person and session, so another person or session never inherits it.
 */
export function TurnComposer({
  tenantId,
  companyId,
  sessionId,
  projectId,
  aids,
  sendId: initialSendId,
}: {
  tenantId: string;
  companyId: string;
  sessionId: string;
  projectId: string;
  aids: TurnActions;
  sendId: string;
}) {
  const id = useId();
  const router = useRouter();
  const run = aids.actions.find((a) => a.name === 'run');
  const [draft, setDraft] = useState('');
  const [kept, setKept] = useState('');
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [task, setTask] = useState(aids.tasks[0]?.id ?? '');
  const [agent, setAgent] = useState(aids.employees[0]?.id ?? '');
  const [plan, setPlan] = useState('');
  const [pins, setPins] = useState<Pin[]>([]);
  const [preview, setPreview] = useState<TurnPreview | null>(null);
  const [sendId, setSendId] = useState(initialSendId);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [mention, setMention] = useState<string | null>(null);
  const [found, setFiles] = useState<FolderExplorerMatch[]>([]);
  const [active, setActive] = useState(0);
  const area = useRef<HTMLTextAreaElement>(null);
  const taskRef = useRef<HTMLSelectElement>(null);
  const startRef = useRef<HTMLButtonElement>(null);
  const focusStart = useRef(false);
  // After a review, focus moves to Start once React has committed the preview (a frame callback
  // can run before that commit, when the button does not exist yet).
  useEffect(() => {
    if (!preview || !focusStart.current) return;
    focusStart.current = false;
    startRef.current?.focus();
  }, [preview]);

  // @ file search, debounced.
  useEffect(() => {
    if (!mention) return;
    const t = setTimeout(async () => {
      const r = await searchFilesAction(tenantId, projectId, mention).catch(() => null);
      setFiles(r?.ok ? r.data.slice(0, 8) : []);
      setActive(0);
    }, 300);
    return () => clearTimeout(t);
  }, [mention, tenantId, projectId]);

  if (!run) return null;
  if (!run.eligible)
    return (
      <p className="notice m-0" role="status">
        Starting work from this session is not available: {run.reason}
      </p>
    );

  const files = mention ? found : [];
  const slash = slashQuery(draft);
  const commands = slash === null ? [] : slashMatches(aids.actions, slash);
  const listOpen = !busy && (commands.length > 0 || files.length > 0);
  const listId = `${id}-complete`;
  const changed = () => setPreview(null);

  const edit = (text: string) => {
    setDraft(text);
    setHistoryIndex(-1);
    changed();
    const caret = area.current?.selectionStart ?? text.length;
    setMention(mentionQuery(text, caret));
  };
  const chooseCommand = () => {
    setDraft('');
    setStatus('Run a task: choose the task and employee, then write what you want.');
    taskRef.current?.focus();
  };
  const chooseFile = (f: FolderExplorerMatch) => {
    if (pins.length >= TURN_PINS_MAX) {
      setError(`At most ${TURN_PINS_MAX} files can be pinned to one turn.`);
      return;
    }
    const caret = area.current?.selectionStart ?? draft.length;
    const next = dropMention(draft, caret);
    setDraft(next.text);
    setMention(null);
    setFiles([]);
    if (!pins.some((p) => p.manifestId === f.manifestId && p.entryId === f.entryId))
      setPins([
        ...pins,
        {
          rootHandle: f.rootHandle,
          manifestId: f.manifestId,
          entryId: f.entryId,
          path: f.path,
          label: f.label,
        },
      ]);
    changed();
    setStatus(`Pinned ${f.path}.`);
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(next.caret, next.caret);
    });
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const count = commands.length || files.length;
    if (listOpen) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((a) => (a + (e.key === 'ArrowDown' ? 1 : count - 1)) % count);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        if (commands.length) chooseCommand();
        else if (files[active]) chooseFile(files[active]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMention(null);
        setFiles([]);
        if (slash !== null) setDraft('');
        return;
      }
    }
    const atStart = (area.current?.selectionStart ?? 0) === 0;
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && atStart && aids.inputHistory.length) {
      if (e.key === 'ArrowUp' && historyIndex === -1 && draft && draft !== kept) return;
      const next = historyStep(
        aids.inputHistory,
        historyIndex,
        e.key === 'ArrowUp' ? 'up' : 'down',
      );
      if (next === historyIndex) return;
      e.preventDefault();
      if (historyIndex === -1) setKept(draft);
      setHistoryIndex(next);
      setDraft(next === -1 ? kept : (aids.inputHistory[next] ?? ''));
      changed();
    }
  };

  const command = { name: 'run' as const, taskId: task, agentId: agent, planDraftId: plan || null };
  const pinInputs = pins.map(({ rootHandle, manifestId, entryId }) => ({
    rootHandle,
    manifestId,
    entryId,
  }));

  const review = async () => {
    setError(null);
    if (!draft.trim()) {
      setError('Write what you want before reviewing the turn.');
      area.current?.focus();
      return;
    }
    if (!task || !agent) {
      setError('Choose a ready task and an AI employee.');
      return;
    }
    setBusy(true);
    const r = await previewTurnAction(tenantId, sessionId, command, pinInputs).catch(() => null);
    setBusy(false);
    if (!r) return setError('No answer came back. Your text is kept; review again.');
    if (!r.ok) return setError(r.error);
    focusStart.current = true;
    setPreview(r.data);
    setStatus(
      r.data.startable
        ? 'Review ready. Check the effect, then start the run.'
        : 'This turn cannot start now; the reason is shown.',
    );
  };

  const start = async () => {
    if (!preview) return;
    setError(null);
    setBusy(true);
    const r = await createTurnAction(tenantId, companyId, sessionId, {
      clientSendId: sendId,
      expectedRevision: preview.sessionRevision,
      body: draft,
      command,
      pins: pinInputs,
      effectDigest: preview.effectDigest,
    }).catch(() => null);
    setBusy(false);
    if (!r)
      return setError('No answer came back. Start again: the same turn is sent, and it runs once.');
    if (!r.ok) {
      if (r.status !== 0) setPreview(null);
      // A refused send records nothing; only a send ID bound to other content needs a new one.
      if (r.status === 422) setSendId(crypto.randomUUID());
      return setError(r.error);
    }
    setDraft('');
    setKept('');
    setPins([]);
    setPreview(null);
    setSendId(crypto.randomUUID());
    setStatus(
      r.data.replayed ? 'That turn had already started; it is shown once.' : 'Run started.',
    );
    router.refresh();
  };

  const p = preview;
  return (
    <fieldset className="stack min-w-0" disabled={busy}>
      <legend className="sr-only">Compose a turn</legend>
      <p className="sr-only" role="status" aria-live="polite">
        {status}
      </p>
      {error && (
        <p className="notice error m-0" role="alert">
          {error}
        </p>
      )}
      {aids.suggestions.length > 0 && (
        <div className="grid gap-1">
          <p className="m-0 text-sm font-medium" id={`${id}-sugg`}>
            Suggestions (fill the draft; edit before sending)
          </p>
          <ul className="m-0 flex list-none flex-wrap gap-2 p-0" aria-labelledby={`${id}-sugg`}>
            {aids.suggestions.map((s) => (
              <li key={s.id}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-auto max-w-full text-left whitespace-normal"
                  onClick={() => {
                    setDraft(s.text);
                    setTask(s.command.taskId);
                    changed();
                    area.current?.focus();
                  }}
                >
                  {s.text}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="field relative">
        <label htmlFor={`${id}-body`}>What should the employee do?</label>
        <textarea
          ref={area}
          id={`${id}-body`}
          value={draft}
          maxLength={SESSION_BODY_MAX}
          onChange={(e) => edit(e.target.value)}
          onKeyDown={onKey}
          onSelect={(e) =>
            setMention(mentionQuery(draft, (e.target as HTMLTextAreaElement).selectionStart))
          }
          role="combobox"
          aria-expanded={listOpen}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={listOpen ? `${listId}-${active}` : undefined}
          aria-describedby={`${id}-help`}
        />
        <span className="help" id={`${id}-help`}>
          Type / for commands, @ to pin a file of this project’s folders, ↑ at the start for your
          earlier messages here. Nothing runs until you review and start it.
        </span>
        {listOpen && (
          <ul
            id={listId}
            role="listbox"
            aria-label={commands.length ? 'Commands' : 'Files'}
            className="m-0 grid list-none gap-0.5 rounded-md border bg-background p-1 text-sm"
          >
            {commands.map((c, i) => (
              <li
                key={c.name}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={`cursor-pointer rounded px-2 py-1 ${i === active ? 'bg-muted' : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  chooseCommand();
                }}
              >
                <span className="font-mono">{c.usage}</span> {c.label}:{' '}
                <span className="text-muted-foreground">{c.description}</span>
              </li>
            ))}
            {commands.length === 0 &&
              files.map((f, i) => (
                <li
                  key={`${f.manifestId}:${f.entryId}`}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  className={`cursor-pointer rounded px-2 py-1 [overflow-wrap:anywhere] ${i === active ? 'bg-muted' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    chooseFile(f);
                  }}
                >
                  {f.path} <span className="text-muted-foreground">in {f.label}</span>
                </li>
              ))}
          </ul>
        )}
      </div>
      {pins.length > 0 && (
        <ul className="m-0 flex list-none flex-wrap gap-2 p-0" aria-label="Pinned files">
          {pins.map((pin) => (
            <li
              key={`${pin.manifestId}:${pin.entryId}`}
              className="flex items-center gap-1 text-sm"
            >
              <span className="[overflow-wrap:anywhere]">
                @{pin.path} <span className="text-muted-foreground">({pin.label})</span>
              </span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-label={`Remove pin ${pin.path}`}
                onClick={() => {
                  setPins(pins.filter((x) => x !== pin));
                  changed();
                }}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      <fieldset className="grid gap-2 sm:grid-cols-3">
        <legend className="text-sm font-medium">Run a task</legend>
        <div className="field">
          <label htmlFor={`${id}-task`}>Ready task</label>
          <select
            ref={taskRef}
            id={`${id}-task`}
            value={task}
            onChange={(e) => {
              setTask(e.target.value);
              changed();
            }}
          >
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
            onChange={(e) => {
              setAgent(e.target.value);
              changed();
            }}
          >
            {aids.employees.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-plan`}>Plan (optional)</label>
          <select
            id={`${id}-plan`}
            value={plan}
            onChange={(e) => {
              setPlan(e.target.value);
              changed();
            }}
          >
            <option value="">No plan</option>
            {aids.plans.map((x) => (
              <option key={x.id} value={x.id}>
                {x.title} (revision {x.version})
              </option>
            ))}
          </select>
        </div>
      </fieldset>
      {!p && (
        <div>
          <Button type="button" size="lg" onClick={review} disabled={busy}>
            {busy ? 'Reviewing…' : 'Review turn'}
          </Button>
        </div>
      )}
      {p && (
        <section
          aria-labelledby={`${id}-effect`}
          className="grid gap-2 border-l-2 border-primary pl-3"
        >
          <h3 id={`${id}-effect`} className="m-0 text-sm font-semibold">
            What starting this does
          </h3>
          <p className="m-0 text-sm">{p.effect.description}</p>
          <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-sm">
            <dt className="text-muted-foreground">Task</dt>
            <dd className="m-0 [overflow-wrap:anywhere]">{p.effect.scope.taskTitle}</dd>
            <dt className="text-muted-foreground">Employee</dt>
            <dd className="m-0">{p.effect.scope.agentName}</dd>
            <dt className="text-muted-foreground">Maximum charge</dt>
            <dd className="m-0 tabular-nums">{usd(p.effect.maximumChargeMicros)}</dd>
            <dt className="text-muted-foreground">Tools</dt>
            <dd className="m-0 [overflow-wrap:anywhere]">
              {p.effect.effectiveTools.length ? p.effect.effectiveTools.join(', ') : 'None'}
            </dd>
            <dt className="text-muted-foreground">Plan</dt>
            <dd className="m-0">
              {p.effect.plan
                ? `${p.effect.plan.title}, revision ${p.effect.plan.version}`
                : 'None linked'}
            </dd>
            <dt className="text-muted-foreground">Files</dt>
            <dd className="m-0 [overflow-wrap:anywhere]">
              {p.pins.length === 0
                ? 'None pinned'
                : p.pins
                    .map((x) =>
                      x.state === 'qualified'
                        ? `${x.path} (${x.label})`
                        : 'A file no longer available',
                    )
                    .join('; ')}
            </dd>
          </dl>
          {p.pins.length > 0 && (
            <p className="m-0 text-sm text-muted-foreground">
              Pinned files are recorded with this turn; the employee does not receive their contents
              on this deployment.
            </p>
          )}
          {p.refusal && (
            <p className="notice error m-0" role="alert">
              {p.refusal.detail}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              ref={startRef}
              type="button"
              size="lg"
              onClick={start}
              disabled={busy || !p.startable}
            >
              {busy ? 'Starting…' : 'Start this run'}
            </Button>
            <Button type="button" variant="outline" size="lg" onClick={() => setPreview(null)}>
              Edit
            </Button>
          </div>
        </section>
      )}
    </fieldset>
  );
}
