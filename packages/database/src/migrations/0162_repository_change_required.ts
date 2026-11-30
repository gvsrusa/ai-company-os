import { sql, type Kysely } from 'kysely';

/**
 * ADR-0179: "Repository change required" — an empty coding deliverable is caught before review,
 * on aicos-private-worker/1.4.0.
 *
 * - `agent_runs.repository_change_required`: the run-start choice that the run must leave a net
 *   change in the repository (against its recorded base tree) before it may go to review. False
 *   for every existing run and by default; set only at insert. Neither role holds an UPDATE grant
 *   on it (agent_runs grants are per column), so the choice never changes after authorization.
 * - `task_run_intents.repository_change_required`: the same choice on a run authorized in
 *   advance (a deferred start), an immutable term of the intent (listed in the guard).
 * - One run event type, `REPOSITORY_CHANGE_MISSING`: the final answer left no net change, decided
 *   before any test or repository write, at the publication's sequence + 1 (no branch, no pull
 *   request). Its payload says whether the run's one correction was offered.
 * - A private worker publish job carrying `requireChange` needs the feature `require_change`
 *   (generated `needs`). The lease gives such a job only to a release that has it; a worker whose
 *   version the platform cannot judge lacks it (a worker that ignored the field would publish an
 *   empty change).
 *
 * Existing rows never carry the choice and existing jobs never carry the field, so nothing about
 * them changes.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE agent_runs ADD COLUMN repository_change_required boolean NOT NULL DEFAULT false;
ALTER TABLE task_run_intents ADD COLUMN repository_change_required boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION task_run_intent_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.task_id, NEW.agent_id, NEW.task_version, NEW.expires_at,
      NEW.created_by, NEW.created_at, NEW.test_repair, NEW.publish_only_if_green,
      NEW.repository_change_required,
      NEW.start_from_run_id, NEW.start_from_terminal_seq, NEW.start_from_manifest_digest,
      NEW.start_from_base_sha)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.task_id, OLD.agent_id, OLD.task_version,
      OLD.expires_at, OLD.created_by, OLD.created_at, OLD.test_repair, OLD.publish_only_if_green,
      OLD.repository_change_required,
      OLD.start_from_run_id, OLD.start_from_terminal_seq, OLD.start_from_manifest_digest,
      OLD.start_from_base_sha) THEN
    RAISE EXCEPTION 'a run intent keeps its scope and terms' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> 'active' THEN
    RAISE EXCEPTION 'a % run intent is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE run_events DROP CONSTRAINT run_events_type_check;
ALTER TABLE run_events ADD CONSTRAINT run_events_type_check CHECK (type IN ('RUN_QUEUED','RUN_STARTED','MODEL_REQUESTED','MODEL_COMPLETED','MODEL_FAILED',
  'MODEL_FALLBACK','TOOL_REQUESTED','TOOL_ALLOWED','TOOL_REJECTED','TOOL_SUCCEEDED','TOOL_FAILED','BUDGET_EXHAUSTED',
  'RUN_CANCELLED','RUN_FAILED','RUN_COMPLETED','WORKSPACE_PREPARED','SANDBOX_EXECUTED','ARTIFACT_RECORDED','PR_OPENED',
  'TEST_REPAIR_REQUESTED','PUBLICATION_CONFLICT','PUBLICATION_WITHHELD','REPOSITORY_CHANGE_MISSING'));

-- The generated column is recomputed for every row as the owner, which FORCE RLS would hide;
-- relaxed for the owner inside this migration's transaction only (as in 0152).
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
    CASE WHEN kind = 'publish' AND input ? 'onlyIfGreen' THEN 'publish_only_if_green' END,
    CASE WHEN kind = 'publish' AND input ? 'requireChange' THEN 'require_change' END
  ]::text[], NULL));
ALTER TABLE pool_jobs FORCE ROW LEVEL SECURITY;

/*
 * As 0152; the feature list also knows \`require_change\` (ADR-0179), and without a verdict from
 * the API a version it cannot judge lacks it (as a planning call and the publish gate).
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
                         'compact_recovery','workspace_delete','publish_only_if_green',
                         'require_change'];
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
                             THEN ARRAY['plan_call','publish_only_if_green','require_change']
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
