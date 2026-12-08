'use client';
import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { declareIntakeAction } from './intake-actions';

type Root = { rootHandle: string; label: string; saveAvailable: boolean };
type Row = { name: string; size: number; state: string; problem?: boolean };

const MiB = 1024 * 1024;
const hex = (b: ArrayBuffer) =>
  Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const observed = (t: string) =>
  /^[a-z0-9][a-z0-9.+-]{0,62}\/[a-z0-9][a-z0-9.+-]{0,62}$/.test(t.toLowerCase())
    ? t.toLowerCase()
    : 'application/octet-stream';

/**
 * ADR-0219 addendum (09b): pick files, hash them here, declare them, then send each one's bytes.
 * The installation pins only bytes that match what was declared; each file's outcome is shown.
 */
export function IntakePicker({
  tenantId,
  companyId,
  projectId,
  roots,
  limits,
}: {
  tenantId: string;
  companyId: string;
  projectId: string;
  roots: Root[];
  limits: { items: number; itemBytes: number; totalBytes: number };
}) {
  const id = useId();
  const [intent, setIntent] = useState<'attachment' | 'project_save'>('attachment');
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [intakeId, setIntakeId] = useState<string | null>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const key = useRef(crypto.randomUUID());

  // Focus after commit: the error element only exists once React renders it.
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);
  const fail = (message: string) => {
    setError(message);
    setBusy(false);
  };

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const files = fd.getAll('files').filter((f): f is File => f instanceof File && f.name !== '');
    const rootHandle = String(fd.get('rootHandle') ?? '');
    const destination =
      intent === 'project_save' ? String(fd.get('destination') ?? '').trim() : null;
    setError(null);
    setIntakeId(null);
    if (!files.length) return fail('Choose at least one file.');
    if (files.length > limits.items) return fail(`Send at most ${limits.items} files at a time.`);
    const total = files.reduce((n, f) => n + f.size, 0);
    if (total > limits.totalBytes)
      return fail(
        `These files total more than ${limits.totalBytes / MiB} MiB; send fewer at a time.`,
      );
    setBusy(true);
    setRows(files.map((f) => ({ name: f.name, size: f.size, state: 'Checking…' })));
    const bodies: ArrayBuffer[] = [];
    const items = [];
    for (const f of files) {
      const b = await f.arrayBuffer();
      bodies.push(b);
      items.push({
        name: f.name,
        observedType: observed(f.type),
        sizeBytes: f.size,
        digest: `sha256:${hex(await crypto.subtle.digest('SHA-256', b))}`,
      });
    }
    const declared = await declareIntakeAction(tenantId, projectId, key.current, {
      rootHandle,
      intent,
      destination,
      items,
    });
    if (!declared.ok) {
      const refused = declared.items;
      if (refused)
        setRows((r) =>
          r.map((row) => {
            const bad = refused.find((i) => i.name === row.name);
            return bad
              ? { ...row, state: bad.reason ?? 'Cannot be sent.', problem: true }
              : { ...row, state: 'Not sent' };
          }),
        );
      return fail(declared.error);
    }
    key.current = crypto.randomUUID();
    setIntakeId(declared.intake.id);
    for (const [n, item] of declared.intake.items.entries()) {
      // Items come back in the order they were declared.
      const payload = bodies[n];
      if (!payload) continue;
      setRows((r) => r.map((row, i) => (i === n ? { ...row, state: 'Sending…' } : row)));
      const res = await fetch(
        `/t/${tenantId}/c/${companyId}/worker-pools/folders/intakes/${declared.intake.id}/items/${item.id}`,
        { method: 'PUT', body: payload, headers: { 'Content-Type': 'application/octet-stream' } },
      ).catch(() => null);
      const body = res
        ? ((await res.json().catch(() => null)) as { detail?: string } | null)
        : null;
      setRows((r) =>
        r.map((row, i) =>
          i !== n
            ? row
            : res?.ok
              ? { ...row, state: 'Sent; waiting for the installation to pin it' }
              : {
                  ...row,
                  state: body?.detail ?? 'Not sent. Try again from the intake page.',
                  problem: true,
                },
        ),
      );
    }
    setBusy(false);
  }

  if (!roots.length)
    return (
      <p className="m-0 px-4 py-4 text-muted-foreground">
        No folder of this project can take files: its installation has not reported intake support,
        or no folder is active.
      </p>
    );
  const canSave = roots.some((r) => r.saveAvailable);
  return (
    <form className="grid gap-4 px-4 py-4" onSubmit={submit} aria-busy={busy}>
      <div className="field">
        <label htmlFor={`${id}-root`}>Folder</label>
        <select id={`${id}-root`} name="rootHandle" disabled={busy}>
          {roots.map((r) => (
            <option key={r.rootHandle} value={r.rootHandle}>
              {r.label}
            </option>
          ))}
        </select>
      </div>
      <fieldset className="field" disabled={busy}>
        <legend>What happens to the files</legend>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name="intent"
            value="attachment"
            checked={intent === 'attachment'}
            onChange={() => setIntent('attachment')}
          />
          Keep them on the installation for this project’s work
        </label>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name="intent"
            value="project_save"
            checked={intent === 'project_save'}
            disabled={!canSave}
            onChange={() => setIntent('project_save')}
          />
          Save them into the folder after review
        </label>
        {!canSave && (
          <span className="help">
            Saving into a folder needs a stage grant and a write-back installation.
          </span>
        )}
      </fieldset>
      {intent === 'project_save' && (
        <div className="field">
          <label htmlFor={`${id}-dest`}>Destination folder inside it</label>
          <input
            id={`${id}-dest`}
            name="destination"
            maxLength={300}
            placeholder="inbox"
            aria-describedby={`${id}-dest-help`}
            disabled={busy}
          />
          <span className="help" id={`${id}-dest-help`}>
            A path relative to the folder; leave empty for its top level. Nothing is written until
            you review and publish the batch.
          </span>
        </div>
      )}
      <div className="field">
        <label htmlFor={`${id}-files`}>Files</label>
        <input
          id={`${id}-files`}
          type="file"
          name="files"
          multiple
          disabled={busy}
          aria-describedby={`${id}-files-help`}
        />
        <span className="help" id={`${id}-files-help`}>
          Up to {limits.items} files, {limits.itemBytes / MiB} MiB each and{' '}
          {limits.totalBytes / MiB} MiB together. The bytes go only to this folder’s installation.
        </span>
      </div>
      {error && (
        <p className="error m-0" role="alert" tabIndex={-1} ref={errorRef}>
          {error}
        </p>
      )}
      {rows.length > 0 && (
        <ul className="m-0 grid list-none gap-1 p-0" aria-live="polite">
          {rows.map((r) => (
            <li key={r.name} className="flex flex-wrap gap-x-3 break-words">
              <span className="font-medium [overflow-wrap:anywhere]">{r.name}</span>
              <span className="tabular-nums text-muted-foreground">
                {(r.size / 1024).toFixed(1)} KiB
              </span>
              <span className={r.problem ? 'text-destructive' : undefined}>{r.state}</span>
            </li>
          ))}
        </ul>
      )}
      {intakeId && !busy && (
        <p className="m-0" role="status">
          <Link href={`/t/${tenantId}/c/${companyId}/worker-pools/folders/intakes/${intakeId}`}>
            Open the sent files
          </Link>{' '}
          to see what the installation pinned.
        </p>
      )}
      <div>
        <Button type="submit" size="lg" disabled={busy}>
          {busy ? 'Sending…' : 'Send files'}
        </Button>
      </div>
    </form>
  );
}
