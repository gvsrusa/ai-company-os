import Link from 'next/link';
import { RunAdmission } from '@aicos/contracts';
import { Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { api } from '@/server/api';
import { headline } from '../../operations/admission-status';

/**
 * Cowork 15b: the visible run's admission (ADR-0221), with a link to the request in Operations.
 * Admission and the run's actual start are separate facts. A run from before admission existed
 * says so; a failed read is said, never hidden.
 */
export async function RunAdmissionSection({
  tenantId,
  runId,
}: {
  tenantId: string;
  runId: string;
}) {
  const res = await api(RunAdmission, `/v1/agent-runs/${encodeURIComponent(runId)}/admission`, {
    tenantId,
  });
  return (
    <Section id="run-admission-h" title="Admission">
      <div className="px-4 py-3 text-sm">
        {!res.ok ? (
          <p role="alert" className="m-0 text-destructive">
            Admission could not be loaded: {res.problem.detail ?? res.problem.title}
          </p>
        ) : !res.data.request ? (
          <p className="m-0 text-muted-foreground">
            No admission record. This run was started before runs were admitted.
          </p>
        ) : (
          (() => {
            const r = res.data.request;
            const h = headline(r);
            return (
              <>
                <StatusBadge status={h.status} text={h.title} />
                <dl className="kv mt-2">
                  <dt>Requested</dt>
                  <dd className="tabular-nums">{when(r.receivedAt)}</dd>
                  <dt>Admitted</dt>
                  <dd className="tabular-nums">{r.admittedAt ? when(r.admittedAt) : 'Not yet'}</dd>
                  <dt>Started</dt>
                  <dd className="tabular-nums">
                    {r.runStartedAt ? when(r.runStartedAt) : 'No start recorded'}
                  </dd>
                </dl>
                <p className="m-0 mt-2">
                  <Link href={`/t/${tenantId}/operations/admission/${r.companyId}/${r.requestId}`}>
                    Admission request details
                  </Link>
                </p>
              </>
            );
          })()
        )}
      </div>
    </Section>
  );
}
