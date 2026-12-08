import { randomUUID } from 'node:crypto';
import {
  Company,
  FolderIntake,
  type FolderIntakeItemState,
  FolderIntakeTransfer,
} from '@aicos/contracts';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { SectionTitle } from '@/components/catalog-bits';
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
import { askDownloadAction, saveIntakeAction } from '../../intake-actions';

export const metadata: Metadata = { title: 'Sent files' };
export const dynamic = 'force-dynamic';

const ITEM: Record<FolderIntakeItemState, { status: string; text: string }> = {
  pending: { status: 'pending', text: 'Waiting for the installation' },
  pinned: { status: 'succeeded', text: 'Pinned on the installation' },
  staged: { status: 'in_review', text: 'In a save batch' },
  published: { status: 'succeeded', text: 'Saved into the folder' },
  changed: { status: 'failed', text: 'Pinned copy changed' },
  refused: { status: 'failed', text: 'Refused' },
  expired: { status: 'revoked', text: 'Expired before it was pinned' },
  unknown: { status: 'blocked', text: 'Installation never answered' },
};

/**
 * ADR-0219 addendum (09b): one set of sent files and what the installation did with each: pinned
 * in its own state (never the folder), refused, or never answered. Pinned files can be fetched
 * back by the person who asks, or saved into the folder through a reviewed import batch.
 */
export default async function SentFiles({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string; intakeId: string }>;
  searchParams: Promise<{ download?: string }>;
}) {
  const { tenantId, companyId, intakeId } = await params;
  const { download } = await searchParams;
  const t = { tenantId };
  const [company, n] = await Promise.all([
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t).then(must),
    api(FolderIntake, `/v1/folder-intakes/${encodeURIComponent(intakeId)}`, t).then(must),
  ]);
  const asked = download
    ? await api(
        FolderIntakeTransfer,
        `/v1/folder-intake-transfers/${encodeURIComponent(download)}`,
        t,
      )
    : null;
  const base = `/t/${tenantId}/c/${companyId}/worker-pools/folders`;
  const here = `${base}/intakes/${intakeId}`;
  const askedItem = asked?.ok ? n.items.find((i) => i.id === asked.data.itemId) : undefined;
  const pinned = n.items.filter((i) => i.state === 'pinned');
  const canSave = n.uploadPermitted && n.rootCurrent && !n.saveBatchId && pinned.length > 0;
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Sent files"
        lede={`${n.summary.pinned} of ${n.summary.total} pinned on the installation of ${n.label ?? 'a folder no longer visible to you'}. Sent ${when(n.createdAt)}; unpinned files expire ${when(n.expiresAt)}.`}
        readOnly={n.uploadPermitted ? undefined : 'Read-only: your role cannot send or save files.'}
      />
      {!n.rootCurrent && (
        <p className="m-0 px-4 py-3" role="status">
          The folder’s grant, generation or installation changed since these files were declared:
          nothing more is sent or saved from this set.
        </p>
      )}
      {asked && (
        <p
          className="m-0 px-4 py-3"
          role={asked.ok && asked.data.status === 'failed' ? 'alert' : 'status'}
        >
          {!asked.ok ? (
            'That download is not available to you.'
          ) : asked.data.contentReady ? (
            <>
              <a
                href={`${base}/transfers/${asked.data.id}?name=${encodeURIComponent(askedItem?.name.split('/').pop() ?? 'file')}`}
                download
              >
                Download {askedItem?.name ?? 'the file'}
              </a>{' '}
              — available to you for 5 minutes.
            </>
          ) : ['queued', 'leased'].includes(asked.data.status) ? (
            <>
              The installation is sending the file.{' '}
              <Link href={`${here}?download=${asked.data.id}`}>Check again</Link>
            </>
          ) : (
            `The file was not delivered: ${asked.data.reason ?? asked.data.outcome ?? asked.data.status}.`
          )}
        </p>
      )}
      <Section id="items-h" title="Files" count={n.items.length}>
        <div className="overflow-x-auto">
          <Table>
            <caption className="sr-only">
              Sent files and what the installation did with each
            </caption>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">File</TableHead>
                <TableHead>Size</TableHead>
                <TableHead>State</TableHead>
                <TableHead className="pr-4">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {n.items.map((i) => (
                <TableRow key={i.id}>
                  <TableCell className="max-w-96 pl-4 align-top whitespace-normal [overflow-wrap:anywhere]">
                    <span className="block font-medium">{i.name}</span>
                    <span className="text-muted-foreground">{i.observedType}</span>
                  </TableCell>
                  <TableCell className="align-top tabular-nums">{i.expectedBytes} bytes</TableCell>
                  <TableCell className="max-w-72 align-top whitespace-normal">
                    <StatusBadge {...ITEM[i.state]} />
                    {i.reason && <span className="block text-muted-foreground">{i.reason}</span>}
                  </TableCell>
                  <TableCell className="pr-4 align-top">
                    {i.state === 'pinned' && n.uploadPermitted && n.rootCurrent ? (
                      <ActionForm
                        id={`download-${i.id}`}
                        action={askDownloadAction.bind(null, tenantId, companyId, intakeId, i.id)}
                        submit={`Get ${i.name.split('/').pop()} back`}
                        pending="Asking…"
                        secondary
                        compact
                        fields={[]}
                      />
                    ) : i.batchId ? (
                      <Link href={`${base}/batches/${i.batchId}`}>Open save batch</Link>
                    ) : (
                      <span className="text-muted-foreground">None</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Section>
      {n.saveBatchId ? (
        <p className="m-0 px-4 py-3">
          These files are in a <Link href={`${base}/batches/${n.saveBatchId}`}>save batch</Link>;
          review and publish it there.
        </p>
      ) : (
        canSave && (
          <Section id="save-h" title="Save to the project folder">
            <div className="px-4 py-4">
              <ActionForm
                id="save-intake"
                action={saveIntakeAction.bind(null, tenantId, companyId, intakeId)}
                idempotencyKey={randomUUID()}
                submit="Stage save"
                pending="Staging…"
                fields={[
                  { kind: 'text', name: 'title', label: 'Title', required: true, maxLength: 120 },
                  {
                    kind: 'text',
                    name: 'destination',
                    label: 'Destination folder inside it',
                    maxLength: 300,
                    defaultValue: n.destination ?? '',
                    help: 'The installation stages every pinned file there as a reviewed batch; nothing is written until you publish it.',
                  },
                ]}
              />
            </div>
          </Section>
        )
      )}
    </>
  );
}
