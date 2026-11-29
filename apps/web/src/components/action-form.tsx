'use client';

import { type ReactNode, useActionState, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import type { FormState } from '@/server/forms';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Field, FormError, SelectField, Submit, useFocusInvalid } from './fields';
import { useCloseOverlay } from './overlay';
import { VersionTable } from './impact-versions';

type Option = { value: string; label: string };
export type FieldSpec =
  | {
      kind: 'text';
      name: string;
      label: string;
      help?: string;
      required?: boolean;
      pattern?: string;
      maxLength?: number;
      defaultValue?: string;
    }
  | {
      kind: 'textarea';
      name: string;
      label: string;
      help?: string;
      required?: boolean;
      maxLength?: number;
      code?: boolean;
      defaultValue?: string;
    }
  | {
      kind: 'number';
      name: string;
      label: string;
      help?: string;
      min: number;
      max: number;
      defaultValue: number;
    }
  | { kind: 'select'; name: string; label: string; options: Option[]; defaultValue?: string }
  | { kind: 'checkboxes'; name: string; label: string; options: Option[]; defaultValues?: string[] }
  | { kind: 'checkbox'; name: string; label: string; help?: string; defaultChecked?: boolean }
  /** Write-only value (a secret): never pre-filled, never echoed back after an error. */
  | { kind: 'password'; name: string; label: string; help?: string; maxLength?: number }
  | { kind: 'hidden'; name: string; value: string };

/**
 * Generic form for server actions: server-validated fields, per-field errors, idempotency key
 * rotation after each submission, and success feedback (inline while the form stays, a toast
 * once it is gone; a form in a dialog or drawer closes it). Irreversible actions ask first in an alert dialog: either always
 * (`confirm`) or when the server answers with a question (`FormState.confirm`).
 */
