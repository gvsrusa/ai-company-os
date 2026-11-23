'use client';

import { useFormStatus } from 'react-dom';
import type { ReactNode } from 'react';
import { REQUIRED_MESSAGE, requiredMessage } from './messages';

interface FieldProps {
  id: string;
  name: string;
  label: string;
  help?: string | undefined;
  error?: string | undefined;
  defaultValue?: string | undefined;
  required?: boolean | undefined;
  pattern?: string | undefined;
  maxLength?: number | undefined;
  autoComplete?: string | undefined;
  multiline?: boolean | undefined;
}

export function Field({
  id,
  name,
  label,
  help,
  error,
  defaultValue,
  required,
  pattern,
  maxLength,
  autoComplete,
  multiline,
}: FieldProps) {
  if (error === REQUIRED_MESSAGE) error = requiredMessage(label);
  const describedBy =
    [help ? `${id}-help` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined;
  const common = {
    id,
    name,
    defaultValue,
    required,
    maxLength,
    'aria-invalid': error ? (true as const) : undefined,
    'aria-describedby': describedBy,
  };
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {multiline ? (
        <textarea {...common} />
      ) : (
        <input {...common} type="text" pattern={pattern} autoComplete={autoComplete ?? 'off'} />
      )}
      {help && (
        <span className="help" id={`${id}-help`}>
          {help}
        </span>
      )}
      {error && (
        <span className="error" id={`${id}-error`}>
          {error}
        </span>
      )}
    </div>
  );
}

export function SelectField({
  id,
  name,
  label,
  options,
  defaultValue,
  error,
}: {
  id: string;
  name: string;
  label: string;
  options: readonly (string | { value: string; label: string })[];
  defaultValue?: string | undefined;
  error?: string | undefined;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {/* Keyed by the default: React resets a form after its action runs, which would put an
          uncontrolled select back to its first default and silently drop the user's choice. */}
      <select
        key={defaultValue}
        id={id}
        name={name}
        defaultValue={defaultValue}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
      >
        {options.map((o) => {
          const { value, label: text } =
            typeof o === 'string'
              ? { value: o, label: `${o[0]?.toUpperCase() ?? ''}${o.slice(1)}` }
              : o;
          return (
            <option key={value} value={value}>
              {text}
            </option>
          );
        })}
      </select>
      {error && (
        <span className="error" id={`${id}-error`}>
          {error}
        </span>
      )}
    </div>
  );
}

export function Submit({ children, pending }: { children: ReactNode; pending: string }) {
  const { pending: isPending } = useFormStatus();
  return (
    <button type="submit" disabled={isPending} aria-disabled={isPending}>
      {isPending ? pending : children}
    </button>
  );
}

export function FormError({ message }: { message?: string | undefined }) {
  return (
    <div role="alert" aria-live="assertive">
      {message ? <p className="notice error">{message}</p> : null}
    </div>
  );
}

export const SLUG_HELP =
  '3 to 63 characters: lowercase letters, numbers and hyphens. Cannot be changed later.';
export const SLUG_PATTERN = '[a-z0-9][a-z0-9\\-]{2,62}';
