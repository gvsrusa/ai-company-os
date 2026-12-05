import type { z } from 'zod';
import { TaskCoordinator, type TaskCoordinatorPerson } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Section } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { FormOverlay } from '@/components/overlay';
import { setTaskCoordinatorAction } from '@/app/task-coordinator-actions';
import { api } from '@/server/api';

type Person = z.infer<typeof TaskCoordinatorPerson>;

/** A coordinator's name as the reader sees it; a suspended one stays named, marked. */
export function coordinatorName(p: Person): string {
  return `${p.you ? 'You' : p.name}${p.state === 'suspended' ? ' (suspended)' : ''}`;
}

/**
 * ADR-0192: who agreed to move this task forward, with "Take responsibility" and "Hand off".
 * Read as the viewer; the forms compare-and-set the coordination revision shown, never the
 * task's version, so a pending run authorization stays usable. Coordination is not review or
 * execution authority, and the copy says so.
 */
export async function TaskCoordinatorSection({
  tenantId,
  taskId,
  meId,
  quiet,
}: {
  tenantId: string;
  taskId: string;
  meId: string;
  /** Another action is the page's primary one (a review decision, ADR-0214). */
  quiet?: boolean | undefined;
}) {
  const res = await api(TaskCoordinator, `/v1/tasks/${encodeURIComponent(taskId)}/coordinator`, {
    tenantId,
  });
  if (!res.ok) return null;
  const c = res.data;
  const action = setTaskCoordinatorAction.bind(null, tenantId, taskId, c.projectId, c.revision);
  const mine = c.coordinator?.id === meId;
  const canTake = c.changePermitted && !mine && c.candidates.some((x) => x.id === meId);
  const others = c.candidates.filter((x) => x.id !== meId);
  const handOff = c.changePermitted && others.length > 0 && (
    <FormOverlay
      kind="dialog"
      trigger="Hand off"
      variant="outline"
      title="Hand off this task"
      description="Name the teammate who will move this task forward. It changes nothing on the task: its assignee, reviewer, runs and run authorizations stay as they are."
    >
      <ActionForm
        id="coordinator-handoff"
        action={action}
        submit="Hand off"
        pending="Handing off…"
        fields={[
          {
            kind: 'select',
            name: 'coordinatorId',
            label: 'Responsible person',
            options: others.map((o) => ({ value: o.id, label: o.name })),
          },
        ]}
      />
    </FormOverlay>
  );
  const recent = c.history.slice(1, 4);
  return (
    <Section
      id="coordinator-h"
      title="Responsible person"
      className="md:col-span-2"
      action={
        (canTake || handOff) && (
          <span className="flex flex-wrap items-center gap-2">
            {canTake && (
              <ActionForm
                id="coordinator-take"
                action={action}
                submit="Take responsibility"
                pending="Saving…"
                secondary={Boolean(c.coordinator) || Boolean(quiet)}
                fields={[{ kind: 'hidden', name: 'coordinatorId', value: meId }]}
              />
            )}
            {handOff}
          </span>
        )
      }
    >
      <div className="grid gap-1 px-4 py-3">
        {c.coordinator && c.assignedBy && c.assignedAt ? (
          <p className="m-0">
            <strong className="font-medium">{coordinatorName(c.coordinator)}</strong>
            <span className="block text-[13px] text-muted-foreground">
              {c.assignedBy.id === c.coordinator.id
                ? 'Took responsibility'
                : `Handed off by ${c.assignedBy.you ? 'you' : c.assignedBy.name}`}{' '}
              <span className="tabular-nums">{when(c.assignedAt)}</span>
              {c.coordinator.state === 'suspended' &&
                '. Their access is suspended, so someone should take this task over.'}
            </span>
          </p>
        ) : (
          <p className="m-0 text-muted-foreground">
            Nobody has taken this task yet.
            {c.open && ' Whoever takes it agrees to get it ready and moving.'}
          </p>
        )}
        {recent.length > 0 && (
          <ul className="m-0 list-none p-0 text-[13px] text-muted-foreground">
            {recent.map((h) => (
              <li key={h.revision}>
                Before: {coordinatorName(h.coordinator)}, from{' '}
                <span className="tabular-nums">{when(h.assignedAt)}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="m-0 text-[13px] text-muted-foreground">
          {c.changePermitted
            ? 'Being responsible does not let you review the work or start runs beyond what you already may.'
            : `${c.changeLabel}.`}
        </p>
      </div>
    </Section>
  );
}
