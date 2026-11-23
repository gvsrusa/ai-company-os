'use client';

import { useActionState, useEffect, useRef } from 'react';
import type { FormState } from '@/server/forms';
import { Field, FormError, SelectField, Submit } from './fields';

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
 * rotation after each submission, and an announced success message.
 */
export function ActionForm({
  id,
  action,
  fields,
  submit,
  pending,
  idempotencyKey,
  confirmSubmit,
}: {
  id: string;
  action: (prev: FormState, fd: FormData) => Promise<FormState>;
  fields: FieldSpec[];
  submit: string;
  pending: string;
  idempotencyKey?: string;
  /** Label of the second submit that confirms a destructive action the server asked about. */
  confirmSubmit?: string;
}) {
  const [state, formAction] = useActionState(action, {} as FormState);
  const v = state.values ?? {};
  const ref = useRef<HTMLFormElement>(null);
  // After a rejected submission, move focus to the first field to fix (WCAG 3.3.1).
  useEffect(() => {
    if (state.fieldErrors && Object.keys(state.fieldErrors).length > 0)
      ref.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [state]);
  return (
    <form ref={ref} action={formAction} className="stack" noValidate key={state.done ?? 'form'}>
      <FormError message={state.error} />
      <div role="status" aria-live="polite">
        {state.done ? <p className="notice ok">{state.done}</p> : null}
        {state.confirm ? <p className="notice error">{state.confirm}</p> : null}
      </div>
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
      {state.confirm && <input type="hidden" name="confirmed" value="yes" />}
      {idempotencyKey && (
        <input type="hidden" name="idempotencyKey" value={state.nextKey ?? idempotencyKey} />
      )}
      {fields.map((f) => {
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
      <Submit pending={pending}>{state.confirm && confirmSubmit ? confirmSubmit : submit}</Submit>
    </form>
  );
}
