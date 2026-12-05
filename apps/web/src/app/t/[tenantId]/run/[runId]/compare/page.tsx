import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import type { z } from 'zod';
import { AgentRun, RunFileComparison, type RunEventPlace } from '@aicos/contracts';
import { PageHead } from '@/components/bits';
import { FileComparisonView } from '@/components/run-file-compare';
import { api } from '@/server/api';
import { must } from '@/server/data';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Compare file versions' };

const seqOf = (v: string | string[] | undefined) =>
  typeof v === 'string' && /^[0-9]{1,9}$/.test(v) ? v : null;

/**
 * ADR-0157: one recorded write of a file compared with the file's previous write in the same
 * run, bound to the sequence the inspector folded (`upTo`). Read-only: the comparison is
 * computed from stored events and artifacts; nothing is fetched from the worker or a provider.
 */
export default async function CompareFileVersions({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; runId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId, runId } = await params;
  const sp = await searchParams;
  const path = typeof sp.path === 'string' && sp.path.length > 0 ? sp.path : null;
  const seq = seqOf(sp.seq);
  const upTo = seqOf(sp.upTo);
  if (!path || seq === null) notFound();
  const t = { tenantId };
  const run$ = `/v1/agent-runs/${encodeURIComponent(runId)}`;
  const q = new URLSearchParams({ path, seq, ...(upTo !== null ? { upTo } : {}) });
  const [run, res] = await Promise.all([
    api(AgentRun, run$, t).then(must),
    api(RunFileComparison, `${run$}/files/compare?${q}`, t),
  ]);
  if (!res.ok && res.status !== 404) must(res);
  const inspector = `/t/${tenantId}/run/${runId}`;
  const eventLink = (place: z.infer<typeof RunEventPlace>, text = `event ${place.position}`) => (
    <Link
      href={`${inspector}${place.pageAfter < 0 ? '' : `?after=${place.pageAfter}`}#event-${place.seq}`}
      title={`Event sequence ${place.seq}`}
    >
      {text}
    </Link>
  );
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/task/${run.taskId}`}>{run.taskTitle}</Link> ›{' '}
        <Link href={`${inspector}#files-h`}>Run by {run.agentName}</Link> ›{' '}
        <span>Compare file versions</span>
      </nav>
      <PageHead
        title="Compare file versions"
        meta={
          <span className="font-mono text-[13px] [overflow-wrap:anywhere] text-foreground">
            {path}
          </span>
        }
      />
      {res.ok ? (
        <FileComparisonView tenantId={tenantId} c={res.data} eventLink={eventLink} />
      ) : (
        <div className="border-l-2 border-border-strong py-1 pl-4" role="status">
          <p className="m-0 font-medium">Comparison unavailable</p>
          <p className="m-0 mt-1 text-muted-foreground">
            This run recorded no committed write of this file at that event
            {upTo !== null ? ` as of sequence ${Number(upTo).toLocaleString('en')}` : ''}.{' '}
            <Link href={`${inspector}#files-h`}>Back to Files written</Link>
          </p>
        </div>
      )}
    </>
  );
}
