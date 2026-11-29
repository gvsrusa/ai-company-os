import Link from 'next/link';
import type { ReactNode } from 'react';
import type { z } from 'zod';
import type { RunEventPlace, RunFilesWritten, RunFileVersion } from '@aicos/contracts';
import { Mono, Section, StatusBadge } from '@/components/bits';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

type Files = z.infer<typeof RunFilesWritten>;
type Version = z.infer<typeof RunFileVersion>;
type Place = z.infer<typeof RunEventPlace>;

export const UNAVAILABLE: Record<Exclude<Version['status'], 'available'>, string> = {
  missing: 'content not recorded for this run',
  mismatch: 'stored content does not match its digest',
  deleted: 'file deleted',
};
export const bytesText = (n: number | null) =>
  n === null ? 'size unknown' : `${n.toLocaleString('en')} byte${n === 1 ? '' : 's'}`;
export const TOOL_TEXT: Record<Version['tool'], string> = {
  workspace_write: 'written',
  workspace_edit: 'edited',
  workspace_delete: 'deleted',
};
/** A digest as its first 12 hex characters (the full value is in the record). */
const shortDigest = (d: string) => d.replace(/^sha256:/, '').slice(0, 12);
/**
 * ADR-0164: a version's size, or for a deletion what it deleted (the revision the file had).
 */
export const sizeText = (v: Version) =>
  v.status === 'deleted'
    ? v.previous
      ? `deleted, was ${shortDigest(v.previous)}`
      : 'deleted'
    : bytesText(v.bytes);

