import { sql, type Kysely } from 'kysely';

/**
 * ADR-0162: what is known after a private worker's lease ends.
 *
 * - `pool_job_attempts`: one row per lease of a pool job (`attempt` 1–3, its `lease_id`), written
 *   only by a trigger on `pool_jobs`, so every path that leases, renews, answers, re-queues,
 *   expires or cancels a job is recorded without touching the definer functions that do it.
 *   `granted_until` is the platform's last granted deadline of that lease (it only moves
 *   forward); `renewals` counts the renewals the platform granted (not that the worker received
 *   them). `ended_as` is how the lease ended: `completed` / `failed` (answered under it),
 *   `cancelled`, or `lease_ran_out` (the platform's own lease ran out: leased again, re-queued or
 *   expired). A lease that ran out with nothing touching the job since keeps `ended_at` null.
 * - `pool_job_stop_reports`: append-only and attributed to the worker. At most one per attempt
 *   (a repeated delivery is ignored), accepted whenever it arrives, also after the lease ended or
 *   the job was answered by another attempt: it never changes `pool_jobs` or the attempt, so it
 *   cannot extend a lease or carry a result. `confirmed_until` is the last lease expiry the
 *   worker validated; `mutations` the provider writes it had sent and whether each was
 *   acknowledged, as the worker saw them.
 * - `auth.worker_pool_job_stopped`: the pool-token definer that records a report for one of the
 *   pool's own job attempts (by its lease id); anything else is `not_found`.
 * - Members read both tables (tenant + active membership); nobody else writes them.
 *
 * Existing open leases get their current attempt row, so their renewals and stop reports are kept
 * from now on; leases that ended before this migration have no history.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The backfill reads open leases as the owner, which FORCE RLS would hide; relaxed for the owner
-- inside this migration's transaction only (as in 0105, 0130, 0134, 0139).
ALTER TABLE pool_jobs NO FORCE ROW LEVEL SECURITY;

CREATE TABLE pool_job_attempts (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  job_id uuid NOT NULL,
  run_id uuid,
  attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 3),
  lease_id uuid NOT NULL,
  leased_at timestamptz NOT NULL,
  granted_until timestamptz NOT NULL,
  renewals integer NOT NULL DEFAULT 0 CHECK (renewals >= 0),
  last_renewed_at timestamptz,
  ended_at timestamptz,
  ended_as text CHECK (ended_as IN ('completed','failed','cancelled','lease_ran_out')),
  PRIMARY KEY (tenant_id, job_id, attempt),
  UNIQUE (tenant_id, job_id, lease_id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES pool_jobs (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  CHECK ((ended_at IS NULL) = (ended_as IS NULL)),
  CHECK ((renewals = 0) = (last_renewed_at IS NULL))
);
CREATE INDEX pool_job_attempts_run ON pool_job_attempts (tenant_id, run_id, job_id, attempt)
  WHERE run_id IS NOT NULL;

-- Identity never changes; the granted deadline and renewals only grow; an ended lease is final.
CREATE FUNCTION pool_job_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.job_id, NEW.run_id, NEW.attempt, NEW.lease_id,
      NEW.leased_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.pool_id, OLD.job_id, OLD.run_id,
                       OLD.attempt, OLD.lease_id, OLD.leased_at) THEN
    RAISE EXCEPTION 'a pool job attempt keeps its job and lease' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.ended_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'an ended pool job attempt cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.granted_until < OLD.granted_until OR NEW.renewals < OLD.renewals THEN
    RAISE EXCEPTION 'a granted lease deadline only moves forward' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pool_job_attempts_guard BEFORE UPDATE ON pool_job_attempts
  FOR EACH ROW EXECUTE FUNCTION pool_job_attempt_guard();
CREATE TRIGGER pool_job_attempts_no_delete BEFORE DELETE ON pool_job_attempts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
REVOKE ALL ON FUNCTION pool_job_attempt_guard() FROM PUBLIC;

CREATE TABLE pool_job_stop_reports (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  job_id uuid NOT NULL,
  attempt integer NOT NULL,
  lease_id uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN ('lease_expired','renewal_refused')),
  confirmed_until timestamptz,
  mutations jsonb NOT NULL CHECK (jsonb_typeof(mutations) = 'array'
                                  AND jsonb_array_length(mutations) <= 20
                                  AND octet_length(mutations::text) <= 4096),
  worker_version text CHECK (length(worker_version) BETWEEN 1 AND 100),
  lease_held_at_receipt boolean NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, job_id, attempt),
  FOREIGN KEY (tenant_id, job_id, attempt) REFERENCES pool_job_attempts (tenant_id, job_id, attempt),
  FOREIGN KEY (tenant_id, job_id, lease_id) REFERENCES pool_job_attempts (tenant_id, job_id, lease_id)
);
CREATE TRIGGER pool_job_stop_reports_immutable BEFORE UPDATE OR DELETE ON pool_job_stop_reports
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE pool_job_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE pool_job_stop_reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pool_job_attempts FROM PUBLIC, app_runtime, aicos_worker;
REVOKE ALL ON pool_job_stop_reports FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY pool_job_attempts_runtime ON pool_job_attempts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY pool_job_stop_reports_runtime ON pool_job_stop_reports FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT ON pool_job_attempts, pool_job_stop_reports TO app_runtime;
-- Written only by the trigger below and the stop-report definer, under their own setting.
CREATE POLICY pool_job_attempts_definer ON pool_job_attempts FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'pool-attempts')
  WITH CHECK (current_setting('app.definer', true) = 'pool-attempts');
CREATE POLICY pool_job_stop_reports_definer ON pool_job_stop_reports FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'pool-attempts')
  WITH CHECK (current_setting('app.definer', true) = 'pool-attempts');

-- Open leases at migration time: their current attempt, so what follows is recorded.
INSERT INTO pool_job_attempts (tenant_id, company_id, pool_id, job_id, run_id, attempt, lease_id,
                               leased_at, granted_until)
SELECT j.tenant_id, j.company_id, j.pool_id, j.id, j.run_id, j.attempts, j.lease_id,
       j.leased_at, j.lease_expires_at
  FROM pool_jobs j
 WHERE j.status = 'leased' AND j.lease_id IS NOT NULL AND j.attempts BETWEEN 1 AND 3;

ALTER TABLE pool_job_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE pool_job_stop_reports FORCE ROW LEVEL SECURITY;

/*
 * Records every lease of a pool job as it happens: a new lease (another attempt), a renewal the
 * platform granted (same lease, later expiry) and how a lease ended. Runs as the owner whatever
 * role changed the job, under its own definer setting, and restores the caller's setting.
 */
