import Link from 'next/link';
import { RunMandate } from '@aicos/contracts';
import { Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { api } from '@/server/api';
import { revokeMandateAction } from '@/app/run-mandate-actions';

const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
const STATE = { requested: 'requested', started: 'running', refused: 'failed' } as const;

/**
 * ADR-0201: the mandate this run works under, shown on the implementer's and the reviewer's run:
 * terms, the review handoff and its child, and revocation (which stops both at their next step).
 */
export async function RunMandatePanel({
  tenantId,
  runId,
  mandateId,
  write,
}: {
  tenantId: string;
  runId: string;
  mandateId: string;
  write: boolean;
}) {
  const r = await api(RunMandate, `/v1/mandates/${encodeURIComponent(mandateId)}`, { tenantId });
  if (!r.ok) return null;
  const m = r.data;
  return (
    <Section id="mandate-h" title="Mandate" className="md:col-span-2">
      <div className="px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge
            status={m.status === 'active' ? 'healthy' : m.status}
            text={m.status === 'active' ? 'Active' : m.status === 'revoked' ? 'Revoked' : 'Expired'}
          />
          <span className="text-sm text-muted-foreground">
            approved {when(m.createdAt)}, until {when(m.expiresAt)}
          </span>
        </div>
        <dl className="kv mt-2">
          <dt>Budget</dt>
          <dd>
            {usd(m.budgetMicros)} in all: {usd(m.budgetMicros - m.reviewShareMicros)} for the work,{' '}
            {usd(m.reviewShareMicros)} reserved for the review
          </dd>
          <dt>Runs</dt>
          <dd>
            {m.runs.map((x, i) => (
              <span key={x.runId}>
                {i > 0 && ', '}
                {x.runId === runId ? (
                  <>this run ({x.role})</>
                ) : (
                  <Link href={`/t/${tenantId}/run/${x.runId}`}>
                    {x.role === 'reviewer' ? 'review run' : 'implementing run'}
                  </Link>
                )}
              </span>
            ))}
          </dd>
          {m.handoffs.map((h) => (
            <div key={h.id} className="contents">
              <dt>Review handoff</dt>
              <dd>
                <StatusBadge
                  status={STATE[h.state]}
                  text={
                    h.state === 'started'
                      ? 'Started'
                      : h.state === 'refused'
                        ? 'Refused'
                        : 'Waiting'
                  }
                />{' '}
                {h.refusedReason}
              </dd>
            </div>
          ))}
          {m.status === 'revoked' && (
            <>
              <dt>Revoked</dt>
              <dd>
                {m.revokedAt ? when(m.revokedAt) : ''}: “{m.revokedReason}”
              </dd>
            </>
          )}
        </dl>
        {write && m.status === 'active' && (
          <div className="mt-3">
            <FormOverlay
              trigger="Revoke mandate"
              variant="destructive"
              size="sm"
              title="Revoke this mandate"
              description="Both runs stop at their next model call, tool call or publication, and no review starts. Work already sent keeps its record."
            >
              <ActionForm
                id={`revoke-${m.id}`}
                action={revokeMandateAction.bind(null, tenantId, runId, m.id, m.version)}
                submit="Revoke mandate"
                pending="Revoking…"
                destructive
                fields={[
                  {
                    kind: 'textarea',
                    name: 'reason',
                    label: 'Reason',
                    required: true,
                    maxLength: 500,
                  },
                ]}
              />
            </FormOverlay>
          </div>
        )}
      </div>
    </Section>
  );
}
