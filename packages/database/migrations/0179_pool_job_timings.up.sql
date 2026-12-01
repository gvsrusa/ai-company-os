/**
 * ADR-0196: durable phase timings of private pool jobs (W1; the baseline part of 1d).
 *
 * What `pool_jobs` (0030 and later) and `pool_job_attempts` (0145) already record: when a job was
 * queued (`created_at`), each lease (`leased_at`, last granted deadline, renewals granted, how it
 * ended) and when the job finished (`finished_at`). What was missing, and is added here:
 *
 * - `pool_job_phases`: one append-only row per phase of a pool job, in the order the platform saw
 *   them: queued, leased (per attempt), renewed, renewal_refused, lease_ran_out, completed, failed,
 *   expired, cancelled, worker_stopped, pickup_timeout and observed (the hosted activity that waits
 *   for the job noticed it had finished). Every row carries the job id and attempt (the stable
 *   effect id), the run and the run's correlation id (copied by the database from
 *   `agent_runs.correlation_id`, never from a caller), so one path can be joined from the database
 *   alone after any restart.
 * - Who observed each phase: `observer` is `pool_api` (the platform, while serving a pool
 *   worker's request through the pool-token definers), `hosted_activity` (the platform worker that
 *   waits for the job) or `platform` (any other platform path, e.g. a member cancelling a run).
 *   `source` is `platform` for the platform's own observation or `worker` for a worker's claim;
 *   only a worker's claim may carry `worker_reported_at` (a worker clock, kept apart from the
 *   server's `at`). Every `at` is the database's clock.
 * - `duration_ms` (server clock): `leased` = pickup wait (since the job was queued or its last
 *   lease ran out); `completed`/`failed`/`lease_ran_out`/`cancelled` of a lease = lease held;
 *   `pickup_timeout` = pickup wait; `observed` = completion-observation lag (since `finished_at`).
 *   `observed` also records how many poll transactions the hosted activity made (`polls`).
 * - Writers: a trigger on `pool_jobs` (every path that queues, leases, renews, answers,
 *   re-queues, expires or cancels a job), a trigger on `pool_job_stop_reports`, and two
 *   definers: `auth.pool_job_observed` (the run-bound platform worker, for its own run's job only)
 *   and `auth.worker_pool_renewal_refused` (the API after a refused renewal; a pool token's own
 *   job only, once per attempt). Nobody updates or deletes a row.
 * - Members read their tenant's rows (tenant + active membership).
 * - `auth.pool_job_phase_metrics()`: aggregate histograms and counters by job kind and a bounded
 *   detail (no tenant, job or run ids) and the number of hosted activity slots waiting on private
 *   jobs, for the API's /metrics.
 *
 * Jobs created before this migration have no phases (their history starts here).
 */
-- The FKs are declared on an empty table, but the referenced tables are FORCE RLS; relaxed for the
-- owner inside this migration's transaction only (0105, 0145, 0177).
ALTER TABLE pool_jobs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_pools NO FORCE ROW LEVEL SECURITY;

