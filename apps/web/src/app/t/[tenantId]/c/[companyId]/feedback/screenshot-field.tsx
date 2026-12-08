'use client';

import { useActionState, useEffect, useRef, useState } from 'react';
import { FormError, Submit } from '@/components/fields';
import type { FormState } from '@/server/forms';

/**
 * Pick or paste one screenshot (Cowork 27). The picker is a plain file input, so keyboard users
 * choose a file the usual way; pasting an image anywhere in this form fills the same input. The
 * local preview shows the chosen file before it is attached; after attaching, the page shows the
 * stored bytes, which are exactly what would be sent.
 */
export function ScreenshotField({
  action,
  maxBytes,
}: {
  action: (prev: FormState, fd: FormData) => Promise<FormState>;
  maxBytes: number;
}) {
  const [state, formAction] = useActionState(action, {} as FormState);
  const input = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<{ url: string; name: string; size: number } | null>(null);
  useEffect(
    () => () => {
      if (chosen) URL.revokeObjectURL(chosen.url);
    },
    [chosen],
  );
  const show = (file: File | undefined) =>
    setChosen(file ? { url: URL.createObjectURL(file), name: file.name, size: file.size } : null);
  const err = state.fieldErrors?.screenshot;
  return (
    <form
      action={formAction}
      className="grid max-w-xl gap-2"
      onPaste={(e) => {
        const file = [...e.clipboardData.files].find((f) => f.type.startsWith('image/'));
        if (!file || !input.current) return;
        e.preventDefault();
        const dt = new DataTransfer();
        dt.items.add(new File([file], file.name || 'pasted-screenshot.png', { type: file.type }));
        input.current.files = dt.files;
        show(dt.files[0]);
      }}
    >
      <label htmlFor="feedback-screenshot" className="text-sm font-medium">
        Screenshot (optional)
      </label>
      <input
        ref={input}
        id="feedback-screenshot"
        name="screenshot"
        type="file"
        accept="image/png,image/jpeg,image/webp"
        aria-describedby="feedback-screenshot-help"
        aria-invalid={err ? true : undefined}
        className="text-sm"
        onChange={(e) => show(e.currentTarget.files?.[0])}
      />
      <p id="feedback-screenshot-help" className="text-muted-foreground m-0 text-[13px]">
        PNG, JPEG or WebP up to {Math.round(maxBytes / 1024)} KiB. You can also paste an image while
        this form has focus. Crop out anything support should not see.
      </p>
      {chosen && (
        <figure className="m-0 grid gap-1">
          {/* eslint-disable-next-line @next/next/no-img-element -- a local, unsent preview */}
          <img
            src={chosen.url}
            alt="The image you chose, not attached yet"
            className="max-h-64 w-auto max-w-full border object-contain"
          />
          <figcaption className="text-muted-foreground text-[13px]">
            {chosen.name}, {Math.max(1, Math.round(chosen.size / 1024))} KiB, not attached yet
          </figcaption>
        </figure>
      )}
      <FormError message={state.error} />
      {state.done && (
        <p role="status" className="m-0 text-sm">
          {state.done}
        </p>
      )}
      <div>
        <Submit pending="Attaching…" secondary compact>
          Attach screenshot
        </Submit>
      </div>
    </form>
  );
}
