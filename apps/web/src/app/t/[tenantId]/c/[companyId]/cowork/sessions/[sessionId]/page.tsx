import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { notFound, unstable_rethrow } from 'next/navigation';
import {
  Company,
  CoworkSessionDetail,
  DraftQueue,
  MemberList,
  Project,
  SESSION_TITLE_MAX,
  SessionMessagePage,
  SessionMediaList,
  SessionMessageWindow,
  SessionSharing,
  SessionRecent,
  SessionLineage,
  SessionTurnList,
  TaskPage,
  TurnActions,
} from '@aicos/contracts';
import { PageHead, Section, Strip } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { when } from '@/components/chrome';
import { FocusOnHash } from '@/components/keep-in-view';
import { ListPane, type PaneGroup } from '@/components/list-pane';
import { api } from '@/server/api';
import { canCreateProjects, loadMe, loadTenant, must } from '@/server/data';
import { attempt } from '../../work/read';
import { deleteSessionAction } from '../actions';
import {
  participantAction,
  readPositionAction,
  removeParticipantAction,
  renameAction,
} from '../history-actions';
import { safeReturn } from '../history-model';
import { groupByProject, referenceHref, referenceLabel } from '../model';
import { SessionComposer, type ReferenceOption } from '../session-composer';
import { TurnCard } from '../turn-card';
import { TurnComposer } from '../turn-composer';
import { TurnUsageGauge } from '../usage/turn-usage';
import { TurnDecisionCards } from '../command-decisions/turn-decisions';
import { SessionTools } from '../session-tools';
import { DraftQueuePane } from '../draft-queue/draft-queue';
import { LineageBanner, MessageLineage } from '../lineage/lineage';
import { SessionMediaPane } from '../media/session-media';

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
  searchParams: Promise<{ older?: string; message?: string; from?: string }>;
}) {
  const { tenantId, companyId, sessionId } = await params;
  const { older, message, from } = await searchParams;
  const t = { tenantId };
  const s$ = `/v1/cowork-sessions/${encodeURIComponent(sessionId)}`;
  const [tenant, me, detail, company, recents, sharing, members] = await Promise.all([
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
    api(SessionSharing, `${s$}/sharing`, t),
    api(MemberList, `/v1/tenants/${encodeURIComponent(tenantId)}/members`, t),
  ]);
  const { session, draft } = detail;
  // A session of another company opened under this company's URL is not found here.
  if (session.companyId !== companyId) notFound();
  const p$ = `/v1/projects/${encodeURIComponent(session.project.id)}`;
  const [history, project, tasks, turnAids, turns, queue, lineage, media] = await Promise.all([
    // Cowork 14b: a search hit opens the window around its message, even far back in history.
    message && !older
      ? attempt(
          () =>
            api(
              SessionMessageWindow,
              `${s$}/message-window?messageId=${encodeURIComponent(message)}&radius=10`,
              t,
            ),
          unstable_rethrow,
        )
      : attempt(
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
    // Cowork 14c: if turns cannot be read, only their section says so.
    api(TurnActions, `${s$}/turn-actions`, t),
    api(SessionTurnList, `${s$}/turns`, t),
    // Cowork 14d: the caller's own draft queue; if it cannot be read, only its section says so.
    api(DraftQueue, `${s$}/draft-queue`, t),
    // Cowork 14f: fork and @@ lineage; if it cannot be read, only its marks disappear.
    api(SessionLineage, `${s$}/lineage`, t),
    // Cowork 14g: images and audio; if they cannot be read, only their section says so.
    api(SessionMediaList, `${s$}/media`, t),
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
  const back = safeReturn(base, from);
  const focusId = message && !older && history.kind === 'ok' ? `m-${message}` : null;
  const share = sharing.ok ? sharing.data : null;
  const manages = !!share && share.myRole !== 'participant';
  const nameOf = (id: string) =>
    id === me.id
      ? 'You'
      : ((members.ok ? members.data.items.find((m) => m.userId === id)?.displayName : null) ??
        'A former member');
  const addable = members.ok
    ? members.data.items.filter(
        (m) =>
          m.state === 'active' &&
          m.userId !== share?.ownerId &&
          !share?.participants.some((p) => p.userId === m.userId),
      )
    : [];
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}`}>{company.name}</Link> ›{' '}
        <Link href={cowork}>Cowork</Link> › <Link href={base}>Sessions</Link> ›{' '}
        <span aria-current="page">{session.title}</span>
      </nav>
      {back && (
        <p className="m-0 mb-2">
          <Link href={`${back}#search`}>Back to search results</Link>
        </p>
      )}
      {focusId && <FocusOnHash key={focusId} id={focusId} />}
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
              <>
                <Link href={`${cowork}`} prefetch={false}>
                  Draft a plan in the Cowork composer
                </Link>
                {canWrite && (
                  <Link href={`${base}/skill-draft?session=${encodeURIComponent(sessionId)}`}>
                    Draft a skill from these messages
                  </Link>
                )}
                <Link href={`${base}/routines?session=${encodeURIComponent(sessionId)}`}>
                  Routines of this conversation
                </Link>
              </>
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
          <LineageBanner lineage={lineage} base={base} />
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
                    <li
                      key={m.id}
                      id={`m-${m.id}`}
                      className={`grid gap-1 [overflow-wrap:anywhere] ${m.id === message ? 'border-l-2 border-primary pl-3' : ''}`}
                      aria-current={m.id === message ? 'true' : undefined}
                    >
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
                      <MessageLineage
                        lineage={lineage.ok ? lineage.data : null}
                        messageId={m.id}
                        sessionId={session.id}
                        base={base}
                        canWrite={canWrite}
                      />
                    </li>
                  ))}
                </ol>
                {focusId && (
                  <p className="m-0 text-sm text-muted-foreground">
                    Showing the messages around the one you found.
                  </p>
                )}
                {history.data.hasNewer && (
                  <p className="m-0">
                    <Link href={`${here}#history`}>Show the latest messages</Link>
                  </p>
                )}
              </>
            )}
          </Section>
          <Section id="turns" title="Runs from this session">
            {!turns.ok ? (
              <p className="notice error m-0" role="alert">
                The runs of this session could not be read. Nothing changed; reload to try again.
              </p>
            ) : turns.data.items.length === 0 ? (
              <p className="m-0 mb-3 text-muted-foreground">
                No runs yet. Review and start one below; you see its steps here as they happen.
              </p>
            ) : (
              <div className="mb-4 grid gap-4">
                {turns.data.items[0] && (
                  <TurnUsageGauge
                    key={`${me.id}:${turns.data.items[0].id}`}
                    tenantId={tenantId}
                    sessionId={session.id}
                    turnId={turns.data.items[0].id}
                  />
                )}
                {/* ponytail: the 5 newest turns follow live; older ones open from the run link. */}
                {turns.data.items.slice(0, 5).map((x) => (
                  <div key={`${me.id}:${x.id}`} className="grid gap-2">
                    <TurnCard
                      tenantId={tenantId}
                      sessionId={session.id}
                      turn={x}
                      prompt={
                        history.kind === 'ok'
                          ? (history.data.items.find((m) => m.id === x.messageId)?.body ?? null)
                          : null
                      }
                    />
                    {/* Cowork 14e: the turn's questions, permissions and commands. */}
                    <TurnDecisionCards tenantId={tenantId} sessionId={session.id} turnId={x.id} />
                  </div>
                ))}
              </div>
            )}
            {turnAids.ok ? (
              <TurnComposer
                key={`${me.id}:${session.id}`}
                tenantId={tenantId}
                companyId={companyId}
                sessionId={session.id}
                projectId={session.project.id}
                aids={turnAids.data}
                sendId={randomUUID()}
              />
            ) : (
              <p className="notice m-0" role="status">
                {turnAids.status === 403
                  ? 'Your role cannot start work from this session.'
                  : 'What you can run here could not be read. Reload to try again.'}
              </p>
            )}
          </Section>
          {/* Cowork 14d (ADR-0242): the caller's own queued drafts and interjections. */}
          <Section id="draft-queue" title="Your queued drafts">
            {queue.ok ? (
              <DraftQueuePane
                key={`${me.id}:${session.id}`}
                tenantId={tenantId}
                companyId={companyId}
                sessionId={session.id}
                initial={queue.data}
                aids={turnAids.ok ? turnAids.data : null}
                canWrite={canWrite}
              />
            ) : (
              <p className="notice m-0" role="status">
                Your queued drafts could not be read. Nothing changed; reload to try again.
              </p>
            )}
          </Section>
          {/* Cowork 07d: narrow MCP tools for this session, beside the composer. */}
          {turnAids.ok && (
            <Section id="session-tools" title="Tools for this session">
              <SessionTools
                key={`${me.id}:${session.id}`}
                tenantId={tenantId}
                sessionId={session.id}
                employees={turnAids.data.employees}
              />
            </Section>
          )}
          {/* Cowork 14g (ADR-0245): consented images and audio for this session. */}
          <Section id="media" title="Images and audio">
            {media.ok ? (
              <SessionMediaPane
                key={`${me.id}:${session.id}`}
                tenantId={tenantId}
                companyId={companyId}
                sessionId={session.id}
                revision={session.revision}
                initial={media.data}
              />
            ) : (
              <p className="notice m-0" role="status">
                Images and audio could not be read. Nothing changed; reload to try again.
              </p>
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
          <Section id="read" title="Your read position">
            <p className="m-0 mb-2 text-sm text-muted-foreground">
              Only you see this; marking read or unread changes nothing for anyone else.
            </p>
            <div className="flex flex-wrap gap-2">
              <ActionForm
                id="mark-read"
                action={readPositionAction.bind(
                  null,
                  tenantId,
                  companyId,
                  session.id,
                  session.revision,
                )}
                fields={[]}
                submit="Mark all read"
                pending="Saving…"
                secondary
                compact
              />
              {session.revision > 0 && (
                <ActionForm
                  id="mark-unread"
                  action={readPositionAction.bind(
                    null,
                    tenantId,
                    companyId,
                    session.id,
                    session.revision - 1,
                  )}
                  fields={[]}
                  submit="Mark the last message unread"
                  pending="Saving…"
                  secondary
                  compact
                />
              )}
            </div>
          </Section>
          {share ? (
            <Section id="sharing" title="People and shared details">
              <p className="m-0 mb-2 max-w-[80ch] text-sm text-muted-foreground">
                {share.archivedAt
                  ? 'Archived for everyone in it; restoring it brings it back to everyone’s list. '
                  : ''}
                Everyone listed reads and writes these messages. Unsent drafts, pins and read
                positions stay private to each person.
              </p>
              <ul className="m-0 mb-3 grid list-none gap-1 p-0" aria-label="People in this session">
                <li>
                  {nameOf(share.ownerId)} <span className="text-muted-foreground">· owner</span>
                </li>
                {share.participants.map((p) => (
                  <li key={p.userId} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span>
                      {nameOf(p.userId)}{' '}
                      <span className="text-muted-foreground">
                        · {p.canManage ? 'can manage' : 'participant'}
                      </span>
                    </span>
                    {(manages || p.userId === me.id) && (
                      <ActionForm
                        id={`remove-${p.userId}`}
                        action={removeParticipantAction.bind(
                          null,
                          tenantId,
                          companyId,
                          session.id,
                          p.userId,
                          share.metadataRevision,
                          p.userId === me.id,
                        )}
                        fields={[]}
                        submit={p.userId === me.id ? 'Leave session' : `Remove ${nameOf(p.userId)}`}
                        pending="Removing…"
                        confirmSubmit={p.userId === me.id ? 'Leave session' : 'Remove'}
                        destructive
                        secondary
                        compact
                      />
                    )}
                  </li>
                ))}
              </ul>
              {manages ? (
                <>
                  {addable.length > 0 && (
                    <ActionForm
                      id="add-participant"
                      action={participantAction.bind(
                        null,
                        tenantId,
                        companyId,
                        session.id,
                        share.metadataRevision,
                      )}
                      fields={[
                        {
                          kind: 'select',
                          name: 'userId',
                          label: 'Add a person',
                          options: addable.map((m) => ({ value: m.userId, label: m.displayName })),
                        },
                        {
                          kind: 'checkbox',
                          name: 'canManage',
                          label: 'Can manage',
                          help: 'Managers can rename, archive, restore and delete it, and add or remove people.',
                        },
                      ]}
                      submit="Add to session"
                      pending="Adding…"
                      secondary
                    />
                  )}
                  <ActionForm
                    id="rename-session"
                    action={renameAction.bind(
                      null,
                      tenantId,
                      companyId,
                      session.id,
                      share.metadataRevision,
                    )}
                    fields={[
                      {
                        kind: 'text',
                        name: 'title',
                        label: 'Title (for everyone in it)',
                        required: true,
                        maxLength: SESSION_TITLE_MAX,
                        defaultValue: share.title,
                      },
                    ]}
                    submit="Rename"
                    pending="Renaming…"
                    secondary
                  />
                  <p className="m-0 mt-3 text-sm">
                    <Link
                      href={`${base}/review?action=${share.archivedAt ? 'restore' : 'archive'}&ids=${encodeURIComponent(session.id)}`}
                    >
                      {share.archivedAt ? 'Restore this session…' : 'Archive this session…'}
                    </Link>
                  </p>
                </>
              ) : (
                <p className="m-0 text-sm text-muted-foreground">
                  Only its owner or a manager can rename, archive or delete it, or add people.
                </p>
              )}
            </Section>
          ) : (
            <p className="notice m-0" role="status">
              Who this session is shared with could not be read. Reload to try again.
            </p>
          )}
          {canWrite && manages && (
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
