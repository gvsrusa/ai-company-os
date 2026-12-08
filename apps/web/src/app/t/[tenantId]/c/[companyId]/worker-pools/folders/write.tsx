import { FolderRootList, FolderWriteSettings, type FolderWriteGrant } from '@aicos/contracts';
import Link from 'next/link';
import { Suspense } from 'react';
import { ActionForm } from '@/components/action-form';
import { Mono, Section, StatusBadge } from '@/components/bits';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { api } from '@/server/api';
import {
  folderWriteOptInAction,
  grantFolderWriteAction,
  revokeFolderWriteAction,
} from './batch-actions';

type Props = { tenantId: string; companyId: string; manage: boolean };

const GRANT_STATE: Record<FolderWriteGrant['state'], string> = {
  active: 'Active',
  revoked: 'Revoked',
  replaced: 'Folder replaced',
  installation_revoked: 'Installation revoked',
  not_dedicated: 'Installation not opted in',
};

const LEDE =
  'Write-back lets a project stage and publish reviewed file batches on a registered folder. It needs three separate decisions: the installation is a dedicated host (here, and PRIVATE_POOL_FOLDER_WRITE=dedicated with "write": true on the machine), the project may stage, and the project may publish. Shared or read-only installations never change customer folders.';

/** ADR-0226 (Cowork 10): dedicated-host opt-in and per-project stage/publish grants. */
export function FolderWriteSection(props: Props) {
  const batches = `/t/${props.tenantId}/c/${props.companyId}/worker-pools/folders/batches`;
  const link = <Link href={batches}>File batches</Link>;
  if (!props.manage)
    return (
      <Section id="folder-write-h" title="Folder write-back" action={link}>
        <p className="m-0 px-4 py-4 text-muted-foreground">
          Read-only: owners and admins decide which installations and projects may write.
        </p>
      </Section>
    );
  return (
    <Suspense
      fallback={
        <Section id="folder-write-h" title="Folder write-back" action={link}>
          <p className="m-0 px-4 py-4 text-muted-foreground" role="status">
            Loading write-back settings…
          </p>
        </Section>
      }
    >
      <FolderWrite {...props} link={link} />
    </Suspense>
  );
}

