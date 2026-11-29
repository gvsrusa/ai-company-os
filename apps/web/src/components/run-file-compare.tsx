import type { ReactNode } from 'react';
import type { z } from 'zod';
import {
  RUN_FILE_DIFF_LINE_CHARS_MAX,
  RUN_FILE_DIFF_LINES_MAX,
  RUN_FILE_DIFF_SIDE_BYTES_MAX,
  type RunEventPlace,
  type RunFileComparison,
  type RunFileVersion,
} from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, Section } from '@/components/bits';
import { sizeText, TOOL_TEXT, UNAVAILABLE, VersionStatus } from '@/components/run-files';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

type Comparison = z.infer<typeof RunFileComparison>;
type Version = z.infer<typeof RunFileVersion>;
type Place = z.infer<typeof RunEventPlace>;

const REASON: Record<NonNullable<Comparison['unavailable']>, string> = {
  missing: 'The content of one of these writes was not recorded for this run.',
  mismatch: 'The stored content of one of these writes does not match its recorded digest.',
  not_text: 'One of these versions is not UTF-8 text, so no line comparison is shown.',
  too_large: `One of these versions is larger than ${(RUN_FILE_DIFF_SIDE_BYTES_MAX / 1024).toLocaleString('en')} KiB, so no line comparison is shown.`,
  deleted: 'One of these versions deleted the file, so there is no content to compare.',
};

const MARK = { add: '+', remove: '−', context: ' ' } as const;
const SR = { add: 'Added', remove: 'Removed', context: 'Unchanged' } as const;
const ROW = { add: 'bg-success/10', remove: 'bg-destructive/10', context: '' } as const;

/**
 * ADR-0157: two recorded versions of one file and a bounded line diff between them. File text
 * is untrusted: rendered as React text (escaped), never as markup. Colour is never the only
 * signal: every changed line has a +/− mark and a screen-reader word.
 */
