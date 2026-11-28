'use client';

import { useFormStatus } from 'react-dom';
import { useEffect, useRef, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { REQUIRED_MESSAGE, requiredMessage, textareaMessage } from './messages';
import { useCloseOverlay } from './overlay';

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
  if (error && multiline) error = textareaMessage(error);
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

/**
 * After a rejected submission, moves focus to the first field to fix (WCAG 3.3.1). Returns the
 * ref for the form; pass the form state so each new result is handled once.
 */
export function useFocusInvalid(state: { error?: string; fieldErrors?: Record<string, string> }) {
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (state.fieldErrors && Object.keys(state.fieldErrors).length > 0)
      ref.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    // No field to point at (a conflict, a refusal): put focus on the message itself.
    else if (state.error) ref.current?.querySelector<HTMLElement>('[role="alert"]')?.focus();
  }, [state]);
  return ref;
}

export function Submit({
  children,
  pending,
  destructive,
  secondary,
  compact,
  cancelLabel = 'Cancel',
}: {
  children: ReactNode;
  pending: string;
  destructive?: boolean | undefined;
  secondary?: boolean | undefined;
  /** Small button, for an action inside a table row or list item. */
  compact?: boolean | undefined;
  /** Inside a dialog or drawer: the Cancel button's label, or false for none. */
  cancelLabel?: string | false | undefined;
}) {
  const { pending: isPending } = useFormStatus();
  const close = useCloseOverlay();
  const submit = (
    <Button
      type="submit"
      size={compact ? 'sm' : 'lg'}
      variant={destructive ? 'destructive' : secondary ? 'outline' : 'default'}
      className="justify-self-start"
      disabled={isPending}
      aria-disabled={isPending}
    >
      {isPending ? pending : children}
    </Button>
  );
  // In a dialog or drawer the actions sit together at the end, Cancel first.
  if (!close || cancelLabel === false) return submit;
  return (
    // Pinned to the bottom of the dialog or drawer while its content scrolls.
    <div className="sticky -bottom-4 z-10 -mx-4 -mb-4 flex flex-wrap justify-end gap-2 border-t bg-popover px-4 py-3">
      <Button type="button" size="lg" variant="outline" onClick={close}>
        {cancelLabel}
      </Button>
      {submit}
    </div>
  );
}

export function FormError({ message }: { message?: string | undefined }) {
  return (
    // Empty, it stays mounted (a live region must exist before its message) but out of the
    // grid flow, so a form without an error has no blank gap above its first field.
    <div role="alert" aria-live="assertive" tabIndex={-1} className="outline-none empty:absolute">
      {message ? <p className="notice error">{message}</p> : null}
    </div>
  );
}

export const SLUG_HELP =
  '3 to 63 characters: lowercase letters, numbers and hyphens. Cannot be changed later.';
export const SLUG_PATTERN = '[a-z0-9][a-z0-9\\-]{2,62}';
