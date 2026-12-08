import { randomUUID } from 'node:crypto';
import {
  Company,
  FOLDER_INTAKE_ITEM_BYTES,
  FOLDER_INTAKE_ITEMS,
  FOLDER_INTAKE_TOTAL_BYTES,
  FolderExplorer,
  type FolderExplorerRoot,
  Project,
} from '@aicos/contracts';
import { FolderSearch } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { SectionTitle } from '@/components/catalog-bits';
import { Button } from '@/components/ui/button';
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
import { must } from '@/server/data';
import { FindDuplicates } from '../../duplicates';
import { GitChanges } from '../../git-changes';
import { copyFileAction } from '../../intake-actions';
import { IntakePicker } from '../../intake-picker';

export const metadata: Metadata = { title: 'Project folders' };
export const dynamic = 'force-dynamic';

const STATE: Record<FolderExplorerRoot['state'], { status: string; text: string }> = {
  active: { status: 'active', text: 'Active' },
  replaced: { status: 'revoked', text: 'Replaced on the machine' },
  installation_revoked: { status: 'revoked', text: 'Installation revoked' },
  revoked: { status: 'revoked', text: 'Grant revoked' },
};

/**
 * ADR-0219 addendum (09b): every folder granted to one project, side by side, with a search by
 * name across what was listed from them, sending files to a folder's installation, and a reviewed
 * copy within or between folders of one installation.
 */
