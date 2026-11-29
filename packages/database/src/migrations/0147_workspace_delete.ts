import { sql, type Kysely } from 'kysely';

/**
 * ADR-0164: revision-checked file deletion in coding runs, on aicos-private-worker/1.1.0.
 *
 * - A private worker job that deletes a file (`workspace_tool` naming `workspace_delete`), or that
 *   carries a recorded deletion (an absent state: a `null` content in a same-worker recovery's
 *   `writes` or `files`, a `null` digest in its compact manifest, a `null` content in a
 *   preparation's `writes` or a publication's `files`) needs the feature `workspace_delete`
 *   (generated `needs`). The lease claim gives such a job only to a worker whose release has the
 *   feature (ADR-0132 matching): a known-older worker passes it over, never leased, no attempt
 *   consumed. Its `operation` is `workspace_delete`.
 * - `auth.worker_pool_lease`: as 0142; its feature list knows `workspace_delete`.
 * - `run_file_start_files` (ADR-0161) can pin an inherited deletion: `deleted` rows carry the
 *   path, the revision the source deleted (`sha256`), size 0 and no artifact. The insert trigger
 *   checks that the source run recorded that deletion (its own, or one it inherited itself).
 *
 * Existing jobs never carry a deletion, so their `needs` are unchanged; existing inherited rows
 * are files (`deleted` false, artifacts set), which the new check holds for.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The generated columns are recomputed for every row as the owner, which FORCE RLS would hide;
-- relaxed for the owner inside this migration's transaction only (as in 0105, 0130, 0134, 0139,
-- 0142).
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
         THEN 'workspace_delete' END
  ]::text[], NULL));
ALTER TABLE pool_jobs ALTER COLUMN operation SET EXPRESSION AS (
    CASE WHEN kind = 'workspace_tool'
              AND input->>'name' IN ('workspace_list','workspace_read','workspace_write',
                                     'workspace_edit','workspace_search',
                                     'workspace_children','workspace_delete')
         THEN input->>'name' ELSE kind END);
ALTER TABLE pool_jobs FORCE ROW LEVEL SECURITY;

/*
 * As 0142; the feature list knows \`workspace_delete\` (ADR-0164).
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
                         'compact_recovery','workspace_delete'];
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

-- ADR-0164: an inherited deletion (ADR-0161) is pinned as a row without content.
ALTER TABLE run_file_start_files NO FORCE ROW LEVEL SECURITY;
ALTER TABLE run_file_start_files ADD COLUMN deleted boolean NOT NULL DEFAULT false;
ALTER TABLE run_file_start_files ALTER COLUMN source_artifact_id DROP NOT NULL;
ALTER TABLE run_file_start_files ALTER COLUMN artifact_id DROP NOT NULL;
ALTER TABLE run_file_start_files ADD CONSTRAINT run_file_start_files_deleted_shape CHECK (
  (deleted AND artifact_id IS NULL AND source_artifact_id IS NULL AND size_bytes = 0)
  OR (NOT deleted AND artifact_id IS NOT NULL AND source_artifact_id IS NOT NULL));
ALTER TABLE run_file_start_files FORCE ROW LEVEL SECURITY;

-- As 0144 for a file; a deletion must be one the source run recorded: its own successful
-- workspace_delete of the path from exactly that revision, or a deletion it inherited itself.
CREATE OR REPLACE FUNCTION run_file_start_files_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_source uuid;
BEGIN
  SELECT s.source_run_id INTO v_source FROM run_file_starts s
   WHERE s.tenant_id = NEW.tenant_id AND s.run_id = NEW.run_id;
  IF NEW.deleted THEN
    IF NOT EXISTS (SELECT 1 FROM run_events e
                    WHERE e.tenant_id = NEW.tenant_id AND e.run_id = v_source
                      AND e.type = 'TOOL_SUCCEEDED' AND e.payload->>'tool' = 'workspace_delete'
                      AND e.payload->>'path' = NEW.path AND e.payload->>'previous' = NEW.sha256)
       AND NOT EXISTS (SELECT 1 FROM run_file_start_files f
                        WHERE f.tenant_id = NEW.tenant_id AND f.run_id = v_source
                          AND f.path = NEW.path AND f.deleted AND f.sha256 = NEW.sha256) THEN
      RAISE EXCEPTION 'run_file_start_files: the source run recorded no such deletion'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM artifacts a
                  WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.artifact_id
                    AND a.run_id = NEW.run_id AND a.kind = 'file_content'
                    AND a.sha256 = NEW.sha256 AND a.size_bytes = NEW.size_bytes
                    AND 'sha256:' || encode(sha256(a.bytes), 'hex') = NEW.sha256) THEN
    RAISE EXCEPTION 'run_file_start_files: the copy is not the started run''s artifact with the pinned content'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM artifacts a
                  WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.source_artifact_id
                    AND a.run_id = v_source AND a.sha256 = NEW.sha256
                    AND 'sha256:' || encode(sha256(a.bytes), 'hex') = NEW.sha256) THEN
    RAISE EXCEPTION 'run_file_start_files: the source artifact is not the source run''s with the pinned content'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION run_file_start_files_check() FROM PUBLIC;
`.execute(db);
}
