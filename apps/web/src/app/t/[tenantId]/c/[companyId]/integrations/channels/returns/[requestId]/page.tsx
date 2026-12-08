import Link from 'next/link';
import type { Metadata } from 'next';
import {
  ChannelReturnPreview,
  ChannelReturnRequest,
  ChannelReturnSourceList,
} from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { api } from '@/server/api';
import { must } from '@/server/data';
import { confirmReturnAction, rejectReturnAction } from '../../pairing-actions';
import { BLOCKER_TEXT, returnLabel, sizeText } from '../../model';

export const metadata: Metadata = { title: 'Review file return' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Cowork 20b (ADR-0232 addendum): a `/file` request from a connected chat. Its person or an
 * owner/admin picks one file both of them may share from the bound project, reviews the exact
 * destination, size and what handing Telegram a copy means, and confirms. The provider's receipt
 * is shown on this request once Telegram confirms it.
 */
export default async function ReviewFileReturn({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string; requestId: string }>;
  searchParams: Promise<{ artifact?: string }>;
}) {
  const { tenantId, companyId, requestId } = await params;
  const sp = await searchParams;
  const t = { tenantId };
  const id = encodeURIComponent(requestId);
  const here = `/t/${tenantId}/c/${companyId}/integrations/channels/returns/${requestId}`;
  const r = must(await api(ChannelReturnRequest, `/v1/channel-return-requests/${id}`, t));
  const picked = sp.artifact && UUID.test(sp.artifact) ? sp.artifact : null;
  const [sources, preview] = await Promise.all([
    r.viewer.canReview
      ? api(ChannelReturnSourceList, `/v1/channel-return-requests/${id}/sources`, t)
      : null,
    r.viewer.canReview && picked
      ? api(
          ChannelReturnPreview,
          `/v1/channel-return-requests/${id}/preview?artifactId=${encodeURIComponent(picked)}`,
          t,
        )
      : null,
  ]);
  const l = returnLabel(r);
  const who = r.requester.person.isYou ? 'You' : (r.requester.person.displayName ?? 'A member');
  const chat = r.requester.external.display ?? `Telegram user ${r.requester.external.userId}`;
  return (
    <>
      <PageHead
        title="Review file return"
        meta={`${who} asked from ${chat}, ${when(r.receivedAt)}`}
        lede="Nothing is sent until a file is reviewed and confirmed here."
      />
      <Section id="request" title="Request">
        <dl className="grid gap-x-4 gap-y-1 py-2 text-sm sm:grid-cols-[max-content_1fr]">
          <dt className="text-muted-foreground">Status</dt>
          <dd className="m-0">
            <StatusBadge status={l.status} text={l.text} />
          </dd>
          <dt className="text-muted-foreground">Asked for</dt>
          <dd className="m-0 break-words whitespace-pre-wrap">
            {r.note ?? 'No description given'}
          </dd>
          <dt className="text-muted-foreground">Requester</dt>
          <dd className="m-0 break-words">
            {who}, as {chat} (user {r.requester.external.userId}, private chat{' '}
            {r.requester.external.chatId})
          </dd>
          <dt className="text-muted-foreground">Project</dt>
          <dd className="m-0">{r.projectName ?? 'A project you cannot see'}</dd>
          <dt className="text-muted-foreground">
            {r.state === 'pending' ? 'Review by' : 'Was open until'}
          </dt>
          <dd className="m-0">{when(r.expiresAt)}</dd>
          {r.binding.status !== 'active' && (
            <>
              <dt className="text-muted-foreground">Chat</dt>
              <dd className="m-0">Disconnected since the request; nothing can be sent.</dd>
            </>
          )}
        </dl>
      </Section>

      {r.selection && (
        <Section id="delivery" title="Delivery">
          <dl className="grid gap-x-4 gap-y-1 py-2 text-sm sm:grid-cols-[max-content_1fr]">
            <dt className="text-muted-foreground">File</dt>
            <dd className="m-0 break-all">
              {r.selection.source.fileName} ({r.selection.source.fileKind},{' '}
              {r.selection.source.sizeBytes
                ? sizeText(r.selection.source.sizeBytes)
                : 'size unknown'}
              )
            </dd>
            <dt className="text-muted-foreground">Digest</dt>
            <dd className="m-0 break-all">
              <Mono>{r.selection.source.sha256}</Mono>
            </dd>
            <dt className="text-muted-foreground">Approved</dt>
            <dd className="m-0">
              {r.selection.selectedAt ? when(r.selection.selectedAt) : ''}
              {r.decidedBy?.displayName ? ` by ${r.decidedBy.displayName}` : ''}
            </dd>
            {r.delivery && (
              <>
                <dt className="text-muted-foreground">Outcome</dt>
                <dd className="m-0">
                  <StatusBadge status={l.status} text={l.text} />
                  {r.delivery.finishedAt ? ` ${when(r.delivery.finishedAt)}` : ''}
                </dd>
                {r.delivery.providerMessageId !== null && (
                  <>
                    <dt className="text-muted-foreground">Telegram receipt</dt>
                    <dd className="m-0">
                      Message <Mono>{String(r.delivery.providerMessageId)}</Mono> in chat{' '}
                      {r.requester.external.chatId}
                    </dd>
                  </>
                )}
              </>
            )}
          </dl>
        </Section>
      )}

      {r.viewer.canReview && (
        <Section id="pick" title="Choose the file">
          {!sources?.ok ? (
            <p className="notice m-0" role="alert">
              The files could not be loaded{sources ? `: ${sources.problem.detail}` : '.'}
            </p>
          ) : sources.data.items.length === 0 ? (
            <p className="text-muted-foreground py-2">
              No file of this project can be shared to this chat by both you and {who}. Only text,
              CSV and PNG files that are not data exports qualify.
            </p>
          ) : (
            <ul className="grid">
              {sources.data.items.map((s) => (
                <li
                  key={s.artifactId}
                  className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b py-2 last:border-b-0"
                >
                  <Link
                    href={`${here}?artifact=${s.artifactId}#review`}
                    aria-current={s.artifactId === picked ? 'true' : undefined}
                    className={s.artifactId === picked ? 'font-medium' : undefined}
                  >
                    {s.fileName}
                  </Link>
                  <span className="text-muted-foreground text-[13px]">
                    {s.fileKind}, {sizeText(s.sizeBytes)}, {when(s.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}

      {preview && (
        <Section id="review" title="Review and send">
          {!preview.ok ? (
            <p className="notice m-0" role="alert">
              The preview could not be loaded: {preview.problem.detail}
            </p>
          ) : (
            <div className="grid gap-2 py-2">
              <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
                <dt className="text-muted-foreground">Send to</dt>
                <dd className="m-0 break-words">
                  {preview.data.destination.display ?? 'No username'} (user{' '}
                  {preview.data.destination.externalUserId}, private chat{' '}
                  {preview.data.destination.chatId}) through{' '}
                  {preview.data.destination.botUsername
                    ? `@${preview.data.destination.botUsername}`
                    : 'the company bot'}
                </dd>
                {preview.data.source && (
                  <>
                    <dt className="text-muted-foreground">File</dt>
                    <dd className="m-0 break-all">
                      {preview.data.source.fileName}, sent as{' '}
                      {preview.data.source.fileKind === 'image' ? 'an image' : 'a document'} (
                      {preview.data.source.mime}, {sizeText(preview.data.source.sizeBytes)})
                    </dd>
                    <dt className="text-muted-foreground">Digest</dt>
                    <dd className="m-0 break-all">
                      <Mono>{preview.data.source.sha256}</Mono>
                    </dd>
                  </>
                )}
              </dl>
              <p className="m-0 text-sm">{preview.data.consequence}</p>
              {preview.data.blockers.length > 0 && (
                <ul className="notice m-0 grid gap-1 pl-5" role="status">
                  {preview.data.blockers.map((b) => (
                    <li key={b}>{BLOCKER_TEXT[b]}</li>
                  ))}
                </ul>
              )}
              {preview.data.ready && preview.data.source && (
                <ActionForm
                  id="channels-return-confirm"
                  action={confirmReturnAction.bind(null, tenantId, companyId, requestId)}
                  fields={[
                    { kind: 'hidden', name: 'artifactId', value: preview.data.source.artifactId },
                    { kind: 'hidden', name: 'sha256', value: preview.data.source.sha256 },
                    {
                      kind: 'hidden',
                      name: 'bindingRevision',
                      value: String(preview.data.destination.bindingRevision),
                    },
                    { kind: 'hidden', name: 'expectedVersion', value: String(r.version) },
                  ]}
                  submit={`Send ${preview.data.source.fileName} to ${preview.data.destination.display ?? 'this chat'}`}
                  pending="Sending…"
                  confirm={{
                    title: `Send ${preview.data.source.fileName} to Telegram?`,
                    description: preview.data.consequence,
                    action: 'Send file',
                  }}
                />
              )}
            </div>
          )}
        </Section>
      )}

      {r.viewer.canReview && (
        <Section id="decline" title="Decline">
          <ActionForm
            id="channels-return-reject"
            action={rejectReturnAction.bind(null, tenantId, companyId, requestId)}
            fields={[{ kind: 'hidden', name: 'expectedVersion', value: String(r.version) }]}
            submit="Decline this request"
            pending="Declining…"
            destructive
            secondary
            confirm={{
              title: 'Decline this file request?',
              description: 'Nothing is sent to the chat. The person can ask again with /file.',
              action: 'Decline',
            }}
          />
        </Section>
      )}

      <p className="text-sm">
        <Link href={`/t/${tenantId}/c/${companyId}/integrations/channels#returns`}>
          Back to Channels
        </Link>
      </p>
    </>
  );
}
