import type pg from 'pg';
import { HARNESS_CHECKS } from '@aicos/contracts';

/**
 * ADR-0229: arranges a certified Codex tuple directly as the database superuser. No API or login
 * role can certify a tuple while live harness execution is disabled (queue 2a/2b), so tests that
 * exercise the read, drift, revocation and launch fence of a certified tuple arrange the passed
 * attempt and its tuple here, standing in for the future qualified live path. The database's own
 * checks (every check met, receipts present, tuple repeating its attempt) still apply.
 */
export async function arrangeCertifiedTuple(
  su: pg.Client,
  a: {
    tenant: string;
    company: string;
    pool: string;
    installation: string;
    requestedBy: string;
    version: string;
    sha: string;
    runtime?: string;
  },
): Promise<{ attemptId: string; tupleId: string }> {
  const checks = HARNESS_CHECKS.map((check) => ({
    check,
    met: true,
    observedBy: check === 'binaryDetected' ? 'customerHost' : 'platform',
    detail: 'Arranged by the test as a passed qualification.',
  }));
  const attempt = await su.query<{ id: string }>(
    `INSERT INTO harness_certification_attempts
       (tenant_id, company_id, pool_id, installation_id, probe, binary_version, executable_sha256,
        detection_report_id, adapter, adapter_version, protocol_version, transport, mode, runtime,
        mcp_config_digest, outcome, code, reason, checks, usage_disposition, input_tokens,
        output_tokens, exit_receipt, cleanup_receipt, requested_by, request_id)
     VALUES ($1, $2, $3, $4, 'codex', $5, $6, gen_random_uuid(), 'codex_exec', '1.0.0',
             'codex-exec-jsonl/1', 'stdio', 'readOnly', $7, $8, 'passed', 'passed',
             'Arranged passed attempt.', $9::jsonb, 'known', 10, 5,
             $11::jsonb, $12::jsonb, $10, gen_random_uuid())
     RETURNING id`,
    [
      a.tenant,
      a.company,
      a.pool,
      a.installation,
      a.version,
      a.sha,
      a.runtime ?? 'runsc-test',
      `sha256:${'d'.repeat(64)}`,
      JSON.stringify(checks),
      a.requestedBy,
      JSON.stringify({
        stopReason: 'completed',
        exitCode: 0,
        signal: null,
        durationMs: 1200,
        processTreeTerminated: true,
        observedOperations: [],
      }),
      JSON.stringify({
        homeRemoved: true,
        workspaceUnchanged: true,
        strayProcessesRemained: false,
      }),
    ],
  );
  const attemptId = attempt.rows[0]!.id;
  const tuple = await su.query<{ id: string }>(
    `INSERT INTO harness_certified_tuples
       (tenant_id, company_id, pool_id, installation_id, probe, binary_version, executable_sha256,
        adapter, adapter_version, protocol_version, transport, mode, runtime, mcp_config_digest,
        attempt_id)
     SELECT tenant_id, company_id, pool_id, installation_id, probe, binary_version,
            executable_sha256, adapter, adapter_version, protocol_version, transport, mode,
            runtime, mcp_config_digest, id
       FROM harness_certification_attempts WHERE id = $1
     RETURNING id`,
    [attemptId],
  );
  return { attemptId, tupleId: tuple.rows[0]!.id };
}
