import type { Agent } from '@aicos/contracts';
import type { z } from 'zod';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { startWithReviewerAction } from '@/app/run-mandate-actions';

/**
 * ADR-0201: start the task under approved terms with one independent, read-only reviewer. The
 * exact terms are shown for approval before anything is recorded.
 */
export function MandateStart({
  tenantId,
  taskId,
  agents,
}: {
  tenantId: string;
  taskId: string;
  agents: z.infer<typeof Agent>[];
}) {
  if (agents.length < 2) return null;
  const options = agents.map((a) => ({ value: a.id, label: `${a.name}, ${a.roleTitle}` }));
  return (
    <section aria-labelledby="mandate-h" className="mb-5 border-l-2 border-border-strong py-1 pl-4">
      <h2 id="mandate-h" className="m-0 text-sm font-medium">
        Start with an independent reviewer
      </h2>
      <p className="m-0 mt-1 text-muted-foreground">
        Approve the terms once: who works, who reviews, how much each may spend and until when. When
        the change is published, the reviewer reads it and reports findings; it cannot change, test
        or publish anything. A person still accepts the work.
      </p>
      <div className="mt-3">
        <FormOverlay
          trigger="Start with a reviewer"
          size="sm"
          title="Start with an independent reviewer"
          description="You see the exact terms before anything is recorded."
        >
          <ActionForm
            id={`mandate-${taskId}`}
            action={startWithReviewerAction.bind(null, tenantId, taskId)}
            submit="Preview terms"
            pending="Checking…"
            confirmSubmit="Approve and start"
            fields={[
              {
                kind: 'select',
                name: 'agentId',
                label: 'Works on the task',
                options,
                defaultValue: options[0]?.value ?? '',
              },
              {
                kind: 'select',
                name: 'reviewerAgentId',
                label: 'Reviews the change',
                options,
                defaultValue: options[1]?.value ?? '',
              },
              {
                kind: 'text',
                name: 'budget',
                label: 'Whole budget (US dollars)',
                defaultValue: '5',
                help: 'The most both may spend on model calls together.',
              },
              {
                kind: 'text',
                name: 'share',
                label: 'Reserved for the review (US dollars)',
                defaultValue: '1',
                help: 'Set aside for the reviewer; the worker may spend the rest.',
              },
              {
                kind: 'number',
                name: 'days',
                label: 'Valid for (days)',
                min: 1,
                max: 30,
                defaultValue: 7,
              },
            ]}
          />
        </FormOverlay>
      </div>
    </section>
  );
}
