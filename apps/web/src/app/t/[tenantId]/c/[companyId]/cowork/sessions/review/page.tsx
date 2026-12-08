import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import { Company, SessionLifecyclePreview, confirmReviewed } from '@aicos/contracts';
import { PageHead, Section } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { api } from '@/server/api';
import { must } from '@/server/data';
import { attempt } from '../../work/read';
import { lifecycleAction } from '../history-actions';
import { confirmLabel, reviewTarget } from '../history-model';

export const metadata: Metadata = { title: 'Review session change' };
export const dynamic = 'force-dynamic';

/**
 * Cowork 14b (ADR-0228 addendum): before an archive, restore or delete, the exact sessions it
 * would change, the caller's authority over each and the consequence. The confirmation carries
 * exactly this set and its revisions; any change since makes the server refuse it.
 */
export default async function ReviewSessionChangePage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ action?: string; group?: string; ids?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const target = reviewTarget(await searchParams);
  const t = { tenantId };
  const c$ = `/v1/companies/${encodeURIComponent(companyId)}`;
  const base = `/t/${tenantId}/c/${companyId}/cowork/sessions`;
  const [company, preview] = await Promise.all([
    api(Company, c$, t).then(must),
    target
      ? attempt(
          () =>
            api(SessionLifecyclePreview, `${c$}/cowork-session-lifecycle/preview`, {
              ...t,
              method: 'POST',
              body: target,
            }),
          unstable_rethrow,
        )
      : Promise.resolve(null),
  ]);
  const p = preview?.kind === 'ok' ? preview.data : null;
  // The reviewed set without a request ID: the form's idempotency key becomes it.
  const reviewed = (x: SessionLifecyclePreview) => {
    const { clientRequestId, ...rest } = confirmReviewed(x, randomUUID());
    void clientRequestId;
    return rest;
  };
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}`}>{company.name}</Link> ›{' '}
        <Link href={`/t/${tenantId}/c/${companyId}/cowork`}>Cowork</Link> ›{' '}
        <Link href={base}>Sessions</Link> › <span aria-current="page">Review</span>
      </nav>
      <PageHead
        title={p ? `${confirmLabel(p.action, p.sessions.length)}?` : 'Review a session change'}
        lede="Nothing changes until you confirm. If any of these sessions changes first, nothing is applied and you review again."
      />
      {!target ? (
        <p className="notice m-0" role="status">
          This review link is incomplete. <Link href={base}>Back to sessions</Link>.
        </p>
      ) : !preview || preview.kind === 'denied' ? (
        <p className="notice m-0" role="status">
          These sessions or this group are no longer available to you.{' '}
          <Link href={base}>Back to sessions</Link>.
        </p>
      ) : preview.kind !== 'ok' || !p ? (
        <p className="notice error m-0" role="alert">
          The change could not be previewed. Nothing changed; reload to try again.
        </p>
      ) : (
        <Section id="review" title={p.group ? `Group “${p.group.name}”` : 'Sessions'}>
          <p className="m-0 mb-3 max-w-[80ch]">{p.consequence}</p>
          {p.sessions.length === 0 ? (
            <p className="m-0 text-muted-foreground">No session you can see would change.</p>
          ) : (
            <ul className="m-0 mb-4 grid list-none gap-1 p-0" aria-label="Sessions this changes">
              {p.sessions.map((s) => (
                <li key={s.id} className="[overflow-wrap:anywhere]">
                  <span className="font-medium">{s.title}</span>{' '}
                  <span className="text-sm text-muted-foreground">
                    · {s.project.name} ·{' '}
                    {s.role === 'owner'
                      ? 'yours'
                      : s.role === 'manager'
                        ? 'you manage it'
                        : 'shared with you'}
                    {s.archived && ' · archived'}
                  </span>
                  {!s.eligible && s.reason && (
                    <span className="block text-sm text-destructive">{s.reason}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {p.canApply && p.sessions.length > 0 ? (
            <ActionForm
              id="confirm-lifecycle"
              action={lifecycleAction.bind(null, tenantId, companyId, reviewed(p))}
              idempotencyKey={randomUUID()}
              fields={[]}
              submit={confirmLabel(p.action, p.sessions.length)}
              pending="Applying…"
              destructive={p.action === 'delete'}
            />
          ) : (
            p.sessions.length > 0 && (
              <p className="notice m-0" role="status">
                You cannot apply this to every listed session, so nothing can be applied. Only a
                session&rsquo;s owner or one of its managers can archive, restore or delete it.
              </p>
            )
          )}
          <p className="m-0 mt-3">
            <Link href={base}>Cancel</Link>
          </p>
        </Section>
      )}
    </>
  );
}
