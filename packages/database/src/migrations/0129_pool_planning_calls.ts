import { sql, type Kysely } from 'kysely';

/**
 * ADR-0143: a plan draft whose planner runs on a private worker pool is generated there, by one
 * tool-free planning call.
 *
 * - `plan_drafts.worker_pool_id`: the selected employee's pool, pinned when the draft is created
 *   (with the employee version, routes and limits the draft already pins) and never changed.
 *   Null for a platform planner (every existing draft).
 * - A pool job may now belong to a plan draft (`pool_jobs.plan_draft_id`, kind `plan_step`;
 *   exactly one of run, baseline check or draft owns a job). The planning run's worker
 *   (`app.run_id` = the draft's planning run id) creates and follows only its own draft's job,
 *   for the draft's pinned pool and company, and only while the draft is generating (under the
 *   draft's generation lock, the lock its cancellation takes). The job's deadline is the planning
 *   run's own time limit.
 * - A planning call may have reached the provider once a worker leased it, so a `plan_step` job
 *   is never leased twice: a lease that runs out expires the job (`PoolJobLeaseLost`) instead of
 *   offering it again, and the platform records the usage as unknown and sends nothing more.
 * - `plan_step` jobs need the feature `plan_call` (generated `needs`); the lease claim gives them
 *   only to a worker whose release the platform recognizes as one that has it (ADR-0132 matching).
 * - When the draft stops generating (cancelled, failed, reconciled), its open job is cancelled in
 *   the same transaction, so the pool's renewal and late answer are refused (409).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The FK validations below read every tenant's rows as the owner, which FORCE RLS would hide;
-- relaxed for the owner inside this migration's transaction only (as in 0105).
ALTER TABLE plan_drafts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_pools NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pool_jobs NO FORCE ROW LEVEL SECURITY;

ALTER TABLE plan_drafts ADD COLUMN worker_pool_id uuid;
ALTER TABLE plan_drafts ADD CONSTRAINT plan_drafts_worker_pool_fk
  FOREIGN KEY (tenant_id, company_id, worker_pool_id) REFERENCES worker_pools (tenant_id, company_id, id);

ALTER TABLE pool_jobs ADD COLUMN plan_draft_id uuid;
ALTER TABLE pool_jobs ADD CONSTRAINT pool_jobs_plan_draft_fk
  FOREIGN KEY (tenant_id, company_id, plan_draft_id) REFERENCES plan_drafts (tenant_id, company_id, id);
ALTER TABLE pool_jobs DROP CONSTRAINT pool_jobs_one_owner;
ALTER TABLE pool_jobs ADD CONSTRAINT pool_jobs_one_owner
  CHECK (num_nonnulls(run_id, baseline_check_id, plan_draft_id) = 1);
ALTER TABLE pool_jobs DROP CONSTRAINT pool_jobs_kind_check;
ALTER TABLE pool_jobs ADD CONSTRAINT pool_jobs_kind_check
  CHECK (kind IN ('model_step','workspace_tool','run_tests','prepare_workspace','publish','baseline_tests',
                  'plan_step'));
ALTER TABLE pool_jobs ADD CONSTRAINT pool_jobs_plan_kind
  CHECK ((kind = 'plan_step') = (plan_draft_id IS NOT NULL));
CREATE UNIQUE INDEX pool_jobs_one_open_per_plan_draft ON pool_jobs (tenant_id, plan_draft_id)
  WHERE status IN ('queued','leased') AND plan_draft_id IS NOT NULL;
ALTER TABLE pool_jobs ALTER COLUMN needs SET EXPRESSION AS (array_remove(ARRAY[
    CASE WHEN kind = 'model_step' AND input ? 'maxOutputTokens' THEN 'output_allowance' END,
    CASE WHEN kind IN ('workspace_tool','run_tests') AND input ? 'workspaceState'
         THEN 'workspace_state' END,
    CASE WHEN kind = 'publish' AND input ? 'files' THEN 'publish_files' END,
    CASE WHEN kind IN ('workspace_tool','run_tests') AND input ? 'recovery'
         THEN 'workspace_recovery' END,
    CASE WHEN kind = 'workspace_tool' AND input ? 'readWindow' THEN 'read_window' END,
    CASE WHEN kind = 'plan_step' THEN 'plan_call' END
  ]::text[], NULL));

ALTER TABLE plan_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_pools FORCE ROW LEVEL SECURITY;
ALTER TABLE pool_jobs FORCE ROW LEVEL SECURITY;

-- The pinned pool never changes (the snapshot guard of 0078 compares the other columns).
CREATE FUNCTION plan_draft_pool_pinned() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.worker_pool_id IS DISTINCT FROM OLD.worker_pool_id THEN
    RAISE EXCEPTION 'a plan draft keeps the worker pool it was created for' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION plan_draft_pool_pinned() FROM PUBLIC;
CREATE TRIGGER plan_drafts_pool_pinned BEFORE UPDATE ON plan_drafts
  FOR EACH ROW EXECUTE FUNCTION plan_draft_pool_pinned();

-- Identity and input never change (plan_draft_id joins the identity); otherwise as 0119.
CREATE OR REPLACE FUNCTION pool_job_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.run_id, NEW.baseline_check_id,
      NEW.plan_draft_id, NEW.seq, NEW.kind, NEW.input, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.pool_id, OLD.run_id,
                       OLD.baseline_check_id, OLD.plan_draft_id, OLD.seq, OLD.kind, OLD.input,
                       OLD.created_at) THEN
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
  -- ADR-0143: a planning call is leased once; a lost lease never becomes queued again.
  IF OLD.kind = 'plan_step' AND OLD.status = 'leased' AND NEW.status = 'queued' THEN
    RAISE EXCEPTION 'a planning call is never offered again after a worker took it'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- A run's job passes the run's effect fence (0079), a check's job the check's (0105); a draft's
-- job is created only while the draft is generating, under its generation lock (0078), and ends
-- with the planning run's time limit.
CREATE OR REPLACE FUNCTION pool_job_run_fence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status text; v_deadline timestamptz; v_pool uuid; v_limit integer;
BEGIN
  IF NEW.run_id IS NOT NULL THEN
    NEW.deadline_at := public.run_effect_fence(NEW.tenant_id, NEW.run_id);
    RETURN NEW;
  END IF;
  IF NEW.plan_draft_id IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('plan_generation:' || NEW.plan_draft_id::text, 0));
    SELECT d.status, d.worker_pool_id, d.dispatch_deadline, (d.limits->>'maxDurationSeconds')::int
      INTO v_status, v_pool, v_deadline, v_limit
      FROM public.plan_drafts d
     WHERE d.tenant_id = NEW.tenant_id AND d.id = NEW.plan_draft_id;
    IF v_status IS DISTINCT FROM 'generating' THEN
      RAISE EXCEPTION 'plan_generation_stopped: the plan draft is no longer generating; no call is authorized'
        USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    IF v_pool IS DISTINCT FROM NEW.pool_id THEN
      RAISE EXCEPTION 'a planning call goes only to the pool the plan draft was created for'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.deadline_at := least(coalesce(v_deadline, 'infinity'::timestamptz),
                             clock_timestamp() + make_interval(secs => coalesce(v_limit, 600)));
    RETURN NEW;
  END IF;
  SELECT c.status, c.deadline_at INTO v_status, v_deadline
    FROM public.repository_baseline_checks c
   WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.baseline_check_id;
  IF v_status IS DISTINCT FROM 'running' THEN
    RAISE EXCEPTION 'baseline_check_not_running: the baseline check is not running'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF clock_timestamp() >= v_deadline THEN
    RAISE EXCEPTION 'baseline_check_deadline_passed: the baseline check''s time limit ended at %', v_deadline
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  NEW.deadline_at := v_deadline;
  RETURN NEW;
END $$;

-- A draft that stops generating cancels its open planning call, whoever ended it.
CREATE FUNCTION plan_draft_cancel_pool_job() RETURNS trigger
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := current_setting('app.definer', true);
BEGIN
  PERFORM set_config('app.definer', 'pool-jobs', true);
  UPDATE public.pool_jobs j
     SET status = 'cancelled', lease_expires_at = NULL, finished_at = now()
   WHERE j.tenant_id = NEW.tenant_id AND j.plan_draft_id = NEW.id
     AND j.status IN ('queued','leased');
  PERFORM set_config('app.definer', coalesce(v_prev, ''), true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION plan_draft_cancel_pool_job() FROM PUBLIC;
CREATE TRIGGER plan_drafts_cancel_pool_job AFTER UPDATE OF status ON plan_drafts
  FOR EACH ROW WHEN (OLD.status = 'generating' AND NEW.status <> 'generating'
                     AND NEW.worker_pool_id IS NOT NULL)
  EXECUTE FUNCTION plan_draft_cancel_pool_job();

-- ------------------------------------------------------------------ RLS: the planning run
CREATE POLICY pool_jobs_worker_planning ON pool_jobs FOR ALL TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND plan_draft_id = (SELECT d.id FROM plan_drafts d
                               WHERE d.planning_run_id = auth.current_run_id()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id IS NULL AND baseline_check_id IS NULL
              AND (plan_draft_id, company_id, pool_id) =
                  (SELECT d.id, d.company_id, d.worker_pool_id FROM plan_drafts d
                    WHERE d.planning_run_id = auth.current_run_id()));
GRANT INSERT (plan_draft_id) ON pool_jobs TO aicos_worker;
GRANT SELECT (plan_draft_id) ON pool_jobs TO app_runtime;
-- The pool the draft is pinned to (its status and when it was last seen).
CREATE POLICY worker_pools_worker_planning ON worker_pools FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND id = (SELECT d.worker_pool_id FROM plan_drafts d
                    WHERE d.planning_run_id = auth.current_run_id()));

-- ------------------------------------------------------------------ the lease claim
DROP FUNCTION auth.worker_pool_lease(text, text, text, text[]);
/*
 * As 0119, plus ADR-0143: a planning call whose lease ran out is expired (PoolJobLeaseLost) and
 * never leased again, and the feature list knows \`plan_call\`.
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
                         'read_window','plan_call'];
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
