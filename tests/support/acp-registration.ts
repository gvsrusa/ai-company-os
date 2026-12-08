import type pg from 'pg';
import { ACP_CHECKS } from '@aicos/contracts';
import type { RustTestApi } from './native-api.js';
import request from 'supertest';

/**
 * ADR-0236 (Cowork 12b): an installation's side of ACP registration through the real HTTPS
 * endpoints (list what to resolve, report a resolution), and arrangement of executed handshake
 * outcomes and mode certifications as the database superuser. No login role can record an
 * executed handshake or certify a mode while live ACP execution is disabled (queue 2a/2b), so
 * tests of the read, drift, repair, revocation and launch fence of those states arrange them
 * here, standing in for the future qualified live path. The database's own checks still apply.
 */
export function acpWorker(api: RustTestApi) {
  const list = (bearer: string | null, installationId: string) => {
    const r = request(api.server).get(
      `/v1/worker-pools/installations/${installationId}/acp-registrations`,
    );
    return bearer === null ? r : r.set('Authorization', `Bearer ${bearer}`);
  };
  const resolve = (
    bearer: string | null,
    installationId: string,
    body: Record<string, unknown>,
  ) => {
    const r = request(api.server)
      .post(`/v1/worker-pools/installations/${installationId}/acp-resolutions`)
      .send({ observedAt: new Date().toISOString(), ...body });
    return bearer === null ? r : r.set('Authorization', `Bearer ${bearer}`);
  };
  return { list, resolve };
}

const checks = (met: boolean) =>
  ACP_CHECKS.map((check) => ({
    check,
    met,
    observedBy: met ? (check === 'executableResolved' ? 'customerHost' : 'platform') : 'platform',
    detail: 'Arranged by the test.',
  }));

/**
 * An executed attempt of the registration's current revision: `handshaken` (every check met,
 * with negotiated facts and the given modes) or another executed outcome.
 */
export async function arrangeAttempt(
  su: pg.Client,
  a: {
    registration: string;
    requestedBy: string;
    sha: string;
    outcome: 'handshaken' | 'authenticationRequired' | 'incompatible' | 'offline' | 'timedOut';
    modes?: { id: string; name: string }[];
  },
): Promise<string> {
  const handshaken = a.outcome === 'handshaken';
  const r = await su.query<{ id: string }>(
    `INSERT INTO acp_handshake_attempts
       (tenant_id, company_id, pool_id, installation_id, registration_id, revision,
        invocation_digest, executable_sha256, resolution_status, adapter, adapter_version,
        protocol_version, transport, outcome, code, reason, checks, negotiated_protocol,
        agent_info, agent_capabilities, auth_methods, modes, runtime, exit_receipt,
        requested_by, request_id)
     SELECT g.tenant_id, g.company_id, g.pool_id, g.installation_id, g.id, g.revision,
            v.invocation_digest, $2, 'resolved', 'acp_stdio', '1.0.0', 'acp/1', 'stdio', $3,
            $4, 'Arranged executed attempt.', $5::jsonb,
            CASE WHEN $6 THEN 1 END,
            CASE WHEN $6 THEN '{"name":"Stand-in","version":"0.3.1"}'::jsonb END,
            CASE WHEN $6 THEN '{"loadSession":true}'::jsonb END,
            CASE WHEN $6 THEN '["api-key"]'::jsonb END,
            CASE WHEN $6 THEN $7::jsonb END,
            'runsc-test', '{"durationMs":40,"processTreeTerminated":true}'::jsonb,
            $8, gen_random_uuid()
       FROM acp_registrations g
       JOIN acp_registration_revisions v
         ON v.tenant_id = g.tenant_id AND v.registration_id = g.id AND v.revision = g.revision
      WHERE g.id = $1
     RETURNING id`,
    [
      a.registration,
      a.sha,
      a.outcome,
      a.outcome === 'handshaken' ? 'handshaken' : 'peer_refused',
      JSON.stringify(checks(handshaken)),
      handshaken,
      JSON.stringify(a.modes ?? []),
      a.requestedBy,
    ],
  );
  return r.rows[0]!.id;
}

/** A certified mode of a handshaken attempt (its bounded task arranged as passed). */
export async function arrangeModeCertification(
  su: pg.Client,
  a: { attempt: string; mode: string; autonomy: 'supervised' | 'fullAuto' },
): Promise<string> {
  const r = await su.query<{ id: string }>(
    `INSERT INTO acp_mode_certifications
       (tenant_id, company_id, pool_id, installation_id, registration_id, revision, mode,
        autonomy, executable_sha256, invocation_digest, adapter, adapter_version,
        protocol_version, transport, runtime, mcp_config_digest, handshake_attempt_id,
        task_receipt)
     SELECT tenant_id, company_id, pool_id, installation_id, registration_id, revision, $2, $3,
            executable_sha256, invocation_digest, adapter, adapter_version, protocol_version,
            transport, runtime, $4, id,
            '{"stopReason":"completed","usage":"known","cleanup":"removed"}'::jsonb
       FROM acp_handshake_attempts WHERE id = $1
     RETURNING id`,
    [a.attempt, a.mode, a.autonomy, `sha256:${'d'.repeat(64)}`],
  );
  return r.rows[0]!.id;
}
