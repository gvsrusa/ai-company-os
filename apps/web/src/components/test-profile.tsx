import { RepositoryTestProfile } from '@aicos/contracts';
import { Mono } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { FormOverlay } from '@/components/overlay';
import { setTestProfileAction } from '@/app/test-profile-actions';
import { api } from '@/server/api';

const TIMEOUTS = [30, 60, 90, 120, 150];

/**
 * The repository's test profile (ADR-0074): the fixed command, in a pinned offline image, that
 * runs before an AI employee's pull request is published. Anything but a passing suite with at
 * least one test keeps the pull request a draft. Owners and admins change it.
 */
export async function TestProfileControl({
  tenantId,
  applicationId,
  repositoryId,
  repositoryName,
  manage,
}: {
  tenantId: string;
  applicationId: string;
  repositoryId: string;
  repositoryName: string;
  manage: boolean;
}) {
  const r = await api(
    RepositoryTestProfile,
    `/v1/repositories/${encodeURIComponent(repositoryId)}/test-profile`,
    { tenantId },
  );
  if (!r.ok)
    return (
      <span className="block w-full text-muted-foreground">Test profile could not be loaded.</span>
    );
  const p = r.data;
  const runner = p.runners.find((x) => x.runner === p.runner);
  return (
    <span className="flex w-full flex-wrap items-start gap-x-3 gap-y-2 text-muted-foreground">
      <span className="min-w-60 flex-1">
        Tests before publishing: <Mono>{p.command}</Mono>{' '}
        <span className="text-foreground">({runner?.label ?? p.runner})</span>, up to{' '}
        <span className="tabular-nums">{p.timeoutSeconds}</span> s
        {p.version === 0 ? ', the platform default' : `, version ${p.version}`}. Zero tests, missing
        packages or a timeout keep the pull request a draft.
      </span>
      {manage && (
        <FormOverlay
          trigger={
            <>
              Change tests
              <span className="sr-only"> for {repositoryName}</span>
            </>
          }
          size="sm"
          title={`Tests for ${repositoryName}`}
          description="Runs before an AI employee's pull request is published, with no network: packages must be committed to the repository. New runs use the change; queued runs keep their profile."
        >
          <ActionForm
            id={`test-profile-${repositoryId}`}
            action={setTestProfileAction.bind(
              null,
              tenantId,
              applicationId,
              repositoryId,
              p.version,
            )}
            submit="Save tests"
            pending="Saving…"
            fields={[
              {
                kind: 'select',
                name: 'runner',
                label: 'Test runner',
                defaultValue: p.runner,
                options: p.runners.map((x) => ({
                  value: x.runner,
                  label: `${x.label}: ${x.command}`,
                })),
              },
              {
                kind: 'select',
                name: 'timeoutSeconds',
                label: 'Stop the suite after',
                defaultValue: String(p.timeoutSeconds),
                options: TIMEOUTS.map((t) => ({ value: String(t), label: `${t} seconds` })),
              },
            ]}
          />
        </FormOverlay>
      )}
    </span>
  );
}
