import { FileDuplicateScan, type FolderExplorerRoot } from '@aicos/contracts';
import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { Section, StatusBadge } from '@/components/bits';
import { api } from '@/server/api';
import { BATCH_STATUS } from './batches/status';
import { scanDuplicatesAction } from './duplicate-actions';
import { DuplicateGroupReview } from './duplicate-review';

const UNSCANNED = {
  scanning: 'Still scanning',
  not_selected: 'Not selected',
  unsupported: 'Its installation cannot scan',
  inactive: 'Revoked, replaced or offline installation',
  expired: 'The installation did not answer in time',
  refused: 'The installation refused the scan',
  revoked: 'A grant or the folder changed before the scan',
} as const;

const OUTCOME = {
  confirmed: { status: 'succeeded', text: 'Removed' },
  refused: { status: 'revoked', text: 'Not removed' },
  reconciliation: { status: 'failed', text: 'Needs inspection' },
} as const;

/**
 * Cowork 10b: Find duplicates in a project's granted folders. A scan hashes on each folder's own
 * installation; groups show the verified digest, size, folder and path of every copy; removal is
 * reviewed against the copy to keep and staged as guarded batches.
 */
export async function FindDuplicates({
  tenantId,
  companyId,
  projectId,
  roots,
  scanId,
  here,
}: {
  tenantId: string;
  companyId: string;
  projectId: string;
  roots: FolderExplorerRoot[];
  scanId: string | undefined;
  here: string;
}) {
  const active = roots.filter((r) => r.state === 'active');
  const scan = scanId
    ? await api(FileDuplicateScan, `/v1/file-duplicate-scans/${encodeURIComponent(scanId)}`, {
        tenantId,
      })
    : null;
  return (
    <Section id="duplicates-h" title="Find duplicates">
      {active.length === 0 ? (
        <p className="m-0 px-4 py-4 text-muted-foreground">
          No active folder is granted to this project.
        </p>
      ) : (
        <div className="px-4 py-4">
          <ActionForm
            id="scan-duplicates"
            action={scanDuplicatesAction.bind(null, tenantId, companyId, projectId)}
            submit="Scan for duplicates"
            pending="Queuing…"
            fields={[
              {
                kind: 'checkboxes',
                name: 'rootHandles',
                label: 'Folders to scan',
                options: active.map((r) => ({ value: r.rootHandle, label: r.label })),
                defaultValues: active.map((r) => r.rootHandle),
              },
            ]}
          />
          <p className="m-0 mt-2 text-muted-foreground">
            Each installation hashes regular files (no links), up to 5,000 entries, 1 GiB and 30
            seconds. Scanning changes nothing.
          </p>
        </div>
      )}
      {scan &&
        (!scan.ok ? (
          <p className="m-0 px-4 pb-4" role="alert">
            The scan could not be loaded ({scan.problem.title}).{' '}
            <Link href={`${here}#duplicates-h`}>Start again</Link>
          </p>
        ) : (
          <ScanResult tenantId={tenantId} companyId={companyId} here={here} scan={scan.data} />
        ))}
    </Section>
  );
}

function ScanResult({
  tenantId,
  companyId,
  here,
  scan,
}: {
  tenantId: string;
  companyId: string;
  here: string;
  scan: FileDuplicateScan;
}) {
  const reload = `${here}?scan=${scan.id}#duplicates-h`;
  return (
    <div className="border-t border-border">
      <div className="px-4 py-3" role="status">
        {scan.state === 'scanning' ? (
          <p className="m-0">
            The installations are scanning. <Link href={reload}>Refresh</Link> to see results.
          </p>
        ) : scan.state === 'failed' ? (
          <p className="m-0">No folder was scanned; see why below.</p>
        ) : (
          <p className="m-0">
            {scan.groups.length === 0
              ? 'No identical files were found in what was scanned.'
              : `${scan.groups.length} group${scan.groups.length === 1 ? '' : 's'} of identical files.`}
            {scan.state === 'partial' && ' Coverage is partial: some files were not compared.'}
          </p>
        )}
      </div>
      <ul className="m-0 px-4 pb-3 pl-9">
        {scan.parts.map((p) => (
          <li key={p.id}>
            {p.roots.map((r) => r.label).join(', ')}:{' '}
            {p.status === 'completed' && p.coverage
              ? `${p.coverage.entries} entries, ${p.coverage.hashedBytes} bytes hashed` +
                (p.coverage.entryLimit ? '; stopped at the entry limit' : '') +
                (p.coverage.byteLimit ? '; stopped at the byte limit' : '') +
                (p.coverage.timeLimit ? '; stopped at the time limit' : '') +
                (p.coverage.skippedLarge
                  ? `; ${p.coverage.skippedLarge} files over 64 MiB skipped`
                  : '') +
                (p.coverage.unreadable ? `; ${p.coverage.unreadable} unreadable` : '') +
                (p.coverage.resultsTruncated ? '; more duplicates than can be shown' : '')
              : (p.reason ??
                (p.status === 'queued' || p.status === 'leased' ? 'scanning' : p.status))}
          </li>
        ))}
        {scan.unscanned.map((u) => (
          <li key={u.rootHandle}>
            {u.label}: not scanned ({UNSCANNED[u.reason]})
          </li>
        ))}
      </ul>
      {scan.groups.map((g, i) => (
        <DuplicateGroupReview
          key={`${g.digest}-${g.sizeBytes}`}
          tenantId={tenantId}
          companyId={companyId}
          scanId={scan.id}
          group={g}
          index={i}
        />
      ))}
      {scan.groupsTruncated && (
        <p className="m-0 px-4 py-3 text-muted-foreground">
          Only the 200 largest groups are shown; remove some and scan again.
        </p>
      )}
      {scan.cleanups.length > 0 && (
        <div className="px-4 py-4">
          <h3 className="m-0 text-base font-medium">Removals staged from this scan</h3>
          <ul className="m-0 mt-2 pl-5">
            {scan.cleanups.map((c) => (
              <li key={c.batchId} className="mt-2">
                <Link
                  href={`/t/${tenantId}/c/${companyId}/worker-pools/folders/batches/${c.batchId}`}
                >
                  {c.label}
                </Link>{' '}
                <StatusBadge {...BATCH_STATUS[c.status]} />
                <span className="block text-muted-foreground">Keeping {c.survivor.path}</span>
                <ul className="m-0 pl-5">
                  {c.removals.map((r) => (
                    <li key={r.operationId}>
                      {r.path}:{' '}
                      {r.outcome ? (
                        <StatusBadge {...OUTCOME[r.outcome]} />
                      ) : (
                        <span className="text-muted-foreground">not published</span>
                      )}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
