import Link from 'next/link';
import { KnowledgeQuarantineView, ReflectionProposalList } from '@aicos/contracts';
import { Section } from '@/components/bits';
import { label, when } from '@/components/chrome';
import { Badge } from '@/components/ui/badge';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { api } from '@/server/api';
import {
  decideReflectionAction,
  proposeReflectionAction,
  quarantineKnowledgeAction,
} from '@/app/knowledge-quarantine-actions';

/**
 * ADR-0199: this version's quarantine, what it was derived from, what was derived from it and the
 * runs that received it or a derivative, as far as the reader can see. Owners and admins can
 * quarantine it.
 */
export async function QuarantineSection({
  tenantId,
  companyId,
  knowledgeId,
}: {
  tenantId: string;
  companyId: string;
  knowledgeId: string;
}) {
  const r = await api(
    KnowledgeQuarantineView,
    `/v1/knowledge/${encodeURIComponent(knowledgeId)}/quarantine`,
    { tenantId },
  );
  if (!r.ok) return null;
  const v = r.data;
  const base = `/t/${tenantId}/c/${companyId}/knowledge`;
  return (
    <Section id="quarantine-h" title="Provenance and quarantine">
      <div className="grid gap-3 px-4 py-4">
        {v.quarantine ? (
          <p className="notice error m-0" role="status">
            Quarantined by{' '}
            {v.quarantine.quarantinedBy.you ? 'you' : v.quarantine.quarantinedBy.name}{' '}
            {when(v.quarantine.quarantinedAt)}: {v.quarantine.reason}. Agents no longer retrieve it
            or anything derived from it, and runs that received it stop at their next step.
          </p>
        ) : v.withheld ? (
          <p className="notice error m-0" role="status">
            Withheld: this version was derived from quarantined knowledge. Agents no longer retrieve
            it.
          </p>
        ) : (
          <p className="m-0 text-muted-foreground">
            Not quarantined. Quarantining stops agents from retrieving this version and anything
            derived from it, and stops runs that received any of them at their next model call, tool
            call or publication. Nothing is deleted.
          </p>
        )}
        {v.quarantinePermitted && !v.quarantine && (
          <div>
            <FormOverlay
              trigger={
                <>
                  Quarantine<span className="sr-only"> “{v.title}”</span>
                </>
              }
              variant="destructive"
              size="sm"
              title={`Quarantine “${v.title}”`}
              description={`Withholds this version and ${v.derived.length} derived ${v.derived.length === 1 ? 'version' : 'versions'} you can see; ${v.exposedRunTotal} ${v.exposedRunTotal === 1 ? 'run' : 'runs'} received them. This cannot be undone.`}
            >
              <ActionForm
                id={`quarantine-${v.knowledgeId}`}
                action={quarantineKnowledgeAction.bind(
                  null,
                  tenantId,
                  companyId,
                  v.knowledgeId,
                  v.version,
                )}
                submit="Quarantine"
                pending="Quarantining…"
                destructive
                fields={[
                  {
                    kind: 'textarea',
                    name: 'reason',
                    label: 'Reason',
                    help: 'Recorded with your name and shown to everyone who can read this entry.',
                    required: true,
                    maxLength: 1000,
                  },
                ]}
              />
            </FormOverlay>
          </div>
        )}
        {v.sources.length > 0 && (
          <div>
            <h3 className="m-0 text-sm font-medium">Derived from</h3>
            <ul className="m-0 mt-1 list-disc pl-5">
              {v.sources.map((s) => (
                <li key={s.id}>
                  <Link href={`${base}/${s.id}`}>{s.title}</Link>{' '}
                  {s.withheld && <Badge variant="destructive">Withheld</Badge>}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div>
          <h3 className="m-0 text-sm font-medium">Derived versions</h3>
          {v.derived.length === 0 ? (
            <p className="m-0 mt-1 text-muted-foreground">None that you can see.</p>
          ) : (
            <ul className="m-0 mt-1 list-disc pl-5">
              {v.derived.map((d) => (
                <li key={d.id}>
                  <Link href={`${base}/${d.id}`}>{d.title}</Link>{' '}
                  <span className="text-sm text-muted-foreground">
                    {label(d.kind)}
                    {d.depth > 1 ? `, ${d.depth} steps away` : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div>
          <h3 className="m-0 text-sm font-medium">
            Runs that received it or a derived version ({v.exposedRunTotal})
          </h3>
          {v.exposedRuns.length === 0 ? (
            <p className="m-0 mt-1 text-muted-foreground">None that you can see.</p>
          ) : (
            <ul className="m-0 mt-1 list-none divide-y p-0">
              {v.exposedRuns.map((e) => (
                <li key={e.runId} className="flex flex-wrap items-center gap-2 py-2">
                  <Link href={`/t/${tenantId}/run/${e.runId}`}>
                    {e.taskTitle ?? 'Run'} · {e.agentName}
                  </Link>
                  <span className="text-sm text-muted-foreground">
                    last received {when(e.lastReceivedAt)}
                  </span>
                  {e.stoppedByQuarantine ? (
                    <Badge variant="destructive">Stopped by quarantine</Badge>
                  ) : (
                    <Badge variant="outline">{label(e.state)}</Badge>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Section>
  );
}

/**
 * ADR-0199: summaries people proposed from finished runs. They are not shared knowledge until
 * promoted; promotion is refused while a cited version is quarantined.
 */
export async function ReflectionProposalsSection({
  tenantId,
  companyId,
  write,
}: {
  tenantId: string;
  companyId: string;
  write: boolean;
}) {
  const r = await api(
    ReflectionProposalList,
    `/v1/companies/${encodeURIComponent(companyId)}/reflection-proposals`,
    { tenantId },
  );
  if (!r.ok) return null;
  const base = `/t/${tenantId}/c/${companyId}/knowledge`;
  return (
    <Section id="proposals-h" title="Proposed summaries">
      <p className="m-0 border-b px-4 py-3 text-muted-foreground">
        Summaries proposed from finished runs, citing the knowledge each run received. They stay out
        of shared knowledge until someone promotes them.
      </p>
      {r.data.items.length === 0 ? (
        <p className="m-0 px-4 py-5 text-muted-foreground">No proposals yet.</p>
      ) : (
        <ul className="m-0 list-none divide-y p-0">
          {r.data.items.map((p) => {
            const blocked = p.citations.some((c) => c.withheld);
            return (
              <li key={p.id} className="grid gap-2 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{p.title}</span>
                  {p.state === 'proposed' ? (
                    <Badge variant="secondary">Proposed</Badge>
                  ) : p.state === 'promoted' ? (
                    <Badge variant="outline">Promoted</Badge>
                  ) : (
                    <Badge variant="outline">Rejected</Badge>
                  )}
                  {blocked && <Badge variant="destructive">Cites quarantined knowledge</Badge>}
                  <span className="text-sm text-muted-foreground">
                    by {p.createdBy.you ? 'you' : p.createdBy.name} {when(p.createdAt)} from{' '}
                    <Link href={`/t/${tenantId}/run/${p.runId}`}>a run</Link>
                  </span>
                </div>
                <p className="m-0 max-w-[80ch] break-words whitespace-pre-wrap">{p.body}</p>
                <p className="m-0 text-sm text-muted-foreground">
                  Cites:{' '}
                  {p.citations.length === 0
                    ? 'nothing the run received'
                    : p.citations.map((c, i) => (
                        <span key={c.knowledgeId}>
                          {i > 0 && ', '}
                          <Link href={`${base}/${c.knowledgeId}`}>{c.title}</Link>
                          {c.withheld && ' (withheld)'}
                        </span>
                      ))}
                </p>
                {p.state === 'promoted' && p.promotedItemId && (
                  <p className="m-0 text-sm">
                    <Link href={`${base}/${p.promotedItemId}`}>Open the promoted entry</Link>
                  </p>
                )}
                {p.state === 'rejected' && p.decisionReason && (
                  <p className="m-0 text-sm text-muted-foreground">Reason: {p.decisionReason}</p>
                )}
                {write && p.state === 'proposed' && (
                  <div className="flex flex-wrap gap-2">
                    {!blocked && (
                      <ActionForm
                        id={`promote-${p.id}`}
                        action={decideReflectionAction.bind(
                          null,
                          tenantId,
                          companyId,
                          p.id,
                          p.version,
                          'promote',
                        )}
                        submit={
                          <>
                            Promote<span className="sr-only"> “{p.title}”</span>
                          </>
                        }
                        pending="Promoting…"
                        compact
                        fields={[]}
                      />
                    )}
                    <FormOverlay
                      trigger={
                        <>
                          Reject<span className="sr-only"> “{p.title}”</span>
                        </>
                      }
                      size="sm"
                      title={`Reject “${p.title}”`}
                    >
                      <ActionForm
                        id={`reject-${p.id}`}
                        action={decideReflectionAction.bind(
                          null,
                          tenantId,
                          companyId,
                          p.id,
                          p.version,
                          'reject',
                        )}
                        submit="Reject"
                        pending="Saving…"
                        fields={[
                          {
                            kind: 'textarea',
                            name: 'reason',
                            label: 'Reason (optional)',
                            maxLength: 1000,
                          },
                        ]}
                      />
                    </FormOverlay>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

/** ADR-0199: propose a summary of a finished run, citing the knowledge it received. */
export function ProposeReflection({
  tenantId,
  runId,
  idempotencyKey,
}: {
  tenantId: string;
  runId: string;
  idempotencyKey: string;
}) {
  return (
    <FormOverlay
      trigger="Propose a summary"
      size="sm"
      title="Propose a summary of this run"
      description="It cites the knowledge this run received and is not shared knowledge until someone promotes it."
    >
      <ActionForm
        id={`reflect-${runId}`}
        action={proposeReflectionAction.bind(null, tenantId, runId)}
        idempotencyKey={idempotencyKey}
        submit="Propose"
        pending="Saving…"
        fields={[
          { kind: 'text', name: 'title', label: 'Title', required: true, maxLength: 300 },
          { kind: 'textarea', name: 'body', label: 'Summary', required: true, maxLength: 20000 },
        ]}
      />
    </FormOverlay>
  );
}
