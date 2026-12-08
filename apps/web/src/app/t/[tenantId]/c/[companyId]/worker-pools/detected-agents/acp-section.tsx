import { randomUUID } from 'node:crypto';
import type { AcpRegistration, InstallationAcpRegistrations } from '@aicos/contracts';
import { ActionForm, type FieldSpec } from '@/components/action-form';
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
import {
  handshakeAcpAction,
  registerAcpAction,
  repairAcpAction,
  revokeAcpAction,
} from './acp-actions';
import {
  ACP_CHECK_LABEL,
  ACP_OUTCOME,
  ACP_STATE,
  CHANGE_LABEL,
  acpUnmetSummary,
  explainAcp,
  handshakeBlockers,
  referencesText,
} from './acp';
import { OBSERVED_BY } from './certification';
import { shortSha } from './states';

type View = InstallationAcpRegistrations;

const invocationFields = (current?: AcpRegistration['current']): FieldSpec[] => [
  {
    kind: 'text',
    name: 'executablePath',
    label: 'Executable path',
    help: 'Absolute path on the installation’s host. The installation resolves it and reports its digest; nothing runs.',
    required: true,
    maxLength: 1024,
    ...(current ? { defaultValue: current.executablePath } : {}),
  },
  {
    kind: 'textarea',
    name: 'arguments',
    label: 'Arguments',
    help: 'One argument per line, passed as-is (no shell). Do not put secrets here.',
    code: true,
    maxLength: 16_000,
    ...(current ? { defaultValue: current.arguments.join('\n') } : {}),
  },
  {
    kind: 'textarea',
    name: 'credentialReferences',
    label: 'Credential references',
    help: 'One ENV_NAME=SECRET_NAME per line, naming a secret of this company. Only the reference and its version are stored.',
    code: true,
    maxLength: 2_000,
    ...(current ? { defaultValue: referencesText(current) } : {}),
  },
];

/**
 * Cowork 12b / ADR-0236: custom ACP agents registered on one installation (owners and admins).
 * Each shows its state, the reviewed invocation (executable, arguments, transport, credential
 * references and digests), what the installation resolved, the checks a handshake is decided on,
 * what the last repair changed, handshake attempts and the per-mode matrix. Register, repair,
 * test/retest and revoke are offered; every disabled capability names the missing proof. While
 * live ACP execution is off, a test is recorded as refused and nothing runs.
 */
