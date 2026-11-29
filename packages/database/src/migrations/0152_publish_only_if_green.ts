import { sql, type Kysely } from 'kysely';

/**
 * ADR-0169: publish only if the final tests pass, on aicos-private-worker/1.2.0.
 *
 * - `agent_runs.publish_only_if_green`: the run-start choice to withhold the publication unless
 *   the clean-copy report of the final workspace revision passes. False for every existing run
 *   and by default; set only at insert. Neither role holds an UPDATE grant on it (agent_runs
 *   grants are per column), so the choice never changes after authorization. Only a run with a
 *   repository test profile (snapshotted by the database at insert) may ask for it.
 * - One run event type, `PUBLICATION_WITHHELD`: the final verification did not pass and the
 *   publication was decided against before any repository write (no branch, no pull request).
 *   Recorded at the publication's sequence + 1, beside its `SANDBOX_EXECUTED` report, so it
 *   settles the publication authorization of the same sequence (file recovery may proceed).
 * - A private worker publish job carrying `onlyIfGreen` needs the feature `publish_only_if_green`
 *   (generated `needs`). The lease claim gives such a job only to a worker whose release has the
 *   feature; like a planning call, a worker whose version the platform cannot judge lacks it
 *   (a worker that ignored the field would publish a failing tree).
 *
 * Existing jobs never carry the field, so their `needs` are unchanged.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE agent_runs ADD COLUMN publish_only_if_green boolean NOT NULL DEFAULT false;
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_publish_only_if_green_profile_check
  CHECK (NOT publish_only_if_green OR test_profile IS NOT NULL);

ALTER TABLE run_events DROP CONSTRAINT run_events_type_check;
ALTER TABLE run_events ADD CONSTRAINT run_events_type_check CHECK (type IN ('RUN_QUEUED','RUN_STARTED','MODEL_REQUESTED','MODEL_COMPLETED','MODEL_FAILED',
  'MODEL_FALLBACK','TOOL_REQUESTED','TOOL_ALLOWED','TOOL_REJECTED','TOOL_SUCCEEDED','TOOL_FAILED','BUDGET_EXHAUSTED',
  'RUN_CANCELLED','RUN_FAILED','RUN_COMPLETED','WORKSPACE_PREPARED','SANDBOX_EXECUTED','ARTIFACT_RECORDED','PR_OPENED',
  'TEST_REPAIR_REQUESTED','PUBLICATION_CONFLICT','PUBLICATION_WITHHELD'));

-- The generated column is recomputed for every row as the owner, which FORCE RLS would hide;
-- relaxed for the owner inside this migration's transaction only (as in 0105, 0130, 0134, 0139,
-- 0142, 0147).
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
         THEN 'compact_recovery' END,
    CASE WHEN (kind = 'workspace_tool' AND input->>'name' = 'workspace_delete')
           OR (kind IN ('workspace_tool','run_tests')
               AND (jsonb_path_exists(input, '$.recovery.writes[*] ? (@.content == null)')
                    OR jsonb_path_exists(input, '$.recovery.files[*] ? (@.content == null)')
                    OR jsonb_path_exists(input, '$.recovery.manifest.history[*] ? (@.sha256 == null)')))
           OR (kind = 'prepare_workspace'
               AND jsonb_path_exists(input, '$.writes[*] ? (@.content == null)'))
           OR (kind = 'publish' AND jsonb_path_exists(input, '$.files[*] ? (@.content == null)'))
         THEN 'workspace_delete' END,
    CASE WHEN kind = 'publish' AND input ? 'onlyIfGreen' THEN 'publish_only_if_green' END
  ]::text[], NULL));
ALTER TABLE pool_jobs FORCE ROW LEVEL SECURITY;

/*
 * As 0147; the feature list knows \`publish_only_if_green\` (ADR-0169), and without a verdict from
 * the API a version it cannot judge lacks it (as a planning call).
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
                         'compact_recovery','workspace_delete','publish_only_if_green'];
  v_lacks text[];
BEGIN
  IF p_token_sha256 !~ '^sha256:[0-9a-f]{64}$' OR length(p_version) NOT BETWEEN 1 AND 100
     OR p_version_status IS NULL OR p_version_status NOT IN ('compatible','outdated','unknown')
     OR (p_lacks IS NOT NULL AND (array_position(p_lacks, NULL) IS NOT NULL
                                  OR NOT p_lacks <@ v_all)) THEN
    RETURN;
  END IF;
  -- Without a verdict from the API, only a recognized compatible release may plan or withhold.
  v_lacks := coalesce(p_lacks,
                      CASE WHEN p_version_status = 'outdated' THEN v_all
                           WHEN p_version_status = 'unknown'
                             THEN ARRAY['plan_call','publish_only_if_green']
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
