import Link from 'next/link';
import type { z } from 'zod';
import type { Connection, Repository } from '@aicos/contracts';
import { buttonVariants } from '@/components/ui/button';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { verifyRepositoryAction } from '@/app/engineering-actions';

/**
 * ADR-0163: a registered repository's verify action, by its provider. A local git repository is
 * verified without a connection ("Verify local repository", nothing to choose). A GitHub one is
 * verified through one of its company's active GitHub connections, the only ones offered; with
 * none, the action is a link to the connection step that comes back to this row. The API derives
 * provider and company from the repository and rechecks the connection on submit; the provider's
 * answer decides the result. Following a link verifies nothing.
 */
export function VerifyRepository({
  tenantId,
  applicationId,
  companyId,
  repository: r,
  connections,
  selected,
}: {
  tenantId: string;
  applicationId: string;
  companyId: string;
  repository: z.infer<typeof Repository>;
  /** The company's active GitHub connections. */
  connections: z.infer<typeof Connection>[];
  /** The row a link selected: its GitHub form opens on arrival. */
  selected: boolean;
}) {
  const name = `${r.ownerName}/${r.repoName}`;
  const action = verifyRepositoryAction.bind(null, tenantId, applicationId, r.id, r.provider);
  if (r.provider === 'local_git')
    return (
      <ActionForm
        id={`verify-${r.id}`}
        action={action}
        submit={
          <>
            Verify local repository<span className="sr-only">: {name}</span>
          </>
        }
        pending="Checking the repository…"
        secondary={!selected}
        compact
        fields={[]}
      />
    );
  if (connections.length === 0) {
    const back = new URLSearchParams({ application: applicationId, repository: r.id });
    return (
      <Link
        href={`/t/${tenantId}/c/${companyId}/integrations?${back}#conns-h`}
        className={buttonVariants({ variant: selected ? 'default' : 'outline', size: 'sm' })}
      >
        Connect GitHub to verify<span className="sr-only">: {name}</span>
      </Link>
    );
  }
  return (
    <FormOverlay
      trigger={
        <>
          Verify on GitHub<span className="sr-only">: {name}</span>
        </>
      }
      variant={selected ? 'default' : 'outline'}
      size="sm"
      title="Verify on GitHub"
      description={`Checks ${name} through one of this company's active GitHub connections.`}
      {...(selected ? { openOnHash: `repo-${r.id}` } : {})}
    >
      <ActionForm
        id={`verify-${r.id}`}
        action={action}
        submit="Verify on GitHub"
        pending="Checking GitHub…"
        fields={[
          {
            kind: 'select',
            name: 'connectionId',
            label: 'GitHub connection',
            options: connections.map((c) => ({
              value: c.id,
              label: `${c.displayName} (${c.accountLogin ?? 'unverified'})`,
            })),
          },
        ]}
      />
    </FormOverlay>
  );
}