CREATE FUNCTION pool_job_attempt_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
BEGIN
  IF TG_OP = 'UPDATE'
     AND NOT (NEW.status IS DISTINCT FROM OLD.status OR NEW.lease_id IS DISTINCT FROM OLD.lease_id
              OR NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at) THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.definer', 'pool-attempts', true);
  IF TG_OP = 'UPDATE' AND OLD.status = 'leased' AND OLD.lease_id IS NOT NULL
     AND (NEW.status <> 'leased' OR NEW.lease_id IS DISTINCT FROM OLD.lease_id) THEN
    UPDATE public.pool_job_attempts a
       SET ended_as = CASE NEW.status WHEN 'completed' THEN 'completed' WHEN 'failed' THEN 'failed'
                                      WHEN 'cancelled' THEN 'cancelled' ELSE 'lease_ran_out' END,
           ended_at = CASE WHEN NEW.status IN ('completed','failed','cancelled') THEN now()
                           ELSE LEAST(OLD.lease_expires_at, now()) END
     WHERE a.tenant_id = OLD.tenant_id AND a.job_id = OLD.id AND a.lease_id = OLD.lease_id
       AND a.ended_at IS NULL;
  END IF;
  IF NEW.status = 'leased' AND NEW.lease_id IS NOT NULL AND NEW.attempts BETWEEN 1 AND 3 THEN
    IF TG_OP = 'INSERT' OR OLD.status <> 'leased' OR NEW.lease_id IS DISTINCT FROM OLD.lease_id THEN
      INSERT INTO public.pool_job_attempts (tenant_id, company_id, pool_id, job_id, run_id, attempt,
                                            lease_id, leased_at, granted_until)
      VALUES (NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.id, NEW.run_id, NEW.attempts,
              NEW.lease_id, coalesce(NEW.leased_at, now()), NEW.lease_expires_at)
      ON CONFLICT DO NOTHING;
    ELSIF NEW.lease_expires_at > OLD.lease_expires_at THEN
      UPDATE public.pool_job_attempts a
         SET granted_until = NEW.lease_expires_at, renewals = a.renewals + 1, last_renewed_at = now()
       WHERE a.tenant_id = NEW.tenant_id AND a.job_id = NEW.id AND a.lease_id = NEW.lease_id
         AND a.ended_at IS NULL AND a.granted_until < NEW.lease_expires_at;
    END IF;
  END IF;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pool_job_attempt_record() FROM PUBLIC;
