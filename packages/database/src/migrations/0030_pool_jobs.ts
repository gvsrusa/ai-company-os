import { sql, type Kysely } from 'kysely';

/**
 * Private worker pools over HTTPS (PRD RUN-012). ADR-0046 (supersedes the Temporal transport of
 * ADR-0035).
 *
 * - pool_jobs: one unit of pool work (a model call, a workspace tool, a test run, a working-copy
 *   preparation or a publication) of a run bound to a pool. The platform worker inserts it inside
 *   the run's scope and waits for its result; the pool leases it over HTTPS with its token.
 *   A run has at most one open (queued or leased) job. A lease lasts 60 s and is renewable; a
 *   job is leased at most 3 times, after which an unfinished lease makes it `expired`. Terminal
 *   states never change.
 * - The run-bound worker (aicos_worker) inserts and follows only its own run's jobs, for the
 *   run's own pool and company.
 * - Members (app_runtime) read job metadata (never input or result) and may cancel a job
 *   (cancelling a run cancels its open job).
 * - auth.worker_pool_lease / auth.worker_pool_job_report: flag-gated definer functions
 *   (ADR-0025, flag `pool-jobs`) that only touch jobs of the pool whose token digest matched an
 *   active pool. There is no other way to reach a job without a tenant context.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE pool_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  run_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq >= 0),
  kind text NOT NULL CHECK (kind IN ('model_step','workspace_tool','run_tests','prepare_workspace','publish')),
  -- 1 MB is enforced by the platform on the serialized JSON; the bound here is a backstop for
  -- jsonb's own (wider) text form.
  input jsonb NOT NULL CHECK (jsonb_typeof(input) = 'object' AND octet_length(input::text) <= 2097152),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','leased','completed','failed','expired','cancelled')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  lease_id uuid,
  lease_expires_at timestamptz,
  leased_at timestamptz,
  result jsonb CHECK (result IS NULL OR (jsonb_typeof(result) = 'object' AND octet_length(result::text) <= 2097152)),
  error_type text CHECK (error_type ~ '^[A-Za-z]{1,64}$'),
  error_message text CHECK (length(error_message) BETWEEN 1 AND 2000),
  retryable boolean,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  CHECK ((status = 'leased') = (lease_expires_at IS NOT NULL)),
  CHECK (status <> 'leased' OR (lease_id IS NOT NULL AND leased_at IS NOT NULL AND attempts >= 1)),
  CHECK ((status IN ('completed','failed','expired','cancelled')) = (finished_at IS NOT NULL)),
  CHECK ((status = 'completed') = (result IS NOT NULL)),
  CHECK (status NOT IN ('failed','expired') OR (error_type IS NOT NULL AND error_message IS NOT NULL)),
  CHECK (status <> 'queued' OR attempts < 3)
);
-- One open job per run: the workflow waits for each pool step before the next.
CREATE UNIQUE INDEX pool_jobs_one_open_per_run ON pool_jobs (tenant_id, run_id)
  WHERE status IN ('queued','leased');
CREATE INDEX pool_jobs_lease ON pool_jobs (pool_id, created_at) WHERE status IN ('queued','leased');

-- Identity and input never change; terminal states are final; attempts only grow.
CREATE FUNCTION pool_job_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.run_id, NEW.seq, NEW.kind, NEW.input, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.pool_id, OLD.run_id, OLD.seq, OLD.kind, OLD.input, OLD.created_at) THEN
    RAISE EXCEPTION 'a pool job keeps its run, pool, kind and input' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('completed','failed','expired','cancelled') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a finished pool job cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'pool job attempts only grow' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pool_jobs_guard BEFORE UPDATE ON pool_jobs FOR EACH ROW EXECUTE FUNCTION pool_job_guard();
CREATE TRIGGER pool_jobs_no_delete BEFORE DELETE ON pool_jobs FOR EACH ROW EXECUTE FUNCTION immutable_row();
REVOKE ALL ON FUNCTION pool_job_guard() FROM PUBLIC;

ALTER TABLE pool_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE pool_jobs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON pool_jobs FROM PUBLIC, app_runtime, aicos_worker;

-- ------------------------------------------------------------------ RLS: members
CREATE POLICY pool_jobs_runtime ON pool_jobs FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Metadata only: prompts, tool arguments and results stay with the run's own events.
GRANT SELECT (id, tenant_id, company_id, pool_id, run_id, seq, kind, status, attempts,
              lease_expires_at, error_type, error_message, created_at, finished_at) ON pool_jobs TO app_runtime;
-- Cancelling a run cancels its open job.
GRANT UPDATE (status, lease_expires_at, finished_at) ON pool_jobs TO app_runtime;

-- ------------------------------------------------------------------ RLS: worker (its own run)
CREATE POLICY pool_jobs_worker ON pool_jobs FOR ALL TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id()
              AND (company_id, pool_id) = (SELECT r.company_id, r.worker_pool_id FROM agent_runs r
                                           WHERE r.id = auth.current_run_id()));
GRANT SELECT ON pool_jobs TO aicos_worker;
GRANT INSERT (tenant_id, company_id, pool_id, run_id, seq, kind, input) ON pool_jobs TO aicos_worker;
-- Re-queue an expired lease, expire after the last attempt, cancel: never a result.
GRANT UPDATE (status, lease_id, lease_expires_at, finished_at, error_type, error_message, retryable)
  ON pool_jobs TO aicos_worker;

-- ------------------------------------------------------------------ definer functions (pool token)
CREATE POLICY pool_jobs_definer_read ON pool_jobs FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'pool-jobs');
CREATE POLICY pool_jobs_definer ON pool_jobs FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'pool-jobs')
  WITH CHECK (current_setting('app.definer', true) = 'pool-jobs');
CREATE POLICY worker_pools_jobs_read ON worker_pools FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'pool-jobs');

/*
 * Leases the oldest open job of the pool whose token matched (and records the pool as seen, as a
 * heartbeat does). A job whose lease ran out is leased again until it has been leased 3 times;
 * after that it is expired. No row: unknown, malformed or revoked token. A row without job_id:
 * the pool is valid and has nothing to do.
 */
