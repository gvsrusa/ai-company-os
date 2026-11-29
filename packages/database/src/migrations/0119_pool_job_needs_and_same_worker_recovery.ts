import { sql, type Kysely } from 'kysely';

/**
 * ADR-0132: every version-sensitive pool job is matched to the leasing worker, and a lost
 * working copy is rebuilt by the worker that runs the pending workspace operation.
 *
 * - `pool_jobs.needs` (generated, stored): the input features a job carries that only newer
 *   private worker releases understand: `output_allowance` (model_step with maxOutputTokens),
 *   `workspace_state` (workspace_tool/run_tests with workspaceState), `publish_files` (publish
 *   with files), `workspace_recovery` (workspace_tool/run_tests with recovery, this ADR) and
 *   `read_window` (workspace_tool with readWindow, ADR-0136). This one
 *   expression is the job-kind-and-input predicate: the lease claim and the passed-over update
 *   both compare it with what the polling worker lacks. Legacy jobs carry none of the fields
 *   and need nothing.
 * - `pool_jobs.operation` (generated, stored): what the job does, for people (the workspace
 *   tool's name, or the kind). Members read both columns (never the input itself).
 * - `auth.worker_pool_lease(token, version, version_status, lacks)`: the API passes the
 *   features the polling worker's version lacks (domain policy `poolWorkerLacks`; an
 *   unrecognized version lacks nothing, ADR-0129). Without `lacks` (an API from before this
 *   change) a known-old worker (`outdated`) lacks every feature, the 0116 behaviour widened to
 *   every version-sensitive kind. A pass-over still uses no attempt; the deadline and the three
 *   lease limit are unchanged.
 * - The run-bound platform worker (aicos_worker) reads the versions its own run's pool reported,
 *   to decide whether a worker that can recover a working copy in one job is online.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE pool_jobs
  ADD COLUMN needs text[] NOT NULL GENERATED ALWAYS AS (array_remove(ARRAY[
    CASE WHEN kind = 'model_step' AND input ? 'maxOutputTokens' THEN 'output_allowance' END,
    CASE WHEN kind IN ('workspace_tool','run_tests') AND input ? 'workspaceState'
         THEN 'workspace_state' END,
    CASE WHEN kind = 'publish' AND input ? 'files' THEN 'publish_files' END,
    CASE WHEN kind IN ('workspace_tool','run_tests') AND input ? 'recovery'
         THEN 'workspace_recovery' END,
    CASE WHEN kind = 'workspace_tool' AND input ? 'readWindow' THEN 'read_window' END
  ]::text[], NULL)) STORED,
  ADD COLUMN operation text NOT NULL GENERATED ALWAYS AS (
    CASE WHEN kind = 'workspace_tool'
              AND input->>'name' IN ('workspace_list','workspace_read','workspace_write')
         THEN input->>'name' ELSE kind END) STORED;
GRANT SELECT (needs, operation) ON pool_jobs TO app_runtime;

-- In a BEFORE UPDATE trigger the generated columns of NEW are not computed yet, so the guard
-- compares the stored columns by name (a whole-row comparison would see every update of a
-- finished job as a change). Otherwise as 0105.
CREATE OR REPLACE FUNCTION pool_job_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.run_id, NEW.baseline_check_id, NEW.seq,
      NEW.kind, NEW.input, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.pool_id, OLD.run_id,
                       OLD.baseline_check_id, OLD.seq, OLD.kind, OLD.input, OLD.created_at) THEN
    RAISE EXCEPTION 'a pool job keeps its run, pool, kind and input' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('completed','failed','expired','cancelled')
     AND (NEW.status, NEW.attempts, NEW.lease_id, NEW.lease_expires_at, NEW.leased_at, NEW.result,
          NEW.error_type, NEW.error_message, NEW.retryable, NEW.finished_at, NEW.deadline_at,
          NEW.passed_over_at, NEW.passed_over_version)
         IS DISTINCT FROM
         (OLD.status, OLD.attempts, OLD.lease_id, OLD.lease_expires_at, OLD.leased_at, OLD.result,
          OLD.error_type, OLD.error_message, OLD.retryable, OLD.finished_at, OLD.deadline_at,
          OLD.passed_over_at, OLD.passed_over_version) THEN
    RAISE EXCEPTION 'a finished pool job cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'pool job attempts only grow' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE POLICY worker_pool_versions_worker ON worker_pool_versions FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND pool_id = (SELECT r.worker_pool_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
GRANT SELECT ON worker_pool_versions TO aicos_worker;

DROP FUNCTION auth.worker_pool_lease(text, text, text);
/*
 * Leases the oldest open job of the pool whose token matched that the polling worker can do
 * (ADR-0129, ADR-0132): a job whose needs overlap what the worker lacks is passed over (no
 * attempt, no lease) and the worker takes the next eligible job. Otherwise as 0116.
 */
