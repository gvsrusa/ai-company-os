import { randomUUID } from 'node:crypto';
import { Company, FileBatchList, ProjectFolderGrantList, ProjectPage } from '@aicos/contracts';
import { FolderSync } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { Section, StatusBadge } from '@/components/bits';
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
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import { stageFileBatchAction } from '../batch-actions';
import { BATCH_STATUS } from './status';

export const metadata: Metadata = { title: 'File batches' };
export const dynamic = 'force-dynamic';

/**
 * ADR-0226 (Cowork 10): reviewed file batches of the company's registered folders. Anyone in the
 * company sees them; writers of a project with a stage grant propose new ones.
 */
export default async function FileBatches({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const [tenant, company, list, projects] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(FileBatchList, `/v1/companies/${c}/file-batches`, t).then(must),
    api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, t).then(must),
  ]);
  const writer = canCreateProjects(tenant.role);
  // Folders each project reads: the only places a batch can be proposed.
  const folders = writer
    ? (
        await Promise.all(
          projects.items.map((p) =>
            api(
              ProjectFolderGrantList,
              `/v1/projects/${encodeURIComponent(p.id)}/folder-grants`,
              t,
            ).then((r) =>
              r.ok
                ? r.data.items
                    .filter((g) => g.state === 'active')
                    .map((g) => ({
                      value: `${p.id}:${g.rootHandle}`,
                      label: `${p.name} · ${g.label}`,
                    }))
                : [],
            ),
          ),
        )
      ).flat()
    : [];
  const base = `/t/${tenantId}/c/${companyId}/worker-pools/folders/batches`;
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="File batches"
        lede="A file batch moves, merges or deletes files in a registered folder. The folder’s private worker stages it first — computing every change without touching the folder — and publishes only the changes you review, select and confirm. Every path gets a receipt."
        readOnly={
          writer
            ? undefined
            : 'Read-only: auditors review batches but never propose or publish them.'
        }
      />
      {list.writeBack === 'unavailable' && (
        <p className="m-0 px-4 py-3" role="status">
          Write-back is not qualified for this deployment yet: batches cannot be staged or
          published.
        </p>
      )}
      <Section id="batches-h" title="Batches" count={list.items.length}>
        {list.items.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FolderSync aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>No file batch yet.</EmptyTitle>
              <EmptyDescription>
                A batch appears once someone proposes one on a folder their project may stage on.{' '}
                <Link href={`/t/${tenantId}/c/${companyId}/worker-pools`}>Open worker pools</Link>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <caption className="sr-only">File batches, newest first</caption>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Batch</TableHead>
                  <TableHead>Folder</TableHead>
                  <TableHead>Changes</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="pr-4">Updated</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.items.map((b) => (
                  <TableRow key={b.id}>
                    <TableCell className="max-w-72 pl-4 align-top break-words whitespace-normal">
                      <Link href={`${base}/${b.id}`}>{b.title}</Link>
                      <span className="block text-muted-foreground">{b.projectName}</span>
                    </TableCell>
                    <TableCell className="align-top break-words whitespace-normal">
                      {b.label}
                    </TableCell>
                    <TableCell className="align-top tabular-nums">{b.operationCount}</TableCell>
                    <TableCell className="align-top">
                      <StatusBadge {...BATCH_STATUS[b.status]} />
                    </TableCell>
                    <TableCell className="pr-4 align-top tabular-nums">
                      {when(b.updatedAt)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Section>
      {writer && list.writeBack === 'available' && (
        <Section id="propose-h" title="Propose a batch">
          {folders.length === 0 ? (
            <p className="m-0 px-4 py-4 text-muted-foreground">
              None of your projects reads a registered folder yet. An owner or admin grants a folder
              to a project, then lets it stage, on the worker pools page.
            </p>
          ) : (
            <div className="px-4 py-4">
              <ActionForm
                id="stage-batch"
                action={stageFileBatchAction.bind(null, tenantId, companyId)}
                idempotencyKey={randomUUID()}
                submit="Stage batch"
                pending="Staging…"
                fields={[
                  { kind: 'select', name: 'folder', label: 'Project and folder', options: folders },
                  { kind: 'text', name: 'title', label: 'Title', required: true, maxLength: 120 },
                  {
                    kind: 'textarea',
                    name: 'lines',
                    label: 'Changes, one per line',
                    help: 'move docs/a.md -> archive/a.md · merge notes/1.md, notes/2.md -> notes/all.md · delete docs/old.txt. Paths are relative to the folder. Staging changes nothing on disk.',
                    required: true,
                    code: true,
                  },
                ]}
              />
            </div>
          )}
        </Section>
      )}
    </>
  );
}
