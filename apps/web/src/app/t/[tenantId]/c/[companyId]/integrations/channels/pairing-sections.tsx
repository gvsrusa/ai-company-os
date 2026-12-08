import Link from 'next/link';
import type { ChannelPairingOverview } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Section, StatusBadge } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import {
  approvePairingAction,
  rejectPairingAction,
  retryReturnsAction,
  runTestAction,
} from './pairing-actions';
import {
  COMMAND_TEXT,
  PAIRING_STATE_TEXT,
  TEST_OPERATION_TEXT,
  pairingStatus,
  returnLabel,
  testLabel,
} from './model';

/**
 * Cowork 20b (ADR-0232 addendum): provider tests per operation, the pairing queue and file
 * requests. Credential test success, a verified binding and each send are shown separately.
 */
export function PairingSections({
  tenantId,
  companyId,
  here,
  o,
}: {
  tenantId: string;
  companyId: string;
  here: string;
  o: ChannelPairingOverview;
}) {
  return (
    <>
      <ProviderTests tenantId={tenantId} companyId={companyId} o={o} />
      <PairingQueue tenantId={tenantId} companyId={companyId} o={o} />
      <FileRequests tenantId={tenantId} companyId={companyId} here={here} o={o} />
    </>
  );
}

const OPERATIONS = ['credential', 'text_send', 'document_send', 'image_send'] as const;