CREATE TRIGGER pool_jobs_attempts AFTER INSERT OR UPDATE ON pool_jobs
  FOR EACH ROW EXECUTE FUNCTION pool_job_attempt_record();

ALTER TABLE pool_jobs FORCE ROW LEVEL SECURITY;

/*
 * A private worker's report that it stopped working on one attempt of one of its pool's jobs
 * (identified by that attempt's lease id). Outcomes: recorded, duplicate (one already stands for
 * the attempt; nothing changes), not_found (no such attempt of this pool), invalid (malformed
 * arguments). No row: unknown, malformed or revoked token. Never changes the job or its lease.
 */
CREATE FUNCTION auth.worker_pool_job_stopped(p_token_sha256 text, p_job_id uuid, p_lease_id uuid,
    p_reason text, p_confirmed_until timestamptz, p_mutations jsonb, p_version text)
  RETURNS TABLE (pool_id uuid, outcome text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_pool uuid;
  v_tenant uuid;
  v_company uuid;
  v_attempt integer;
  v_held boolean;
  v_n integer;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^sha256:[0-9a-f]{64}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'pool-jobs', true);
  SELECT p.id, p.tenant_id INTO v_pool, v_tenant FROM public.worker_pools p
   WHERE p.token_sha256 = p_token_sha256 AND p.status = 'active';
  IF v_pool IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN;
  END IF;
  IF p_reason IS NULL OR p_reason NOT IN ('lease_expired','renewal_refused')
     OR p_mutations IS NULL OR jsonb_typeof(p_mutations) <> 'array'
     OR jsonb_array_length(p_mutations) > 20
     OR (p_version IS NOT NULL AND length(p_version) NOT BETWEEN 1 AND 100)
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_mutations) m(v)
                 WHERE jsonb_typeof(m.v) <> 'object'
                    OR (SELECT count(*) FROM jsonb_object_keys(m.v)) <> 2
                    OR m.v->>'method' IS NULL
                    OR m.v->>'method' NOT IN ('treeWithChanges','commitToNewBranch',
                                              'openPullRequest','mergePullRequest')
                    OR jsonb_typeof(m.v->'acknowledged') IS DISTINCT FROM 'boolean') THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT v_pool, 'invalid'::text;
    RETURN;
  END IF;
  SELECT (j.status = 'leased' AND j.lease_id = p_lease_id AND j.lease_expires_at > now())
    INTO v_held
    FROM public.pool_jobs j
   WHERE j.id = p_job_id AND j.tenant_id = v_tenant AND j.pool_id = v_pool;
  PERFORM set_config('app.definer', 'pool-attempts', true);
  SELECT a.attempt, a.company_id INTO v_attempt, v_company FROM public.pool_job_attempts a
   WHERE a.tenant_id = v_tenant AND a.pool_id = v_pool AND a.job_id = p_job_id
     AND a.lease_id = p_lease_id;
  IF v_attempt IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN QUERY SELECT v_pool, 'not_found'::text;
    RETURN;
  END IF;
  INSERT INTO public.pool_job_stop_reports (tenant_id, company_id, pool_id, job_id, attempt,
      lease_id, reason, confirmed_until, mutations, worker_version, lease_held_at_receipt)
  VALUES (v_tenant, v_company, v_pool, p_job_id, v_attempt, p_lease_id, p_reason,
          p_confirmed_until, p_mutations, p_version, coalesce(v_held, false))
  ON CONFLICT (tenant_id, job_id, attempt) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('app.definer', '', true);
  RETURN QUERY SELECT v_pool, CASE WHEN v_n = 1 THEN 'recorded' ELSE 'duplicate' END;
END $$;
REVOKE ALL ON FUNCTION auth.worker_pool_job_stopped(text, uuid, uuid, text, timestamptz, jsonb, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_pool_job_stopped(text, uuid, uuid, text, timestamptz, jsonb, text)
  TO app_runtime;
`.execute(db);
}