CREATE TABLE pool_job_phases (
  id bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  job_id uuid NOT NULL,
  run_id uuid,
  correlation_id uuid,
  kind text NOT NULL CHECK (length(kind) BETWEEN 1 AND 40),
  phase text NOT NULL CHECK (phase IN ('queued','leased','renewed','renewal_refused','lease_ran_out',
                                       'completed','failed','expired','cancelled','worker_stopped',
                                       'pickup_timeout','observed')),
  attempt integer CHECK (attempt BETWEEN 1 AND 3),
  lease_id uuid,
  at timestamptz NOT NULL,
  observer text NOT NULL CHECK (observer IN ('pool_api','hosted_activity','platform')),
  source text NOT NULL CHECK (source IN ('platform','worker')),
  duration_ms bigint CHECK (duration_ms >= 0),
  worker_reported_at timestamptz,
  detail text CHECK (detail ~ '^[a-z_]{1,40}$'),
  polls integer CHECK (polls >= 0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES pool_jobs (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  -- A worker's clock is never presented as the platform's.
  CHECK (worker_reported_at IS NULL OR source = 'worker'),
  CHECK ((source = 'worker') = (phase = 'worker_stopped')),
  CHECK ((polls IS NOT NULL) <= (phase = 'observed'))
);
CREATE INDEX pool_job_phases_run ON pool_job_phases (tenant_id, run_id, job_id, at, id)
  WHERE run_id IS NOT NULL;
CREATE INDEX pool_job_phases_job ON pool_job_phases (tenant_id, job_id, phase, at);
-- Once per job (or per attempt): repeated deliveries of the same observation are ignored.
CREATE UNIQUE INDEX pool_job_phases_once ON pool_job_phases (tenant_id, job_id, phase)
  WHERE phase IN ('queued','observed','pickup_timeout');
-- A refusal for a lease id that names none of the job's attempts counts as attempt 0 (once).
CREATE UNIQUE INDEX pool_job_phases_refused_once
  ON pool_job_phases (tenant_id, job_id, coalesce(attempt, 0))
  WHERE phase = 'renewal_refused';
-- The hosted-activity gauge counts recently finished run jobs.
CREATE INDEX pool_jobs_recently_finished ON pool_jobs (finished_at)
  WHERE run_id IS NOT NULL AND status IN ('completed','failed','expired');

ALTER TABLE pool_jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE worker_pools FORCE ROW LEVEL SECURITY;

CREATE TRIGGER pool_job_phases_immutable BEFORE UPDATE OR DELETE ON pool_job_phases
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE pool_job_phases ENABLE ROW LEVEL SECURITY;
ALTER TABLE pool_job_phases FORCE ROW LEVEL SECURITY;
REVOKE ALL ON pool_job_phases FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY pool_job_phases_runtime ON pool_job_phases FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT ON pool_job_phases TO app_runtime;
-- Written only by the triggers and definers of this migration, under their own setting.
CREATE POLICY pool_job_phases_definer ON pool_job_phases FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'pool-phases')
  WITH CHECK (current_setting('app.definer', true) = 'pool-phases');
-- What the writers read: the job (definers that start from an id), the run's correlation id.
CREATE POLICY pool_jobs_phases_read ON pool_jobs FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'pool-phases');
CREATE POLICY agent_runs_pool_phases ON agent_runs FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'pool-phases');

