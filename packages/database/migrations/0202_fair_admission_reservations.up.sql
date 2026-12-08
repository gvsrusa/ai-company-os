/**
 * ADR-0221: fair admission of distinct tasks and aggregate reservation of unattended spend.
 *
 * Every task run passes one admission claim before its workflow is started (direct starts, plan
 * launches, runs authorized in advance, review children, mandate wakes and recovered dispatches all
 * reach the same `Dispatcher::decide`). The claim records one logical request per run and either
 * admits it (an execution slot, and for unattended work a spend envelope), queues it for capacity,
 * holds it behind a fence or an exhausted budget, or expires it at its deadline.
 *
 * - `company_admission_limits`: the owner's authorization of unattended paid work for one company.
 *   Absent, expired or zero means **$0**. At most $1 per occurrence and $10 per rolling 24 h, with
 *   an expiry. Written only through `auth.admission_limits_set` (owner, compare-and-set on
 *   `version`); every change is a new version.
 * - `admission_requests`: one row per run (unique per run and per occurrence key). `received_at`
 *   is the original request (the run's creation), `queued_at` the accepted queue entry,
 *   `deadline_at` when a waiting request expires. States queued | held > admitted | expired |
 *   settled; admitted > settled | reconciliation_required > settled.
 * - `admission_reservations`: per request one `slot` (an execution slot, counted while `admitted`
 *   and before `lease_until`, the workflow's own execution timeout) and, for unattended work, one
 *   `spend` envelope in integer microdollars. `outstanding_micros` tracks the run's held and
 *   ambiguous provider calls, `settled_micros` its settled calls; each provider call is counted
 *   once by the triggers on `model_spend_reservations` (its own state machine is final).
 * - Lock order: company row FOR SHARE (as the pause guard), then the company spend lock
 *   `aicos-admission-spend:<company>`, then the deployment capacity lock `aicos-admission`.
 *   A provider call takes the run lock (`auth.model_spend_reserve`), then the company spend lock.
 *   Settlement takes only row locks. No path takes them in another order.
 * - Capacity is one pool per deployment (the API passes capacity and headroom): a request is
 *   admitted when fewer than capacity - headroom slots are in use, or when its tenant uses fewer
 *   than `headroom` slots and any slot is free (headroom for tenants that are not bursting). The scheduler claims waiting
 *   requests across tenants in rotation (fewest slots in use first, then the oldest request).
 * - RLS: ENABLE + FORCE on all three tables. app_runtime reads its active tenant only; it writes
 *   nothing directly. The definer functions see rows only while `app.definer = 'admission'`.
 *   aicos_worker has no privilege: its provider calls are checked and counted by the triggers.
 */

-- ------------------------------------------------------------------ owner limits
CREATE TABLE company_admission_limits (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  per_occurrence_micros bigint NOT NULL CHECK (per_occurrence_micros BETWEEN 0 AND 1000000),
  rolling_24h_micros bigint NOT NULL CHECK (rolling_24h_micros BETWEEN 0 AND 10000000),
  expires_at timestamptz NOT NULL,
  authorized_by uuid NOT NULL,
  authorized_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, company_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, authorized_by) REFERENCES memberships (tenant_id, user_id),
  CHECK (per_occurrence_micros <= rolling_24h_micros)
);
CREATE TRIGGER company_admission_limits_no_delete BEFORE DELETE ON company_admission_limits
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ requests
CREATE TABLE admission_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  run_id uuid NOT NULL,
  mandate_id uuid,
  parent_id uuid,
  occurrence_key text NOT NULL CHECK (length(occurrence_key) BETWEEN 1 AND 200),
  attended boolean NOT NULL,
  received_at timestamptz NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline_at timestamptz NOT NULL,
  admitted_at timestamptz,
  ended_at timestamptz,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- A scheduler's lease of a waiting request (counted as provisionally admitted until it ends).
  leased_until timestamptz,
  state text NOT NULL CHECK (state IN ('queued','held','admitted','expired','settled','reconciliation_required')),
  reason text CHECK (reason IN ('capacity','paused','fleet_stopped','budget_exhausted','mandate_exhausted',
                                'project_cap','parent_exhausted','deadline','unknown_outcome','run_ended')),
  bound text CHECK (bound IN ('none','unauthorized','occurrence','company','mandate','project','run','parent')),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, run_id),
  UNIQUE (tenant_id, occurrence_key),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id, run_id) REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, mandate_id) REFERENCES run_mandates (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, parent_id) REFERENCES agent_runs (tenant_id, company_id, id),
  CHECK (parent_id IS DISTINCT FROM run_id),
  CHECK ((state IN ('admitted','reconciliation_required')) <= (admitted_at IS NOT NULL)),
  CHECK (deadline_at > queued_at)
);
CREATE INDEX admission_requests_waiting ON admission_requests (tenant_id, queued_at)
  WHERE state IN ('queued','held');
