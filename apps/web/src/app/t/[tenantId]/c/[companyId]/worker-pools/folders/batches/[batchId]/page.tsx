import { randomUUID } from 'node:crypto';
import { Company, FileBatch, type FileBatchOperation } from '@aicos/contracts';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ActionForm, type FieldSpec } from '@/components/action-form';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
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
import { must } from '@/server/data';
import { fileBatchStepAction, publishFileBatchAction } from '../../batch-actions';
import { BATCH_STATUS, CHECK, PUBLISHABLE, RECEIPT } from '../status';

export const metadata: Metadata = { title: 'Review file batch' };
export const dynamic = 'force-dynamic';

const short = (d: string | null) => (d === null ? '—' : d === 'absent' ? 'absent' : d.slice(7, 19));
const KIND = {
  move: 'Move',
  merge: 'Merge',
  delete: 'Delete',
  import: 'Save sent file',
  copy: 'Copy',
} as const;

/**
 * ADR-0226 (Cowork 10): review one batch's staged manifest, then publish exactly the selected
 * changes. Overwrites and deletes each need their file name typed. Reconcile and discard never
 * write to the folder.
 */
export default async function FileBatchReview({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string; batchId: string }>;
}) {
  const { tenantId, companyId, batchId } = await params;
  const t = { tenantId };
  const [company, b] = await Promise.all([
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t).then(must),
    api(FileBatch, `/v1/file-batches/${encodeURIComponent(batchId)}`, t).then(must),
  ]);
  const working = ['staging', 'publishing', 'reconciling'].includes(b.status);
  const open = b.operations.filter(
    (o) => o.check && PUBLISHABLE.has(o.check) && o.latestReceipt !== 'applied',
  );
  const canPublish =
    b.publishPermitted &&
    b.rootCurrent &&
    ['staged', 'partial'].includes(b.status) &&
    open.length > 0;
  const canReconcile =
    b.publishPermitted && ['partial', 'published', 'reconciliation_required'].includes(b.status);
  const canDiscard =
    (b.publishPermitted || b.stagePermitted) &&
    ['staged', 'partial', 'stage_failed'].includes(b.status);
  const confirmFields: FieldSpec[] = open
    .filter((o) => o.confirmName)
    .map((o) => ({
      kind: 'text',
      name: `confirm-${o.id}`,
      label: `Type ${o.confirmName} to ${o.check === 'delete' ? 'delete' : 'overwrite'} ${o.destination ?? o.sources[0]?.path ?? ''}`,
      help: 'Only needed when this change is selected. The receipt keeps the previous revision.',
      maxLength: 300,
    }));
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title={b.title}
        lede={
          <>
            {b.projectName} · {b.label} (generation {b.rootGeneration}) ·{' '}
            <StatusBadge {...BATCH_STATUS[b.status]} />{' '}
            <Link href={`/t/${tenantId}/c/${companyId}/worker-pools/folders/batches`}>
              All file batches
            </Link>
          </>
        }
      />
      <div className="grid gap-2 px-4" aria-live="polite">
        {b.reason && (
          <p className="m-0" role="status">
            {b.reason}
          </p>
        )}
        {working && (
          <p className="m-0 text-muted-foreground" role="status">
            The installation is working on this batch
            {b.installationOnline ? '' : ', but it is offline right now'}. Reload to see its answer.
          </p>
        )}
        {!b.rootCurrent && (
          <p className="m-0" role="alert">
            The folder was reconfigured or its installation revoked since staging; this batch can no
            longer be published. Stage it again.
          </p>
        )}
        {b.writeBack === 'unavailable' && (
          <p className="m-0" role="status">
            Write-back is not qualified for this deployment yet.
          </p>
        )}
      </div>

      <Section id="manifest-h" title="Manifest" count={b.operations.length}>
        <div className="overflow-x-auto">
          <Table>
            <caption className="sr-only">
              Each change applies only if its source and destination still match the staged
              revisions
            </caption>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">#</TableHead>
                <TableHead>Change</TableHead>
                <TableHead>Source</TableHead>
                <TableHead>Destination</TableHead>
                <TableHead>Check</TableHead>
                <TableHead className="pr-4">Latest receipt</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {b.operations.map((o) => (
                <OperationRow key={o.id} o={o} />
              ))}
            </TableBody>
          </Table>
        </div>
        {b.manifestDigest && (
          <p className="m-0 border-t px-4 py-3 text-muted-foreground">
            Manifest <Mono>{b.manifestDigest.slice(7, 23)}</Mono>: publishing names this exact
            manifest, so a batch staged again cannot be published by an old review.
          </p>
        )}
      </Section>

      {canPublish && (
        <Section id="publish-h" title="Publish reviewed changes">
          <div className="px-4 py-4">
            <ActionForm
              id="publish-batch"
              action={publishFileBatchAction.bind(
                null,
                tenantId,
                companyId,
                b.id,
                b.manifestDigest ?? '',
                b.version,
              )}
              idempotencyKey={randomUUID()}
              submit="Publish reviewed changes"
              pending="Publishing…"
              fields={[
                {
                  kind: 'checkboxes',
                  name: 'operations',
                  label: 'Changes to publish',
                  options: open.map((o) => ({
                    value: o.id,
                    label: `${o.ordinal}. ${KIND[o.kind]} ${o.sources.map((s) => s.path).join(', ')}${o.destination ? ` → ${o.destination}` : ''}`,
                  })),
                },
                ...confirmFields,
              ]}
            />
          </div>
          <p className="m-0 border-t px-4 py-3 text-muted-foreground">
            Only the selected changes are applied, each only if its files still match what was
            staged; anything else is reported, never forced. Files outside this batch are not
            touched.
          </p>
        </Section>
      )}

      {(canReconcile || canDiscard) && (
        <Section id="batch-actions-h" title="Other actions">
          <div className="flex flex-wrap gap-4 px-4 py-4">
            {canReconcile && (
              <ActionForm
                id="reconcile-batch"
                action={fileBatchStepAction.bind(
                  null,
                  tenantId,
                  companyId,
                  b.id,
                  'reconcile',
                  b.version,
                )}
                submit="Reconcile batch"
                pending="Reconciling…"
                fields={[]}
              />
            )}
            {canDiscard && (
              <ActionForm
                id="discard-batch"
                action={fileBatchStepAction.bind(
                  null,
                  tenantId,
                  companyId,
                  b.id,
                  'discard',
                  b.version,
                )}
                submit="Discard batch"
                confirmSubmit="Discard batch"
                pending="Discarding…"
                destructive
                fields={[]}
              />
            )}
          </div>
          {canReconcile && (
            <p className="m-0 border-t px-4 py-3 text-muted-foreground">
              Reconciling asks the installation to compare every path of the last publication with
              its journal. It never applies a change again.
            </p>
          )}
        </Section>
      )}

      <Section id="attempts-h" title="Attempts and receipts" count={b.attempts.length}>
        {b.attempts.length === 0 ? (
          <p className="m-0 px-4 py-4 text-muted-foreground">No attempt yet.</p>
        ) : (
          <ol className="m-0 grid list-none gap-4 p-4">
            {[...b.attempts].reverse().map((a) => (
              <li key={a.id} className="grid gap-2">
                <p className="m-0">
                  <span className="font-medium">
                    {a.number}. {a.kind.charAt(0).toUpperCase() + a.kind.slice(1)}
                  </span>{' '}
                  · <StatusBadge status={a.status} />{' '}
                  {a.outcome && <>· {a.outcome.replace(/_/g, ' ')}</>} ·{' '}
                  <span className="tabular-nums">{when(a.createdAt)}</span>
                </p>
                {a.reason && <p className="m-0 text-muted-foreground">{a.reason}</p>}
                {a.receipts.length > 0 && (
                  <div className="overflow-x-auto">
                    <Table>
                      <caption className="sr-only">Receipts of attempt {a.number}</caption>
                      <TableHeader>
                        <TableRow>
                          <TableHead>#</TableHead>
                          <TableHead>Receipt</TableHead>
                          <TableHead>Destination after</TableHead>
                          <TableHead>Reason</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {a.receipts.map((r) => (
                          <TableRow key={r.operationId}>
                            <TableCell className="align-top tabular-nums">
                              {b.operations.find((o) => o.id === r.operationId)?.ordinal}
                            </TableCell>
                            <TableCell className="align-top">
                              <StatusBadge {...RECEIPT[r.status]} />
                            </TableCell>
                            <TableCell className="align-top">
                              <Mono>{short(r.destinationAfter)}</Mono>
                            </TableCell>
                            <TableCell className="align-top break-words whitespace-normal">
                              {r.reason ?? '—'}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </li>
            ))}
          </ol>
        )}
      </Section>
    </>
  );
}

function OperationRow({ o }: { o: FileBatchOperation }) {
  return (
    <TableRow>
      <TableCell className="pl-4 align-top tabular-nums">{o.ordinal}</TableCell>
      <TableCell className="align-top">{KIND[o.kind]}</TableCell>
      <TableCell className="max-w-72 align-top break-words whitespace-normal">
        {o.sources.map((s) => (
          <span key={s.path} className="block">
            <Mono>{s.path}</Mono> <span className="text-muted-foreground">{short(s.digest)}</span>
          </span>
        ))}
      </TableCell>
      <TableCell className="max-w-72 align-top break-words whitespace-normal">
        {o.destination ? (
          <>
            <Mono>{o.destination}</Mono>{' '}
            <span className="text-muted-foreground">{short(o.destinationBefore)}</span>
          </>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </TableCell>
      <TableCell className="max-w-64 align-top whitespace-normal">
        {o.check ? (
          <>
            <StatusBadge {...CHECK[o.check]} />
            {o.checkReason && <span className="block text-muted-foreground">{o.checkReason}</span>}
          </>
        ) : (
          <span className="text-muted-foreground">Not staged yet</span>
        )}
      </TableCell>
      <TableCell className="pr-4 align-top">
        {o.latestReceipt ? <StatusBadge {...RECEIPT[o.latestReceipt]} /> : '—'}
      </TableCell>
    </TableRow>
  );
}
