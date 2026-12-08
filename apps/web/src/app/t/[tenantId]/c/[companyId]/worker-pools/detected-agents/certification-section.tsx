import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { InstallationHarnessCertification } from '@aicos/contracts';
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
import { attemptAction, revokeTupleAction } from './certification-actions';
import {
  CHECK_LABEL,
  OBSERVED_BY,
  OUTCOME,
  TUPLE_STATE,
  USAGE,
  explainTuple,
  unmetSummary,
} from './certification';
import { shortSha } from './states';

type View = InstallationHarnessCertification;

/**
 * Cowork 12 / ADR-0229: the harness certification of one installation (owners and admins). For
 * the one adapted backend (Codex CLI `exec --json`, read-only, stdio) it shows the tuple state,
 * the detected binary the test would pin, the authority, destination, limits and retained changes
 * a test would have, every prerequisite and who observed it, certifications with their drift and
 * revocation, and recorded attempts. Only modes certified for the detected binary are offered to
 * launch (none today). A test can be requested; while live execution is disabled it is recorded
 * as refused and nothing runs. Only owners and admins can read this view, so its controls are
 * theirs.
 */
export function CertificationSection({
  tenantId,
  companyId,
  view,
}: {
  tenantId: string;
  companyId: string;
  view: View;
}) {
  const codex = view.backends.find((b) => b.adapter !== null);
  const adapter = codex?.adapter;
  const others = view.backends.filter((b) => b.adapter === null);
  return (
    <Section id="certification-h" title="Harness certification">
      <div className="grid gap-4 px-4 py-3">
        {!view.liveExecution.enabled && (
          <p className="notice m-0" role="status">
            <strong>Live harness runs are off.</strong> {view.liveExecution.reason} A test can be
            requested; it is recorded as refused with the checks below, and nothing runs or is
            charged.
          </p>
        )}
        {codex && adapter && (
          <div className="grid gap-3">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h3 className="m-0 text-[15px] font-medium">{codex.name}</h3>
              <StatusBadge
                status={TUPLE_STATE[codex.state].badge}
                text={TUPLE_STATE[codex.state].text}
              />
              <span className="text-[13px] text-muted-foreground">{explainTuple(codex)}</span>
            </div>
            <dl className="m-0 grid gap-x-6 gap-y-1 text-[13px] sm:grid-cols-[max-content_1fr]">
              <dt className="text-muted-foreground">Adapter</dt>
              <dd className="m-0">
                <Mono>
                  {adapter.id} {adapter.adapterVersion}
                </Mono>{' '}
                · <Mono>{adapter.protocolVersion}</Mono> over {adapter.transport}
              </dd>
              <dt className="text-muted-foreground">Supported modes</dt>
              <dd className="m-0">
                Read-only (no write-back, no approvals). Full-auto is not offered.
              </dd>
              <dt className="text-muted-foreground">Certified modes</dt>
              <dd className="m-0">
                {codex.certifiedModes.length
                  ? codex.certifiedModes.map((m) => (m === 'readOnly' ? 'Read-only' : m)).join(', ')
                  : 'None: no mode can be launched on this binary'}
              </dd>
              <dt className="text-muted-foreground">Last observation</dt>
              <dd className="m-0">
                {codex.detection ? (
                  <>
                    <Mono>{codex.detection.version}</Mono>,{' '}
                    <span title={codex.detection.executableSha256}>
                      <Mono>{shortSha(codex.detection.executableSha256)}</Mono>
                    </span>
                    , received{' '}
                    <span className="tabular-nums">{when(codex.detection.receivedAt)}</span>
                    {codex.detection.current ? '' : ' (not current)'}
                  </>
                ) : (
                  'Never detected'
                )}
              </dd>
              <dt className="text-muted-foreground">A test would run with</dt>
              <dd className="m-0 max-w-[72ch]">
                Authority: the current grants of the requesting owner or admin, checked again at
                every effect. Destination: the platform broker only (model and MCP calls); no direct
                network. Limits: one read-only pass over a pinned workspace, a time limit, a bounded
                output and a spend reservation. Retained: the exit, usage, observed operations and
                cleanup receipts; no workspace change is kept.
              </dd>
            </dl>

            <div>
              <p className="m-0 text-[13px] font-medium">
                Prerequisites{' '}
                <span className="font-normal text-muted-foreground">
                  {unmetSummary(codex.checks)}
                </span>
              </p>
              {codex.checks.length > 0 && (
                <ul className="m-0 mt-1 grid list-none gap-1 p-0 text-[13px]">
                  {codex.checks.map((c) => (
                    <li key={c.check} className="grid gap-0.5 sm:grid-cols-[18rem_1fr]">
                      <span>
                        <StatusBadge
                          status={c.met ? 'healthy' : 'failed'}
                          text={c.met ? 'Met' : 'Unmet'}
                        />{' '}
                        {CHECK_LABEL[c.check]}
                      </span>
                      <span className="text-muted-foreground">
                        {OBSERVED_BY[c.observedBy]}. {c.detail}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {codex.canAttempt && codex.detection && (
              <FormOverlay
                kind="dialog"
                size="sm"
                trigger="Request certification test"
                title={`Test ${codex.name} ${codex.detection.version}`}
                description="The test pins this exact version and executable. While live harness runs are off, it is recorded as refused with the current checks; nothing runs, is dispatched or is charged."
              >
                <ActionForm
                  id="harness-attempt"
                  action={attemptAction.bind(null, tenantId, companyId, {
                    poolId: view.poolId,
                    installationId: view.installationId,
                    binaryVersion: codex.detection.version,
                    executableSha256: codex.detection.executableSha256,
                  })}
                  idempotencyKey={randomUUID()}
                  submit="Record test request"
                  pending="Recording…"
                  fields={[]}
                />
              </FormOverlay>
            )}

            {codex.certifications.length > 0 && (
              <div>
                <p className="m-0 text-[13px] font-medium">Certifications</p>
                <ul className="m-0 mt-1 grid list-none gap-2 p-0 text-[13px]">
                  {codex.certifications.map((t) => (
                    <li key={t.id} className="grid gap-1">
                      <span>
                        <Mono>{t.binaryVersion}</Mono>,{' '}
                        <span title={t.executableSha256}>
                          <Mono>{shortSha(t.executableSha256)}</Mono>
                        </span>
                        , {t.mode === 'readOnly' ? 'read-only' : t.mode}, runtime{' '}
                        <Mono>{t.runtime}</Mono>, certified{' '}
                        <span className="tabular-nums">{when(t.certifiedAt)}</span>
                        {t.revocation ? (
                          <>
                            {' '}
                            · <StatusBadge status="revoked" text="Revoked" />{' '}
                            <span className="tabular-nums">{when(t.revocation.revokedAt)}</span>:{' '}
                            {t.revocation.reason}
                          </>
                        ) : null}
                      </span>
                      {!t.revocation && (
                        <FormOverlay
                          kind="dialog"
                          size="sm"
                          trigger="Revoke certification"
                          title="Revoke this certification"
                          description="No new run may use it. Runs already started keep their record. This cannot be undone; a new certification needs a new passing test."
                        >
                          <ActionForm
                            id={`harness-revoke-${t.id}`}
                            action={revokeTupleAction.bind(
                              null,
                              tenantId,
                              companyId,
                              view.poolId,
                              view.installationId,
                              t.id,
                            )}
                            submit="Revoke certification"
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
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div>
              <p className="m-0 text-[13px] font-medium">Attempts</p>
              {codex.attempts.length === 0 ? (
                <p className="m-0 text-[13px] text-muted-foreground">No attempt recorded.</p>
              ) : (
                <Table>
                  <caption className="sr-only">
                    Certification attempts on this installation, newest first
                  </caption>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Outcome</TableHead>
                      <TableHead>Binary</TableHead>
                      <TableHead className="max-md:hidden">Usage</TableHead>
                      <TableHead className="max-lg:hidden">Run</TableHead>
                      <TableHead>Requested</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {codex.attempts.map((a) => (
                      <TableRow key={a.id}>
                        <TableCell className="whitespace-normal">
                          <StatusBadge
                            status={OUTCOME[a.outcome].badge}
                            text={OUTCOME[a.outcome].text}
                          />
                          <span className="block max-w-[48ch] text-[13px] text-muted-foreground">
                            {a.reason}
                          </span>
                        </TableCell>
                        <TableCell>
                          <Mono>{a.binaryVersion}</Mono>
                        </TableCell>
                        <TableCell className="max-md:hidden">
                          {USAGE[a.usage.disposition]}
                        </TableCell>
                        <TableCell className="max-lg:hidden">
                          {a.runId ? (
                            <Link
                              href={`/t/${encodeURIComponent(tenantId)}/run/${encodeURIComponent(a.runId)}`}
                            >
                              Run <Mono>{a.runId.slice(0, 8)}</Mono>
                            </Link>
                          ) : (
                            'None'
                          )}
                        </TableCell>
                        <TableCell className="tabular-nums">{when(a.requestedAt)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </div>
          </div>
        )}
        <p className="m-0 text-[13px] text-muted-foreground">
          {others.map((b) => b.name).join(', ')}: no harness adapter exists, so none is offered to
          run whatever is detected.
        </p>
      </div>
    </Section>
  );
}
