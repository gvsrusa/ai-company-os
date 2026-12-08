import type {
  ChannelAdapterOverview,
  ChannelAdapterProvider,
  ChannelProviderBinding,
  ChannelProviderPairing,
} from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import {
  approvePairingAction,
  disconnectBindingAction,
  rejectPairingAction,
  startPairingAction,
} from '../actions';
import { COMMAND_TEXT } from '../../model';
import { PAIRING_STATE, PROVIDER_LABEL, approvalBlocker, identityText } from '../model';

type Ids = { tenantId: string; companyId: string; provider: ChannelAdapterProvider };
const commandList = (c: readonly string[]) => c.map((x) => `/${x}`).join(', ');

/**
 * Slice 21 follow-up (ADR-0241 amendment, ADR-0232): pair one direct conversation with this
 * provider account to you and one project. The provider callback only identifies the actor and
 * conversation; nothing is connected until the person who started the request approves exactly
 * what is shown here. Owners and admins see the company's requests and may reject or disconnect.
 */
export function PairingSection({
  ids,
  o,
  projects,
}: {
  ids: Ids;
  o: ChannelAdapterOverview;
  projects: { value: string; label: string }[];
}) {
  const verified = o.account?.status === 'verified';
  const ownActive = o.bindings.some((b) => b.viewer.isPerson && b.status === 'active');
  return (
    <>
      <Section id="pairing" title="Pairing requests" count={o.pairings.length}>
        <p className="text-muted-foreground m-0 py-1 text-sm">
          A code sent from a direct message identifies that account and conversation. Nothing is
          connected until the person who created the code approves it here.
          {o.adapter.ingressAvailable
            ? ''
            : ' Provider callbacks are not processed on this deployment, so no code can be used yet.'}
        </p>
        {o.pairings.length === 0 ? (
          <p className="text-muted-foreground m-0 py-2">
            No pairing request for this {PROVIDER_LABEL[ids.provider]} account.
          </p>
        ) : (
          <ul className="grid">
            {o.pairings.map((r) => (
              <PairingRow key={r.id} ids={ids} r={r} />
            ))}
          </ul>
        )}
        {o.viewer.canPair &&
          (!verified ? (
            <p className="text-muted-foreground m-0 py-2 text-sm">
              Pairing opens once an owner or admin has verified this account.
            </p>
          ) : ownActive ? (
            <p className="text-muted-foreground m-0 py-2 text-sm">
              You already have a conversation connected to this account. Disconnect it to pair
              another.
            </p>
          ) : projects.length === 0 ? (
            <p className="text-muted-foreground m-0 py-2 text-sm">
              No open project to connect a conversation to.
            </p>
          ) : (
            <ActionForm
              id="adapter-pair"
              action={startPairingAction.bind(null, ids.tenantId, ids.companyId, ids.provider)}
              fields={[
                { kind: 'select', name: 'projectId', label: 'Project', options: projects },
                {
                  kind: 'checkboxes',
                  name: 'commands',
                  label: 'Allowed commands',
                  options: [
                    { value: 'status', label: COMMAND_TEXT.status },
                    { value: 'draft', label: COMMAND_TEXT.draft },
                    { value: 'file', label: COMMAND_TEXT.file },
                  ],
                  defaultValues: ['status'],
                },
              ]}
              submit={o.challenge ? 'Start over with a new code' : 'Create a pairing code'}
              pending="Creating…"
              secondary={Boolean(o.challenge)}
            />
          ))}
      </Section>

      <Section id="bindings" title="Connected conversations" count={o.bindings.length}>
        {o.bindings.length === 0 ? (
          <p className="text-muted-foreground m-0 py-2">
            No conversation is connected to this account.
          </p>
        ) : (
          <ul className="grid">
            {o.bindings.map((b) => (
              <BindingRow key={b.id} ids={ids} b={b} />
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

function PairingRow({ ids, r }: { ids: Ids; r: ChannelProviderPairing }) {
  const state = PAIRING_STATE[r.state];
  const who = r.requester.isYou ? 'You' : (r.requester.displayName ?? 'A member');
  const blocker = approvalBlocker(r);
  const account = r.account.externalAccountId
    ? `${r.account.displayName ?? r.account.externalAccountId} (version ${r.account.version})`
    : `not yet read (version ${r.account.version})`;
  return (
    <li className="grid gap-1 border-b py-2 last:border-b-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-medium break-words">
          {who} → {r.claimed ? identityText(r.claimed) : 'no conversation has used the code yet'}
        </span>
        <StatusBadge status={state.status} text={state.text} />
      </div>
      <dl className="m-0 grid gap-x-4 gap-y-0.5 text-[13px] sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted-foreground">Provider account</dt>
        <dd className="m-0 break-all">
          {PROVIDER_LABEL[r.provider]} · {account}
        </dd>
        {r.claimed && (
          <>
            <dt className="text-muted-foreground">Identified person</dt>
            <dd className="m-0 break-all">
              <Mono>{r.claimed.actorId ?? 'unknown'}</Mono>
              {r.claimed.display ? ` (${r.claimed.display})` : ''}
            </dd>
            <dt className="text-muted-foreground">Destination</dt>
            <dd className="m-0 break-all">
              <Mono>{r.claimed.conversationId ?? 'unknown'}</Mono>, claimed{' '}
              {when(r.claimed.claimedAt)}
            </dd>
          </>
        )}
        <dt className="text-muted-foreground">Project</dt>
        <dd className="m-0 break-words">{r.projectName ?? 'a project you cannot see'}</dd>
        <dt className="text-muted-foreground">Commands</dt>
        <dd className="m-0">{commandList(r.commands)}</dd>
        <dt className="text-muted-foreground">
          {r.state === 'pending' || r.state === 'claimed' ? 'Open until' : 'Started'}
        </dt>
        <dd className="m-0">
          {when(r.state === 'pending' || r.state === 'claimed' ? r.expiresAt : r.createdAt)}
        </dd>
        {r.binding && (
          <>
            <dt className="text-muted-foreground">Binding</dt>
            <dd className="m-0">
              {r.binding.status === 'active' ? 'Connected' : 'Disconnected'}, revision{' '}
              {r.binding.revision}
            </dd>
          </>
        )}
        {r.receipts.length > 0 && (
          <>
            <dt className="text-muted-foreground">Decisions</dt>
            <dd className="m-0">
              <ul className="m-0 grid list-none p-0">
                {r.receipts.map((d) => (
                  <li key={d.id}>
                    {d.decision} {when(d.decidedAt)}
                    {d.decidedBy.displayName ? ` by ${d.decidedBy.displayName}` : ''}
                    {d.bindingRevision ? ` (revision ${d.bindingRevision})` : ''}
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
      </dl>
      {blocker && (
        <p className="m-0 text-sm" role="status">
          {blocker}
        </p>
      )}
      {r.requester.isYou && r.state === 'expired' && (
        <p className="text-muted-foreground m-0 text-sm">
          This code expired before it was approved. Create a new code below to pair again.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {r.viewer.canApprove && r.approval && r.claimed && (
          <ActionForm
            id={`adapter-approve-${r.id}`}
            action={approvePairingAction.bind(
              null,
              ids.tenantId,
              ids.companyId,
              ids.provider,
              r.id,
            )}
            fields={[{ kind: 'hidden', name: 'approval', value: JSON.stringify(r.approval) }]}
            submit={`Approve ${r.claimed.display ?? r.claimed.actorId ?? 'this conversation'}`}
            pending="Approving…"
            compact
          />
        )}
        {r.viewer.canReject && (
          <ActionForm
            id={`adapter-reject-${r.id}`}
            action={rejectPairingAction.bind(null, ids.tenantId, ids.companyId, ids.provider, r.id)}
            fields={[]}
            submit="Reject request"
            pending="Rejecting…"
            destructive
            compact
            confirm={{
              title: `Reject ${who === 'You' ? 'your' : `${who}'s`} pairing request?`,
              description: `${r.claimed ? identityText(r.claimed) : 'The conversation'} will not be connected and the code stops working. Nothing is sent to the provider.`,
              action: 'Reject',
            }}
          />
        )}
      </div>
    </li>
  );
}

function BindingRow({ ids, b }: { ids: Ids; b: ChannelProviderBinding }) {
  const active = b.status === 'active';
  const name = identityText(b.external);
  return (
    <li className="grid gap-1 border-b py-2 last:border-b-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-medium break-words">{name}</span>
        <StatusBadge
          status={active ? 'active' : 'revoked'}
          text={active ? 'Connected' : 'Disconnected'}
        />
      </div>
      <p className="text-muted-foreground m-0 text-[13px] break-words">
        {b.viewer.isPerson ? 'You' : (b.person.displayName ?? 'A member')} in{' '}
        {b.projectName ?? 'a project you cannot see'} · {commandList(b.commands)} · connected{' '}
        {when(b.createdAt)} · revision {b.revision}
        {b.disconnectedAt ? ` · disconnected ${when(b.disconnectedAt)}` : ''}
      </p>
      {b.viewer.canDisconnect && (
        <ActionForm
          id={`adapter-disconnect-${b.id}`}
          action={disconnectBindingAction.bind(
            null,
            ids.tenantId,
            ids.companyId,
            ids.provider,
            b.id,
          )}
          fields={[{ kind: 'hidden', name: 'expectedRevision', value: String(b.revision) }]}
          submit="Disconnect"
          pending="Disconnecting…"
          destructive
          compact
          confirm={{
            title: `Disconnect ${name}?`,
            description: `The conversation stops running ${commandList(b.commands)} for ${b.projectName ?? 'its project'} at once, and queued messages are not sent.`,
            action: 'Disconnect',
          }}
        />
      )}
    </li>
  );
}
