import { randomUUID } from 'node:crypto';
import type { GatewayPeer, InstallationGateways } from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { FormOverlay } from '@/components/overlay';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { OBSERVED_BY } from '../certification';
import { shortSha } from '../states';
import { pairGatewayAction, revokeGatewayAction, testGatewayAction } from './actions';
import {
  CAPABILITY_LABEL,
  GATEWAY_CHECK_LABEL,
  GATEWAY_STATE,
  TEST_OUTCOME,
  explainGateway,
  revocable,
  unmetSummary,
} from './gateways';

type Where = { poolId: string; installationId: string };

/**
 * Cowork 12c / ADR-0241: remote OpenClaw gateway routes of one installation (owners and admins).
 * Each shows the endpoint and its state, the open pairing text's expiry, the pinned peer
 * (identity, protocol, build, capabilities), the latest reconnect, the checks a mode test is
 * decided on, modes, tests and disconnect/revoke receipts. Pair, test, disconnect and revoke are
 * offered; while live remote use is not qualified a test is recorded as refused and nothing is
 * sent to the gateway.
 */
export function GatewaySection({
  tenantId,
  companyId,
  view,
}: {
  tenantId: string;
  companyId: string;
  view: InstallationGateways;
}) {
  const where = { poolId: view.poolId, installationId: view.installationId };
  return (
    <Section id="gateways-h" title="Remote gateways" count={view.peers.length}>
      <div className="grid gap-4 px-4 py-3">
        <p className="notice m-0" role="status">
          <strong>Live remote use is off.</strong> {view.liveUse.reason} You can pair, observe,
          disconnect and revoke routes; a mode test is recorded as refused with its checks.
        </p>
        {view.installationActive ? (
          <div className="flex flex-wrap items-center gap-3">
            <FormOverlay
              kind="dialog"
              size="sm"
              trigger="Pair gateway"
              title="Pair a remote OpenClaw gateway"
              description="Approves one wss:// endpoint for this installation and issues a five-minute, single-use pairing text. The installation connects to the endpoint itself and pins the certificate it observes."
            >
              <ActionForm
                id="gateway-pair"
                action={pairGatewayAction.bind(null, tenantId, companyId, where)}
                submit="Issue pairing text"
                pending="Issuing…"
                fields={[
                  {
                    kind: 'text',
                    name: 'endpoint',
                    label: 'Endpoint',
                    help: 'A wss:// URL without credentials, query or fragment, for example wss://gateway.internal:18789.',
                    required: true,
                    maxLength: 512,
                  },
                  { kind: 'text', name: 'label', label: 'Label', required: true, maxLength: 80 },
                  {
                    kind: 'text',
                    name: 'credentialSecret',
                    label: 'Credential secret (optional)',
                    help: 'The name of a secret of this company the gateway expects. Only the reference and its version are stored.',
                    pattern: '[A-Z][A-Z0-9_]{2,63}',
                    maxLength: 64,
                  },
                ]}
              />
            </FormOverlay>
            <span className="text-[13px] text-muted-foreground">
              Transport: {view.transport} only, outbound from the installation.
            </span>
          </div>
        ) : (
          <p className="notice error m-0" role="status">
            This installation or its pool is revoked; no gateway can be paired on it. Its routes are
            kept as history.
          </p>
        )}
        {view.peers.length === 0 ? (
          <p className="m-0 text-[13px] text-muted-foreground">
            No gateway is paired on this installation.
          </p>
        ) : (
          <ul className="m-0 grid list-none gap-6 p-0">
            {view.peers.map((p) => (
              <li key={p.id} className="grid gap-3 border-t pt-4 first:border-t-0 first:pt-0">
                <Route tenantId={tenantId} companyId={companyId} where={where} p={p} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}

function Route({
  tenantId,
  companyId,
  where,
  p,
}: {
  tenantId: string;
  companyId: string;
  where: Where;
  p: GatewayPeer;
}) {
  const s = GATEWAY_STATE[p.state];
  const can = revocable(p);
  const pin = p.pinned;
  const last = p.tests[0];
  const at = { ...where, peerId: p.id };
  return (
    <>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="m-0 text-[15px] font-medium [overflow-wrap:anywhere]">{p.label}</h3>
        <StatusBadge status={s.badge} text={s.text} />
        <span className="text-[13px] text-muted-foreground">
          Revision {p.revision}, generation {p.generation}. {explainGateway(p)}
        </span>
      </div>
      <dl className="m-0 grid gap-x-6 gap-y-1 text-[13px] sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted-foreground">Endpoint</dt>
        <dd className="m-0 [overflow-wrap:anywhere]">
          <Mono>{p.endpoint}</Mono>
        </dd>
        <dt className="text-muted-foreground">Installation</dt>
        <dd className="m-0 [overflow-wrap:anywhere]">
          <Mono>{p.installationId}</Mono>
        </dd>
        {p.openChallenge && (
          <>
            <dt className="text-muted-foreground">Pairing text</dt>
            <dd className="m-0">
              Open, expires <span className="tabular-nums">{when(p.openChallenge.expiresAt)}</span>{' '}
              <span className="text-muted-foreground" title={p.openChallenge.challengeDigest}>
                (<Mono>{shortSha(p.openChallenge.challengeDigest)}</Mono>)
              </span>
            </dd>
          </>
        )}
        <dt className="text-muted-foreground">Pinned peer</dt>
        <dd className="m-0 [overflow-wrap:anywhere]">
          {pin ? (
            <>
              <span title={pin.peerIdentity}>
                <Mono>{shortSha(pin.peerIdentity)}</Mono>
              </span>{' '}
              ({pin.identityKind === 'tlsCertificate' ? 'TLS certificate' : 'TLS public key'}),
              observed <span className="tabular-nums">{when(pin.observedAt)}</span>
            </>
          ) : (
            'None: no claim yet'
          )}
        </dd>
        {pin && (
          <>
            <dt className="text-muted-foreground">Protocol and build</dt>
            <dd className="m-0">
              {pin.protocol ? <Mono>{pin.protocol}</Mono> : 'Not reported'} ·{' '}
              {pin.build ? <Mono>{pin.build}</Mono> : 'not reported'} over {pin.transport}
            </dd>
            <dt className="text-muted-foreground">Credential</dt>
            <dd className="m-0">
              {pin.credentialReferences.length
                ? pin.credentialReferences.map((c) => (
                    <span key={c.secretId}>
                      <Mono>vault:{c.secretName}</Mono> v{c.version}
                    </span>
                  ))
                : 'None'}
            </dd>
            <dt className="text-muted-foreground">Capabilities</dt>
            <dd className="m-0">
              {pin.capabilities.length
                ? pin.capabilities
                    .map(
                      (c) =>
                        `${CAPABILITY_LABEL[c.capability]}: ${
                          c.observedBy === 'notObserved' ? 'not observed' : c.present ? 'yes' : 'no'
                        }`,
                    )
                    .join(', ')
                : 'None reported'}
            </dd>
          </>
        )}
        <dt className="text-muted-foreground">Latest reconnect</dt>
        <dd className="m-0">
          {p.connection ? (
            <>
              {p.connection.outcome}
              {p.connection.fenceReason ? ` (${p.connection.fenceReason})` : ''}, received{' '}
              <span className="tabular-nums">{when(p.connection.receivedAt)}</span>
            </>
          ) : (
            'None reported'
          )}
        </dd>
        <dt className="text-muted-foreground">Last bounded task</dt>
        <dd className="m-0">
          {last
            ? `${TEST_OUTCOME[last.outcome].text} (${last.mode}, revision ${last.revision})`
            : 'None: no mode is qualified to run one'}
        </dd>
      </dl>

      <div>
        <p className="m-0 text-[13px] font-medium">
          Mode test prerequisites{' '}
          <span className="font-normal text-muted-foreground">{unmetSummary(p.checks)}</span>
        </p>
        <ul className="m-0 mt-1 grid list-none gap-1 p-0 text-[13px]">
          {p.checks.map((c) => (
            <li key={c.check} className="grid gap-0.5 sm:grid-cols-[18rem_1fr]">
              <span>
                <StatusBadge status={c.met ? 'healthy' : 'failed'} text={c.met ? 'Met' : 'Unmet'} />{' '}
                {GATEWAY_CHECK_LABEL[c.check]}
              </span>
              <span className="text-muted-foreground">
                {OBSERVED_BY[c.observedBy]}. {c.detail}
              </span>
            </li>
          ))}
        </ul>
      </div>

      {(p.canTest || can.disconnect || can.revoke) && (
        <div className="flex flex-wrap items-center gap-3">
          {p.canTest && (
            <FormOverlay
              kind="dialog"
              size="sm"
              trigger="Test a mode"
              title={`Test a mode of ${p.label}`}
              description={`Pins revision ${p.revision} and generation ${p.generation}. While live remote use is off it is recorded as refused with the current checks; nothing is sent to the gateway or charged.`}
            >
              <ActionForm
                id={`gateway-test-${p.id}`}
                action={testGatewayAction.bind(null, tenantId, companyId, {
                  ...at,
                  revision: p.revision,
                  generation: p.generation,
                })}
                idempotencyKey={randomUUID()}
                submit="Record test request"
                pending="Recording…"
                fields={[
                  {
                    kind: 'select',
                    name: 'mode',
                    label: 'Mode',
                    options: p.modes.map((m) => ({
                      value: m.mode,
                      label: `${m.name} (${m.mode})`,
                    })),
                  },
                  {
                    kind: 'select',
                    name: 'autonomy',
                    label: 'Autonomy',
                    options: [
                      { value: 'supervised', label: 'Supervised' },
                      { value: 'fullAuto', label: 'Bounded full-auto' },
                    ],
                  },
                ]}
              />
            </FormOverlay>
          )}
          {can.disconnect && (
            <FormOverlay
              kind="dialog"
              size="sm"
              trigger="Disconnect"
              title={`Disconnect ${p.label}`}
              description={`Advances the route to generation ${p.generation + 1}: anything pinned to generation ${p.generation} is fenced, and a restart cannot restore it. Pair again to use the route.`}
            >
              <ActionForm
                id={`gateway-disconnect-${p.id}`}
                action={revokeGatewayAction.bind(null, tenantId, companyId, {
                  ...at,
                  generation: p.generation,
                  kind: 'disconnect',
                })}
                submit="Disconnect route"
                pending="Disconnecting…"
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
          )}
          {can.revoke && (
            <FormOverlay
              kind="dialog"
              size="sm"
              trigger="Revoke"
              title={`Revoke ${p.label}`}
              description="The route can never be used again; its claims, tests and reports are kept. This cannot be undone: approve the endpoint again as a new route to use it."
            >
              <ActionForm
                id={`gateway-revoke-${p.id}`}
                action={revokeGatewayAction.bind(null, tenantId, companyId, {
                  ...at,
                  generation: p.generation,
                  kind: 'revoke',
                })}
                submit="Revoke route"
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
          )}
          {!p.canTest && p.status !== 'revoked' && (
            <span className="text-[13px] text-muted-foreground">
              {p.status === 'paired'
                ? 'The pinned peer advertised no mode, so there is nothing to test.'
                : 'Pair the route before testing a mode.'}
            </span>
          )}
        </div>
      )}

      {p.modes.length > 0 && (
        <Table>
          <caption className="sr-only">
            Modes the pinned peer advertised, and why none may run
          </caption>
          <TableHeader>
            <TableRow>
              <TableHead>Mode</TableHead>
              <TableHead>Certified</TableHead>
              <TableHead>Eligible now</TableHead>
              <TableHead className="max-md:hidden">Missing</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {p.modes.map((m) => (
              <TableRow key={m.mode}>
                <TableHead scope="row" className="font-medium text-foreground">
                  {m.name} <Mono>{m.mode}</Mono>
                </TableHead>
                <TableCell>No (unqualified)</TableCell>
                <TableCell>No</TableCell>
                <TableCell className="whitespace-normal max-md:hidden">
                  {m.missing.join(' ')}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      {p.tests.length > 0 && (
        <Table>
          <caption className="sr-only">Mode tests of this route, newest first</caption>
          <TableHeader>
            <TableRow>
              <TableHead>Outcome</TableHead>
              <TableHead>Mode</TableHead>
              <TableHead className="max-md:hidden">Revision</TableHead>
              <TableHead>Requested</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {p.tests.map((t) => (
              <TableRow key={t.id}>
                <TableCell className="whitespace-normal">
                  <StatusBadge
                    status={TEST_OUTCOME[t.outcome].badge}
                    text={TEST_OUTCOME[t.outcome].text}
                  />
                  <span className="block max-w-[48ch] text-[13px] text-muted-foreground">
                    {t.reason}
                  </span>
                </TableCell>
                <TableCell>
                  <Mono>{t.mode}</Mono> {t.autonomy === 'fullAuto' ? '(full-auto)' : ''}
                </TableCell>
                <TableCell className="max-md:hidden">
                  {t.revision}
                  {t.revision !== p.revision ? ' (earlier)' : ''}
                </TableCell>
                <TableCell className="tabular-nums">{when(t.requestedAt)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      {p.revocations.length > 0 && (
        <ul className="m-0 grid list-none gap-0.5 p-0 text-[13px]">
          {p.revocations.map((r) => (
            <li key={`${r.kind}-${r.generation}`} className="[overflow-wrap:anywhere]">
              {r.kind === 'revoke' ? 'Revoked' : 'Disconnected'}{' '}
              <span className="tabular-nums">{when(r.revokedAt)}</span> (generation {r.generation}):{' '}
              {r.reason}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
