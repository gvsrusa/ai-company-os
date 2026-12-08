'use client';

import { useId, useRef, useState, useTransition } from 'react';
import { Button } from '@/components/ui/button';
import { addRange, redacted, type Range } from '../../../agents/skills/chat-drafts/model';
import { FileDiff } from '../../../agents/skills/chat-drafts/diff-view';
import {
  createSkillDraftAction,
  previewSkillDraftAction,
  type PickResult,
  type Selection,
} from './actions';

export type PickMessage = { id: string; sequence: number; body: string; mine: boolean };
type Preview = Extract<PickResult, { ok: true }>['preview'];

const MAX = 20;

/**
 * Cowork 06c: pick messages, mark passages to redact, preview exactly what the private draft gets,
 * then start it. Redactions are UTF-16 ranges taken from the read-only text's selection, so
 * keyboard users select with Shift+arrows like anyone else. The API resolves everything again.
 */
export function SkillDraftPicker({
  tenantId,
  companyId,
  sessionId,
  messages,
  installed,
}: {
  tenantId: string;
  companyId: string;
  sessionId: string;
  messages: PickMessage[];
  installed: { key: string; name: string; version: string }[];
}) {
  const uid = useId();
  const [picked, setPicked] = useState<string[]>([]);
  const [redactions, setRedactions] = useState<Record<string, Range[]>>({});
  const [mode, setMode] = useState<'new' | 'revise'>('new');
  const [newKey, setNewKey] = useState('');
  const [reviseKey, setReviseKey] = useState(installed[0]?.key ?? '');
  const [result, setResult] = useState<PickResult | null>(null);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [pending, start] = useTransition();
  const areas = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const status = useRef<HTMLDivElement>(null);

  const selection: Selection = {
    mode,
    key: mode === 'new' ? newKey.trim() : reviseKey,
    messages: messages
      .filter((m) => picked.includes(m.id))
      .map((m) => ({ messageId: m.id, redactions: redactions[m.id] ?? [] })),
  };
  // Any change to the selection invalidates the preview.
  const changed = () => setResult(null);

  const toggle = (id: string) => {
    changed();
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  };
  const redactSelected = (id: string) => {
    const el = areas.current[id];
    if (!el || el.selectionStart === el.selectionEnd) return;
    changed();
    setRedactions((r) => ({
      ...r,
      [id]: addRange(r[id] ?? [], { start: el.selectionStart, end: el.selectionEnd }),
    }));
  };
  const undo = (id: string, i: number) => {
    changed();
    setRedactions((r) => ({ ...r, [id]: (r[id] ?? []).filter((_, j) => j !== i) }));
  };
  const show = (r: PickResult) => {
    setResult(r);
    setTimeout(() => status.current?.focus(), 0);
  };
  const preview = () =>
    start(async () => show(await previewSkillDraftAction(tenantId, sessionId, selection)));
  const create = (p: Preview) =>
    start(async () => {
      const r = await createSkillDraftAction(
        tenantId,
        companyId,
        sessionId,
        selection,
        p.selectionDigest,
        key,
      );
      // Only a refusal returns; success opens the draft. A stale selection needs a new key.
      if (!r.ok && r.stale) setKey(crypto.randomUUID());
      show(r);
    });

  const canPreview =
    picked.length > 0 &&
    picked.length <= MAX &&
    (mode === 'new' ? /^[a-z][a-z0-9-]{1,62}$/.test(newKey.trim()) : !!reviseKey);

  return (
    <div className="grid gap-6">
      <fieldset className="grid gap-3">
        <legend className="font-semibold">What to draft</legend>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name="mode"
            checked={mode === 'new'}
            onChange={() => {
              changed();
              setMode('new');
            }}
          />
          A new private skill
        </label>
        {mode === 'new' && (
          <div className="field">
            <label htmlFor={`${uid}-key`}>Skill key</label>
            <input
              id={`${uid}-key`}
              type="text"
              value={newKey}
              autoComplete="off"
              aria-describedby={`${uid}-key-help`}
              onChange={(e) => {
                changed();
                setNewKey(e.target.value);
              }}
            />
            <span className="help" id={`${uid}-key-help`}>
              2–63 lowercase letters, digits and hyphens, starting with a letter.
            </span>
          </div>
        )}
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name="mode"
            checked={mode === 'revise'}
            disabled={installed.length === 0}
            onChange={() => {
              changed();
              setMode('revise');
            }}
          />
          A revision of an installed skill
          {installed.length === 0 && (
            <span className="text-muted-foreground"> (none is installed in this company)</span>
          )}
        </label>
        {mode === 'revise' && (
          <div className="field">
            <label htmlFor={`${uid}-revise`}>Installed skill</label>
            <select
              id={`${uid}-revise`}
              value={reviseKey}
              onChange={(e) => {
                changed();
                setReviseKey(e.target.value);
              }}
            >
              {installed.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.name} {s.version} ({s.key})
                </option>
              ))}
            </select>
          </div>
        )}
      </fieldset>

      <fieldset className="grid gap-3">
        <legend className="font-semibold">
          Messages to use{' '}
          <span className="font-normal text-muted-foreground tabular-nums">
            ({picked.length} of at most {MAX} selected)
          </span>
        </legend>
        {messages.length === 0 ? (
          <p className="m-0 text-muted-foreground">
            This conversation has no messages yet, so there is nothing to draft from.
          </p>
        ) : (
          <ol className="m-0 grid list-none gap-4 p-0">
            {messages.map((m) => {
              const on = picked.includes(m.id);
              const rs = redactions[m.id] ?? [];
              return (
                <li key={m.id} className="grid gap-2 [overflow-wrap:anywhere]">
                  <label className="flex items-baseline gap-2">
                    <input type="checkbox" checked={on} onChange={() => toggle(m.id)} />
                    <span>
                      Message <span className="tabular-nums">#{m.sequence}</span>,{' '}
                      {m.mine ? 'you' : 'another member'}
                    </span>
                  </label>
                  {on ? (
                    <div className="grid gap-2 pl-6">
                      <label htmlFor={`${uid}-m-${m.id}`} className="text-[13px]">
                        Select a passage to keep out of the draft, then choose Redact selection
                      </label>
                      <textarea
                        id={`${uid}-m-${m.id}`}
                        ref={(el) => {
                          areas.current[m.id] = el;
                        }}
                        readOnly
                        value={m.body}
                        rows={Math.min(8, m.body.split('\n').length + 1)}
                        className="font-mono text-[13px]"
                      />
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => redactSelected(m.id)}
                        >
                          Redact selection
                        </Button>
                      </div>
                      {rs.length > 0 && (
                        <ul className="m-0 grid list-none gap-1 p-0" aria-label="Redactions">
                          {rs.map((r, i) => (
                            <li key={`${r.start}-${r.end}`} className="flex items-center gap-2">
                              <span className="text-[13px]">
                                Characters {r.start + 1}–{r.end} hidden
                              </span>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => undo(m.id, i)}
                              >
                                Undo
                              </Button>
                            </li>
                          ))}
                        </ul>
                      )}
                      <p className="m-0 text-[13px] text-muted-foreground">
                        The draft gets:{' '}
                        <span className="whitespace-pre-wrap text-foreground">
                          {redacted(m.body, rs)}
                        </span>
                      </p>
                    </div>
                  ) : (
                    <p className="m-0 line-clamp-3 pl-6 whitespace-pre-wrap text-muted-foreground">
                      {m.body}
                    </p>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </fieldset>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" onClick={preview} disabled={!canPreview || pending}>
          {pending ? 'Working…' : 'Preview the draft'}
        </Button>
        <span className="text-[13px] text-muted-foreground">
          Previewing saves nothing. Only selected messages, with your redactions, are used.
        </span>
      </div>

      <div ref={status} tabIndex={-1} role="status" aria-live="polite" className="outline-none">
        {result && !result.ok && (
          <div className="notice error">
            <p className="m-0">{result.error}</p>
            {result.issues.length > 0 && (
              <ul className="m-0 pl-5">
                {result.issues.map((i) => (
                  <li key={`${i.path}:${i.message}`}>{i.message}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {result?.ok && (
          <section className="grid gap-4" aria-label="Draft preview">
            <h2 className="m-0 text-base font-semibold">
              {result.preview.name} {result.preview.version}
              {result.preview.base && ` — revises installed ${result.preview.base.version}`}
            </h2>
            <ul className="m-0 grid list-none gap-2 p-0">
              {result.preview.changes.map((c) => (
                <li key={c.path} className="grid gap-1">
                  <p className="m-0 font-mono text-[13px]">
                    {c.path} <span className="font-sans text-muted-foreground">({c.change})</span>
                  </p>
                  <FileDiff path={c.path} before={c.baseContent} after={c.content} />
                </li>
              ))}
            </ul>
            {result.preview.issues.length > 0 && (
              <p className="m-0 text-muted-foreground">
                The package does not verify yet; you can fix it in the editor after starting.
              </p>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" onClick={() => create(result.preview)} disabled={pending}>
                {pending ? 'Starting…' : 'Start private draft'}
              </Button>
              <span className="text-[13px] text-muted-foreground">
                Only you can see the draft. Nothing is submitted, approved or assigned.
              </span>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