/** The test report or pull request that held a version, with the event that recorded it. */
export function VersionStatus({
  v,
  eventLink,
}: {
  v: Version;
  eventLink: (place: Place, text?: string) => ReactNode;
}) {
  return v.published ? (
    <>
      <StatusBadge
        status="done"
        text={`In pull request${v.published.number !== null ? ` #${v.published.number}` : ''}`}
      />{' '}
      <span className="text-[13px] text-muted-foreground">{eventLink(v.published.place)}</span>
    </>
  ) : v.tested ? (
    <>
      {v.tested.outcome === 'passed' ? (
        <StatusBadge status="succeeded" text="Tests passed" />
      ) : (
        <StatusBadge status="failed" text="Tests not passed" />
      )}{' '}
      <span className="text-[13px] text-muted-foreground">{eventLink(v.tested.place)}</span>
    </>
  ) : (
    <span className="text-muted-foreground">None recorded</span>
  );
}

/**
 * ADR-0152: "Files written" in the run inspector: one row per path with its latest committed
 * version (as of the bound the page read), its byte count and the event that recorded it, and
 * the earlier recorded versions to open. A version whose content is not this run's verified
 * artifact stays listed as unavailable. Paths and contents are untrusted text: shown as text and
 * opened only as plain text through the artifact route.
 */
export function FilesWrittenSection({
  tenantId,
  runId,
  files,
  eventLink,
}: {
  tenantId: string;
  runId: string;
  files: Files;
  eventLink: (place: Place, text?: string) => ReactNode;
}) {
  const open = (v: Version, text: string) =>
    v.status === 'available' && v.artifactId ? (
      <a
        href={`/artifact/${tenantId}/${v.artifactId}`}
        target="_blank"
        rel="noopener"
        className="inline-block min-h-6 leading-6"
      >
        {text}
      </a>
    ) : (
      <span className="text-muted-foreground">
        {text} ({UNAVAILABLE[v.status as keyof typeof UNAVAILABLE]})
      </span>
    );
  /**
   * ADR-0157: "Compare with previous write" for a version that has one (`n` is its 1-based
   * position among the path's writes), bound to the same sequence the page folded.
   */
  const compare = (path: string, v: Version, n: number) =>
    n === 1 ? (
      <span className="text-muted-foreground">first recorded write</span>
    ) : (
      <Link
        href={`/t/${tenantId}/run/${runId}/compare?${new URLSearchParams({
          path,
          seq: String(v.seq),
          ...(files.upTo !== null ? { upTo: String(files.upTo) } : {}),
        })}`}
      >
        Compare with previous write
      </Link>
    );
  const status = (v: Version) => <VersionStatus v={v} eventLink={eventLink} />;
  return (
    <Section
      id="files-h"
      title="Files written"
      count={files.files.length}
      className="md:col-span-2"
      action={
        files.upTo !== null && (
          <p className="m-0 text-[13px] text-muted-foreground tabular-nums">
            As of sequence {files.upTo.toLocaleString('en')}
          </p>
        )
      }
    >
      {files.files.length === 0 ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">
          This run recorded no file write or edit.
        </p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">File</TableHead>
              <TableHead className="max-sm:hidden">Latest version</TableHead>
              <TableHead className="max-sm:hidden">Size</TableHead>
              <TableHead className="pr-4 max-sm:hidden">Tests and publication</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {files.files.map((f) => (
              <TableRow key={f.path}>
                <TableCell className="pl-4 align-top break-all whitespace-normal">
                  {open(f.latest, f.path)}
                  <span className="block text-[13px] break-normal text-muted-foreground sm:hidden">
                    {TOOL_TEXT[f.latest.tool]} at {eventLink(f.latest.place)} · {sizeText(f.latest)}
                    {f.versionCount > 1 && <> · {compare(f.path, f.latest, f.versionCount)}</>}
                  </span>
                  <span className="block sm:hidden">{status(f.latest)}</span>
                  {f.earlier.length > 0 && (
                    <details className="mt-1 break-normal">
                      <summary className="cursor-pointer text-[13px] text-muted-foreground">
                        {f.versionCount - 1} earlier version{f.versionCount === 2 ? '' : 's'}
                        {f.versionCount - 1 > f.earlier.length
                          ? ` (newest ${f.earlier.length} listed)`
                          : ''}
                      </summary>
                      <ol className="m-0 mt-1 list-none p-0 text-[13px]">
                        {f.earlier.map((v, i) => (
                          <li key={v.seq} className="py-0.5">
                            {open(v, `Version ${TOOL_TEXT[v.tool]}`)} at {eventLink(v.place)} ·{' '}
                            {sizeText(v)} · {compare(f.path, v, f.versionCount - 1 - i)}
                            {v.tested && (
                              <>
                                {' '}
                                · tested ({v.tested.outcome ?? 'no outcome'}) at{' '}
                                {eventLink(v.tested.place)}
                              </>
                            )}
                          </li>
                        ))}
                      </ol>
                    </details>
                  )}
                </TableCell>
                <TableCell className="align-top max-sm:hidden">
                  {TOOL_TEXT[f.latest.tool]} at {eventLink(f.latest.place)}
                  {f.versionCount > 1 && (
                    <span className="block text-[13px] text-muted-foreground">
                      {f.versionCount} versions · {compare(f.path, f.latest, f.versionCount)}
                    </span>
                  )}
                </TableCell>
                <TableCell className="align-top tabular-nums max-sm:hidden">
                  {f.latest.status === 'deleted' ? 'Deleted' : bytesText(f.latest.bytes)}
                  {f.latest.sha256 && (
                    <span className="block text-[13px] text-muted-foreground">
                      <Mono>{shortDigest(f.latest.sha256)}</Mono>
                    </span>
                  )}
                  {f.latest.status === 'deleted' && f.latest.previous && (
                    <span className="block text-[13px] text-muted-foreground">
                      was <Mono>{shortDigest(f.latest.previous)}</Mono>
                    </span>
                  )}
                </TableCell>
                <TableCell className="pr-4 align-top whitespace-normal max-sm:hidden">
                  {status(f.latest)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {files.truncated && (
        <p className="m-0 border-t px-4 py-2 text-muted-foreground">
          More files were written than are listed here.
        </p>
      )}
    </Section>
  );
}
