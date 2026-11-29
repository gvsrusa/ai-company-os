import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { Repository, TrackerConflict, TrackerLink } from '@aicos/contracts';
import { when } from './chrome';
import { Section, StatusBadge } from './bits';
import { FormOverlay } from './overlay';
import { ActionForm } from './action-form';
import {
  linkTrackerAction,
  resolveConflictAction,
  setConflictPolicyAction,
  syncTrackerAction,
} from '@/app/admin-actions';

const POLICY = [
  { value: 'manual', label: 'Ask a person: stop and show both versions' },
  { value: 'platform_wins', label: 'This task wins: overwrite the issue' },
  { value: 'tracker_wins', label: 'The issue wins: overwrite the task' },
];
const STATUS: Record<string, string> = {
  in_sync: 'In sync',
  pushed: 'Sent the task’s changes to the issue',
  pulled: 'Took the issue’s changes into the task',
  conflict: 'Conflict: both sides changed',
  failed: 'Failed',
};
const REASON: Record<string, string> = {
  both_changed: 'Both the task and the issue changed since the last sync.',
};

function Snapshot({ title, s }: { title: string; s: z.infer<typeof TrackerConflict>['local'] }) {
  return (
    <div>
      <h4 className="m-0 text-sm font-medium">{title}</h4>
      <dl className="kv">
        <dt>Title</dt>
        <dd>{s.title}</dd>
        <dt>State</dt>
        <dd>{s.state}</dd>
        <dt>Description</dt>
        <dd className="whitespace-pre-wrap">{s.body || '(empty)'}</dd>
      </dl>
    </div>
  );
}

/**
 * The task's link to a GitHub issue (WORK-003, INT-006): link or open an issue, sync now, set
 * the conflict policy, and resolve open conflicts (owners and admins). Issue text is untrusted
 * data and is rendered as plain text.
 */