export function ActionForm({
  id,
  action,
  fields,
  submit,
  pending,
  idempotencyKey,
  confirmSubmit,
  confirm,
  destructive,
  secondary,
  compact,
  cancelLabel,
  children,
}: {
  id: string;
  action: (prev: FormState, fd: FormData) => Promise<FormState>;
  fields: FieldSpec[];
  submit: ReactNode;
  pending: string;
  idempotencyKey?: string;
  /** Label of the confirming button when the server asks about a destructive action. */
  confirmSubmit?: string;
  /** Always ask before submitting: an irreversible action with no server-side question. */
  confirm?: { title: string; description: string; action: ReactNode };
  /** Style the submit button as a secondary (outline) action, for a form that is not the
   *  page's main task. */
  secondary?: boolean;
  /** Small submit button, for an action inside a table row or list item. */
  compact?: boolean;
  /** Style the submit button as destructive. */
  destructive?: boolean;
  /** Inside a dialog or drawer: the Cancel button's label, or false for none. */
  cancelLabel?: string | false;
  /** Controls of the form's own (a searchable picker), rendered after `fields`. */
  children?: ReactNode;
}) {
  const close = useCloseOverlay();
  const ref = useRef<HTMLFormElement>(null);
  // Success feedback. A form that stays on the page says so next to itself (the status region
  // below). A form that goes away — its dialog closes, or the action removed its row or
  // changed the page so the form no longer exists — cannot, so the message becomes a toast.
  // It is raised from the action call, not from state: the form may be unmounted by the same
  // response that carries the result.
  const run = useCallback(
    async (prev: FormState, fd: FormData) => {
      const next = await action(prev, fd);
      if (!next.done) return next;
      const text = next.done;
      const refocus = () => {
        // If the control that had focus is gone, continue from the top of the content.
        if (document.activeElement === document.body) document.getElementById('main')?.focus();
      };
      if (close && !next.once) {
        // In a dialog or drawer (a one-time value keeps it open and shows inline instead).
        toast.success(text);
        setTimeout(refocus, 400);
      } else
        setTimeout(() => {
          if (ref.current?.isConnected) return;
          toast.success(text);
          refocus();
        }, 250);
      return next;
    },
    [action, close],
  );
  const [state, formAction] = useActionState(run, {} as FormState);
  const focusRef = useFocusInvalid(state);
  const v = state.values ?? {};
  // In a dialog, a one-time value replaces the form: nothing to submit again, only to copy
  // and acknowledge.
  const showOnce = Boolean(close && state.once);
  useEffect(() => {
    if (showOnce) document.getElementById(`${id}-once`)?.focus();
  }, [showOnce, id]);
  useEffect(() => {
    if (state.done && !state.once) close?.();
  }, [state, close]);

  // Confirmation: `asking` for the always-ask case, `state.confirm` when the server asked.
  const [asking, setAsking] = useState(false);
  const [dismissed, setDismissed] = useState<FormState | null>(null);
  const confirmedOnce = useRef(false);
  const serverAsks = Boolean(state.confirm) && dismissed !== state;
  const [question, ...rest] = (state.confirm ?? '').split('? ');
  const ask = serverAsks
    ? {
        title: rest.length ? `${question}?` : 'Are you sure?',
        description: rest.length ? rest.join('? ') : (state.confirm ?? ''),
        action: confirmSubmit ?? submit,
      }
    : confirm;
  return (
    <form
      ref={(el) => {
        ref.current = el;
        focusRef.current = el;
      }}
      action={formAction}
      className="stack"
      noValidate
      key={state.done ?? 'form'}
      onSubmit={(e) => {
        if (confirm && !confirmedOnce.current) {
          e.preventDefault();
          setAsking(true);
        }
        confirmedOnce.current = false;
      }}
    >
      <FormError message={state.error} />
      {state.error && state.fix && (
        <p className="m-0">
          <Link href={state.fix.href}>{state.fix.label}</Link>
        </p>
      )}
      <div role="status" aria-live="polite" className="empty:absolute">
        {state.done && (!close || state.once) ? <p className="notice ok">{state.done}</p> : null}
      </div>
      {state.done && !close && state.versions && state.versions.rows.length > 0 && (
        <VersionTable versions={state.versions.rows} caption={state.versions.caption} />
      )}
      {ask && (
        <AlertDialog
          open={asking || serverAsks}
          onOpenChange={(open) => {
            if (open) return;
            setAsking(false);
            setDismissed(state);
            // The dialog has no trigger of its own: return focus to the button that asked.
            setTimeout(
              () => ref.current?.querySelector<HTMLElement>('button[type="submit"]')?.focus(),
              50,
            );
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{ask.title}</AlertDialogTitle>
              <AlertDialogDescription>{ask.description}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant={destructive || serverAsks ? 'destructive' : 'default'}
                onClick={() => {
                  confirmedOnce.current = true;
                  setAsking(false);
                  ref.current?.requestSubmit();
                }}
              >
                {ask.action}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {state.once && (
        <div className="notice ok once">
          <label htmlFor={`${id}-once`}>
            <strong>{state.once.label}</strong>
          </label>
          <input
            id={`${id}-once`}
            type="text"
            readOnly
            value={state.once.value}
            aria-describedby={`${id}-once-help`}
            autoComplete="off"
            spellCheck={false}
            onFocus={(e) => e.currentTarget.select()}
          />
          <span className="help" id={`${id}-once-help`}>
            {state.once.help}
          </span>
          <CopyValue value={state.once.value} label={state.once.label} />
        </div>
      )}
      {state.current && (
        <div className="notice">
          <p>
            {state.current.title} now (version {state.current.version}):
          </p>
          <dl>
            {state.current.fields.map((f) => (
              <div key={f.label} style={{ display: 'contents' }}>
                <dt>{f.label}</dt>
                <dd>{f.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      {serverAsks && <input type="hidden" name="confirmed" value="yes" />}
      {idempotencyKey && (
        <input type="hidden" name="idempotencyKey" value={state.nextKey ?? idempotencyKey} />
      )}
      {!showOnce &&
        fields.map((f) => {
          const fid = `${id}-${f.name}`;
          const err = f.kind === 'hidden' ? undefined : state.fieldErrors?.[f.name];
          switch (f.kind) {
            case 'hidden':
              return <input key={f.name} type="hidden" name={f.name} value={f.value} />;
            case 'text':
              return (
                <Field
                  key={f.name}
                  id={fid}
                  name={f.name}
                  label={f.label}
                  help={f.help}
                  required={f.required}
                  pattern={f.pattern}
                  maxLength={f.maxLength}
                  defaultValue={v[f.name] ?? f.defaultValue}
                  error={err}
                />
              );
            case 'textarea':
              return (
                <div key={f.name} className={f.code ? 'code-field' : undefined}>
                  <Field
                    id={fid}
                    name={f.name}
                    label={f.label}
                    help={f.help}
                    maxLength={f.maxLength}
                    required={f.required}
                    multiline
                    defaultValue={v[f.name] ?? f.defaultValue}
                    error={err}
                  />
                </div>
              );
            case 'number':
              return (
                <div key={f.name} className="field">
                  <label htmlFor={fid}>{f.label}</label>
                  <input
                    id={fid}
                    name={f.name}
                    type="number"
                    inputMode="numeric"
                    min={f.min}
                    max={f.max}
                    defaultValue={v[f.name] ?? String(f.defaultValue)}
                    aria-invalid={err ? true : undefined}
                    aria-describedby={
                      [f.help ? `${fid}-help` : '', err ? `${fid}-error` : '']
                        .filter(Boolean)
                        .join(' ') || undefined
                    }
                  />
                  {f.help && (
                    <span className="help" id={`${fid}-help`}>
                      {f.help}
                    </span>
                  )}
                  {err && (
                    <span className="error" id={`${fid}-error`}>
                      {err}
                    </span>
                  )}
                </div>
              );
            case 'select':
              return (
                <SelectField
                  key={f.name}
                  id={fid}
                  name={f.name}
                  label={f.label}
                  options={f.options}
                  defaultValue={v[f.name] ?? f.defaultValue}
                  error={err}
                />
              );
            case 'checkbox':
              return (
                <div key={f.name} className="field check">
                  <label>
                    <input
                      type="checkbox"
                      name={f.name}
                      value="true"
                      defaultChecked={v[f.name] ? v[f.name] === 'true' : f.defaultChecked}
                      aria-describedby={f.help ? `${fid}-help` : undefined}
                    />{' '}
                    {f.label}
                  </label>
                  {f.help && (
                    <span className="help" id={`${fid}-help`}>
                      {f.help}
                    </span>
                  )}
                </div>
              );
            case 'password':
              return (
                <div key={f.name} className="field">
                  <label htmlFor={fid}>{f.label}</label>
                  <input
                    id={fid}
                    name={f.name}
                    type="password"
                    autoComplete="off"
                    maxLength={f.maxLength}
                    aria-invalid={err ? true : undefined}
                    aria-describedby={
                      [f.help ? `${fid}-help` : '', err ? `${fid}-error` : '']
                        .filter(Boolean)
                        .join(' ') || undefined
                    }
                  />
                  {f.help && (
                    <span className="help" id={`${fid}-help`}>
                      {f.help}
                    </span>
                  )}
                  {err && (
                    <span className="error" id={`${fid}-error`}>
                      {err}
                    </span>
                  )}
                </div>
              );
            case 'checkboxes':
              return (
                <fieldset
                  key={f.name}
                  className="field checks"
                  aria-describedby={err ? `${fid}-error` : undefined}
                >
                  <legend>{f.label}</legend>
                  {f.options.map((o) => (
                    <label key={o.value}>
                      <input
                        type="checkbox"
                        name={f.name}
                        value={o.value}
                        defaultChecked={f.defaultValues?.includes(o.value)}
                      />{' '}
                      {o.label}
                    </label>
                  ))}
                  {err && (
                    <span className="error" id={`${fid}-error`}>
                      {err}
                    </span>
                  )}
                </fieldset>
              );
          }
        })}
      {!showOnce && children}
      {showOnce ? (
        <div className="flex justify-end">
          <Button type="button" size="lg" onClick={close ?? undefined}>
            Done
          </Button>
        </div>
      ) : (
        <Submit
          pending={pending}
          destructive={destructive}
          secondary={secondary}
          compact={compact}
          cancelLabel={cancelLabel}
        >
          {submit}
        </Submit>
      )}
    </form>
  );
}

/** Copies a one-time value; the result is announced politely next to the button. */
function CopyValue({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState<'yes' | 'no' | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => {
          navigator.clipboard.writeText(value).then(
            () => setCopied('yes'),
            () => setCopied('no'),
          );
        }}
      >
        Copy <span className="sr-only">{label.toLowerCase()}</span>
      </Button>
      <span role="status" aria-live="polite" className="text-muted-foreground">
        {copied === 'yes'
          ? 'Copied'
          : copied === 'no'
            ? 'Could not copy. Select the field and copy it yourself.'
            : ''}
      </span>
    </div>
  );
}