CREATE FUNCTION auth.worker_pool_lease(p_token_sha256 text, p_version text)
  RETURNS TABLE (pool_id uuid, job_id uuid, lease_id uuid, kind text, input jsonb, attempt integer,
                 lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid;
  v_tenant uuid;
BEGIN
  SELECT h.pool_id, h.tenant_id INTO v_pool, v_tenant
    FROM auth.worker_pool_heartbeat(p_token_sha256, p_version) h;
  IF v_pool IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-jobs', true);
  UPDATE public.pool_jobs j
     SET status = 'expired', lease_expires_at = NULL, finished_at = now(),
         error_type = 'PoolJobExpired',
         error_message = 'the private worker pool leased the job 3 times without returning a result'
   WHERE j.tenant_id = v_tenant AND j.pool_id = v_pool AND j.status = 'leased'
     AND j.lease_expires_at <= now() AND j.attempts >= 3;
  RETURN QUERY
    UPDATE public.pool_jobs j
       SET status = 'leased', attempts = j.attempts + 1, lease_id = gen_random_uuid(),
           lease_expires_at = now() + interval '60 seconds', leased_at = now()
     WHERE j.id = (SELECT c.id FROM public.pool_jobs c
                    WHERE c.tenant_id = v_tenant AND c.pool_id = v_pool
                      AND (c.status = 'queued'
                           OR (c.status = 'leased' AND c.lease_expires_at <= now() AND c.attempts < 3))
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
REVOKE ALL ON FUNCTION auth.worker_pool_lease(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_pool_lease(text, text) TO app_runtime;

/*
 * Renews, completes or fails a job leased by the pool whose token matched, under the lease the
 * pool was given, while that lease is unexpired; exactly once for complete/fail. Outcomes:
 * accepted, not_found (no such job of this pool), cancelled, finished (already completed,
 * failed or expired), lease_lost (not leased, another lease, or expired). No row: unknown,
 * malformed or revoked token.
 */
CREATE FUNCTION auth.worker_pool_job_report(p_token_sha256 text, p_job_id uuid, p_lease_id uuid,
    p_action text, p_result jsonb, p_error_type text, p_error_message text, p_retryable boolean)
  RETURNS TABLE (pool_id uuid, outcome text, lease_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid;
  v_tenant uuid;
  v_status text;
  v_lease uuid;
  v_expires timestamptz;
  v_outcome text;
BEGIN
  IF p_token_sha256 !~ '^sha256:[0-9a-f]{64}$' OR p_action NOT IN ('renew','complete','fail') THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-jobs', true);
  SELECT p.id, p.tenant_id INTO v_pool, v_tenant FROM public.worker_pools p
   WHERE p.token_sha256 = p_token_sha256 AND p.status = 'active';
  IF v_pool IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN;
  END IF;
  SELECT j.status, j.lease_id, j.lease_expires_at INTO v_status, v_lease, v_expires
    FROM public.pool_jobs j
   WHERE j.id = p_job_id AND j.tenant_id = v_tenant AND j.pool_id = v_pool
   FOR UPDATE;
  IF v_status IS NULL THEN
    v_outcome := 'not_found';
  ELSIF v_status = 'cancelled' THEN
    v_outcome := 'cancelled';
  ELSIF v_status IN ('completed','failed','expired') THEN
    v_outcome := 'finished';
  ELSIF v_status <> 'leased' OR v_lease IS DISTINCT FROM p_lease_id OR v_expires <= now() THEN
    v_outcome := 'lease_lost';
  ELSIF p_action = 'renew' THEN
    UPDATE public.pool_jobs j SET lease_expires_at = now() + interval '60 seconds'
     WHERE j.id = p_job_id RETURNING j.lease_expires_at INTO v_expires;
    v_outcome := 'accepted';
  ELSIF p_action = 'complete' THEN
    UPDATE public.pool_jobs j
       SET status = 'completed', result = p_result, lease_expires_at = NULL, finished_at = now()
     WHERE j.id = p_job_id;
    v_outcome := 'accepted';
    v_expires := NULL;
  ELSE
    UPDATE public.pool_jobs j
       SET status = 'failed', error_type = p_error_type, error_message = p_error_message,
           retryable = p_retryable, lease_expires_at = NULL, finished_at = now()
     WHERE j.id = p_job_id;
    v_outcome := 'accepted';
    v_expires := NULL;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT v_pool, v_outcome, v_expires;
END $$;
REVOKE ALL ON FUNCTION auth.worker_pool_job_report(text, uuid, uuid, text, jsonb, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_pool_job_report(text, uuid, uuid, text, jsonb, text, text, boolean) TO app_runtime;
`.execute(db);
}
