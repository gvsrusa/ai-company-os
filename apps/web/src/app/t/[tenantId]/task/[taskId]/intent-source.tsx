'use client';

import { useEffect, useRef, useState } from 'react';
import { loadAttemptSourceAction } from '@/app/attempt-actions';
import { intentSourceInputs, keptSource, type StoredSource } from '@/app/run-terms';
import { AttemptChooser, SourceSummary, type Choice } from './start-run';

/**
 * ADR-0170: "Start from these files when unblocked" in the authorization form. The existing
 * attempt picker (ADR-0166) resolves the chosen attempt from its records; only that answer is
 * submitted (its run, terminal event and manifest digest). While an attempt is being checked, or
 * when it cannot be used, the form says so and the authorization is refused: it never falls
 * back to a clean start or to another attempt.
 *
 * ADR-0180: Change and Renew open with the pending authorization's own source (`stored`)
 * selected and resolved again from its records; a clean start is then an explicit choice.
 */
export function IntentSourcePicker({
  tenantId,
  taskId,
  stored,
}: {
  tenantId: string;
  taskId: string;
  stored?: StoredSource | null;
}) {
  const [choice, setChoice] = useState<Choice>(
    stored ? { state: 'checking', runId: stored.runId } : { state: 'none' },
  );
  // A choice the person makes while the stored source is still being checked wins.
  const touched = useRef(false);
  const choose = (c: Choice) => {
    touched.current = true;
    setChoice(c);
  };
  useEffect(() => {
    if (!stored) return;
    let live = true;
    loadAttemptSourceAction(tenantId, taskId, stored.runId)
      .catch(() => ({ ok: false as const, error: 'This attempt could not be checked.' }))
      .then((r) => {
        if (live && !touched.current) setChoice(keptSource(stored, r, tenantId));
      });
    return () => {
      live = false;
    };
  }, [tenantId, taskId, stored]);
  const chosen = choice.state === 'chosen' ? choice.from : undefined;
  const selected =
    choice.state === 'chosen' ? choice.from.runId : choice.state === 'none' ? null : choice.runId;
  const keeping = stored != null && selected === stored.runId;
  return (
    <div className="grid gap-2">
      {intentSourceInputs(choice, Boolean(stored)).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {chosen?.source.terminal && chosen.source.manifestDigest ? (
        <>
          <SourceSummary from={chosen} />
          <p className="m-0 text-muted-foreground">
            {keeping ? 'These are the files the current authorization starts from. ' : ''}
            These exact files are checked again when the last dependency clears. If they can no
            longer be used, nothing starts and the reason is shown here.
          </p>
        </>
      ) : stored && keeping ? (
        <p className="m-0">
          The current authorization starts from run <code>{stored.runId.slice(0, 8)}</code> at base
          commit <code>{stored.baseSha.slice(0, 12)}</code>.
        </p>
      ) : null}
      <AttemptChooser
        tenantId={tenantId}
        taskId={taskId}
        choice={choice}
        onChoice={choose}
        heading="Start from these files when unblocked"
        clean={
          stored
            ? 'You chose a clean start: the run starts from the default branch when it is unblocked, not from the files the current authorization keeps.'
            : 'The run starts clean from the default branch when it is unblocked.'
        }
      />
    </div>
  );
}
