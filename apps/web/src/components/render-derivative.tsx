'use client';

import { useActionState, useEffect } from 'react';
import { useFormStatus } from 'react-dom';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { renderDerivativeAction, type RenderDerivativeState } from '@/app/derivative-actions';

function Submit({ label }: { label: string }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" variant="outline" disabled={pending} aria-disabled={pending}>
      {pending ? 'Rendering…' : label}
    </Button>
  );
}

/**
 * Cowork 22b: asks the API to render the safe view of the criterion's evidence, then reloads the
 * reader in place (the criterion, evidence and focus stay as they are in the URL).
 */
export function RenderDerivative({
  tenantId,
  taskId,
  selection,
  label,
}: {
  tenantId: string;
  taskId: string;
  selection: Record<string, string>;
  label: string;
}) {
  const router = useRouter();
  const [state, action] = useActionState<RenderDerivativeState, FormData>(renderDerivativeAction, {
    status: 'idle',
  });
  useEffect(() => {
    if (state.status === 'done') router.refresh();
  }, [state, router]);
  return (
    <form action={action} className="mt-2 grid justify-items-start gap-1">
      <input type="hidden" name="tenantId" value={tenantId} />
      <input type="hidden" name="taskId" value={taskId} />
      {Object.entries(selection).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      <Submit label={label} />
      <p role="status" className="m-0 text-[13px] text-muted-foreground">
        {state.status === 'error' ? state.message : ''}
      </p>
    </form>
  );
}