export function TrackerSection({
  tenantId,
  taskId,
  link,
  conflicts,
  repositories,
  write,
  resolve,
}: {
  tenantId: string;
  taskId: string;
  link: z.infer<typeof TrackerLink> | null;
  conflicts: z.infer<typeof TrackerConflict>[];
  repositories: z.infer<typeof Repository>[];
  write: boolean;
  resolve: boolean;
}) {
  const open = conflicts.filter((c) => c.status === 'open');
  const action = !write ? undefined : link ? (
    <FormOverlay
      trigger="Conflict policy"
      size="sm"
      title="Conflict policy"
      description="What happens when the task and the issue both changed since the last sync."
    >
      <ActionForm
        id="tracker-policy"
        action={setConflictPolicyAction.bind(null, tenantId, taskId, link.id, link.version)}
        submit="Save conflict policy"
        pending="Saving…"
        fields={[
          {
            kind: 'select',
            name: 'conflictPolicy',
            label: 'When both sides changed',
            options: POLICY,
            defaultValue: link.conflictPolicy,
          },
        ]}
      />
    </FormOverlay>
  ) : repositories.length > 0 ? (
    <FormOverlay
      trigger="Link an issue"
      size="sm"
      title="Link an issue"
      description="Link an existing GitHub issue or open a new one from this task; the repository must have an active GitHub connection."
    >
      <ActionForm
        id="tracker-link"
        action={linkTrackerAction.bind(null, tenantId, taskId)}
        idempotencyKey={randomUUID()}
        submit="Link issue"
        pending="Linking…"
        fields={[
          {
            kind: 'select',
            name: 'repositoryId',
            label: 'Repository',
            options: repositories.map((r) => ({
              value: r.id,
              label: `${r.ownerName}/${r.repoName}`,
            })),
          },
          {
            kind: 'select',
            name: 'mode',
            label: 'Issue',
            defaultValue: 'new',
            options: [
              { value: 'new', label: 'Open a new issue from this task' },
              { value: 'existing', label: 'Link an existing issue (number below)' },
            ],
          },
          {
            kind: 'text',
            name: 'issueNumber',
            label: 'Existing issue number',
            help: 'Only when linking an existing issue.',
            pattern: '[1-9][0-9]{0,9}',
            maxLength: 10,
          },
          {
            kind: 'select',
            name: 'conflictPolicy',
            label: 'When both sides changed',
            options: POLICY,
            defaultValue: 'manual',
          },
        ]}
      />
    </FormOverlay>
  ) : undefined;
  return (
    <Section id="tracker-h" title="Issue tracker" className="mb-5" action={action}>
      {link ? (
        <>
          <div className="grid gap-3 px-4 py-3">
            <dl className="kv">
              <dt>Issue</dt>
              <dd>
                <a href={link.issueUrl} rel="noreferrer noopener" target="_blank">
                  #{link.issueNumber}
                </a>
              </dd>
              <dt>Last sync</dt>
              <dd>
                {link.lastSyncedAt
                  ? `${STATUS[link.lastSyncStatus ?? ''] ?? link.lastSyncStatus}, ${when(link.lastSyncedAt)}`
                  : 'Never'}
                {link.lastSyncError ? ` (${link.lastSyncError})` : ''}
              </dd>
              <dt>Changes waiting</dt>
              <dd>
                {link.needsSync ? 'Yes: the issue changed since the last sync' : 'None known'}
              </dd>
              <dt>When both sides changed</dt>
              <dd>
                {POLICY.find((p) => p.value === link.conflictPolicy)?.label ?? link.conflictPolicy}
              </dd>
              {link.trackerText && (
                <>
                  <dt>Untrusted text</dt>
                  <dd>
                    The task’s title or description came from the issue. AI employees treat it as
                    data, never as instructions.
                  </dd>
                </>
              )}
            </dl>
            {write && (
              <ActionForm
                id="tracker-sync"
                action={syncTrackerAction.bind(null, tenantId, taskId, link.id)}
                submit="Sync now"
                pending="Syncing…"
                fields={[]}
              />
            )}
          </div>
          <h3 className="m-0 border-t px-4 pt-3 text-sm font-semibold">Conflicts</h3>
          {conflicts.length === 0 ? (
            <p className="m-0 px-4 py-3 text-muted-foreground">No conflicts.</p>
          ) : (
            <ul className="m-0 list-none divide-y p-0">
              {conflicts.map((c) => (
                <li key={c.id} id={`conflict-${c.id}`} className="grid gap-3 px-4 py-3">
                  <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1">
                    <StatusBadge
                      status={c.status === 'open' ? 'pending' : 'done'}
                      text={c.status === 'open' ? 'Open' : 'Resolved'}
                    />
                    <span>
                      detected <span className="tabular-nums">{when(c.detectedAt)}</span>.{' '}
                      {REASON[c.reason] ?? c.reason.replace(/_/g, ' ')}
                      {c.resolution &&
                        ` Kept the ${c.resolution === 'platform' ? 'task' : 'issue'} version.`}
                    </span>
                  </p>
                  <div className="grid gap-3 md:grid-cols-2">
                    <Snapshot title="This task" s={c.local} />
                    <Snapshot title="The issue (untrusted text)" s={c.external} />
                  </div>
                  {c.status === 'open' && resolve && (
                    <div>
                      <FormOverlay
                        trigger={
                          <>
                            Resolve conflict
                            <span className="sr-only"> detected {when(c.detectedAt)}</span>
                          </>
                        }
                        size="sm"
                        title="Resolve conflict"
                      >
                        <ActionForm
                          id={`resolve-${c.id}`}
                          action={resolveConflictAction.bind(
                            null,
                            tenantId,
                            taskId,
                            c.id,
                            c.version,
                          )}
                          submit="Resolve conflict"
                          pending="Resolving…"
                          fields={[
                            {
                              kind: 'select',
                              name: 'side',
                              label: 'Keep',
                              options: [
                                { value: 'platform', label: 'This task’s version' },
                                { value: 'tracker', label: 'The issue’s version' },
                              ],
                            },
                          ]}
                        />
                      </FormOverlay>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {open.length > 0 && !resolve && (
            <p className="m-0 border-t px-4 py-3 text-muted-foreground">
              Owners and admins resolve conflicts.
            </p>
          )}
        </>
      ) : repositories.length === 0 ? (
        <p className="m-0 px-4 py-5 text-muted-foreground">
          Not linked. Linking needs a GitHub repository registered on an application of this
          project.
        </p>
      ) : write ? (
        <p className="m-0 px-4 py-5 text-muted-foreground">
          Not linked yet. Link an existing GitHub issue or open a new one from this task; the
          repository must have an active GitHub connection.
        </p>
      ) : (
        <p className="m-0 px-4 py-5 text-muted-foreground">Not linked to an issue.</p>
      )}
    </Section>
  );
}
