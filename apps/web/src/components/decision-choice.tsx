'use client';

import { useCallback, useId, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { CloseProvider } from './overlay';

export type Choice = { key: string; label: string; primary?: boolean; body: ReactNode };

/**
 * An inline decision (ADR-0214): the choices stay where they are and the chosen one's form opens
 * under them, beside what the person is deciding about, instead of a dialog over it. Choosing
 * again, Cancel or a saved decision folds it; the form mounts only while open, so it starts clean.
 */
export function DecisionChoice({ choices }: { choices: Choice[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const id = useId();
  const close = useCallback(() => setOpen(null), []);
  return (
    <div className="decide-choice">
      <div className="flex flex-wrap gap-2">
        {choices.map((c) => (
          <Button
            key={c.key}
            type="button"
            size="lg"
            variant={c.primary ? 'default' : 'outline'}
            aria-expanded={open === c.key}
            aria-controls={`${id}-${c.key}`}
            onClick={() => setOpen(open === c.key ? null : c.key)}
          >
            {c.label}
          </Button>
        ))}
      </div>
      {choices.map((c) => (
        <div
          key={c.key}
          id={`${id}-${c.key}`}
          role="region"
          aria-label={c.label}
          hidden={open !== c.key}
          className="decide-form"
        >
          {open === c.key && <CloseProvider value={close}>{c.body}</CloseProvider>}
        </div>
      ))}
    </div>
  );
}