function ProviderTests({
  tenantId,
  companyId,
  o,
}: {
  tenantId: string;
  companyId: string;
  o: ChannelPairingOverview;
}) {
  if (!o.bot || o.bot.status !== 'verified') return null;
  const own = o.viewer.ownBindingId;
  return (
    <Section id="tests" title="Provider tests">
      <p className="text-muted-foreground m-0 py-1 text-sm">
        Each operation is tested on its own and stays current for a day. A send passes only when
        Telegram confirms the message. Send tests go only to your own connected chat.
      </p>
      <ul className="grid">
        {OPERATIONS.map((op) => {
          const t = o.tests.find((x) => x.operation === op);
          const l = t ? testLabel(t) : null;
          const canRun = op === 'credential' ? o.viewer.canTestCredentials : Boolean(own);
          return (
            <li
              key={op}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b py-2 last:border-b-0"
            >
              <span className="min-w-32 font-medium">{TEST_OPERATION_TEXT[op]}</span>
              {l ? (
                <StatusBadge status={l.status} text={l.text} />
              ) : (
                <span className="text-muted-foreground text-sm">Not tested</span>
              )}
              {t && (
                <span className="text-muted-foreground text-[13px]">
                  {when(t.observedAt)}
                  {t.current ? `, current until ${when(t.expiresAt)}` : ''}
                  {t.providerMessageId ? `, message ${t.providerMessageId}` : ''}
                </span>
              )}
              {canRun && (
                <ActionForm
                  id={`channels-test-${op}`}
                  action={runTestAction.bind(
                    null,
                    tenantId,
                    companyId,
                    op,
                    op === 'credential' ? null : own,
                  )}
                  fields={[]}
                  submit={op === 'credential' ? 'Test credentials' : 'Send test'}
                  pending="Testing…"
                  secondary
                  compact
                />
              )}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

function PairingQueue({
  tenantId,
  companyId,
  o,
}: {
  tenantId: string;
  companyId: string;
  o: ChannelPairingOverview;
}) {
  const items = o.pairings.filter((p) => p.state !== 'confirmed');
  return (
    <Section id="pairing" title="Pairing requests" count={items.length}>
      {items.length === 0 ? (
        <p className="text-muted-foreground py-2">
          {o.viewer.seesAll ? 'No pairing request is waiting.' : 'You have no pairing request.'}
        </p>
      ) : (
        <ul className="grid">
          {items.map((p) => {
            const who = p.requester.isYou ? 'You' : (p.requester.displayName ?? 'A member');
            const chat = p.claimed
              ? `${p.claimed.display ?? 'No username'} (user ${p.claimed.externalUserId}, chat ${p.claimed.chatId})`
              : 'no chat has used the code yet';
            return (
              <li key={p.id} className="grid gap-1 border-b py-2 last:border-b-0">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="font-medium break-words">
                    {who} → {chat}
                  </span>
                  <StatusBadge status={pairingStatus(p.state)} text={PAIRING_STATE_TEXT[p.state]} />
                </div>
                <p className="text-muted-foreground m-0 text-[13px] break-words">
                  {p.projectName ?? 'a project you cannot see'} ·{' '}
                  {p.commands.map((c) => COMMAND_TEXT[c].split(':')[0]).join(', ')} ·{' '}
                  {p.state === 'pending' || p.state === 'claimed'
                    ? `open until ${when(p.expiresAt)}`
                    : `started ${when(p.createdAt)}`}
                  {p.decision?.decidedAt
                    ? ` · ${p.decision.decision} ${when(p.decision.decidedAt)}${p.decision.decidedBy.displayName ? ` by ${p.decision.decidedBy.displayName}` : ''}`
                    : ''}
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  {p.viewer.canApprove && p.claimed && (
                    <ActionForm
                      id={`channels-approve-${p.id}`}
                      action={approvePairingAction.bind(null, tenantId, companyId, p.id)}
                      fields={[
                        {
                          kind: 'hidden',
                          name: 'externalUserId',
                          value: String(p.claimed.externalUserId),
                        },
                        { kind: 'hidden', name: 'chatId', value: String(p.claimed.chatId) },
                      ]}
                      submit={`Approve ${p.claimed.display ?? `user ${p.claimed.externalUserId}`}`}
                      pending="Approving…"
                      compact
                    />
                  )}
                  {p.viewer.canReject && (
                    <ActionForm
                      id={`channels-reject-${p.id}`}
                      action={rejectPairingAction.bind(null, tenantId, companyId, p.id)}
                      fields={[]}
                      submit={`Reject ${p.claimed?.display ?? 'request'}`}
                      pending="Rejecting…"
                      destructive
                      compact
                      confirm={{
                        title: `Reject ${who}'s pairing request?`,
                        description: `${chat} will not be connected and the code stops working. Nothing is sent to the chat.`,
                        action: 'Reject',
                      }}
                    />
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

function FileRequests({
  tenantId,
  companyId,
  here,
  o,
}: {
  tenantId: string;
  companyId: string;
  here: string;
  o: ChannelPairingOverview;
}) {
  return (
    <Section
      id="returns"
      title="File requests"
      count={o.returns.length}
      action={
        o.viewer.canTestCredentials && o.bot ? (
          <ActionForm
            id="channels-returns-retry"
            action={retryReturnsAction.bind(null, tenantId, companyId)}
            fields={[]}
            submit="Send approved files"
            pending="Sending…"
            secondary
            compact
          />
        ) : undefined
      }
    >
      {o.returns.length === 0 ? (
        <p className="text-muted-foreground py-2">
          No file was requested. A connected chat that allows /file can ask for one; nothing is sent
          until it is reviewed here.
        </p>
      ) : (
        <ul className="grid">
          {o.returns.map((r) => {
            const l = returnLabel(r);
            const who = r.requester.person.isYou
              ? 'You'
              : (r.requester.person.displayName ?? 'A member');
            return (
              <li key={r.id} className="grid gap-1 border-b py-2 last:border-b-0">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <Link className="font-medium break-words" href={`${here}/returns/${r.id}`}>
                    {who} via{' '}
                    {r.requester.external.display ?? `user ${r.requester.external.userId}`}
                  </Link>
                  <StatusBadge status={l.status} text={l.text} />
                </div>
                <p className="text-muted-foreground m-0 text-[13px] break-words">
                  {r.projectName ?? 'a project you cannot see'} · asked {when(r.receivedAt)}
                  {r.note ? ` · “${r.note}”` : ''}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}