CREATE INDEX admission_requests_company ON admission_requests (tenant_id, company_id, state);

CREATE FUNCTION admission_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.task_id, NEW.run_id, NEW.mandate_id,
      NEW.parent_id, NEW.occurrence_key, NEW.attended, NEW.received_at, NEW.queued_at, NEW.deadline_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.task_id, OLD.run_id,
      OLD.mandate_id, OLD.parent_id, OLD.occurrence_key, OLD.attended, OLD.received_at, OLD.queued_at,
      OLD.deadline_at) THEN
    RAISE EXCEPTION 'an admission request keeps its scope' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
       (OLD.state IN ('queued','held') AND NEW.state IN ('queued','held','admitted','expired','settled'))
    OR (OLD.state = 'admitted' AND NEW.state IN ('settled','reconciliation_required'))
    OR (OLD.state = 'reconciliation_required' AND NEW.state = 'settled')) THEN
    RAISE EXCEPTION 'an admission request may not move from % to %', OLD.state, NEW.state
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state IN ('expired','settled') AND (NEW.*) IS DISTINCT FROM (OLD.*) THEN
    RAISE EXCEPTION 'a % admission request is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION admission_request_guard() FROM PUBLIC;
CREATE TRIGGER admission_requests_guard BEFORE UPDATE ON admission_requests
  FOR EACH ROW EXECUTE FUNCTION admission_request_guard();
CREATE TRIGGER admission_requests_no_delete BEFORE DELETE ON admission_requests
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ reservations
CREATE TABLE admission_reservations (
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  resource_kind text NOT NULL CHECK (resource_kind IN ('slot','spend')),
  effect_key text NOT NULL CHECK (length(effect_key) BETWEEN 1 AND 200),
  slot_count integer NOT NULL DEFAULT 0 CHECK (slot_count BETWEEN 0 AND 1),
  reserved_micros bigint NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0),
  settled_micros bigint NOT NULL DEFAULT 0 CHECK (settled_micros >= 0),
  outstanding_micros bigint NOT NULL DEFAULT 0 CHECK (outstanding_micros >= 0),
  state text NOT NULL DEFAULT 'admitted' CHECK (state IN ('admitted','settled','reconciliation_required')),
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  settled_at timestamptz,
  PRIMARY KEY (tenant_id, request_id, resource_kind, effect_key),
  FOREIGN KEY (tenant_id, request_id) REFERENCES admission_requests (tenant_id, id),
  CHECK ((resource_kind = 'slot') = (slot_count = 1)),
  CHECK (resource_kind = 'spend' OR (reserved_micros = 0 AND settled_micros = 0 AND outstanding_micros = 0)),
  CHECK ((state = 'settled') = (settled_at IS NOT NULL))
);
-- One slot and at most one envelope per request.
CREATE UNIQUE INDEX admission_reservations_one_kind ON admission_reservations (tenant_id, request_id, resource_kind);
CREATE INDEX admission_reservations_active_slots ON admission_reservations (tenant_id)
  WHERE resource_kind = 'slot' AND state = 'admitted';

