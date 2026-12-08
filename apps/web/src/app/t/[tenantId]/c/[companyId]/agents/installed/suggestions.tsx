'use client';

import { useId } from 'react';
import { Button } from '@/components/ui/button';

/**
 * Cowork 05b (ADR-0222): an assistant's prompt suggestions under the composer. Choosing one puts
 * its text into the composer's prompt field (`name`) as an editable draft and moves focus there;
 * it never submits or runs anything. The batch integrator mounts it inside the composer form
 * (slice 04) with the picked assistant's `suggestions`.
 */
export function PromptSuggestions({
  assistant,
  suggestions,
  name = 'prompt',
}: {
  assistant: string;
  suggestions: readonly string[];
  name?: string;
}) {
  const id = useId();
  if (suggestions.length === 0) return null;
  return (
    <div role="group" aria-labelledby={`${id}-h`} className="grid gap-1">
      <p id={`${id}-h`} className="m-0 text-[13px] text-muted-foreground">
        Suggestions for {assistant} (opens as a draft you can edit)
      </p>
      <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
        {suggestions.map((s) => (
          <li key={s} className="min-w-0">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-auto max-w-full py-1 text-left whitespace-normal [overflow-wrap:anywhere]"
              onClick={(e) => {
                const field = e.currentTarget.form?.elements.namedItem(name);
                if (field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) {
                  field.value = s;
                  field.dispatchEvent(new Event('input', { bubbles: true }));
                  field.focus();
                  field.setSelectionRange(s.length, s.length);
                }
              }}
            >
              {s}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
