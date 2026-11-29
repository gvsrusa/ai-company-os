import Link from 'next/link';
import type { z } from 'zod';
import { RunFileStart } from '@aicos/contracts';
import { Mono, Section } from '@/components/bits';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { api } from '@/server/api';
import { bytesText } from '@/components/run-files';

type Started = NonNullable<z.infer<typeof RunFileStart>['startedFrom']>;

/**
 * ADR-0161: for a run started from another attempt's files, which files it inherited (with the
 * attempt's base commit) and which of them the run changed afterwards, so a reviewer can tell
 * inherited work from this run's own edits. Renders nothing for any other run. Paths are
 * untrusted text and shown as text.
 */
export async function RunFileStartSection({
  tenantId,
  runId,
}: {
  tenantId: string;
  runId: string;
}) {
  const r = await api(RunFileStart, `/v1/agent-runs/${encodeURIComponent(runId)}/file-start`, {
    tenantId,
  });
  if (!r.ok)
    return r.status === 404 ? null : (
      <p className="m-0 text-muted-foreground md:col-span-2">
        Whether this run started from another attempt’s files could not be loaded.
      </p>
    );
  const s = r.data.startedFrom;
  return s ? <Inherited tenantId={tenantId} s={s} /> : null;
}

function Inherited({ tenantId, s }: { tenantId: string; s: Started }) {
  const changed = s.files.filter((f) => f.editedAfter > 0).length;
  return (
    <Section
      id="inherited-h"
      title="Started from another attempt"
      count={s.files.length}
      className="md:col-span-2"
    >
      <p className="m-0 px-4 py-3">
        This run started at <Mono>{s.baseSha.slice(0, 12)}</Mono> with the final files of{' '}
        <Link href={`/t/${tenantId}/run/${s.sourceRunId}`}>
          run <Mono>{s.sourceRunId.slice(0, 8)}</Mono>
        </Link>
        , which ended without a pull request.{' '}
        <span className="text-muted-foreground">
          {changed === 0
            ? 'It changed none of them afterwards.'
            : `It changed ${changed} of them afterwards; its own writes are under Files written.`}
        </span>
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="pl-4">Inherited file</TableHead>
            <TableHead className="max-sm:hidden">Size</TableHead>
            <TableHead className="pr-4">In this run</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {s.files.map((f) => (
            <TableRow key={f.path}>
              <TableCell className="pl-4 whitespace-normal break-all">
                <Mono>{f.path}</Mono>
                <span className="block text-[13px] text-muted-foreground sm:hidden">
                  {bytesText(f.bytes)}
                </span>
              </TableCell>
              <TableCell className="max-sm:hidden">{bytesText(f.bytes)}</TableCell>
              <TableCell className="pr-4 whitespace-normal">
                {f.editedAfter > 0 ? (
                  `Changed after (${f.editedAfter} ${f.editedAfter === 1 ? 'write' : 'writes'})`
                ) : (
                  <span className="text-muted-foreground">As inherited</span>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Section>
  );
}
