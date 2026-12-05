import { Check, CircleDashed, Clock, Pause, X } from 'lucide-react';
import type { Status } from './layout';

/** A status as a word with its glyph; colour only reinforces the word (red: failed or can't run, amber: waiting on a person). */
export function StatusWord({ status }: { status: Status }) {
  const Icon = { fail: X, wait: Clock, ok: Check, idle: Pause, none: CircleDashed }[status.tone];
  return (
    <span className="cmap-st" data-tone={status.tone}>
      <Icon aria-hidden="true" />
      {status.word}
    </span>
  );
}