CREATE FUNCTION admission_reservation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.request_id, NEW.resource_kind, NEW.effect_key, NEW.slot_count,
      NEW.reserved_micros, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.request_id, OLD.resource_kind, OLD.effect_key,
      OLD.slot_count, OLD.reserved_micros, OLD.created_at) THEN
    RAISE EXCEPTION 'an admission reservation keeps its scope and amount' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = 'settled' THEN
    RAISE EXCEPTION 'a settled admission reservation is final' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = 'reconciliation_required' AND NEW.state = 'admitted' THEN
    RAISE EXCEPTION 'an admission reservation may not be admitted again' USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION admission_reservation_guard() FROM PUBLIC;
CREATE TRIGGER admission_reservations_guard BEFORE UPDATE ON admission_reservations
  FOR EACH ROW EXECUTE FUNCTION admission_reservation_guard();
CREATE TRIGGER admission_reservations_no_delete BEFORE DELETE ON admission_reservations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ RLS
ALTER TABLE company_admission_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_admission_limits FORCE ROW LEVEL SECURITY;
ALTER TABLE admission_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE admission_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE admission_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE admission_reservations FORCE ROW LEVEL SECURITY;

CREATE POLICY company_admission_limits_read ON company_admission_limits FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY admission_requests_read ON admission_requests FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY admission_reservations_read ON admission_reservations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));

CREATE POLICY company_admission_limits_definer ON company_admission_limits FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'admission')
  WITH CHECK (current_setting('app.definer', true) = 'admission');
CREATE POLICY admission_requests_definer ON admission_requests FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'admission')
  WITH CHECK (current_setting('app.definer', true) = 'admission');
CREATE POLICY admission_reservations_definer ON admission_reservations FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'admission')
  WITH CHECK (current_setting('app.definer', true) = 'admission');

REVOKE ALL ON company_admission_limits, admission_requests, admission_reservations
  FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT ON company_admission_limits, admission_requests, admission_reservations TO app_runtime;

-- ------------------------------------------------------------------ helpers
-- Committed unattended spend of one company: open envelopes in full, unresolved provider calls,
-- and settled spend of the last 24 h. Callers hold the company spend lock and app.definer.
CREATE FUNCTION admission_company_committed(p_tenant uuid, p_company uuid) RETURNS bigint
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN (SELECT coalesce(sum(CASE
           WHEN s.state = 'admitted' THEN greatest(s.reserved_micros, s.settled_micros + s.outstanding_micros)
           WHEN s.state = 'reconciliation_required' THEN s.settled_micros + s.outstanding_micros
           WHEN s.settled_at > clock_timestamp() - interval '24 hours' THEN s.settled_micros
           ELSE 0 END), 0)::bigint
    FROM public.admission_reservations s
    JOIN public.admission_requests r ON r.tenant_id = s.tenant_id AND r.id = s.request_id
   WHERE s.tenant_id = p_tenant AND r.company_id = p_company AND s.resource_kind = 'spend');
END $$;
REVOKE ALL ON FUNCTION admission_company_committed(uuid, uuid) FROM PUBLIC;

-- Spend actually incurred or still unresolved (not open envelopes), for the effect-time fence.
CREATE FUNCTION admission_company_used(p_tenant uuid, p_company uuid) RETURNS bigint
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN (SELECT coalesce(sum(CASE
           WHEN s.state <> 'settled' THEN s.settled_micros + s.outstanding_micros
           WHEN s.settled_at > clock_timestamp() - interval '24 hours' THEN s.settled_micros
           ELSE 0 END), 0)::bigint
    FROM public.admission_reservations s
    JOIN public.admission_requests r ON r.tenant_id = s.tenant_id AND r.id = s.request_id
   WHERE s.tenant_id = p_tenant AND r.company_id = p_company AND s.resource_kind = 'spend');
END $$;
REVOKE ALL ON FUNCTION admission_company_used(uuid, uuid) FROM PUBLIC;

