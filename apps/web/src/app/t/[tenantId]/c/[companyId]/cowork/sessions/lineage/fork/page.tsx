import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { CoworkSessionDetail, ForkPreview } from '@aicos/contracts';
import { PageHead, Strip } from '@/components/bits';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import { ForkConfirm } from '../forms';
import { failure } from '../model';

export const metadata: Metadata = { title: 'Fork a conversation' };
export const dynamic = 'force-dynamic';

/**
 * Cowork 14f (ADR-0244): review what a fork at one message copies and leaves behind, for you now,
 * then create the private child. The preview writes nothing.
 */
export default async function ForkPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ session?: string; message?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const { session: sessionId, message } = await searchParams;
  if (!sessionId || !message) notFound();
  const t = { tenantId };
  const s$ = `/v1/cowork-sessions/${encodeURIComponent(sessionId)}`;
  const [tenant, detail] = await Promise.all([
    loadTenant(tenantId),
    api(CoworkSessionDetail, s$, t).then(must),
  ]);
  const { session } = detail;
  if (session.companyId !== companyId) notFound();
  const here = `/t/${tenantId}/c/${companyId}/cowork/sessions/${encodeURIComponent(sessionId)}`;
  const canWrite = canCreateProjects(tenant.role);
  const preview = canWrite
    ? await api(ForkPreview, `${s$}/forks/preview`, {
        method: 'POST',
        body: { messageId: message },
        tenantId,
      })
    : null;
  if (preview && !preview.ok && preview.status === 404) notFound();
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}/cowork/sessions`}>Sessions</Link> ›{' '}
        <Link href={`${here}?message=${encodeURIComponent(message)}#m-${message}`}>
          {session.title}
        </Link>{' '}
        › <span aria-current="page">Fork</span>
      </nav>
      <PageHead
        title="Fork this conversation here"
        lede="A new private conversation starts with the messages up to and including the one you chose. Later messages, people, drafts and running work stay behind."
      />
      {!preview ? (
        <p className="notice m-0" role="status">
          Your role can read this conversation but cannot fork it.
        </p>
      ) : !preview.ok ? (
        <p className="notice error m-0" role="alert">
          {failure(preview.status, preview.problem.code, preview.problem.detail)}
        </p>
      ) : (
        <>
          <Strip
            label="What the fork copies"
            bays={[
              { label: 'Messages copied', value: preview.data.messageCount },
              { label: 'Later messages left behind', value: preview.data.laterMessages },
              {
                label: 'References',
                value: `${preview.data.references.retained} kept, ${preview.data.references.dropped} you cannot read left out`,
              },
              { label: 'File pins carried', value: preview.data.pins.length },
              { label: 'Project', value: preview.data.scope.projectName },
            ]}
          />
          <section aria-label="Never copied" className="grid gap-1">
            <h2 className="m-0 text-base font-semibold">Never copied</h2>
            <ul className="m-0 pl-5 text-sm">
              {preview.data.excluded.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          </section>
          <ForkConfirm
            tenantId={tenantId}
            companyId={companyId}
            sessionId={session.id}
            preview={preview.data}
          />
        </>
      )}
    </>
  );
}
