import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound, unstable_rethrow } from 'next/navigation';
import {
  Company,
  CoworkSessionDetail,
  Project,
  SessionMessagePage,
  SessionRecent,
  TaskPage,
} from '@aicos/contracts';
import { PageHead, Section, Strip } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { when } from '@/components/chrome';
import { ListPane, type PaneGroup } from '@/components/list-pane';
import { api } from '@/server/api';
import { canCreateProjects, loadMe, loadTenant, must } from '@/server/data';
import { attempt } from '../../work/read';
import { deleteSessionAction } from '../actions';
import { groupByProject, referenceHref, referenceLabel } from '../model';
import { SessionComposer, type ReferenceOption } from '../session-composer';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Cowork session' };
export const dynamic = 'force-dynamic';

/**
 * Cowork 14 (ADR-0228): one session, beside the caller's recent sessions (Panes, ADR-0213). The
 * deep link restores only the history the caller may read, in sequence order, and their own
 * draft. Another person's session, a deleted one, or one in a project the caller lost access to
 * is the same "not found": nothing of it is rendered.
 */
export default async function CoworkSessionPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string; sessionId: string }>;
  searchParams: Promise<{ older?: string }>;
}) {
  const { tenantId, companyId, sessionId } = await params;
  const { older } = await searchParams;
  const t = { tenantId };
  const s$ = `/v1/cowork-sessions/${encodeURIComponent(sessionId)}`;
  const [tenant, me, detail, company, recents] = await Promise.all([
    loadTenant(tenantId),
    loadMe(),
    api(CoworkSessionDetail, s$, t).then(must),
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t).then(must),
    // If the list cannot be read, only the pane disappears (ADR-0213).
    api(
      SessionRecent,
      `/v1/companies/${encodeURIComponent(companyId)}/cowork-sessions?limit=50`,
      t,
    ),
  ]);
  const { session, draft } = detail;
  // A session of another company opened under this company's URL is not found here.
  if (session.companyId !== companyId) notFound();
  const p$ = `/v1/projects/${encodeURIComponent(session.project.id)}`;
  const [history, project, tasks] = await Promise.all([
    attempt(
      () =>
        api(
          SessionMessagePage,
          `${s$}/messages?limit=50${older ? `&cursor=${encodeURIComponent(older)}` : ''}`,
          t,
        ),
      unstable_rethrow,
    ),
    api(Project, p$, t),
    api(TaskPage, `${p$}/tasks?view=active&limit=50`, t),
  ]);
  const cowork = `/t/${tenantId}/c/${companyId}/cowork`;
  const base = `${cowork}/sessions`;
  const here = `${base}/${encodeURIComponent(sessionId)}`;
  const options: ReferenceOption[] = [
    ...(project.ok && project.data.objectiveId
      ? [
          {
            value: `objective:${project.data.objectiveId}`,
            label: `Objective of ${session.project.name}`,
          },
        ]
      : []),
    ...(tasks.ok ? tasks.data.items : []).map((x) => ({
      value: `task:${x.id}`,
      label: `Task: ${x.title} (${x.state.replace(/_/g, ' ')})`,
    })),
  ];
  // Recovered draft references stay offered even when they are not in the lists above.
  for (const r of draft?.references ?? [])
    if (!options.some((o) => o.value === `${r.kind}:${r.id}`))
      options.push({ value: `${r.kind}:${r.id}`, label: referenceLabel(r) });
  const groups: PaneGroup[] = recents.ok
    ? groupByProject(
        recents.data.items.some((x) => x.id === session.id)
          ? recents.data.items
          : [session, ...recents.data.items],
      ).map((g) => ({
        name: g.name,
        items: g.items.map((x) => ({
          id: x.id,
          href: `${base}/${encodeURIComponent(x.id)}`,
          title: x.title,
        })),
      }))
    : [];
  const canWrite = canCreateProjects(tenant.role);
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}`}>{company.name}</Link> ›{' '}
        <Link href={cowork}>Cowork</Link> › <Link href={base}>Sessions</Link> ›{' '}
        <span aria-current="page">{session.title}</span>
      </nav>
      <div className="pane-split">
        <div className="pane-record">
          <PageHead
            title={session.title}
            meta={
              <>
                <span>Session in {session.project.name}</span>
                <span>
                  Last used <time dateTime={session.lastUsedAt}>{when(session.lastUsedAt)}</time>
                </span>
              </>
            }
            actions={
              <Link href={`${cowork}`} prefetch={false}>
                Draft a plan in the Cowork composer
              </Link>
            }
          />
          <Strip
            label="Session facts"
            bays={[
              {
                label: 'Project',
                value: (
                  <Link href={`/t/${tenantId}/p/${session.project.id}`}>
                    {session.project.name}
                  </Link>
                ),
              },
              { label: 'Messages', value: session.revision },
              {
                label: 'Kept until',
                value: (
                  <>
                    <time dateTime={session.purgeEligibleAt}>{when(session.purgeEligibleAt)}</time>{' '}
                    if unused (30 days after last use)
                  </>
                ),
              },
            ]}
          />
          <Section id="history" title="Messages" count={session.revision}>
            {history.kind !== 'ok' ? (
              history.kind === 'stale' ? (
                <p className="notice m-0" role="status">
                  That link to earlier messages belongs to another session or sign-in.{' '}
                  <Link href={here}>Show the latest messages</Link>.
                </p>
              ) : history.kind === 'denied' ? (
                <p className="notice m-0" role="status">
                  This session is no longer available to you.
                </p>
              ) : (
                <p className="notice error m-0" role="alert">
                  The messages could not be read. Nothing changed; reload to try again.
                </p>
              )
            ) : history.data.items.length === 0 ? (
              <p className="m-0 text-muted-foreground">
                No messages yet. Write the first one below; sending runs nothing.
              </p>
            ) : (
              <>
                {history.data.olderCursor && (
                  <p className="m-0">
                    <Link
                      href={`${here}?older=${encodeURIComponent(history.data.olderCursor)}#history`}
                    >
                      Show earlier messages
                    </Link>
                  </p>
                )}
                <ol className="m-0 grid list-none gap-4 p-0" aria-label="Messages in order">
                  {history.data.items.map((m) => (
                    <li key={m.id} className="grid gap-1 [overflow-wrap:anywhere]">
                      <p className="m-0 text-xs text-muted-foreground">
                        <span className="tabular-nums">#{m.sequence}</span>,{' '}
                        {m.authorId === me.id ? 'you' : 'another member'},{' '}
                        <time dateTime={m.createdAt}>{when(m.createdAt)}</time>
                      </p>
                      <p className="m-0 whitespace-pre-wrap">{m.body}</p>
                      {m.references.length > 0 && (
                        <ul
                          className="m-0 grid list-none gap-0.5 p-0 text-sm"
                          aria-label="References"
                        >
                          {m.references.map((r) => {
                            const href = referenceHref(tenantId, r);
                            const label = referenceLabel(r);
                            return (
                              <li key={`${r.kind}:${r.id}`}>
                                {href ? (
                                  <Link href={href}>{label}</Link>
                                ) : (
                                  <span className="text-muted-foreground">{label}</span>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </li>
                  ))}
                </ol>
                {history.data.hasNewer && (
                  <p className="m-0">
                    <Link href={`${here}#history`}>Show the latest messages</Link>
                  </p>
                )}
              </>
            )}
          </Section>
          <Section id="write" title="Write">
            <SessionComposer
              // A different person (account switch) or session never inherits this one's text.
              key={`${me.id}:${session.id}`}
              tenantId={tenantId}
              companyId={companyId}
              sessionId={session.id}
              canWrite={canWrite}
              options={options}
              foldersReason={detail.attachments.folders.reason}
              staleDraft={!!draft && draft.baseRevision < session.revision}
              initial={{
                clientMessageId: draft?.clientMessageId ?? randomUUID(),
                expectedRevision: draft ? draft.baseRevision : session.revision,
                refs: (draft?.references ?? []).map((r) => `${r.kind}:${r.id}`),
                values: { body: draft?.body ?? '' },
                draftRevision: draft?.revision ?? 0,
              }}
            />
          </Section>
          {canWrite && (
            <Section id="delete" title="Delete session">
              <ActionForm
                id="delete-session"
                action={deleteSessionAction.bind(null, tenantId, companyId, session.id)}
                fields={[]}
                submit="Delete session"
                pending="Deleting…"
                confirmSubmit="Delete session"
                destructive
                secondary
              />
            </Section>
          )}
        </div>
        {recents.ok && (
          <ListPane
            label={`Your recent sessions in ${company.name}`}
            title="Recent sessions"
            href={base}
            groups={groups}
            currentId={session.id}
          />
        )}
      </div>
    </>
  );
}
