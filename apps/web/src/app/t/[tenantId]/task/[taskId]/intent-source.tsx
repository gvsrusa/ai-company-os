'use client';

import { useState } from 'react';
import { AttemptChooser, SourceSummary, type Choice } from './start-run';

/**
 * ADR-0170: "Start from these files when unblocked" in the authorization form. The existing
 * attempt picker (ADR-0166) resolves the chosen attempt from its records; only that answer is
 * submitted (its run, terminal event and manifest digest). While an attempt is being checked, or
 * when it cannot be used, the form says so and the authorization is refused: it never falls
 * back to a clean start or to another attempt.
 */
export function IntentSourcePicker({ tenantId, taskId }: { tenantId: string; taskId: string }) {
  const [choice, setChoice] = useState<Choice>({ state: 'none' });
  const chosen = choice.state === 'chosen' ? choice.from : undefined;
  return (
    <div className="grid gap-2">
      {chosen?.source.terminal && chosen.source.manifestDigest ? (
        <>
          <input type="hidden" name="startFromRunId" value={chosen.runId} />
          <input type="hidden" name="startFromSeq" value={chosen.source.terminal.seq} />
          <input type="hidden" name="startFromDigest" value={chosen.source.manifestDigest} />
          <SourceSummary from={chosen} />
          <p className="m-0 text-muted-foreground">
            These exact files are checked again when the last dependency clears. If they can no
            longer be used, nothing starts and the reason is shown here.
          </p>
        </>
      ) : (
        choice.state !== 'none' && <input type="hidden" name="startFromUnresolved" value="1" />
      )}
      <AttemptChooser
        tenantId={tenantId}
        taskId={taskId}
        choice={choice}
        onChoice={setChoice}
        heading="Start from these files when unblocked"
        clean="The run starts clean from the default branch when it is unblocked."
      />
    </div>
  );
}
