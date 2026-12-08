import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import { Company, ObjectiveDetail, TeamMailMailbox, type TeamMailMessage } from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { Mono, PageHead, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { personLabel, type People } from '@/components/person';
import { RailPlace } from '@/components/rail';
import { api } from '@/server/api';
import { loadPeople, must } from '@/server/data';
import { attempt } from '@/app/t/[tenantId]/c/[companyId]/cowork/work/read';
import { ObjectiveTabs } from '../../objective-tabs';
import {
  acknowledgeTeamMailAction,
  revokeTeamMailAttachmentAction,
  sendTeamMailAction,
} from './actions';
import { ACCESS_TEXT, STATUS_TEXT, STATUS_TONE, mailParams } from './model';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; objectiveId: string }>;
}): Promise<Metadata> {
  const { tenantId, objectiveId } = await params;
  const r = await api(ObjectiveDetail, `/v1/objectives/${encodeURIComponent(objectiveId)}`, {
    tenantId,
  });
  return { title: r.ok ? `Team mail · ${r.data.objective.title}` : 'Team mail' };
}

const quiet = 'm-0 text-[13px] text-muted-foreground';

function Message({
  m,
  tenantId,
  objectiveId,
  people,
}: {
  m: TeamMailMessage;
  tenantId: string;
  objectiveId: string;
  people: People;
}) {
  const sender = m.sender;
  return (
    <li className="inbox-row" id={`message-${m.id}`}>
      <article className="grid min-w-0 gap-2" aria-labelledby={`message-${m.id}-h`}>
        <h3 id={`message-${m.id}-h`} className="m-0 text-sm font-medium [overflow-wrap:anywhere]">
          From {sender.assignment.title ?? sender.assignment.key}
          {sender.employee ? ` (${sender.employee.name})` : ''}
        </h3>
        <p className={quiet}>
          {sender.runId ? 'Sent by its agent run for ' : 'Sent by '}
          {personLabel(sender.actingPrincipal.id, people)} under their{' '}
          {sender.authority.kind === 'mandate' ? 'mandate' : 'membership'}
          {sender.authority.status === 'expired' ? ', which has since ended' : ''} · to{' '}
          {m.recipient.assignment.title ?? m.recipient.assignment.key}
          {m.recipient.employee ? ` (${m.recipient.employee.name})` : ''} · #{m.sequence}
        </p>
        <p className={quiet}>
          Sent <span className="tabular-nums">{when(m.sentAt)}</span>
          {m.delivery.deliveredAt && (
            <>
              {' '}
              · delivered <span className="tabular-nums">{when(m.delivery.deliveredAt)}</span>
            </>
          )}
          {m.acknowledgement && (
            <>
              {' '}
              · acknowledged by {personLabel(m.acknowledgement.by, people)}{' '}
              <span className="tabular-nums">{when(m.acknowledgement.at)}</span>
            </>
          )}
        </p>
        <p className="m-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{m.body}</p>
        {m.relatedApprovalId && (
          <p className={quiet}>
            <Link href={`/t/${tenantId}/approvals/${m.relatedApprovalId}`}>
              Open the related approval
            </Link>
          </p>
        )}
        {m.attachments.length > 0 && (
          <ul className="m-0 grid list-none gap-2 p-0 text-[13px]" aria-label="Attachments">
            {m.attachments.map((a) => (
              <li key={a.position} className="grid gap-1">
                <span className="[overflow-wrap:anywhere]">
                  {a.access === 'available' && m.viewer.isRecipient ? (
                    <a
                      href={`/t/${tenantId}/o/${objectiveId}/team/mail/${m.id}/attachments/${a.position}`}
                      target="_blank"
                      rel="noopener"
                    >
                      {a.path ?? `Artifact ${a.artifactId.slice(0, 8)}`}
                    </a>
                  ) : (
                    (a.path ?? `Artifact ${a.artifactId.slice(0, 8)}`)
                  )}{' '}
                  <span className="text-muted-foreground">· {ACCESS_TEXT[a.access]}</span>
                </span>
                <span className="text-muted-foreground">
                  Revision <Mono>{a.revision}</Mono> · <Mono>{a.digest.slice(0, 19)}…</Mono> ·{' '}
                  {a.sizeBytes} bytes
                  {a.revocation && ` · revoked ${when(a.revocation.at)}`}
                </span>
                {m.viewer.canRevoke && !a.revocation && (
                  <ActionForm
                    id={`revoke-${m.id}-${a.position}`}
                    action={revokeTeamMailAttachmentAction.bind(
                      null,
                      tenantId,
                      objectiveId,
                      m.id,
                      a.position,
                    )}
                    fields={[
                      {
                        kind: 'text',
                        name: 'reason',
                        label: 'Reason for revoking',
                        required: true,
                        maxLength: 500,
                      },
                    ]}
                    submit="Revoke attachment"
                    pending="Revoking…"
                    destructive
                    compact
                    confirm={{
                      title: 'Revoke this attachment?',
                      description:
                        'The recipient can no longer open it. The message and its delivery stay as they are.',
                      action: 'Revoke',
                    }}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        {m.viewer.canAcknowledge && (
          <ActionForm
            id={`ack-${m.id}`}
            action={acknowledgeTeamMailAction.bind(null, tenantId, objectiveId, m.id)}
            fields={[]}
            submit="Acknowledge receipt"
            pending="Confirming…"
            secondary
            compact
          />
        )}
      </article>
      <StatusBadge status={STATUS_TONE[m.status]} text={STATUS_TEXT[m.status]} />
    </li>
  );
}

/**
 * Cowork 17a (ADR-0230): the recipient mailbox leaf of the objective's Team view. A person sees
 * the mailboxes of the assignments they act for (as reviewer, or sponsor of an active mandate);
 * board readers who act for none see no mail. Messages show the actual sender, the addressed
 * assignment, sent/delivered/acknowledged times and each attachment's revision and access, and
 * attachments open through a fresh authorized read.
 */
export default async function TeamMail({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; objectiveId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId, objectiveId } = await params;
  const { draft, assignment, before } = mailParams(await searchParams);
  const t = { tenantId };
  const [d, people] = await Promise.all([
    api(ObjectiveDetail, `/v1/objectives/${encodeURIComponent(objectiveId)}`, t).then(must),
    loadPeople(tenantId),
  ]);
  const o = d.objective;
  const company = must(await api(Company, `/v1/companies/${encodeURIComponent(o.companyId)}`, t));
  const q = new URLSearchParams();
  if (draft) q.set('draftId', draft);
  if (assignment) q.set('assignment', assignment);
  if (before) q.set('before', before);
  const read = await attempt(
    () =>
      api(
        TeamMailMailbox,
        `/v1/objectives/${encodeURIComponent(objectiveId)}/team-mail${q.size ? `?${q}` : ''}`,
        t,
      ),
    unstable_rethrow,
  );
  const base = `/t/${tenantId}/o/${objectiveId}/team/mail`;
  const href = (key: string) =>
    `${base}?${new URLSearchParams({ ...(draft ? { draft } : {}), assignment: key })}`;
  const box = read.kind === 'ok' ? read.data : null;
  const mine = box?.assignments.filter((a) => a.actsFor) ?? [];

  return (
    <>
      <RailPlace companyId={company.id} label={o.title} />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${company.id}`}>{company.name}</Link> ›{' '}
        <Link href={`/t/${tenantId}/o/${objectiveId}`}>{o.title}</Link> ›{' '}
        <Link href={`/t/${tenantId}/o/${objectiveId}/team${draft ? `?draft=${draft}` : ''}`}>
          Team
        </Link>{' '}
        › <span>Mail</span>
      </nav>
      <PageHead
        title={o.title}
        lede="Messages between the assignments of the applied plan. You read the mail of the assignments you act for: as their reviewer, or as sponsor of their active mandate."
      />
      <ObjectiveTabs
        tenantId={tenantId}
        objectiveId={objectiveId}
        current="team"
        draftId={box?.draftId ?? draft}
      />
      {read.kind === 'denied' ? (
        <p className="notice" role="status">
          {assignment
            ? 'You don’t act for that assignment, so its mail isn’t shown. Ask its reviewer or the sponsor of its mandate.'
            : 'You can’t see this objective’s team mail. Your access may have changed; ask an owner.'}{' '}
          <Link href={base}>Back to your mailboxes</Link>.
        </p>
      ) : read.kind !== 'ok' || !box ? (
        <p className="notice error" role="alert">
          {read.kind === 'stale'
            ? 'That page of mail is no longer valid. '
            : 'Team mail couldn’t be read just now. Nothing was changed; try again in a moment. '}
          <Link href={base}>Reload</Link>
        </p>
      ) : !box.draftId ? (
        <p className="m-0 py-3 text-muted-foreground">
          No plan of this objective has been applied yet, so there are no assignments to write to.
        </p>
      ) : (
        <div className="pane-split">
          <div className="pane-record grid gap-6">
            <section className="sec" aria-labelledby="mailboxes-h">
              <div className="sec-head">
                <h2 id="mailboxes-h">Your mailboxes</h2>
              </div>
              <div className="sec-body">
                {mine.length === 0 ? (
                  <p className="m-0 px-4 py-3 text-muted-foreground">
                    You don’t act for any assignment of this plan, so there is no mail for you here.
                    Reviewers of an assignment and sponsors of its mandate read its mail.
                  </p>
                ) : (
                  <ul className="m-0 grid list-none gap-1 px-4 py-3 text-sm">
                    {mine.map((a) => (
                      <li key={a.key}>
                        <Link
                          href={href(a.key)}
                          aria-current={a.key === assignment ? 'page' : undefined}
                          className="aria-[current=page]:font-medium"
                        >
                          {a.title}
                        </Link>{' '}
                        <span className="text-[13px] text-muted-foreground">
                          {a.employee ? `${a.employee.name} · ` : ''}
                          <span className="tabular-nums">{a.unacknowledged ?? 0}</span> to
                          acknowledge
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>

            {box.mailbox && (
              <section className="sec" aria-labelledby="mailbox-h">
                <div className="sec-head">
                  <h2 id="mailbox-h">
                    Mail to{' '}
                    {box.assignments.find((a) => a.key === box.mailbox?.assignment)?.title ??
                      box.mailbox.assignment}
                  </h2>
                </div>
                <div className="sec-body">
                  {box.mailbox.messages.length === 0 ? (
                    <p className="m-0 px-4 py-3 text-muted-foreground">
                      {before ? 'No earlier messages.' : 'No messages for this assignment yet.'}
                    </p>
                  ) : (
                    // Not `.inbox`: inside a pane split that hides every row but the open one (the
                    // Panes home list); a mailbox shows all of its messages.
                    <ul className="m-0 list-none p-0">
                      {box.mailbox.messages.map((m) => (
                        <Message
                          key={m.id}
                          m={m}
                          tenantId={tenantId}
                          objectiveId={objectiveId}
                          people={people}
                        />
                      ))}
                    </ul>
                  )}
                  {box.mailbox.nextBefore && (
                    <p className="m-0 px-4 py-3">
                      <Link
                        href={`${href(box.mailbox.assignment)}&before=${box.mailbox.nextBefore}`}
                      >
                        Earlier messages
                      </Link>
                    </p>
                  )}
                </div>
              </section>
            )}

            {box.viewer.canSend && (
              <section className="sec" aria-labelledby="compose-h">
                <div className="sec-head">
                  <h2 id="compose-h">Write to an assignment</h2>
                </div>
                <div className="sec-body px-4 py-3">
                  <ActionForm
                    id="team-mail-compose"
                    action={sendTeamMailAction.bind(
                      null,
                      tenantId,
                      objectiveId,
                      box.draftId,
                      `web-${randomUUID()}`,
                    )}
                    fields={[
                      {
                        kind: 'select',
                        name: 'senderKey',
                        label: 'From',
                        options: mine.map((a) => ({ value: a.key, label: a.title })),
                      },
                      {
                        kind: 'select',
                        name: 'recipientKey',
                        label: 'To',
                        options: box.assignments.map((a) => ({
                          value: a.key,
                          label: a.employee ? `${a.title} (${a.employee.name})` : a.title,
                        })),
                      },
                      {
                        kind: 'textarea',
                        name: 'body',
                        label: 'Message',
                        required: true,
                        maxLength: 8000,
                      },
                      {
                        kind: 'text',
                        name: 'artifactId',
                        label: 'Attach an artifact (optional)',
                        help: 'The id of a file a run of the sending assignment produced. It is attached as that exact revision.',
                      },
                    ]}
                    submit="Send"
                    pending="Sending…"
                  />
                  <p className={`${quiet} mt-2`}>
                    A message can ask for work; starting it is a separate, authorized action.
                  </p>
                </div>
              </section>
            )}
          </div>
        </div>
      )}
    </>
  );
}