export default async function ProjectFolders({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string; projectId: string }>;
  searchParams: Promise<{
    q?: string;
    cursor?: string;
    scan?: string;
    git?: string;
    wt?: string;
    change?: string;
    act?: string;
    sel?: string;
  }>;
}) {
  const { tenantId, companyId, projectId } = await params;
  const { q, cursor, scan, git, wt, change, act, sel } = await searchParams;
  const t = { tenantId };
  const query = new URLSearchParams();
  if (q) query.set('q', q);
  if (q && cursor) query.set('cursor', cursor);
  const [company, project, r] = await Promise.all([
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t).then(must),
    api(Project, `/v1/projects/${encodeURIComponent(projectId)}`, t).then(must),
    api(
      FolderExplorer,
      `/v1/projects/${encodeURIComponent(projectId)}/folder-explorer${query.size ? `?${query}` : ''}`,
      t,
    ),
  ]);
  const here = `/t/${tenantId}/c/${companyId}/worker-pools/folders/explore/${projectId}`;
  const title = (
    <SectionTitle
      tenantId={tenantId}
      companyId={companyId}
      companyName={company.name}
      title={`${project.name} folders`}
      lede="Every folder granted to this project, from any enrolled installation. Host paths stay on the machines; search covers names the installations listed in the last 30 days."
      readOnly={
        r.ok && !r.data.writePermitted
          ? 'Read-only: your role can look, but not send, save or copy files.'
          : undefined
      }
    />
  );
  if (!r.ok) {
    const stale = r.problem.code === 'folder_cursor_stale';
    return (
      <>
        {title}
        <p className="m-0 px-4 py-4" role="alert">
          {stale ? r.problem.detail : `Folders could not be loaded (${r.problem.title}).`}{' '}
          <Link href={stale && q ? `${here}?q=${encodeURIComponent(q)}` : here}>
            {stale ? 'Search again' : 'Reload'}
          </Link>
        </p>
      </>
    );
  }
  const x = r.data;
  const active = x.roots.filter((root) => root.state === 'active');
  const intakeRoots =
    x.writePermitted && x.delivery === 'available'
      ? active
          .filter((root) => root.intakeSupported)
          .map((root) => ({
            rootHandle: root.rootHandle,
            label: root.label,
            saveAvailable: root.stagePermitted && root.batchOpsSupported,
          }))
      : [];
  const copyTargets = active.filter((root) => root.stagePermitted && root.batchOpsSupported);
  return (
    <>
      {title}
      <Section id="roots-h" title="Folders" count={x.roots.length}>
        {x.roots.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FolderSearch aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>No folder is granted to this project.</EmptyTitle>
              <EmptyDescription>
                An owner or admin grants registered folders on the{' '}
                <Link href={`/t/${tenantId}/c/${companyId}/worker-pools`}>worker pools</Link> page.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <caption className="sr-only">Folders granted to {project.name}</caption>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Folder</TableHead>
                  <TableHead>State</TableHead>
                  <TableHead>Installation</TableHead>
                  <TableHead>Supports</TableHead>
                  <TableHead className="pr-4">Last listed</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {x.roots.map((root) => (
                  <TableRow key={`${root.rootHandle}-${root.grantVersion}`}>
                    <TableCell className="max-w-72 pl-4 align-top break-words whitespace-normal">
                      <span className="block font-medium">{root.label}</span>
                      <span className="text-muted-foreground">Generation {root.generation}</span>
                    </TableCell>
                    <TableCell className="align-top">
                      <StatusBadge {...STATE[root.state]} />
                    </TableCell>
                    <TableCell className="align-top">
                      <StatusBadge
                        status={root.online ? 'healthy' : 'offline'}
                        text={root.online ? 'Online' : 'Offline'}
                      />
                    </TableCell>
                    <TableCell className="align-top whitespace-normal">
                      {[
                        root.intakeSupported && 'Receiving files',
                        root.batchOpsSupported && 'Saving and copying',
                        root.stagePermitted && 'Staging for this project',
                      ]
                        .filter(Boolean)
                        .join(' · ') || <span className="text-muted-foreground">Reading only</span>}
                    </TableCell>
                    <TableCell className="pr-4 align-top tabular-nums">
                      {root.listedAt ? (
                        when(root.listedAt)
                      ) : (
                        <span className="text-muted-foreground">Never</span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Section>

      <Section id="search-h" title="Find by name">
        <form
          method="get"
          action={here}
          role="search"
          className="flex flex-wrap items-end gap-3 px-4 py-4"
        >
          <div className="field">
            <label htmlFor="folder-q">Name contains</label>
            <input id="folder-q" name="q" defaultValue={q ?? ''} maxLength={100} required />
          </div>
          <Button type="submit" variant="outline" size="lg">
            Search
          </Button>
        </form>
        {x.query !== null &&
          (x.matches.length === 0 ? (
            <p className="m-0 px-4 pb-4 text-muted-foreground" role="status">
              Nothing listed matches “{x.query}”. Only folders an installation listed recently are
              searched; list a folder from its project first.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <caption className="sr-only">
                  Listed entries whose names contain “{x.query}”
                </caption>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Name</TableHead>
                    <TableHead>Folder</TableHead>
                    <TableHead className="pr-4">Size</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {x.matches.map((m) => (
                    <TableRow key={`${m.manifestId}-${m.entryId}`}>
                      <TableCell className="max-w-96 pl-4 align-top whitespace-normal [overflow-wrap:anywhere]">
                        <span className="block font-medium">{m.name}</span>
                        <span className="text-muted-foreground">{m.path}</span>
                      </TableCell>
                      <TableCell className="align-top break-words whitespace-normal">
                        {m.label}
                      </TableCell>
                      <TableCell className="pr-4 align-top tabular-nums">
                        {m.kind === 'directory'
                          ? 'Folder'
                          : m.sizeBytes === null
                            ? '—'
                            : `${m.sizeBytes} bytes`}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {x.nextCursor && (
                <p className="m-0 px-4 py-3">
                  <Link
                    href={`${here}?q=${encodeURIComponent(x.query)}&cursor=${encodeURIComponent(x.nextCursor)}`}
                  >
                    More matches
                  </Link>
                </p>
              )}
            </div>
          ))}
      </Section>

      <FindDuplicates
        tenantId={tenantId}
        companyId={companyId}
        projectId={projectId}
        roots={x.roots}
        scanId={scan}
        here={here}
      />

      <GitChanges
        tenantId={tenantId}
        companyId={companyId}
        projectId={projectId}
        roots={x.roots}
        here={here}
        inspectionId={git}
        worktreeId={wt}
        changeId={change}
        keep={{ action: act, paths: sel ? sel.split('\n').filter(Boolean) : [] }}
      />

      {x.writePermitted && (
        <Section id="send-h" title="Send files">
          {x.delivery === 'unavailable' ? (
            <p className="m-0 px-4 py-4 text-muted-foreground">
              This deployment has no approved private path for file contents, so files cannot be
              sent to an installation.
            </p>
          ) : (
            <IntakePicker
              tenantId={tenantId}
              companyId={companyId}
              projectId={projectId}
              roots={intakeRoots}
              limits={{
                items: FOLDER_INTAKE_ITEMS,
                itemBytes: FOLDER_INTAKE_ITEM_BYTES,
                totalBytes: FOLDER_INTAKE_TOTAL_BYTES,
              }}
            />
          )}
        </Section>
      )}

      {x.writePermitted && copyTargets.length > 0 && (
        <Section id="copy-h" title="Copy a file">
          <div className="px-4 py-4">
            <ActionForm
              id="copy-file"
              action={copyFileAction.bind(null, tenantId, companyId, projectId)}
              idempotencyKey={randomUUID()}
              submit="Stage copy"
              pending="Staging…"
              fields={[
                { kind: 'text', name: 'title', label: 'Title', required: true, maxLength: 120 },
                {
                  kind: 'select',
                  name: 'source',
                  label: 'From folder',
                  options: active.map((root) => ({ value: root.rootHandle, label: root.label })),
                },
                {
                  kind: 'text',
                  name: 'sourcePath',
                  label: 'From path',
                  required: true,
                  maxLength: 300,
                },
                {
                  kind: 'select',
                  name: 'destination',
                  label: 'To folder',
                  options: copyTargets.map((root) => ({
                    value: root.rootHandle,
                    label: root.label,
                  })),
                },
                {
                  kind: 'text',
                  name: 'destinationPath',
                  label: 'To path',
                  required: true,
                  maxLength: 300,
                  help: 'Both folders must be on the same installation. The installation stages the copy; nothing changes until you review and publish it. The source is never removed.',
                },
              ]}
            />
          </div>
        </Section>
      )}
    </>
  );
}