async function FolderWrite({ tenantId, companyId, link }: Props & { link: React.ReactNode }) {
  const c = encodeURIComponent(companyId);
  const [settings, roots] = await Promise.all([
    api(FolderWriteSettings, `/v1/companies/${c}/folder-write`, { tenantId }),
    api(FolderRootList, `/v1/companies/${c}/folder-roots`, { tenantId }),
  ]);
  if (!settings.ok || !roots.ok)
    return (
      <Section id="folder-write-h" title="Folder write-back" action={link}>
        <p className="m-0 px-4 py-4" role="alert">
          Write-back settings could not be loaded. Reload the page to try again.
        </p>
      </Section>
    );
  const { installations, grants, writeBack } = settings.data;
  const dedicated = new Set(installations.filter((i) => i.dedicated).map((i) => i.installationId));
  const writable = roots.data.items.filter(
    (r) => r.state === 'active' && dedicated.has(r.installation.id),
  );
  return (
    <Section id="folder-write-h" title="Folder write-back" action={link}>
      {writeBack === 'unavailable' && (
        <p className="m-0 border-b px-4 py-3" role="status">
          Write-back is not qualified for this deployment yet: nothing is staged or published. An
          operator enables it with <Mono>FOLDER_WRITE_BACK=enabled</Mono> on the API.
        </p>
      )}
      {installations.length === 0 ? (
        <p className="m-0 px-4 py-4 text-muted-foreground">
          No enrolled installation yet. Write-back is decided per installation once one enrolls.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <caption className="sr-only">
              Installations and whether each is a dedicated host
            </caption>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Installation</TableHead>
                <TableHead>Dedicated host</TableHead>
                <TableHead className="pr-4">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {installations.map((i) => (
                <TableRow key={i.installationId}>
                  <TableCell className="pl-4 align-top whitespace-normal">
                    <span className="block">{i.poolName}</span>
                    <Mono>{i.installationId.slice(0, 8)}</Mono>{' '}
                    <StatusBadge
                      status={i.status === 'revoked' ? 'revoked' : i.online ? 'healthy' : 'offline'}
                      text={i.status === 'revoked' ? 'Revoked' : i.online ? 'Online' : 'Offline'}
                    />
                  </TableCell>
                  <TableCell className="align-top">{i.dedicated ? 'Yes' : 'No'}</TableCell>
                  <TableCell className="pr-4 align-top">
                    {i.status === 'active' || i.dedicated ? (
                      <ActionForm
                        id={`folder-write-${i.installationId}`}
                        action={folderWriteOptInAction.bind(
                          null,
                          tenantId,
                          companyId,
                          i.installationId,
                          !i.dedicated,
                          i.version,
                        )}
                        submit={i.dedicated ? 'Stop write-back' : 'Opt in as dedicated host'}
                        confirmSubmit="Stop write-back"
                        pending="Saving…"
                        destructive={i.dedicated}
                        fields={[]}
                      />
                    ) : (
                      <span className="text-muted-foreground">No changes</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {grants.length > 0 && (
        <div className="overflow-x-auto border-t">
          <Table>
            <caption className="sr-only">Project write grants</caption>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Folder</TableHead>
                <TableHead>Project</TableHead>
                <TableHead>May</TableHead>
                <TableHead>State</TableHead>
                <TableHead className="pr-4">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {grants.map((g) => (
                <TableRow key={`${g.projectId}:${g.rootHandle}:${g.capability}`}>
                  <TableCell className="pl-4 align-top break-words whitespace-normal">
                    {g.label}
                  </TableCell>
                  <TableCell className="align-top break-words whitespace-normal">
                    {g.projectName}
                  </TableCell>
                  <TableCell className="align-top">{g.capability}</TableCell>
                  <TableCell className="align-top">
                    <StatusBadge
                      status={g.state === 'active' ? 'approved' : 'revoked'}
                      text={GRANT_STATE[g.state]}
                    />
                  </TableCell>
                  <TableCell className="pr-4 align-top">
                    {g.revokedAt === null ? (
                      <ActionForm
                        id={`revoke-write-${g.projectId}-${g.rootHandle}-${g.capability}`}
                        action={revokeFolderWriteAction.bind(
                          null,
                          tenantId,
                          companyId,
                          g.rootHandle,
                          g.projectId,
                          g.capability,
                          `${g.projectName}’s ${g.capability} grant of ${g.label}`,
                          g.version,
                        )}
                        submit={`Revoke ${g.capability}`}
                        confirmSubmit={`Revoke ${g.capability}`}
                        pending="Revoking…"
                        destructive
                        fields={[]}
                      />
                    ) : (
                      <span className="text-muted-foreground">No changes</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {writable.map((root) => {
        const readers = root.grants.filter((g) => g.active);
        if (!readers.length) return null;
        const versions = Object.fromEntries(
          grants
            .filter((g) => g.rootHandle === root.rootHandle)
            .map((g) => [`${g.projectId}:${g.capability}`, g.version]),
        );
        return (
          <div key={root.rootHandle} className="border-t px-4 py-3">
            <ActionForm
              id={`grant-write-${root.rootHandle}`}
              action={grantFolderWriteAction.bind(
                null,
                tenantId,
                companyId,
                root.rootHandle,
                root.installation.id,
                versions,
              )}
              submit={`Grant on ${root.label}`}
              pending="Granting…"
              fields={[
                {
                  kind: 'select',
                  name: 'projectId',
                  label: `Project reading ${root.label}`,
                  options: readers.map((p) => ({ value: p.projectId, label: p.projectName })),
                },
                {
                  kind: 'select',
                  name: 'capability',
                  label: 'May',
                  options: [
                    { value: 'stage', label: 'Stage batches (no change on disk)' },
                    { value: 'publish', label: 'Publish reviewed batches' },
                  ],
                },
              ]}
            />
          </div>
        );
      })}
      <p className="m-0 border-t px-4 py-3 text-muted-foreground">{LEDE}</p>
    </Section>
  );
}
