import { FolderRootList, type FolderRootSummary } from '@aicos/contracts';
import { FolderLock } from 'lucide-react';
import Link from 'next/link';
import { Suspense } from 'react';
import { ActionForm } from '@/components/action-form';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { api } from '@/server/api';
import { grantFolderAction, revokeFolderGrantAction } from './actions';

type Props = { tenantId: string; companyId: string; manage: boolean };

const STATE: Record<FolderRootSummary['state'], { status: string; text: string }> = {
  active: { status: 'active', text: 'Active' },
  replaced: { status: 'revoked', text: 'Replaced' },
  installation_revoked: { status: 'revoked', text: 'Installation revoked' },
};

const LEDE =
  'Granting a folder to a project lets that project’s people list it, preview one file at a time and pin a reviewed revision to a task. It never grants the host path, which stays on the worker; this page shows only an opaque handle.';

/**
 * ADR-0219 (Cowork 09): folders that enrolled installations registered, and the projects each is
 * granted to. Owners and admins grant and revoke; everyone else sees that the region exists.
 */
export function FoldersSection(props: Props) {
  if (!props.manage)
    return (
      <Section id="folders-h" title="Folders">
        <p className="m-0 px-4 py-4 text-muted-foreground">
          Read-only: owners and admins make changes. Folder handles are shown to authorized
          operators only.
        </p>
      </Section>
    );
  return (
    <Suspense
      fallback={
        <Section id="folders-h" title="Folders">
          <p className="m-0 px-4 py-4 text-muted-foreground" role="status">
            Loading folders…
          </p>
        </Section>
      }
    >
      <Folders {...props} />
    </Suspense>
  );
}

async function Folders({ tenantId, companyId }: Props) {
  const r = await api(
    FolderRootList,
    `/v1/companies/${encodeURIComponent(companyId)}/folder-roots`,
    {
      tenantId,
    },
  );
  if (!r.ok)
    return (
      <Section id="folders-h" title="Folders">
        <p className="m-0 px-4 py-4" role="alert">
          Folders could not be loaded ({r.problem.title}). Reload the page to try again.
        </p>
      </Section>
    );
  const { items, projects, previewDelivery } = r.data;
  return (
    <Section id="folders-h" title="Folders">
      {items.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FolderLock aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>No folder is registered.</EmptyTitle>
            <EmptyDescription>
              A folder appears after an enrolled private worker in this company registers it in its{' '}
              <Mono>PRIVATE_POOL_FOLDER_ROOTS</Mono> file.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <caption className="sr-only">
              Registered folders, their worker installation and project grants
            </caption>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Folder handle</TableHead>
                <TableHead>Worker installation</TableHead>
                <TableHead>Project grant</TableHead>
                <TableHead>Last seen</TableHead>
                <TableHead className="pr-4">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((root) => (
                <FolderRow
                  key={root.rootHandle}
                  root={root}
                  projects={projects}
                  tenantId={tenantId}
                  companyId={companyId}
                />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <FolderProjects tenantId={tenantId} companyId={companyId} items={items} projects={projects} />
      <p className="m-0 border-t px-4 py-3 text-muted-foreground">
        {LEDE}{' '}
        {previewDelivery === 'unavailable' &&
          'This deployment has no approved private path for file contents, so previews and pins are unavailable; listing still works.'}
      </p>
    </Section>
  );
}

/** ADR-0219 addendum (09b): each project's granted folders, side by side. */
function FolderProjects({
  tenantId,
  companyId,
  items,
  projects,
}: {
  tenantId: string;
  companyId: string;
  items: FolderRootSummary[];
  projects: { id: string; name: string }[];
}) {
  const granted = projects.filter((p) =>
    items.some((r) => r.grants.some((g) => g.active && g.projectId === p.id)),
  );
  if (!granted.length) return null;
  return (
    <nav aria-label="Folders by project" className="border-t px-4 py-3">
      <span className="text-muted-foreground">Open a project’s folders: </span>
      {granted.map((p, i) => (
        <span key={p.id}>
          {i > 0 && ' · '}
          <Link href={`/t/${tenantId}/c/${companyId}/worker-pools/folders/explore/${p.id}`}>
            {p.name}
          </Link>
        </span>
      ))}
    </nav>
  );
}

function FolderRow({
  root,
  projects,
  tenantId,
  companyId,
}: {
  root: FolderRootSummary;
  projects: { id: string; name: string }[];
  tenantId: string;
  companyId: string;
}) {
  const inst = root.installation;
  const granted = root.grants.filter((g) => g.active);
  const versions = Object.fromEntries(root.grants.map((g) => [g.projectId, g.version]));
  const grantable = projects.filter((p) => !granted.some((g) => g.projectId === p.id));
  const state = STATE[root.state];
  return (
    <TableRow>
      <TableCell className="max-w-64 pl-4 align-top break-words whitespace-normal">
        <span className="block font-medium">{root.label}</span>
        <Mono>{root.rootHandle}</Mono>
        <span className="block text-muted-foreground">Generation {root.generation}</span>
      </TableCell>
      <TableCell className="align-top whitespace-normal">
        <span className="block">{inst.poolName}</span>
        <Mono>{inst.id.slice(0, 8)}</Mono>{' '}
        <StatusBadge
          status={inst.online ? 'healthy' : 'offline'}
          text={inst.online ? 'Online' : 'Offline'}
        />
        {root.state !== 'active' && (
          <span className="mt-1 block">
            <StatusBadge status={state.status} text={state.text} />
          </span>
        )}
      </TableCell>
      <TableCell className="max-w-72 align-top whitespace-normal">
        {granted.length === 0 ? (
          <span className="text-muted-foreground">Not granted</span>
        ) : (
          <ul className="m-0 grid list-none gap-1 p-0">
            {granted.map((g) => (
              <li key={g.projectId} className="flex flex-wrap items-center gap-2 break-words">
                <span>{g.projectName}</span>
                <span className="text-muted-foreground">read</span>
                <ActionForm
                  id={`revoke-folder-${root.rootHandle}-${g.projectId}`}
                  action={revokeFolderGrantAction.bind(
                    null,
                    tenantId,
                    companyId,
                    root.rootHandle,
                    g.projectId,
                    `${g.projectName}’s grant of ${root.label}`,
                    g.version,
                  )}
                  submit={`Revoke ${g.projectName}`}
                  confirmSubmit={`Revoke ${g.projectName}`}
                  pending="Revoking…"
                  destructive
                  fields={[]}
                />
              </li>
            ))}
          </ul>
        )}
      </TableCell>
      <TableCell className="align-top">
        {inst.lastSeenAt ? (
          <span className="tabular-nums">{when(inst.lastSeenAt)}</span>
        ) : (
          <span className="text-muted-foreground">Never</span>
        )}
      </TableCell>
      <TableCell className="pr-4 align-top">
        {root.state === 'active' && grantable.length > 0 ? (
          <ActionForm
            id={`grant-folder-${root.rootHandle}`}
            action={grantFolderAction.bind(
              null,
              tenantId,
              companyId,
              root.rootHandle,
              root.label,
              versions,
            )}
            submit="Grant read"
            pending="Granting…"
            fields={[
              {
                kind: 'select',
                name: 'projectId',
                label: `Project for ${root.label}`,
                options: grantable.map((p) => ({ value: p.id, label: p.name })),
              },
            ]}
          />
        ) : (
          <span className="text-muted-foreground">
            {root.state === 'active' ? 'Granted to every project' : 'No changes'}
          </span>
        )}
      </TableCell>
    </TableRow>
  );
}
