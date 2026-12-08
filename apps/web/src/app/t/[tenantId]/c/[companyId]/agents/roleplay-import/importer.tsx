'use client';

import { useId, useRef, useState, useTransition } from 'react';
import type { RoleplayCardPreview } from '@aicos/contracts';
import { Button } from '@/components/ui/button';
import { importCardAction, previewCardAction, type ImportResult } from './actions';

const MAX = 512 * 1024;
const LABELS: Record<string, string> = {
  description: 'Description',
  personality: 'Personality',
  scenario: 'Scenario',
  systemPrompt: 'Character system prompt',
  greeting: 'Greeting',
  exampleMessages: 'Example messages',
};
const REASONS: Record<string, string> = {
  notImported: 'Not imported',
  executableExtension: 'Extension: never run',
  remoteReference: 'Remote reference: never fetched',
  credential: 'Credential-like: value withheld',
  unknownField: 'Unknown field',
};

function toBase64(buf: ArrayBuffer) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const slugOf = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 55)
    .padEnd(3, 'x');

/**
 * Cowork 05c (ADR-0240): choose a card, read what was extracted, then import exactly that. The
 * extracted strings are shown as text (never as markup) and nothing is created before the
 * explicit import.
 */
export function CardImporter({
  tenantId,
  companyId,
  canImport,
  routes,
}: {
  tenantId: string;
  companyId: string;
  canImport: boolean;
  routes: string[];
}) {
  const id = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<RoleplayCardPreview | null>(null);
  const [error, setError] = useState<{ text: string; problems: string[] } | null>(null);
  const [importState, setImportState] = useState<ImportResult>({});
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [busy, start] = useTransition();

  const read = () => {
    const file = fileRef.current?.files?.[0];
    setPreview(null);
    setImportState({});
    if (!file) return setError({ text: 'Choose a card file first.', problems: [] });
    if (file.size > MAX)
      return setError({
        text: 'That file is larger than 512 KiB. Nothing was read.',
        problems: [],
      });
    const encoding = /\.png$/i.test(file.name) || file.type === 'image/png' ? 'png' : 'json';
    start(async () => {
      const r = await previewCardAction(tenantId, companyId, {
        encoding,
        contentBase64: toBase64(await file.arrayBuffer()),
      });
      if (r.ok) {
        setError(null);
        setPreview(r.preview);
        setKey(crypto.randomUUID());
      } else setError({ text: r.error, problems: r.problems });
      requestAnimationFrame(() => resultRef.current?.focus());
    });
  };

  const doImport = (fd: FormData) => {
    if (!preview) return;
    start(async () => {
      const r = await importCardAction(
        tenantId,
        companyId,
        {
          id: preview.id,
          name: preview.import.name,
          instructions: preview.import.instructions,
          contentDigest: preview.import.contentDigest,
        },
        {
          slug: String(fd.get('slug') ?? ''),
          roleTitle: String(fd.get('roleTitle') ?? ''),
          modelRoute: String(fd.get('modelRoute') ?? ''),
          idempotencyKey: key,
        },
      );
      setImportState(r ?? {});
    });
  };

  return (
    <div className="grid gap-4">
      <form
        className="flex flex-wrap items-end gap-3 px-4"
        onSubmit={(e) => {
          e.preventDefault();
          read();
        }}
      >
        <div className="field min-w-56 flex-1 sm:max-w-96">
          <label htmlFor={`${id}-file`}>Character card (PNG or JSON, at most 512 KiB)</label>
          <input
            id={`${id}-file`}
            ref={fileRef}
            type="file"
            accept=".png,.json,image/png,application/json"
          />
        </div>
        <Button type="submit" size="lg" disabled={busy}>
          {busy && !preview ? 'Reading…' : 'Preview card'}
        </Button>
      </form>

      <div ref={resultRef} tabIndex={-1} aria-live="polite" className="outline-none">
        {error && (
          <div className="notice error mx-4" role="alert">
            <strong>{error.text}</strong>
            {error.problems.length > 0 && (
              <ul className="m-0 mt-1 pl-5">
                {error.problems.map((p) => (
                  <li key={p} className="break-words">
                    {p}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {preview && (
          <section aria-labelledby={`${id}-card`} className="grid gap-3">
            <h3 id={`${id}-card`} className="m-0 px-4 text-base font-medium break-words">
              {preview.card.name}
            </h3>
            <p className="m-0 px-4 text-[13px] text-muted-foreground">
              {preview.spec.replace('chara_card_', 'Card ')} from {preview.sourceKind.toUpperCase()}
              , {preview.byteSize.toLocaleString('en-GB')} bytes.{' '}
              {preview.counts.importedWorldEntries} of {preview.counts.worldEntries} world entries
              imported; {preview.counts.unsupported} fields not imported. Nothing has been created
              yet.
            </p>
            <dl className="mx-4 grid gap-2 text-[13px]">
              {Object.entries(LABELS).map(([k, label]) => {
                const v = (preview.card as Record<string, string | undefined>)[k];
                return v ? (
                  <div key={k}>
                    <dt className="font-medium">{label}</dt>
                    <dd className="m-0 break-words whitespace-pre-wrap">{v}</dd>
                  </div>
                ) : null;
              })}
            </dl>
            {preview.worldEntries.length > 0 && (
              <div className="mx-4">
                <h4 className="m-0 mb-1 text-[13px] font-medium">World information</h4>
                <ul className="m-0 grid gap-1 pl-5 text-[13px]">
                  {preview.worldEntries.map((e, i) => (
                    <li key={i} className="break-words whitespace-pre-wrap">
                      {e.keys.length > 0 && (
                        <span className="font-medium">[{e.keys.join(', ')}] </span>
                      )}
                      {e.content || '(empty)'}
                      {!e.enabled && (
                        <span className="text-muted-foreground"> — skipped (disabled)</span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {preview.unsupported.length > 0 && (
              <div className="mx-4">
                <h4 className="m-0 mb-1 text-[13px] font-medium">Not imported</h4>
                <ul className="m-0 grid gap-0.5 pl-5 text-[13px]">
                  {preview.unsupported.map((u) => (
                    <li key={u.path} className="break-words">
                      <span className="font-mono text-[12px]">{u.path}</span> —{' '}
                      {REASONS[u.reason] ?? u.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <details className="mx-4 text-[13px]">
              <summary>
                Exact rules the assistant would receive (
                {preview.import.instructionsLength.toLocaleString('en-GB')} characters)
              </summary>
              <pre className="mt-2 max-h-96 overflow-auto rounded bg-muted p-3 text-[12px] break-words whitespace-pre-wrap">
                {preview.import.instructions}
              </pre>
            </details>
            {!preview.import.importable ? (
              <p className="notice mx-4" role="status">
                {preview.import.reason}
              </p>
            ) : !canImport ? (
              <p className="m-0 px-4 text-[13px] text-muted-foreground">
                Owners and admins create assistants. Ask one to import this card.
              </p>
            ) : routes.length === 0 ? (
              <p className="notice mx-4" role="status">
                This company’s execution policy allows no model route, so no assistant can be
                created yet.
              </p>
            ) : (
              <form action={doImport} className="grid gap-3 px-4 sm:max-w-96">
                {importState.error && (
                  <p className="notice error m-0" role="alert">
                    {importState.error}
                  </p>
                )}
                <div className="field">
                  <label htmlFor={`${id}-slug`}>Slug</label>
                  <input
                    id={`${id}-slug`}
                    name="slug"
                    required
                    maxLength={63}
                    defaultValue={slugOf(preview.card.name)}
                    aria-invalid={importState.fieldErrors?.slug ? true : undefined}
                    aria-describedby={
                      importState.fieldErrors?.slug ? `${id}-slug-error` : undefined
                    }
                  />
                  {importState.fieldErrors?.slug && (
                    <span className="error" id={`${id}-slug-error`}>
                      {importState.fieldErrors.slug}
                    </span>
                  )}
                </div>
                <div className="field">
                  <label htmlFor={`${id}-role`}>Role title</label>
                  <input
                    id={`${id}-role`}
                    name="roleTitle"
                    required
                    maxLength={200}
                    defaultValue="Roleplay character"
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${id}-route`}>Model route</label>
                  <select id={`${id}-route`} name="modelRoute" defaultValue={routes[0]}>
                    {routes.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
                <p className="m-0 text-[13px] text-muted-foreground">
                  The new assistant gets the name and rules above and nothing else: no tools, worker
                  pool, connectors or budget.
                </p>
                <Button type="submit" size="lg" disabled={busy}>
                  {busy ? 'Importing…' : `Create ${preview.card.name}`}
                </Button>
              </form>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