export function FileComparisonView({
  tenantId,
  c,
  eventLink,
}: {
  tenantId: string;
  c: Comparison;
  eventLink: (place: Place, text?: string) => ReactNode;
}) {
  const sides: { label: string; v: Version }[] = [
    ...(c.previous ? [{ label: `Version ${c.version - 1}`, v: c.previous }] : []),
    { label: `Version ${c.version}`, v: c.current },
  ];
  const lines = c.diff?.hunks.reduce((n, h) => n + h.lines.length, 0) ?? 0;
  return (
    <div className="grid gap-4">
      <Section
        id="versions-h"
        title="Versions"
        action={
          <p className="m-0 text-[13px] text-muted-foreground tabular-nums">
            {c.version} of {c.versionCount} writes · as of sequence {c.upTo.toLocaleString('en')}
          </p>
        }
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">Version</TableHead>
              <TableHead className="max-sm:hidden">Recorded</TableHead>
              <TableHead className="max-sm:hidden">Size</TableHead>
              <TableHead className="pr-4 max-sm:hidden">Tests and publication</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sides.map(({ label, v }) => (
              <TableRow key={v.seq}>
                <TableCell className="pl-4 align-top whitespace-normal">
                  {v.status === 'available' && v.artifactId ? (
                    <a
                      href={`/artifact/${tenantId}/${v.artifactId}`}
                      target="_blank"
                      rel="noopener"
                      className="font-medium"
                    >
                      {label}
                    </a>
                  ) : (
                    <span className="font-medium">{label}</span>
                  )}{' '}
                  <span className="text-muted-foreground">
                    {TOOL_TEXT[v.tool]} at {eventLink(v.place)}
                  </span>
                  {v.status !== 'available' && (
                    <span className="block text-[13px] text-muted-foreground">
                      {UNAVAILABLE[v.status]}
                    </span>
                  )}
                  <span className="block text-[13px] text-muted-foreground sm:hidden">
                    <span className="tabular-nums">{when(v.recordedAt)}</span> · {sizeText(v)}
                  </span>
                  <span className="mt-1 block sm:hidden">
                    <VersionStatus v={v} eventLink={eventLink} />
                  </span>
                </TableCell>
                <TableCell className="align-top tabular-nums max-sm:hidden">
                  {when(v.recordedAt)}
                </TableCell>
                <TableCell className="align-top tabular-nums max-sm:hidden">
                  {sizeText(v)}
                  {v.sha256 && (
                    <span className="block text-[13px] text-muted-foreground">
                      <Mono>{v.sha256.replace(/^sha256:/, '').slice(0, 12)}</Mono>
                    </span>
                  )}
                </TableCell>
                <TableCell className="pr-4 align-top whitespace-normal max-sm:hidden">
                  <VersionStatus v={v} eventLink={eventLink} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>

      <Section
        id="diff-h"
        title="Changes"
        action={
          c.diff && (
            <p className="m-0 text-[13px] text-muted-foreground tabular-nums">
              {c.diff.added.toLocaleString('en')} added · {c.diff.removed.toLocaleString('en')}{' '}
              removed
            </p>
          )
        }
      >
        {c.state === 'first_write' ? (
          <p className="m-0 px-4 py-3 text-muted-foreground">
            This is the first recorded write of this file in this run; there is no earlier version
            to compare with.
          </p>
        ) : c.state === 'unavailable' ? (
          <div className="px-4 py-3" role="status">
            <p className="m-0 font-medium">Comparison unavailable</p>
            <p className="m-0 mt-1 text-muted-foreground">
              {c.unavailable ? REASON[c.unavailable] : 'These versions cannot be compared.'}
              {c.identical && ' Their recorded digests are identical.'}
            </p>
          </div>
        ) : c.identical || !c.diff || c.diff.hunks.length === 0 ? (
          <p className="m-0 px-4 py-3 text-muted-foreground">
            No change: both writes recorded identical content.
          </p>
        ) : (
          <>
            {!c.diff.minimal && (
              <p className="m-0 border-b px-4 py-2 text-[13px] text-muted-foreground">
                Too many changes to align line by line; the changed region is shown removed, then
                added.
              </p>
            )}
            {/* Keyboard users scroll long lines too (WCAG 2.1.1). */}
            <div
              className="overflow-x-auto"
              tabIndex={0}
              role="region"
              aria-label="Line changes, scrollable"
            >
              <table className="w-full border-collapse font-mono text-[13px] leading-5">
                <caption className="sr-only">
                  Line changes from version {c.version - 1} to version {c.version}
                </caption>
                <thead className="sr-only">
                  <tr>
                    <th scope="col">Line in version {c.version - 1}</th>
                    <th scope="col">Line in version {c.version}</th>
                    <th scope="col">Change</th>
                    <th scope="col">Text</th>
                  </tr>
                </thead>
                {c.diff.hunks.map((h) => (
                  <tbody key={`${h.oldStart}:${h.newStart}`}>
                    <tr className="border-y bg-muted/50 text-muted-foreground">
                      <td colSpan={4} className="px-4 py-1 font-sans tabular-nums">
                        Lines {h.oldStart}–{h.oldStart + Math.max(h.oldLines - 1, 0)} → {h.newStart}
                        –{h.newStart + Math.max(h.newLines - 1, 0)}
                      </td>
                    </tr>
                    {h.lines.map((l, i) => (
                      <tr key={i} className={ROW[l.op]}>
                        <td className="w-12 pl-4 text-right align-top text-muted-foreground tabular-nums select-none">
                          {l.oldLine ?? ''}
                        </td>
                        <td className="w-12 pl-2 text-right align-top text-muted-foreground tabular-nums select-none">
                          {l.newLine ?? ''}
                        </td>
                        <td className="w-6 pl-2 text-center align-top select-none">
                          <span aria-hidden="true">{MARK[l.op]}</span>
                          <span className="sr-only">{SR[l.op]}</span>
                        </td>
                        <td className="pr-4 align-top whitespace-pre">
                          {l.text}
                          {l.clipped && (
                            <span className="font-sans text-muted-foreground">
                              {' '}
                              … (line cut at {RUN_FILE_DIFF_LINE_CHARS_MAX} characters)
                            </span>
                          )}
                          {l.noNewline && (
                            <span className="font-sans text-muted-foreground">
                              {' '}
                              (no newline at end of file)
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                ))}
              </table>
            </div>
            {c.diff.truncated && (
              <p className="m-0 border-t px-4 py-2 text-muted-foreground">
                Showing the first {Math.min(lines, RUN_FILE_DIFF_LINES_MAX).toLocaleString('en')}{' '}
                lines of the comparison; open the two versions to see the rest.
              </p>
            )}
          </>
        )}
      </Section>
    </div>
  );
}