CREATE FUNCTION auth.worker_pool_lease(p_token_sha256 text, p_version text, p_version_status text,
                                       p_lacks text[] DEFAULT NULL)
  RETURNS TABLE (pool_id uuid, job_id uuid, lease_id uuid, kind text, input jsonb, attempt integer,
                 lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid;
  v_tenant uuid;
  v_company uuid;
  v_all text[] := ARRAY['output_allowance','workspace_state','publish_files','workspace_recovery',
                         'read_window'];
  v_lacks text[];
BEGIN
  IF p_token_sha256 !~ '^sha256:[0-9a-f]{64}$' OR length(p_version) NOT BETWEEN 1 AND 100
     OR p_version_status IS NULL OR p_version_status NOT IN ('compatible','outdated','unknown')
     OR (p_lacks IS NOT NULL AND (array_position(p_lacks, NULL) IS NOT NULL
                                  OR NOT p_lacks <@ v_all)) THEN
    RETURN;
  END IF;
  v_lacks := coalesce(p_lacks,
                      CASE WHEN p_version_status = 'outdated' THEN v_all ELSE ARRAY[]::text[] END);
  PERFORM set_config('app.definer', 'pool-jobs', true);
  SELECT p.id, p.tenant_id, p.company_id INTO v_pool, v_tenant, v_company FROM public.worker_pools p
   WHERE p.token_sha256 = p_token_sha256 AND p.status = 'active';
  IF v_pool IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-heartbeat', true);
  UPDATE public.worker_pools p SET last_seen_at = now(), last_version = p_version
   WHERE p.id = v_pool AND p.status = 'active'
     AND (p.last_seen_at IS NULL OR p.last_seen_at < now() - interval '5 seconds'
          OR p.last_version IS DISTINCT FROM p_version);
  PERFORM public.worker_pool_version_seen(v_tenant, v_company, v_pool, p_version);
  PERFORM set_config('app.definer', 'pool-jobs', true);
  UPDATE public.pool_jobs j
     SET status = 'expired', lease_expires_at = NULL, finished_at = now(),
         error_type = 'PoolJobExpired',
         error_message = 'the private worker pool leased the job 3 times without returning a result'
   WHERE j.tenant_id = v_tenant AND j.pool_id = v_pool AND j.status = 'leased'
     AND j.lease_expires_at <= now() AND j.attempts >= 3;
  IF cardinality(v_lacks) > 0 THEN
    -- What this worker passes over is recorded (no attempt, no lease), at most every 5 seconds.
    UPDATE public.pool_jobs j
       SET passed_over_at = now(), passed_over_version = p_version
     WHERE j.tenant_id = v_tenant AND j.pool_id = v_pool
       AND j.needs && v_lacks
       AND (j.status = 'queued'
            OR (j.status = 'leased' AND j.lease_expires_at <= now() AND j.attempts < 3))
       AND (j.deadline_at IS NULL OR j.deadline_at > clock_timestamp())
       AND (j.passed_over_at IS NULL OR j.passed_over_at < now() - interval '5 seconds'
            OR j.passed_over_version IS DISTINCT FROM p_version);
  END IF;
  RETURN QUERY
    UPDATE public.pool_jobs j
       SET status = 'leased', attempts = j.attempts + 1, lease_id = gen_random_uuid(),
           lease_expires_at = now() + interval '60 seconds', leased_at = now()
     WHERE j.id = (SELECT c.id FROM public.pool_jobs c
                    WHERE c.tenant_id = v_tenant AND c.pool_id = v_pool
                      AND (c.status = 'queued'
                           OR (c.status = 'leased' AND c.lease_expires_at <= now() AND c.attempts < 3))
                      AND NOT (c.needs && v_lacks)
                    ORDER BY c.created_at, c.id
                    LIMIT 1
                    FOR UPDATE SKIP LOCKED)
    RETURNING v_pool, j.id, j.lease_id, j.kind, j.input, j.attempts, j.lease_expires_at;
  IF NOT FOUND THEN
    RETURN QUERY SELECT v_pool, NULL::uuid, NULL::uuid, NULL::text, NULL::jsonb, NULL::integer,
                        NULL::timestamptz;
  END IF;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.worker_pool_lease(text, text, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_pool_lease(text, text, text, text[]) TO app_runtime;
`.execute(db);
}