-- Appends one phase (callers: the owner's triggers and definers below). The correlation id is
-- the run's own, read here; nothing a caller supplies becomes one.
CREATE FUNCTION public.pool_job_phase_add(p_tenant uuid, p_company uuid, p_pool uuid, p_job uuid,
    p_run uuid, p_kind text, p_phase text, p_attempt integer, p_lease uuid, p_at timestamptz,
    p_observer text, p_source text, p_duration interval, p_detail text, p_polls integer,
    p_worker_at timestamptz)
  RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.definer', true), '');
BEGIN
  PERFORM set_config('app.definer', 'pool-phases', true);
  INSERT INTO public.pool_job_phases (tenant_id, company_id, pool_id, job_id, run_id, correlation_id,
      kind, phase, attempt, lease_id, at, observer, source, duration_ms, worker_reported_at, detail,
      polls)
  VALUES (p_tenant, p_company, p_pool, p_job, p_run,
          (SELECT r.correlation_id FROM public.agent_runs r WHERE r.tenant_id = p_tenant AND r.id = p_run),
          p_kind, p_phase, nullif(p_attempt, 0), p_lease, p_at, p_observer, p_source,
          CASE WHEN p_duration IS NOT NULL
               THEN greatest(0, round(extract(epoch FROM p_duration) * 1000))::bigint END,
          p_worker_at, p_detail, p_polls)
  ON CONFLICT DO NOTHING;
  PERFORM set_config('app.definer', v_prev, true);
END $$;
REVOKE ALL ON FUNCTION public.pool_job_phase_add(uuid, uuid, uuid, uuid, uuid, text, text, integer,
  uuid, timestamptz, text, text, interval, text, integer, timestamptz) FROM PUBLIC;

-- When the job last started waiting for a worker: its last lease that ran out, else its creation.
CREATE FUNCTION public.pool_job_waiting_since(p_tenant uuid, p_job uuid, p_created timestamptz)
  RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  v_at timestamptz;
BEGIN
  PERFORM set_config('app.definer', 'pool-phases', true);
  SELECT max(p.at) INTO v_at FROM public.pool_job_phases p
   WHERE p.tenant_id = p_tenant AND p.job_id = p_job AND p.phase = 'lease_ran_out';
  PERFORM set_config('app.definer', v_prev, true);
  RETURN coalesce(v_at, p_created);
END $$;
REVOKE ALL ON FUNCTION public.pool_job_waiting_since(uuid, uuid, timestamptz) FROM PUBLIC;

/*
 * Records the phases of every change of a pool job, whatever role made it. The observer is the
 * pool-token definers (`app.definer` = 'pool-jobs': the API serving a pool worker), the run-bound
 * platform worker (session role aicos_worker) or another platform path.
 */
CREATE FUNCTION pool_job_phase_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  v_observer text;
  v_now timestamptz := now();
  v_end timestamptz;
  v_from timestamptz;
BEGIN
  IF TG_OP = 'UPDATE'
     AND NOT (NEW.status IS DISTINCT FROM OLD.status OR NEW.lease_id IS DISTINCT FROM OLD.lease_id
              OR NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at) THEN
    RETURN NULL;
  END IF;
  v_observer := CASE WHEN v_prev = 'pool-jobs' THEN 'pool_api'
                     WHEN session_user::text = 'aicos_worker' THEN 'hosted_activity'
                     ELSE 'platform' END;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'queued' THEN
      PERFORM public.pool_job_phase_add(NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.id,
        NEW.run_id, NEW.kind, 'queued', NULL, NULL, NEW.created_at, v_observer, 'platform', NULL,
        NULL, NULL, NULL);
    END IF;
    RETURN NULL;
  END IF;
  -- How the previous lease ended.
  IF OLD.status = 'leased' AND (NEW.status <> 'leased' OR NEW.lease_id IS DISTINCT FROM OLD.lease_id) THEN
    IF NEW.status IN ('completed','failed','cancelled') THEN
      v_end := v_now;
    ELSE
      v_end := least(OLD.lease_expires_at, v_now);
    END IF;
    PERFORM public.pool_job_phase_add(OLD.tenant_id, OLD.company_id, OLD.pool_id, OLD.id,
      OLD.run_id, OLD.kind,
      CASE WHEN NEW.status IN ('completed','failed','cancelled') THEN NEW.status ELSE 'lease_ran_out' END,
      OLD.attempts, OLD.lease_id, v_end, v_observer, 'platform', v_end - OLD.leased_at, NULL, NULL,
      NULL);
  ELSIF OLD.status = 'queued' AND NEW.status = 'cancelled' THEN
    PERFORM public.pool_job_phase_add(NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.id,
      NEW.run_id, NEW.kind, 'cancelled', NULL, NULL, v_now, v_observer, 'platform', NULL, NULL,
      NULL, NULL);
  END IF;
  IF NEW.status = 'expired' AND OLD.status <> 'expired' THEN
    PERFORM public.pool_job_phase_add(NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.id,
      NEW.run_id, NEW.kind, 'expired', NULL, NULL, v_now, v_observer, 'platform', NULL,
      CASE NEW.error_type WHEN 'PoolJobExpired' THEN 'lease_limit'
                          WHEN 'PoolJobLeaseLost' THEN 'lease_lost'
                          ELSE 'deadline' END,
      NULL, NULL);
  END IF;
  IF NEW.status = 'leased' AND (OLD.status <> 'leased' OR NEW.lease_id IS DISTINCT FROM OLD.lease_id) THEN
    v_from := CASE WHEN OLD.status = 'leased' THEN least(OLD.lease_expires_at, v_now)
                   ELSE public.pool_job_waiting_since(NEW.tenant_id, NEW.id, NEW.created_at) END;
    PERFORM public.pool_job_phase_add(NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.id,
      NEW.run_id, NEW.kind, 'leased', NEW.attempts, NEW.lease_id, v_now, v_observer, 'platform',
      v_now - v_from, NULL, NULL, NULL);
  ELSIF NEW.status = 'leased' AND OLD.status = 'leased' AND NEW.lease_id = OLD.lease_id
        AND NEW.lease_expires_at > OLD.lease_expires_at THEN
    PERFORM public.pool_job_phase_add(NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.id,
      NEW.run_id, NEW.kind, 'renewed', NEW.attempts, NEW.lease_id, v_now, v_observer, 'platform',
      NULL, NULL, NULL, NULL);
  END IF;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pool_job_phase_record() FROM PUBLIC;
CREATE TRIGGER pool_jobs_phases AFTER INSERT OR UPDATE ON pool_jobs
  FOR EACH ROW EXECUTE FUNCTION pool_job_phase_record();

-- A worker's stop report: the platform received it (`at`); what the worker says it had confirmed
-- is the worker's own clock (`worker_reported_at`).
CREATE FUNCTION pool_job_stop_phase_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  v_job record;
BEGIN
  PERFORM set_config('app.definer', 'pool-phases', true);
  SELECT j.run_id, j.kind INTO v_job FROM public.pool_jobs j
   WHERE j.tenant_id = NEW.tenant_id AND j.id = NEW.job_id;
  PERFORM public.pool_job_phase_add(NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.job_id,
    v_job.run_id, v_job.kind, 'worker_stopped', NEW.attempt, NEW.lease_id, NEW.received_at,
    'pool_api', 'worker', NULL, NEW.reason, NULL, NEW.confirmed_until);
  PERFORM set_config('app.definer', v_prev, true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION pool_job_stop_phase_record() FROM PUBLIC;
CREATE TRIGGER pool_job_stop_reports_phases AFTER INSERT ON pool_job_stop_reports
  FOR EACH ROW EXECUTE FUNCTION pool_job_stop_phase_record();

/*
 * The run-bound platform worker records what it observed about its own run's job: `observed`
 * (the job had finished when it looked; once per job) or `pickup_timeout` (no worker leased the
 * queued job in time; `detail` passed_over: a worker of an incompatible release skipped it,
 * no_worker: nobody took it). Times are the database's. False: nothing recorded.
 */
CREATE FUNCTION auth.pool_job_observed(p_job_id uuid, p_phase text, p_polls integer, p_detail text)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_job record;
  v_now timestamptz := now();
  v_n integer;
BEGIN
  IF p_job_id IS NULL OR p_phase IS NULL OR p_phase NOT IN ('observed','pickup_timeout')
     OR p_polls IS NULL OR p_polls < 0
     OR (p_phase = 'pickup_timeout' AND (p_detail IS NULL OR p_detail NOT IN ('passed_over','no_worker')))
     OR auth.current_run_id() IS NULL THEN
    RETURN false;
  END IF;
  PERFORM set_config('app.definer', 'pool-phases', true);
  SELECT j.* INTO v_job FROM public.pool_jobs j
   WHERE j.id = p_job_id AND j.tenant_id = auth.current_tenant_id()
     AND j.run_id = auth.current_run_id();
  IF NOT FOUND OR (p_phase = 'observed' AND v_job.finished_at IS NULL)
     OR (p_phase = 'pickup_timeout' AND v_job.status <> 'queued') THEN
    PERFORM set_config('app.definer', '', true);
    RETURN false;
  END IF;
  IF p_phase = 'observed' THEN
    PERFORM public.pool_job_phase_add(v_job.tenant_id, v_job.company_id, v_job.pool_id, v_job.id,
      v_job.run_id, v_job.kind, 'observed', v_job.attempts, NULL, v_now, 'hosted_activity',
      'platform', v_now - v_job.finished_at, v_job.status, p_polls, NULL);
  ELSE
    PERFORM public.pool_job_phase_add(v_job.tenant_id, v_job.company_id, v_job.pool_id, v_job.id,
      v_job.run_id, v_job.kind, 'pickup_timeout', v_job.attempts, NULL, v_now, 'hosted_activity',
      'platform', v_now - public.pool_job_waiting_since(v_job.tenant_id, v_job.id, v_job.created_at),
      p_detail, NULL, NULL);
  END IF;
  PERFORM set_config('app.definer', 'pool-phases', true);
  SELECT count(*) INTO v_n FROM public.pool_job_phases p
   WHERE p.tenant_id = v_job.tenant_id AND p.job_id = v_job.id AND p.phase = p_phase;
  PERFORM set_config('app.definer', '', true);
  RETURN v_n > 0;
END $$;
REVOKE ALL ON FUNCTION auth.pool_job_observed(uuid, text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.pool_job_observed(uuid, text, integer, text) TO aicos_worker;

/*
 * A renewal the platform refused (the API calls this after auth.worker_pool_job_report answered
 * lease_lost, finished or cancelled). Only a job of the pool whose token matched, recorded once
 * per attempt; the lease id is kept only when it names one of that job's own attempts. Changes
 * nothing else. False: nothing recorded.
 */
CREATE FUNCTION auth.worker_pool_renewal_refused(p_token_sha256 text, p_job_id uuid,
    p_lease_id uuid, p_outcome text)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_pool uuid;
  v_tenant uuid;
  v_job record;
  v_attempt integer;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^sha256:[0-9a-f]{64}$' OR p_job_id IS NULL
     OR p_outcome IS NULL OR p_outcome NOT IN ('lease_lost','finished','cancelled') THEN
    RETURN false;
  END IF;
  PERFORM set_config('app.definer', 'pool-jobs', true);
  SELECT p.id, p.tenant_id INTO v_pool, v_tenant FROM public.worker_pools p
   WHERE p.token_sha256 = p_token_sha256 AND p.status = 'active';
  IF v_pool IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN false;
  END IF;
  SELECT j.* INTO v_job FROM public.pool_jobs j
   WHERE j.id = p_job_id AND j.tenant_id = v_tenant AND j.pool_id = v_pool;
  IF NOT FOUND THEN
    PERFORM set_config('app.definer', '', true);
    RETURN false;
  END IF;
  PERFORM set_config('app.definer', 'pool-attempts', true);
  SELECT a.attempt INTO v_attempt FROM public.pool_job_attempts a
   WHERE a.tenant_id = v_tenant AND a.job_id = p_job_id AND a.lease_id = p_lease_id;
  PERFORM public.pool_job_phase_add(v_job.tenant_id, v_job.company_id, v_job.pool_id, v_job.id,
    v_job.run_id, v_job.kind, 'renewal_refused', v_attempt,
    CASE WHEN v_attempt IS NOT NULL THEN p_lease_id END, now(), 'pool_api', 'platform', NULL,
    p_outcome, NULL, NULL);
  PERFORM set_config('app.definer', '', true);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION auth.worker_pool_renewal_refused(text, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_pool_renewal_refused(text, uuid, uuid, text) TO app_runtime;

/*
 * Aggregates for /metrics, across tenants: per (phase, job kind, detail) the number of phases,
 * how many carry a duration, their sum and cumulative bucket counts (upper bounds in ms: 50, 100,
 * 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000, 300000, 600000). Phase `slots` rows
 * are gauges: hosted activity slots waiting on private jobs, by state (queued, leased, or
 * finished in the last 60 s and not yet observed). No ids leave the function.
 */
CREATE FUNCTION auth.pool_job_phase_metrics()
  RETURNS TABLE (phase text, kind text, detail text, n bigint, timed bigint, sum_ms double precision,
                 buckets bigint[], polls bigint)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.definer', 'pool-phases', true);
  RETURN QUERY
    SELECT p.phase, p.kind, coalesce(p.detail, ''), count(*), count(p.duration_ms),
           coalesce(sum(p.duration_ms), 0)::double precision,
           ARRAY[count(*) FILTER (WHERE p.duration_ms <= 50),
                 count(*) FILTER (WHERE p.duration_ms <= 100),
                 count(*) FILTER (WHERE p.duration_ms <= 250),
                 count(*) FILTER (WHERE p.duration_ms <= 500),
                 count(*) FILTER (WHERE p.duration_ms <= 1000),
                 count(*) FILTER (WHERE p.duration_ms <= 2500),
                 count(*) FILTER (WHERE p.duration_ms <= 5000),
                 count(*) FILTER (WHERE p.duration_ms <= 10000),
                 count(*) FILTER (WHERE p.duration_ms <= 30000),
                 count(*) FILTER (WHERE p.duration_ms <= 60000),
                 count(*) FILTER (WHERE p.duration_ms <= 120000),
                 count(*) FILTER (WHERE p.duration_ms <= 300000),
                 count(*) FILTER (WHERE p.duration_ms <= 600000)]::bigint[],
           coalesce(sum(p.polls), 0)::bigint
      FROM public.pool_job_phases p
     GROUP BY p.phase, p.kind, coalesce(p.detail, '')
    UNION ALL
    SELECT 'slots', '', s.state, s.n, 0::bigint, 0::double precision, ARRAY[]::bigint[], 0::bigint
      FROM (SELECT 'queued'::text AS state, count(*) AS n FROM public.pool_jobs j
             WHERE j.status = 'queued'
            UNION ALL
            SELECT 'leased', count(*) FROM public.pool_jobs j WHERE j.status = 'leased'
            UNION ALL
            SELECT 'unobserved', count(*) FROM public.pool_jobs j
             WHERE j.run_id IS NOT NULL AND j.status IN ('completed','failed','expired')
               AND j.finished_at > now() - interval '60 seconds'
               AND NOT EXISTS (SELECT 1 FROM public.pool_job_phases p
                                WHERE p.tenant_id = j.tenant_id AND p.job_id = j.id
                                  AND p.phase IN ('observed','pickup_timeout'))) s;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.pool_job_phase_metrics() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.pool_job_phase_metrics() TO app_runtime;