-- ------------------------------------------------------------------ the admission claim
/*
 * Called by the API in the run's tenant transaction (the person who started it, or the tenant's
 * service principal on recovery), after it took the company row FOR SHARE and the company spend
 * lock and computed the spend envelope from its own tenant's rows. Records the request once and
 * decides it under the deployment capacity lock. Returns only this request's disposition: no
 * other tenant's counts, labels or positions.
 */
CREATE FUNCTION auth.admission_decide(
  p_company uuid, p_project uuid, p_task uuid, p_run uuid, p_mandate uuid, p_parent uuid,
  p_attended boolean, p_received timestamptz, p_envelope bigint, p_bound text, p_hold text,
  p_capacity integer, p_headroom integer, p_deadline_seconds integer, p_slot_seconds integer)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := auth.current_tenant_id();
  v_req public.admission_requests%ROWTYPE;
  v_total bigint; v_mine bigint; v_now timestamptz := clock_timestamp();
  v_admit boolean;
BEGIN
  IF v_tenant IS NULL OR NOT auth.is_active_member() THEN
    RAISE EXCEPTION 'admission needs an active member of the run''s tenant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_capacity IS NULL OR p_capacity NOT BETWEEN 1 AND 100000 OR p_headroom IS NULL
     OR p_headroom < 0 OR p_headroom >= p_capacity OR p_deadline_seconds NOT BETWEEN 1 AND 2592000
     OR p_slot_seconds NOT BETWEEN 1 AND 2592000 OR p_envelope < 0 THEN
    RAISE EXCEPTION 'invalid admission parameters' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'admission', true);
  SELECT * INTO v_req FROM public.admission_requests
   WHERE tenant_id = v_tenant AND run_id = p_run FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.admission_requests (tenant_id, company_id, project_id, task_id, run_id, mandate_id,
        parent_id, occurrence_key, attended, received_at, queued_at, deadline_at, state, checked_at)
      VALUES (v_tenant, p_company, p_project, p_task, p_run, p_mandate, p_parent, 'run:' || p_run::text,
        p_attended, least(p_received, v_now), v_now,
        v_now + make_interval(secs => p_deadline_seconds), 'queued', v_now)
      ON CONFLICT DO NOTHING
      RETURNING * INTO v_req;
    IF v_req.id IS NULL THEN
      SELECT * INTO v_req FROM public.admission_requests
       WHERE tenant_id = v_tenant AND run_id = p_run FOR UPDATE;
    END IF;
  END IF;
  IF v_req.state IN ('queued','held') THEN
    IF v_now >= v_req.deadline_at THEN
      UPDATE public.admission_requests SET state = 'expired', reason = 'deadline', checked_at = v_now, leased_until = NULL,
             ended_at = v_now
       WHERE id = v_req.id RETURNING * INTO v_req;
    ELSIF p_hold IS NOT NULL THEN
      UPDATE public.admission_requests SET state = 'held', reason = p_hold, bound = p_bound, checked_at = v_now, leased_until = NULL
       WHERE id = v_req.id RETURNING * INTO v_req;
    ELSE
      PERFORM pg_advisory_xact_lock(hashtextextended('aicos-admission', 0));
      SELECT count(*) FILTER (WHERE true), count(*) FILTER (WHERE s.tenant_id = v_tenant)
        INTO v_total, v_mine
        FROM public.admission_reservations s
       WHERE s.resource_kind = 'slot' AND s.state = 'admitted'
         AND (s.lease_until IS NULL OR s.lease_until > v_now);
      v_admit := v_total < p_capacity - p_headroom OR (v_mine < p_headroom AND v_total < p_capacity);
      IF v_admit THEN
        INSERT INTO public.admission_reservations (tenant_id, request_id, resource_kind, effect_key, slot_count, lease_until)
          VALUES (v_tenant, v_req.id, 'slot', 'slot', 1, v_now + make_interval(secs => p_slot_seconds));
        IF NOT v_req.attended THEN
          INSERT INTO public.admission_reservations (tenant_id, request_id, resource_kind, effect_key, reserved_micros)
            VALUES (v_tenant, v_req.id, 'spend', 'spend', p_envelope);
        END IF;
        UPDATE public.admission_requests SET state = 'admitted', reason = NULL, bound = p_bound,
               admitted_at = v_now, checked_at = v_now, leased_until = NULL
         WHERE id = v_req.id RETURNING * INTO v_req;
      ELSE
        UPDATE public.admission_requests SET state = 'queued', reason = 'capacity', checked_at = v_now, leased_until = NULL
         WHERE id = v_req.id RETURNING * INTO v_req;
      END IF;
    END IF;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN jsonb_build_object(
    'requestId', v_req.id, 'state', v_req.state, 'reason', v_req.reason, 'bound', v_req.bound,
    'deadlineAt', to_char(v_req.deadline_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'reservedMicros', (SELECT s.reserved_micros FROM public.admission_reservations s
                        WHERE s.tenant_id = v_tenant AND s.request_id = v_req.id AND s.resource_kind = 'spend'));
END $$;
REVOKE ALL ON FUNCTION auth.admission_decide(uuid, uuid, uuid, uuid, uuid, uuid, boolean, timestamptz,
  bigint, text, text, integer, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.admission_decide(uuid, uuid, uuid, uuid, uuid, uuid, boolean, timestamptz,
  bigint, text, text, integer, integer, integer, integer) TO app_runtime;

/*
 * The scheduler: leases waiting requests across tenants in rotation and claims their pending
 * dispatches. Under the capacity lock it simulates admission in turn order (the tenant with the
 * fewest slots in use, or leased to a scheduler, first; then the oldest request), so it leases at
 * most what could be admitted now, plus every request past its deadline (so it expires visibly).
 * A leased request is counted as provisionally admitted by a concurrent scheduler until its lease
 * runs out. Each claimed dispatch is then decided under its own tenant's service principal through
 * `auth.admission_decide`. Returns ids only.
 */
CREATE FUNCTION auth.admission_claim(p_limit integer, p_capacity integer, p_headroom integer, p_lease_ms integer)
  RETURNS TABLE (tenant_id uuid, run_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_token uuid := gen_random_uuid(); v_now timestamptz := clock_timestamp();
  v_until timestamptz;
  v_total bigint := 0; v_busy jsonb := '{}'::jsonb; v_n bigint;
  v_ids uuid[] := '{}'; v_reqs uuid[] := '{}'; rec record;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_capacity IS NULL OR p_capacity NOT BETWEEN 1 AND 100000
     OR p_headroom IS NULL OR p_headroom < 0 OR p_headroom >= p_capacity
     OR p_lease_ms IS NULL OR p_lease_ms NOT BETWEEN 100 AND 3600000 THEN
    RAISE EXCEPTION 'invalid admission claim parameters' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_until := v_now + make_interval(secs => p_lease_ms / 1000.0);
  PERFORM set_config('app.definer', 'admission', true);
  PERFORM pg_advisory_xact_lock(hashtextextended('aicos-admission', 0));
  FOR rec IN
    SELECT b.tenant_id, count(*) AS n FROM (
      SELECT s.tenant_id FROM public.admission_reservations s
       WHERE s.resource_kind = 'slot' AND s.state = 'admitted' AND (s.lease_until IS NULL OR s.lease_until > v_now)
      UNION ALL
      SELECT r.tenant_id FROM public.admission_requests r
       WHERE r.state = 'queued' AND r.leased_until > v_now
    ) b GROUP BY b.tenant_id
  LOOP
    v_busy := v_busy || jsonb_build_object(rec.tenant_id::text, rec.n);
    v_total := v_total + rec.n;
  END LOOP;
  FOR rec IN
    WITH waiting AS (
      SELECT r.id, r.tenant_id, r.run_id, r.queued_at, r.deadline_at <= v_now AS overdue,
             row_number() OVER (PARTITION BY r.tenant_id ORDER BY r.queued_at, r.id) AS turn
        FROM public.admission_requests r
       WHERE r.state IN ('queued','held') AND (r.leased_until IS NULL OR r.leased_until <= v_now)
         AND (r.state = 'queued' OR r.deadline_at <= v_now OR r.checked_at < v_now - interval '5 seconds')
    )
    SELECT w.* FROM waiting w
     ORDER BY w.overdue DESC, w.turn + coalesce((v_busy ->> w.tenant_id::text)::bigint, 0), w.queued_at, w.id
     LIMIT 1000
  LOOP
    EXIT WHEN cardinality(v_ids) >= p_limit;
    v_n := coalesce((v_busy ->> rec.tenant_id::text)::bigint, 0);
    IF rec.overdue THEN
      v_ids := v_ids || rec.run_id; v_reqs := v_reqs || rec.id;
    ELSIF v_total < p_capacity - p_headroom OR (v_n < p_headroom AND v_total < p_capacity) THEN
      v_ids := v_ids || rec.run_id; v_reqs := v_reqs || rec.id;
      v_total := v_total + 1;
      v_busy := v_busy || jsonb_build_object(rec.tenant_id::text, v_n + 1);
    END IF;
  END LOOP;
  UPDATE public.admission_requests r SET leased_until = v_until WHERE r.id = ANY (v_reqs);
  PERFORM set_config('app.definer', 'run-dispatch-claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT d.tenant_id, d.run_id FROM public.run_dispatches d
       WHERE d.run_id = ANY (v_ids) AND d.state = 'pending'
       -- The request lease (released by its decision) is the guard, not an earlier claim of the
       -- dispatch: a request decided `queued` stays claimable at once. A competing deliverer's
       -- settle then finds another claim token and changes nothing.
       FOR UPDATE SKIP LOCKED
    )
    UPDATE public.run_dispatches d
       SET claim_token = v_token, claimed_until = v_until
      FROM due WHERE d.tenant_id = due.tenant_id AND d.run_id = due.run_id
    RETURNING d.tenant_id, d.run_id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.admission_claim(integer, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.admission_claim(integer, integer, integer, integer) TO app_runtime;

/*
 * The owner's authorization of unattended paid work (compare-and-set). Returns the new version,
 * or NULL when `p_expected` is not the current version (0 before any authorization). Only an
 * active owner of the company's tenant; bounds are the pilot ceilings.
 */
CREATE FUNCTION auth.admission_limits_set(p_company uuid, p_expected integer, p_per bigint,
  p_rolling bigint, p_expires timestamptz) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_tenant uuid := auth.current_tenant_id(); v_version integer;
BEGIN
  IF v_tenant IS NULL OR auth.membership_role(v_tenant) IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'only an owner may authorize unattended paid work' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_per IS NULL OR p_rolling IS NULL OR p_per NOT BETWEEN 0 AND 1000000 OR p_rolling NOT BETWEEN 0 AND 10000000
     OR p_per > p_rolling OR p_expires IS NULL OR p_expires <= clock_timestamp()
     OR p_expires > clock_timestamp() + interval '30 days' THEN
    RAISE EXCEPTION 'unattended limits out of bounds' USING ERRCODE = 'check_violation';
  END IF;
  -- The caller holds the company row FOR SHARE (same order as an admission): then the spend lock.
  PERFORM pg_advisory_xact_lock(hashtextextended('aicos-admission-spend:' || p_company::text, 0));
  PERFORM set_config('app.definer', 'admission', true);
  SELECT l.version INTO v_version FROM public.company_admission_limits l
   WHERE l.tenant_id = v_tenant AND l.company_id = p_company FOR UPDATE;
  IF coalesce(v_version, 0) <> p_expected THEN
    PERFORM set_config('app.definer', '', true);
    RETURN NULL;
  END IF;
  IF v_version IS NULL THEN
    INSERT INTO public.company_admission_limits (tenant_id, company_id, per_occurrence_micros, rolling_24h_micros,
        expires_at, authorized_by)
      VALUES (v_tenant, p_company, p_per, p_rolling, p_expires, auth.current_user_id())
      RETURNING version INTO v_version;
  ELSE
    UPDATE public.company_admission_limits
       SET version = version + 1, per_occurrence_micros = p_per, rolling_24h_micros = p_rolling,
           expires_at = p_expires, authorized_by = auth.current_user_id(), authorized_at = clock_timestamp()
     WHERE tenant_id = v_tenant AND company_id = p_company
     RETURNING version INTO v_version;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN v_version;
END $$;
REVOKE ALL ON FUNCTION auth.admission_limits_set(uuid, integer, bigint, bigint, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.admission_limits_set(uuid, integer, bigint, bigint, timestamptz) TO app_runtime;

-- ------------------------------------------------------------------ settlement
-- A run that ends releases its slot and settles its envelope once; unresolved provider calls keep
-- it fenced as reconciliation_required. A request that never got a slot ends as settled.
CREATE FUNCTION admission_run_ended() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.definer', true), ''); v_req uuid; v_open boolean;
BEGIN
  IF OLD.state NOT IN ('queued','running') OR NEW.state IN ('queued','running') THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.definer', 'admission', true);
  SELECT r.id INTO v_req FROM public.admission_requests r
   WHERE r.tenant_id = NEW.tenant_id AND r.run_id = NEW.id FOR UPDATE;
  IF v_req IS NOT NULL THEN
    UPDATE public.admission_reservations SET state = 'settled', settled_at = clock_timestamp()
     WHERE tenant_id = NEW.tenant_id AND request_id = v_req AND resource_kind = 'slot' AND state = 'admitted';
    UPDATE public.admission_reservations
       SET state = CASE WHEN outstanding_micros > 0 THEN 'reconciliation_required' ELSE 'settled' END,
           settled_at = CASE WHEN outstanding_micros > 0 THEN NULL ELSE clock_timestamp() END
     WHERE tenant_id = NEW.tenant_id AND request_id = v_req AND resource_kind = 'spend' AND state = 'admitted';
    v_open := EXISTS (SELECT 1 FROM public.admission_reservations
                       WHERE tenant_id = NEW.tenant_id AND request_id = v_req AND state = 'reconciliation_required');
    UPDATE public.admission_requests
       SET state = CASE WHEN state IN ('queued','held') THEN 'settled'
                        WHEN v_open THEN 'reconciliation_required' ELSE 'settled' END,
           reason = CASE WHEN state IN ('queued','held') THEN 'run_ended'
                         WHEN v_open THEN 'unknown_outcome' ELSE reason END,
           ended_at = clock_timestamp()
     WHERE id = v_req AND state IN ('queued','held','admitted');
  END IF;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION admission_run_ended() FROM PUBLIC;
CREATE TRIGGER agent_runs_admission_settle AFTER UPDATE OF state ON agent_runs
  FOR EACH ROW EXECUTE FUNCTION admission_run_ended();

/*
 * Every paid provider call of an unattended run fits its envelope, the owner's current
 * per-occurrence limit and the company's rolling 24 h limit (lowered or expired limits fence the
 * next call), and is counted as outstanding until the call settles or is released.
 */
CREATE FUNCTION admission_effect_check() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  v_company uuid; v_req uuid; v_res public.admission_reservations%ROWTYPE;
  v_per bigint := 0; v_roll bigint := 0; v_used bigint;
BEGIN
  IF NEW.agent_run_id IS NULL OR NEW.reserved_micros <= 0 THEN
    RETURN NEW;
  END IF;
  PERFORM set_config('app.definer', 'admission', true);
  SELECT r.id, r.company_id INTO v_req, v_company FROM public.admission_requests r
   WHERE r.tenant_id = NEW.tenant_id AND r.run_id = NEW.agent_run_id AND NOT r.attended;
  IF v_req IS NULL THEN
    PERFORM set_config('app.definer', v_prev, true);
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('aicos-admission-spend:' || v_company::text, 0));
  SELECT * INTO v_res FROM public.admission_reservations
   WHERE tenant_id = NEW.tenant_id AND request_id = v_req AND resource_kind = 'spend' FOR UPDATE;
  SELECT l.per_occurrence_micros, l.rolling_24h_micros INTO v_per, v_roll
    FROM public.company_admission_limits l
   WHERE l.tenant_id = NEW.tenant_id AND l.company_id = v_company AND l.expires_at > clock_timestamp();
  v_per := coalesce(v_per, 0); v_roll := coalesce(v_roll, 0);
  IF v_res.request_id IS NULL OR v_res.state <> 'admitted' THEN
    RAISE EXCEPTION 'run_effect_refused: unattended_spend_unreserved: this unattended run holds no open spend envelope; no call was made'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v_res.settled_micros + v_res.outstanding_micros + NEW.reserved_micros > least(v_res.reserved_micros, v_per) THEN
    RAISE EXCEPTION 'run_effect_refused: unattended_spend_exceeded: the next paid call needs up to % microdollars; this unattended run may spend % (envelope %, owner per-occurrence limit %, % already settled or held); no call was made',
      NEW.reserved_micros, greatest(0, least(v_res.reserved_micros, v_per) - v_res.settled_micros - v_res.outstanding_micros),
      v_res.reserved_micros, v_per, v_res.settled_micros + v_res.outstanding_micros
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  v_used := public.admission_company_used(NEW.tenant_id, v_company);
  IF v_used + NEW.reserved_micros > v_roll THEN
    RAISE EXCEPTION 'run_effect_refused: unattended_spend_exceeded: the next paid call needs up to % microdollars; the company''s unattended rolling 24 h limit of % has % left; no call was made',
      NEW.reserved_micros, v_roll, greatest(0, v_roll - v_used)
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  UPDATE public.admission_reservations SET outstanding_micros = outstanding_micros + NEW.reserved_micros
   WHERE tenant_id = NEW.tenant_id AND request_id = v_req AND resource_kind = 'spend';
  PERFORM set_config('app.definer', v_prev, true);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION admission_effect_check() FROM PUBLIC;
CREATE TRIGGER model_spend_reservations_admission BEFORE INSERT ON model_spend_reservations
  FOR EACH ROW EXECUTE FUNCTION admission_effect_check();

-- A held or ambiguous call that settles or is released resolves its outstanding amount once.
CREATE FUNCTION admission_effect_settle() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.definer', true), ''); v_req uuid; v_left bigint; v_state text;
BEGIN
  IF NEW.agent_run_id IS NULL OR OLD.reserved_micros <= 0 OR OLD.state NOT IN ('held','ambiguous')
     OR NEW.state NOT IN ('settled','released') THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.definer', 'admission', true);
  SELECT r.id INTO v_req FROM public.admission_requests r
   WHERE r.tenant_id = NEW.tenant_id AND r.run_id = NEW.agent_run_id AND NOT r.attended;
  IF v_req IS NOT NULL THEN
    UPDATE public.admission_reservations
       SET outstanding_micros = greatest(0, outstanding_micros - OLD.reserved_micros),
           settled_micros = settled_micros + coalesce(NEW.settled_micros, 0)
     WHERE tenant_id = NEW.tenant_id AND request_id = v_req AND resource_kind = 'spend' AND state <> 'settled'
     RETURNING outstanding_micros, state INTO v_left, v_state;
    IF v_state = 'reconciliation_required' AND v_left = 0 THEN
      UPDATE public.admission_reservations SET state = 'settled', settled_at = clock_timestamp()
       WHERE tenant_id = NEW.tenant_id AND request_id = v_req AND resource_kind = 'spend';
      UPDATE public.admission_requests SET state = 'settled', reason = NULL
       WHERE id = v_req AND state = 'reconciliation_required';
    END IF;
  END IF;
  PERFORM set_config('app.definer', v_prev, true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION admission_effect_settle() FROM PUBLIC;
CREATE TRIGGER model_spend_reservations_admission_settle AFTER UPDATE OF state ON model_spend_reservations
  FOR EACH ROW EXECUTE FUNCTION admission_effect_settle();
