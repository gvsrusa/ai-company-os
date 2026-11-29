import { sql, type Kysely } from 'kysely';

/**
 * ADR-0159: guarded whole-file writes and compact private rebuilds, on
 * aicos-private-worker/1.0.0.
 *
 * - A private worker job carrying a whole-file write's precondition (`workspace_tool` whose input
 *   has `writeGuard`: create only if absent, or replace only this revision) needs the feature
 *   `write_precondition` (generated `needs`).
 * - A same-worker recovery that rebuilds from the pinned base plus the latest committed content
 *   of each changed path (`recovery` carrying a `manifest`) needs the feature `compact_recovery`.
 * - The lease claim gives such a job only to a worker whose release has the feature (ADR-0132
 *   matching), so a known-older worker passes it over: never leased to it, no attempt consumed.
 * - `auth.worker_pool_lease`: as 0139; its feature list knows both features.
 *
 * Existing jobs never carry either field, so their `needs` are unchanged; `operation` is
 * unchanged (a guarded write is still `workspace_write`).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The generated columns are recomputed for every row as the owner, which FORCE RLS would hide;
-- relaxed for the owner inside this migration's transaction only (as in 0105, 0130, 0134, 0139).
ALTER TABLE pool_jobs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pool_jobs ALTER COLUMN needs SET EXPRESSION AS (array_remove(ARRAY[
    CASE WHEN kind = 'model_step' AND input ? 'maxOutputTokens' THEN 'output_allowance' END,
    CASE WHEN kind IN ('workspace_tool','run_tests') AND input ? 'workspaceState'
         THEN 'workspace_state' END,
    CASE WHEN kind = 'publish' AND input ? 'files' THEN 'publish_files' END,
    CASE WHEN kind IN ('workspace_tool','run_tests') AND input ? 'recovery'
         THEN 'workspace_recovery' END,
    CASE WHEN kind = 'workspace_tool' AND input ? 'readWindow' THEN 'read_window' END,
    CASE WHEN kind = 'plan_step' THEN 'plan_call' END,
    CASE WHEN kind = 'workspace_tool' AND input->>'name' = 'workspace_edit'
         THEN 'workspace_edit' END,
    CASE WHEN kind = 'workspace_tool' AND input ? 'readRevision' THEN 'read_revision' END,
    CASE WHEN kind = 'workspace_tool' AND input->>'name' = 'workspace_search'
         THEN 'workspace_search' END,
    CASE WHEN kind = 'workspace_tool' AND input->>'name' = 'workspace_children'
         THEN 'workspace_children' END,
    CASE WHEN kind = 'workspace_tool' AND input ? 'writeGuard' THEN 'write_precondition' END,
    CASE WHEN kind IN ('workspace_tool','run_tests') AND input->'recovery' ? 'manifest'
         THEN 'compact_recovery' END
  ]::text[], NULL));
ALTER TABLE pool_jobs FORCE ROW LEVEL SECURITY;

/*
 * As 0139; the feature list knows \`write_precondition\` and \`compact_recovery\` (ADR-0159).
 */
CREATE OR REPLACE FUNCTION auth.worker_pool_lease(p_token_sha256 text, p_version text, p_version_status text,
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
                         'read_window','plan_call','workspace_edit','read_revision',
                         'workspace_search','workspace_children','write_precondition',
                         'compact_recovery'];
  v_lacks text[];
BEGIN
  IF p_token_sha256 !~ '^sha256:[0-9a-f]{64}$' OR length(p_version) NOT BETWEEN 1 AND 100
     OR p_version_status IS NULL OR p_version_status NOT IN ('compatible','outdated','unknown')
     OR (p_lacks IS NOT NULL AND (array_position(p_lacks, NULL) IS NOT NULL
                                  OR NOT p_lacks <@ v_all)) THEN
    RETURN;
  END IF;
  -- Without a verdict from the API, only a recognized compatible release may plan.
  v_lacks := coalesce(p_lacks,
                      CASE WHEN p_version_status = 'outdated' THEN v_all
                           WHEN p_version_status = 'unknown' THEN ARRAY['plan_call']
                           ELSE ARRAY[]::text[] END);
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
  UPDATE public.pool_jobs j
     SET status = 'expired', lease_expires_at = NULL, finished_at = now(),
         error_type = 'PoolJobLeaseLost',
         error_message = 'the private worker that took the planning call stopped renewing its lease; the call may have been made'
   WHERE j.tenant_id = v_tenant AND j.pool_id = v_pool AND j.kind = 'plan_step'
     AND j.status = 'leased' AND j.lease_expires_at <= now();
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
                           OR (c.status = 'leased' AND c.lease_expires_at <= now() AND c.attempts < 3
                               AND c.kind <> 'plan_step'))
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