export function AcpSection({
  tenantId,
  companyId,
  view,
}: {
  tenantId: string;
  companyId: string;
  view: View;
}) {
  const where = { poolId: view.poolId, installationId: view.installationId };
  return (
    <Section id="acp-h" title="Custom ACP agents" count={view.registrations.length}>
      <div className="grid gap-4 px-4 py-3">
        {!view.liveExecution.enabled && (
          <p className="notice m-0" role="status">
            <strong>Live ACP handshakes and runs are off.</strong> {view.liveExecution.reason} You
            can register and repair agents; a test is recorded as refused with its checks, and
            nothing runs or is charged.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <FormOverlay
            kind="dialog"
            size="sm"
            trigger="Register ACP agent"
            title="Register a custom ACP agent"
            description={`Adapter ${view.adapter.id} ${view.adapter.adapterVersion}, ${view.adapter.protocolVersion} over ${view.adapter.transports.join(', ')}. The registration is reviewed data only: nothing is started until a test is qualified.`}
          >
            <ActionForm
              id="acp-register"
              action={registerAcpAction.bind(null, tenantId, companyId, where)}
              idempotencyKey={randomUUID()}
              submit="Register agent"
              pending="Registering…"
              fields={[
                { kind: 'text', name: 'name', label: 'Name', required: true, maxLength: 80 },
                ...invocationFields(),
              ]}
            />
          </FormOverlay>
          <span className="text-[13px] text-muted-foreground">
            Transport: stdio only. Other transports are refused.
          </span>
        </div>
        {view.registrations.length === 0 ? (
          <p className="m-0 text-[13px] text-muted-foreground">
            No custom ACP agent is registered on this installation.
          </p>
        ) : (
          <ul className="m-0 grid list-none gap-6 p-0">
            {view.registrations.map((r) => (
              <li key={r.id} className="grid gap-3 border-t pt-4 first:border-t-0 first:pt-0">
                <Registration tenantId={tenantId} companyId={companyId} where={where} r={r} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  );
}

function Registration({
  tenantId,
  companyId,
  where,
  r,
}: {
  tenantId: string;
  companyId: string;
  where: { poolId: string; installationId: string };
  r: AcpRegistration;
}) {
  const s = ACP_STATE[r.state];
  const blockers = handshakeBlockers(r);
  const sha = r.resolution?.current ? r.resolution.executableSha256 : null;
  const resolvedNow = r.resolution?.current ? r.resolution.status : null;
  return (
    <>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="m-0 text-[15px] font-medium [overflow-wrap:anywhere]">{r.name}</h3>
        <StatusBadge status={s.badge} text={s.text} />
        <span className="text-[13px] text-muted-foreground">
          Revision {r.revision}. {explainAcp(r)}
        </span>
      </div>
      <dl className="m-0 grid gap-x-6 gap-y-1 text-[13px] sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted-foreground">Executable</dt>
        <dd className="m-0 [overflow-wrap:anywhere]">
          <Mono>{r.current.executablePath}</Mono>
        </dd>
        <dt className="text-muted-foreground">Arguments</dt>
        <dd className="m-0 [overflow-wrap:anywhere]">
          {r.current.arguments.length ? <Mono>{r.current.arguments.join(' ')}</Mono> : 'None'}{' '}
          <span className="text-muted-foreground" title={r.current.argumentsDigest}>
            (<Mono>{shortSha(r.current.argumentsDigest)}</Mono>)
          </span>
        </dd>
        <dt className="text-muted-foreground">Protocol</dt>
        <dd className="m-0">
          <Mono>
            {r.current.adapter} {r.current.adapterVersion}
          </Mono>{' '}
          · <Mono>{r.current.protocolVersion}</Mono> over {r.current.transport}
        </dd>
        <dt className="text-muted-foreground">Credential references</dt>
        <dd className="m-0 [overflow-wrap:anywhere]">
          {r.current.credentialReferences.length
            ? r.current.credentialReferences.map((c, i) => (
                <span key={c.env}>
                  {i > 0 && ', '}
                  <Mono>{c.env}</Mono> ← <Mono>vault:{c.secretName}</Mono> v{c.version}
                </span>
              ))
            : 'None'}
        </dd>
        <dt className="text-muted-foreground">Invocation</dt>
        <dd className="m-0">
          <span title={r.current.invocationDigest}>
            <Mono>{shortSha(r.current.invocationDigest)}</Mono>
          </span>
        </dd>
        <dt className="text-muted-foreground">Resolved by the installation</dt>
        <dd className="m-0">
          {r.resolution ? (
            <>
              {r.resolution.status === 'resolved' && r.resolution.executableSha256 ? (
                <span title={r.resolution.executableSha256}>
                  <Mono>{shortSha(r.resolution.executableSha256)}</Mono>
                </span>
              ) : (
                ACP_OUTCOME.missingExecutable.text
              )}
              , received <span className="tabular-nums">{when(r.resolution.receivedAt)}</span>
              {r.resolution.current ? '' : ' (expired)'}
            </>
          ) : (
            'Not yet'
          )}
        </dd>
        {r.repairChanges.length > 0 && (
          <>
            <dt className="text-muted-foreground">Last repair changed</dt>
            <dd className="m-0">
              <ul className="m-0 grid list-none gap-0.5 p-0">
                {r.repairChanges.map((c) => (
                  <li key={c.field} className="[overflow-wrap:anywhere]">
                    {CHANGE_LABEL[c.field]}: <del className="text-muted-foreground">{c.from}</del> →{' '}
                    <ins className="no-underline">{c.to}</ins>
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
        {r.revocation && (
          <>
            <dt className="text-muted-foreground">Revoked</dt>
            <dd className="m-0">
              <span className="tabular-nums">{when(r.revocation.revokedAt)}</span> (revision{' '}
              {r.revocation.revision}): {r.revocation.reason}
            </dd>
          </>
        )}
      </dl>

      <div>
        <p className="m-0 text-[13px] font-medium">
          Handshake prerequisites{' '}
          <span className="font-normal text-muted-foreground">{acpUnmetSummary(r.checks)}</span>
        </p>
        <ul className="m-0 mt-1 grid list-none gap-1 p-0 text-[13px]">
          {r.checks.map((c) => (
            <li key={c.check} className="grid gap-0.5 sm:grid-cols-[18rem_1fr]">
              <span>
                <StatusBadge status={c.met ? 'healthy' : 'failed'} text={c.met ? 'Met' : 'Unmet'} />{' '}
                {ACP_CHECK_LABEL[c.check]}
              </span>
              <span className="text-muted-foreground">
                {OBSERVED_BY[c.observedBy]}. {c.detail}
              </span>
            </li>
          ))}
        </ul>
      </div>

      {r.canHandshake && (
        <div className="flex flex-wrap items-center gap-3">
          <FormOverlay
            kind="dialog"
            size="sm"
            trigger={
              r.attempts.some((a) => a.revision === r.revision) ? 'Retest' : 'Test handshake'
            }
            title={`Test ${r.name}, revision ${r.revision}`}
            description={
              sha
                ? `The test pins executable ${shortSha(sha)} and this revision’s invocation. While live ACP runs are off it is recorded as refused with the current checks; nothing runs, is dispatched or is charged.`
                : `The installation has not resolved an executable (${resolvedNow ?? 'no current resolution'}); the test is recorded as refused and nothing runs.`
            }
          >
            <ActionForm
              id={`acp-handshake-${r.id}`}
              action={handshakeAcpAction.bind(null, tenantId, companyId, {
                ...where,
                registrationId: r.id,
                revision: r.revision,
                executableSha256: sha,
              })}
              idempotencyKey={randomUUID()}
              submit="Record test request"
              pending="Recording…"
              fields={[]}
            />
          </FormOverlay>
          <FormOverlay
            kind="dialog"
            size="sm"
            trigger="Repair"
            title={`Repair ${r.name}`}
            description={`Creates revision ${r.revision + 1} from revision ${r.revision}. Earlier tests and certifications stay as records of revision ${r.revision} and stop applying; the new revision needs a retest.`}
          >
            <ActionForm
              id={`acp-repair-${r.id}`}
              action={repairAcpAction.bind(null, tenantId, companyId, {
                ...where,
                registrationId: r.id,
                revision: r.revision,
              })}
              submit="Repair registration"
              pending="Repairing…"
              fields={invocationFields(r.current)}
            />
          </FormOverlay>
          <FormOverlay
            kind="dialog"
            size="sm"
            trigger="Revoke"
            title={`Revoke ${r.name}`}
            description="Nothing can test, resolve or launch it again. Its records are kept. This cannot be undone; register it again to use it."
          >
            <ActionForm
              id={`acp-revoke-${r.id}`}
              action={revokeAcpAction.bind(null, tenantId, companyId, {
                ...where,
                registrationId: r.id,
              })}
              submit="Revoke registration"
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
          {blockers.length > 0 && (
            <span className="text-[13px] text-muted-foreground">
              A test runs nothing until these are met: {blockers.join(', ')}.
            </span>
          )}
        </div>
      )}

      <div>
        <p className="m-0 text-[13px] font-medium">Modes</p>
        {r.modes.length === 0 ? (
          <p className="m-0 text-[13px] text-muted-foreground">
            No mode is known for this revision: modes come from a successful handshake, and none has
            run. A handshake alone never certifies a mode.
          </p>
        ) : (
          <Table>
            <caption className="sr-only">
              Modes the agent advertised for this revision, and whether each may be launched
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
              {r.modes.map((mo) => (
                <TableRow key={mo.mode}>
                  <TableHead scope="row" className="font-medium text-foreground">
                    {mo.name} <Mono>{mo.mode}</Mono>
                  </TableHead>
                  <TableCell>
                    {mo.certified ? `Yes${mo.autonomy === 'fullAuto' ? ' (full-auto)' : ''}` : 'No'}
                  </TableCell>
                  <TableCell>{mo.eligibleNow ? 'Yes' : 'No'}</TableCell>
                  <TableCell className="whitespace-normal max-md:hidden">
                    {mo.missing.join(' ')}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <p className="m-0 mt-1 text-[13px] text-muted-foreground">
          Bounded full-auto: {r.fullAuto.offered ? 'offered' : 'not offered'}.{' '}
          {r.fullAuto.missing.join(' ')}
        </p>
      </div>

      <div>
        <p className="m-0 text-[13px] font-medium">Handshake attempts</p>
        {r.attempts.length === 0 ? (
          <p className="m-0 text-[13px] text-muted-foreground">No attempt recorded.</p>
        ) : (
          <Table>
            <caption className="sr-only">
              Handshake attempts of this registration, newest first
            </caption>
            <TableHeader>
              <TableRow>
                <TableHead>Outcome</TableHead>
                <TableHead>Revision</TableHead>
                <TableHead className="max-md:hidden">Executable</TableHead>
                <TableHead>Requested</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {r.attempts.map((a) => (
                <TableRow key={a.id}>
                  <TableCell className="whitespace-normal">
                    <StatusBadge
                      status={ACP_OUTCOME[a.outcome].badge}
                      text={ACP_OUTCOME[a.outcome].text}
                    />
                    <span className="block max-w-[48ch] text-[13px] text-muted-foreground">
                      {a.reason}
                    </span>
                    {a.handshake && (
                      <span className="block text-[13px]">
                        ACP {a.handshake.protocolVersion}
                        {a.handshake.agentName ? `, ${a.handshake.agentName}` : ''}
                        {a.handshake.agentVersion ? ` ${a.handshake.agentVersion}` : ''}; modes{' '}
                        {a.handshake.modes.map((x) => x.id).join(', ') || 'none'}
                      </span>
                    )}
                  </TableCell>
                  <TableCell>
                    {a.revision}
                    {a.revision !== r.revision ? ' (earlier)' : ''}
                  </TableCell>
                  <TableCell className="max-md:hidden">
                    {a.executableSha256 ? (
                      <span title={a.executableSha256}>
                        <Mono>{shortSha(a.executableSha256)}</Mono>
                      </span>
                    ) : (
                      'Not resolved'
                    )}
                  </TableCell>
                  <TableCell className="tabular-nums">{when(a.requestedAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>
    </>
  );
}
