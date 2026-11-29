import { sql, type Kysely } from 'kysely';

/**
 * ADR-0129: private pool jobs are matched to the worker that takes the lease.
 *
 * - `worker_pool_versions`: the versions the pool's workers reported, one row per version with
 *   when it was last seen (heartbeat or lease, at most every 5 seconds per version). Readiness
 *   and the pool list judge the workers seen recently, not only the last heartbeat. At most 20
 *   versions per pool are kept (the most recently seen). Written only by the pool-token definer
 *   functions; members read their tenant's rows.
 * - `auth.worker_pool_lease(token, version, version_status)`: the API passes its verdict on the
 *   polling worker's version (domain policy `poolWorkerVersionStatus`). A worker of a known-old
 *   release (`outdated`) skips a model step that carries an output allowance
 *   (`input ? 'maxOutputTokens'`) inside the same atomic claim and takes the next eligible job
 *   instead; the skipped job keeps its attempts and is marked `passed_over_at`/
 *   `passed_over_version` (at most every 5 seconds per job), so the platform can tell a founder
 *   the job waits for a suitable worker. An unrecognized version (`unknown`) still leases it: the
 *   job-time refusal of the worker decides, as before. The run deadline trigger (0079) is
 *   unchanged.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE worker_pool_versions (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  version text NOT NULL CHECK (length(version) BETWEEN 1 AND 100),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, pool_id, version)
);
ALTER TABLE worker_pools NO FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_pool_versions ADD CONSTRAINT worker_pool_versions_pool_fk
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id);
ALTER TABLE worker_pools FORCE ROW LEVEL SECURITY;
CREATE INDEX worker_pool_versions_seen ON worker_pool_versions (tenant_id, pool_id, last_seen_at DESC);

ALTER TABLE worker_pool_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE worker_pool_versions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON worker_pool_versions FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY worker_pool_versions_runtime ON worker_pool_versions FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT ON worker_pool_versions TO app_runtime;
CREATE POLICY worker_pool_versions_definer ON worker_pool_versions FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'pool-versions')
  WITH CHECK (current_setting('app.definer', true) = 'pool-versions');

ALTER TABLE pool_jobs
  ADD COLUMN passed_over_at timestamptz,
  ADD COLUMN passed_over_version text CHECK (length(passed_over_version) BETWEEN 1 AND 100),
  ADD CONSTRAINT pool_jobs_passed_over_pair
    CHECK ((passed_over_at IS NULL) = (passed_over_version IS NULL));
GRANT SELECT (passed_over_at, passed_over_version) ON pool_jobs TO app_runtime;

-- Records a reported version of an active pool (callers are the pool-token definer functions).
CREATE FUNCTION public.worker_pool_version_seen(p_tenant uuid, p_company uuid, p_pool uuid,
                                               p_version text)
  RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := current_setting('app.definer', true);
BEGIN
  PERFORM set_config('app.definer', 'pool-versions', true);
  INSERT INTO public.worker_pool_versions AS v (tenant_id, company_id, pool_id, version)
  VALUES (p_tenant, p_company, p_pool, p_version)
  ON CONFLICT (tenant_id, pool_id, version) DO UPDATE SET last_seen_at = now()
    WHERE v.last_seen_at < now() - interval '5 seconds';
  IF FOUND THEN
    DELETE FROM public.worker_pool_versions v
     WHERE v.tenant_id = p_tenant AND v.pool_id = p_pool
       AND v.version NOT IN (SELECT k.version FROM public.worker_pool_versions k
                              WHERE k.tenant_id = p_tenant AND k.pool_id = p_pool
                              ORDER BY k.last_seen_at DESC, k.version LIMIT 20);
  END IF;
  PERFORM set_config('app.definer', coalesce(v_prev, ''), true);
END $$;
REVOKE ALL ON FUNCTION public.worker_pool_version_seen(uuid, uuid, uuid, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION auth.worker_pool_heartbeat(p_token_sha256 text, p_version text)
  RETURNS TABLE (pool_id uuid, tenant_id uuid, company_id uuid, task_queue text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid; v_tenant uuid; v_company uuid; v_queue text;
BEGIN
  IF p_token_sha256 !~ '^sha256:[0-9a-f]{64}$' OR length(p_version) NOT BETWEEN 1 AND 100 THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-heartbeat', true);
  UPDATE public.worker_pools p SET last_seen_at = now(), last_version = p_version
   WHERE p.token_sha256 = p_token_sha256 AND p.status = 'active'
   RETURNING p.id, p.tenant_id, p.company_id, p.task_queue INTO v_pool, v_tenant, v_company, v_queue;
  IF v_pool IS NOT NULL THEN
    PERFORM public.worker_pool_version_seen(v_tenant, v_company, v_pool, p_version);
    RETURN QUERY SELECT v_pool, v_tenant, v_company, v_queue;
  END IF;
  PERFORM set_config('app.definer', '', true);
END $$;

DROP FUNCTION auth.worker_pool_lease(text, text);
/*
 * Leases the oldest open job of the pool whose token matched that the polling worker can do
 * (ADR-0129): a known-old release (p_version_status 'outdated') passes over model steps that
 * carry an output allowance and takes the next eligible job. Otherwise as 0038.
 */
CREATE FUNCTION auth.worker_pool_lease(p_token_sha256 text, p_version text, p_version_status text)
  RETURNS TABLE (pool_id uuid, job_id uuid, lease_id uuid, kind text, input jsonb, attempt integer,
                 lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid;
  v_tenant uuid;
  v_company uuid;
  v_old boolean := p_version_status = 'outdated';
BEGIN
  IF p_token_sha256 !~ '^sha256:[0-9a-f]{64}$' OR length(p_version) NOT BETWEEN 1 AND 100
     OR p_version_status IS NULL OR p_version_status NOT IN ('compatible','outdated','unknown') THEN
    RETURN;
  END IF;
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
  IF v_old THEN
    -- What this worker passes over is recorded (no attempt, no lease), at most every 5 seconds.
    UPDATE public.pool_jobs j
       SET passed_over_at = now(), passed_over_version = p_version
     WHERE j.tenant_id = v_tenant AND j.pool_id = v_pool
       AND j.kind = 'model_step' AND j.input ? 'maxOutputTokens'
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
                      AND NOT (v_old AND c.kind = 'model_step' AND c.input ? 'maxOutputTokens')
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
REVOKE ALL ON FUNCTION auth.worker_pool_lease(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_pool_lease(text, text, text) TO app_runtime;
`.execute(db);
}
