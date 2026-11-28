import { sql, type Kysely } from 'kysely';

/**
 * Enforced monthly project model-spend limits (ADR-0069).
 *
 * - `project_spend_limits`: one opt-in hard limit per project in integer micro-dollars, separate
 *   from the advisory target (0043). `effective_month` is the first UTC month the limit binds; a
 *   cleared limit is NULL in both columns. Scope never changes, every update is a new version,
 *   never deleted. Owners and admins write (as themselves); members read.
 * - `project_spend_months`: the ledger head per project and UTC month of call authorization:
 *   `settled_micros` (charges settled from provider usage) and `held_micros` (outstanding holds,
 *   ambiguous ones included). Written only by the definer functions below, under its row lock.
 * - `model_spend_reservations`: one row per physical provider call attempt, keyed by
 *   `<run or planning-run id>:<step>:<retry>:<route attempt>` (unique per tenant). States
 *   held > settled | released | ambiguous; ambiguous > settled (late evidence). A settled or
 *   released row is final. The tariff (prompt/completion rate per 1k tokens), the bounds and the
 *   request digest are frozen at authorization.
 * - The run-bound worker (aicos_worker, app.run_id = agent run id or planning run id) has no
 *   table privileges on the ledger beyond reading its own reservations. It calls the
 *   SECURITY DEFINER functions `auth.model_spend_*`, which derive the tenant, company, project
 *   and run budget from the current run only (agent_runs.id or plan_drafts.planning_run_id) and
 *   lock the project/month row before admitting a hold:
 *     settled + held + new reservation <= limit (when a limit binds the month), and
 *     the run's own settled + held + new <= its maxCostMicros (capped projects only).
 *   The definer sees rows only while `app.definer = 'model-spend'` and only of the current
 *   tenant (and, for agent_runs / plan_drafts, only the current run).
 * - `model_spend_ledger_since()` returns when this migration ran: calls before it were never
 *   reserved, so a month that started before it cannot prove its history (activation, ADR-0069).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
DO $$ BEGIN
  EXECUTE format(
    'CREATE FUNCTION public.model_spend_ledger_since() RETURNS timestamptz LANGUAGE sql IMMUTABLE PARALLEL SAFE AS %L',
    format('SELECT %L::timestamptz', now()));
END $$;
REVOKE ALL ON FUNCTION public.model_spend_ledger_since() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.model_spend_ledger_since() TO app_runtime;

-- ------------------------------------------------------------------ limits
CREATE TABLE project_spend_limits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  limit_micros bigint CHECK (limit_micros >= 0),
  effective_month date CHECK (effective_month = date_trunc('month', effective_month)::date),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, project_id),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  CHECK ((limit_micros IS NULL) = (effective_month IS NULL))
);
CREATE FUNCTION project_spend_limit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a project spend limit keeps its scope' USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER project_spend_limits_guard BEFORE UPDATE ON project_spend_limits
  FOR EACH ROW EXECUTE FUNCTION project_spend_limit_guard();
CREATE TRIGGER project_spend_limits_no_delete BEFORE DELETE ON project_spend_limits
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE project_spend_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_spend_limits FORCE ROW LEVEL SECURITY;
CREATE POLICY project_spend_limits_read ON project_spend_limits FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY project_spend_limits_insert ON project_spend_limits FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND created_by = auth.current_user_id() AND updated_by = auth.current_user_id());
CREATE POLICY project_spend_limits_update ON project_spend_limits FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND updated_by = auth.current_user_id());
CREATE POLICY project_spend_limits_definer ON project_spend_limits FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'model-spend' AND tenant_id = auth.current_tenant_id());
REVOKE ALL ON project_spend_limits FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE (limit_micros, effective_month, updated_by) ON project_spend_limits TO app_runtime;

-- ------------------------------------------------------------------ ledger head per month
CREATE TABLE project_spend_months (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  month date NOT NULL CHECK (month = date_trunc('month', month)::date),
  settled_micros bigint NOT NULL DEFAULT 0 CHECK (settled_micros >= 0),
  held_micros bigint NOT NULL DEFAULT 0 CHECK (held_micros >= 0),
  calls integer NOT NULL DEFAULT 0 CHECK (calls >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, project_id, month),
  UNIQUE (tenant_id, company_id, project_id, month),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id)
);
CREATE FUNCTION project_spend_month_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.month)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.month) THEN
    RAISE EXCEPTION 'a project spend month keeps its scope' USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER project_spend_months_guard BEFORE UPDATE ON project_spend_months
  FOR EACH ROW EXECUTE FUNCTION project_spend_month_guard();
CREATE TRIGGER project_spend_months_no_delete BEFORE DELETE ON project_spend_months
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
ALTER TABLE project_spend_months ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_spend_months FORCE ROW LEVEL SECURITY;
CREATE POLICY project_spend_months_read ON project_spend_months FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY project_spend_months_definer ON project_spend_months FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'model-spend' AND tenant_id = auth.current_tenant_id())
  WITH CHECK (current_setting('app.definer', true) = 'model-spend' AND tenant_id = auth.current_tenant_id());
REVOKE ALL ON project_spend_months FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT ON project_spend_months TO app_runtime;

-- ------------------------------------------------------------------ reservations
CREATE TABLE model_spend_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  month date NOT NULL,
  run_kind text NOT NULL CHECK (run_kind IN ('task_run','planning_run')),
  -- app.run_id of the caller: the agent run id, or the draft's planning_run_id.
  run_id uuid NOT NULL,
  agent_run_id uuid,
  plan_draft_id uuid,
  attempt_key text NOT NULL CHECK (length(attempt_key) BETWEEN 1 AND 200),
  step text NOT NULL CHECK (length(step) BETWEEN 1 AND 60),
  attempt integer NOT NULL CHECK (attempt >= 1),
  route text NOT NULL CHECK (length(route) BETWEEN 1 AND 200),
  endpoint_version integer,
  prompt_per_1k_micros bigint NOT NULL CHECK (prompt_per_1k_micros >= 0),
  completion_per_1k_micros bigint NOT NULL CHECK (completion_per_1k_micros >= 0),
  prompt_token_bound bigint CHECK (prompt_token_bound >= 0),
  output_token_bound bigint CHECK (output_token_bound >= 0),
  request_digest text CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  private_pool boolean NOT NULL DEFAULT false,
  reserved_micros bigint NOT NULL CHECK (reserved_micros >= 0),
  state text NOT NULL DEFAULT 'held' CHECK (state IN ('held','settled','released','ambiguous')),
  prompt_tokens bigint CHECK (prompt_tokens >= 0),
  completion_tokens bigint CHECK (completion_tokens >= 0),
  settled_micros bigint CHECK (settled_micros >= 0),
  exceeded_bound boolean NOT NULL DEFAULT false,
  note text CHECK (length(note) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  UNIQUE (tenant_id, attempt_key),
  FOREIGN KEY (tenant_id, company_id, project_id, month)
    REFERENCES project_spend_months (tenant_id, company_id, project_id, month),
  FOREIGN KEY (tenant_id, company_id, agent_run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, plan_draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  CHECK ((run_kind = 'task_run') = (agent_run_id IS NOT NULL AND plan_draft_id IS NULL)),
  CHECK ((run_kind = 'planning_run') = (plan_draft_id IS NOT NULL AND agent_run_id IS NULL)),
  CHECK ((prompt_token_bound IS NULL) = (output_token_bound IS NULL)),
  CHECK ((state = 'settled') = (settled_micros IS NOT NULL)),
  CHECK ((state = 'held') = (resolved_at IS NULL))
);
CREATE INDEX model_spend_reservations_month_idx
  ON model_spend_reservations (tenant_id, project_id, month, state);
CREATE INDEX model_spend_reservations_run_idx ON model_spend_reservations (tenant_id, run_id, step);

CREATE FUNCTION model_spend_reservation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pair text := OLD.state || '>' || NEW.state;
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.month, NEW.run_kind, NEW.run_id,
      NEW.agent_run_id, NEW.plan_draft_id, NEW.attempt_key, NEW.step, NEW.attempt, NEW.route,
      NEW.endpoint_version, NEW.prompt_per_1k_micros, NEW.completion_per_1k_micros,
      NEW.prompt_token_bound, NEW.output_token_bound, NEW.request_digest, NEW.private_pool,
      NEW.reserved_micros, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.month, OLD.run_kind, OLD.run_id,
      OLD.agent_run_id, OLD.plan_draft_id, OLD.attempt_key, OLD.step, OLD.attempt, OLD.route,
      OLD.endpoint_version, OLD.prompt_per_1k_micros, OLD.completion_per_1k_micros,
      OLD.prompt_token_bound, OLD.output_token_bound, OLD.request_digest, OLD.private_pool,
      OLD.reserved_micros, OLD.created_at) THEN
    RAISE EXCEPTION 'a model spend reservation keeps its scope and tariff' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state IN ('settled','released') THEN
    RAISE EXCEPTION 'a % model spend reservation is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state <> OLD.state AND pair NOT IN ('held>settled','held>released','held>ambiguous','ambiguous>settled') THEN
    RAISE EXCEPTION 'illegal model spend reservation transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER model_spend_reservations_guard BEFORE UPDATE ON model_spend_reservations
  FOR EACH ROW EXECUTE FUNCTION model_spend_reservation_guard();
CREATE TRIGGER model_spend_reservations_no_delete BEFORE DELETE ON model_spend_reservations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE model_spend_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_spend_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY model_spend_reservations_read ON model_spend_reservations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- The run-bound worker reads its own reservations only.
CREATE POLICY model_spend_reservations_worker ON model_spend_reservations FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id());
CREATE POLICY model_spend_reservations_definer ON model_spend_reservations FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'model-spend' AND tenant_id = auth.current_tenant_id()
         AND run_id = auth.current_run_id())
  WITH CHECK (current_setting('app.definer', true) = 'model-spend' AND tenant_id = auth.current_tenant_id()
              AND run_id = auth.current_run_id());
-- Tariff check across the company's earlier reservations (overrun disables a tariff).
CREATE POLICY model_spend_reservations_definer_tariff ON model_spend_reservations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'model-spend' AND tenant_id = auth.current_tenant_id()
         AND exceeded_bound);
REVOKE ALL ON model_spend_reservations FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT ON model_spend_reservations TO app_runtime, aicos_worker;

-- The definer sees exactly the current run (or planning run), never another one.
CREATE POLICY agent_runs_model_spend ON agent_runs FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'model-spend'
         AND id = auth.current_run_id() AND tenant_id = auth.current_tenant_id());
CREATE POLICY plan_drafts_model_spend ON plan_drafts FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'model-spend'
         AND planning_run_id = auth.current_run_id() AND tenant_id = auth.current_tenant_id());

-- ------------------------------------------------------------------ definer functions
-- Shared month lock: creates the head row once, then locks it.
CREATE FUNCTION auth.model_spend_lock_month(p_company uuid, p_project uuid, p_month date)
  RETURNS public.project_spend_months
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v public.project_spend_months;
BEGIN
  IF current_setting('app.definer', true) IS DISTINCT FROM 'model-spend' THEN
    RAISE EXCEPTION 'model spend ledger is written only through its functions' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.project_spend_months (tenant_id, company_id, project_id, month)
    VALUES (auth.current_tenant_id(), p_company, p_project, p_month)
    ON CONFLICT (tenant_id, project_id, month) DO NOTHING;
  SELECT * INTO v FROM public.project_spend_months m
   WHERE m.tenant_id = auth.current_tenant_id() AND m.project_id = p_project AND m.month = p_month
   FOR UPDATE;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION auth.model_spend_lock_month(uuid, uuid, date) FROM PUBLIC;

/*
 * Authorizes one physical provider call for the current run. Outcomes:
 *   reserved            the hold is recorded (committed by the caller before any network I/O)
 *   existing            this attempt key was already authorized; never resend under it
 *   limit_exceeded      settled + held + reservation would pass the binding project limit
 *   run_budget_exceeded the run's own settled + held + reservation would pass its maxCostMicros
 *   unbounded           a paid route without a provider-enforced bound on a capped project
 *   pool_paid_capped    a paid private-pool route on a capped project
 *   tariff_disabled     this route and tariff once exceeded its bound; refused for capped work
 *   no_run              no generating draft / run is in scope
 */
CREATE FUNCTION auth.model_spend_reserve(
  p_key text, p_step text, p_attempt integer, p_route text, p_endpoint_version integer,
  p_prompt_rate bigint, p_completion_rate bigint, p_prompt_bound bigint, p_output_bound bigint,
  p_digest text, p_pool boolean)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_run uuid := auth.current_run_id();
  v_tenant uuid := auth.current_tenant_id();
  v_kind text; v_company uuid; v_project uuid; v_agent_run uuid; v_draft uuid; v_limits jsonb;
  v_month date := date_trunc('month', now() AT TIME ZONE 'UTC')::date;
  v_key text; v_row public.model_spend_reservations; v_head public.project_spend_months;
  v_paid boolean; v_bounded boolean; v_amount bigint; v_limit bigint; v_run_max numeric; v_run_used numeric;
  v_out jsonb;
BEGIN
  IF v_run IS NULL OR v_tenant IS NULL THEN RETURN jsonb_build_object('outcome', 'no_run'); END IF;
  IF p_key IS NULL OR p_key !~ '^[a-z0-9][a-z0-9:._-]{0,120}$' OR p_step IS NULL OR length(p_step) NOT BETWEEN 1 AND 60
     OR p_attempt IS NULL OR p_attempt < 1 OR p_route IS NULL OR length(p_route) NOT BETWEEN 1 AND 200
     OR p_prompt_rate IS NULL OR p_prompt_rate < 0 OR p_completion_rate IS NULL OR p_completion_rate < 0
     OR (p_prompt_bound IS NULL) <> (p_output_bound IS NULL) OR p_prompt_bound < 0 OR p_output_bound < 0
     OR p_pool IS NULL THEN
    RAISE EXCEPTION 'invalid model spend reservation' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'model-spend', true);
  SELECT 'task_run', r.company_id, r.project_id, r.id, NULL::uuid, r.limits
    INTO v_kind, v_company, v_project, v_agent_run, v_draft, v_limits
    FROM public.agent_runs r WHERE r.id = v_run AND r.tenant_id = v_tenant AND r.state IN ('queued','running');
  IF v_kind IS NULL THEN
    SELECT 'planning_run', d.company_id, d.project_id, NULL::uuid, d.id, d.limits
      INTO v_kind, v_company, v_project, v_agent_run, v_draft, v_limits
      FROM public.plan_drafts d
     WHERE d.planning_run_id = v_run AND d.tenant_id = v_tenant AND d.status = 'generating';
  END IF;
  IF v_kind IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN jsonb_build_object('outcome', 'no_run');
  END IF;
  v_key := v_run::text || ':' || p_key;
  SELECT * INTO v_row FROM public.model_spend_reservations x
   WHERE x.tenant_id = v_tenant AND x.attempt_key = v_key;
  IF FOUND THEN
    PERFORM set_config('app.definer', '', true);
    RETURN jsonb_build_object('outcome', 'existing', 'key', p_key, 'state', v_row.state,
      'month', to_char(v_row.month, 'YYYY-MM'), 'reservedMicros', v_row.reserved_micros);
  END IF;

  v_paid := p_prompt_rate > 0 OR p_completion_rate > 0;
  v_bounded := p_prompt_bound IS NOT NULL;
  v_amount := CASE WHEN v_paid AND v_bounded
    THEN ceil((p_prompt_bound::numeric * p_prompt_rate + p_output_bound::numeric * p_completion_rate) / 1000)::bigint
    ELSE 0 END;
  v_head := auth.model_spend_lock_month(v_company, v_project, v_month);
  -- (After the month lock: the lock order is always month head, then reservations.)
  -- A later attempt of the same step means an earlier hold of it may have been sent: it keeps
  -- its full amount, now ambiguous.
  UPDATE public.model_spend_reservations x
     SET state = 'ambiguous', resolved_at = now(),
         note = 'a later attempt of the same step was authorized; this call may have been sent'
   WHERE x.tenant_id = v_tenant AND x.run_id = v_run AND x.step = p_step AND x.attempt < p_attempt
     AND x.state = 'held';
  SELECT l.limit_micros INTO v_limit FROM public.project_spend_limits l
   WHERE l.tenant_id = v_tenant AND l.project_id = v_project AND l.effective_month <= v_month;
  v_out := jsonb_build_object('month', to_char(v_month, 'YYYY-MM'), 'limitMicros', v_limit,
    'settledMicros', v_head.settled_micros, 'heldMicros', v_head.held_micros, 'reservedMicros', v_amount);
  IF v_limit IS NOT NULL AND v_paid THEN
    IF p_pool THEN
      PERFORM set_config('app.definer', '', true);
      RETURN v_out || jsonb_build_object('outcome', 'pool_paid_capped');
    END IF;
    IF NOT v_bounded THEN
      PERFORM set_config('app.definer', '', true);
      RETURN v_out || jsonb_build_object('outcome', 'unbounded');
    END IF;
    IF EXISTS (SELECT 1 FROM public.model_spend_reservations x
                WHERE x.tenant_id = v_tenant AND x.company_id = v_company AND x.exceeded_bound
                  AND x.route = p_route AND x.endpoint_version IS NOT DISTINCT FROM p_endpoint_version
                  AND x.prompt_per_1k_micros = p_prompt_rate AND x.completion_per_1k_micros = p_completion_rate) THEN
      PERFORM set_config('app.definer', '', true);
      RETURN v_out || jsonb_build_object('outcome', 'tariff_disabled');
    END IF;
    IF v_head.settled_micros::numeric + v_head.held_micros + v_amount > v_limit THEN
      PERFORM set_config('app.definer', '', true);
      RETURN v_out || jsonb_build_object('outcome', 'limit_exceeded');
    END IF;
    IF jsonb_typeof(v_limits->'maxCostMicros') = 'number' THEN
      v_run_max := (v_limits->>'maxCostMicros')::numeric;
      SELECT coalesce(sum(CASE WHEN x.state = 'settled' THEN x.settled_micros
                               WHEN x.state IN ('held','ambiguous') THEN x.reserved_micros ELSE 0 END), 0)
        INTO v_run_used FROM public.model_spend_reservations x
       WHERE x.tenant_id = v_tenant AND x.run_id = v_run;
      IF v_run_used + v_amount > v_run_max THEN
        PERFORM set_config('app.definer', '', true);
        RETURN v_out || jsonb_build_object('outcome', 'run_budget_exceeded', 'runUsedMicros', v_run_used,
          'runMaxMicros', v_run_max);
      END IF;
    END IF;
  END IF;
  INSERT INTO public.model_spend_reservations (tenant_id, company_id, project_id, month, run_kind, run_id,
      agent_run_id, plan_draft_id, attempt_key, step, attempt, route, endpoint_version,
      prompt_per_1k_micros, completion_per_1k_micros, prompt_token_bound, output_token_bound,
      request_digest, private_pool, reserved_micros)
    VALUES (v_tenant, v_company, v_project, v_month, v_kind, v_run, v_agent_run, v_draft, v_key, p_step,
      p_attempt, p_route, p_endpoint_version, p_prompt_rate, p_completion_rate, p_prompt_bound,
      p_output_bound, p_digest, p_pool, v_amount);
  UPDATE public.project_spend_months m
     SET held_micros = m.held_micros + v_amount, calls = m.calls + 1
   WHERE m.tenant_id = v_tenant AND m.project_id = v_project AND m.month = v_month;
  PERFORM set_config('app.definer', '', true);
  RETURN v_out || jsonb_build_object('outcome', 'reserved', 'key', p_key, 'state', 'held');
END $$;

/*
 * Settles an authorized call from the provider's usage at the frozen tariff, exactly once: a
 * second settlement of the same call returns the first result and changes nothing. Allowed from
 * held, and from ambiguous when usage evidence arrives late. The difference to the hold is
 * released; usage above the bound is recorded in full and flags the tariff.
 */
CREATE FUNCTION auth.model_spend_settle(p_key text, p_prompt_tokens bigint, p_completion_tokens bigint)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_row public.model_spend_reservations; v_actual bigint; v_exceeded boolean;
BEGIN
  IF p_prompt_tokens IS NULL OR p_prompt_tokens < 0 OR p_completion_tokens IS NULL OR p_completion_tokens < 0 THEN
    RAISE EXCEPTION 'invalid usage' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'model-spend', true);
  SELECT * INTO v_row FROM public.model_spend_reservations x
   WHERE x.tenant_id = auth.current_tenant_id()
     AND x.attempt_key = auth.current_run_id()::text || ':' || p_key;
  IF NOT FOUND THEN
    PERFORM set_config('app.definer', '', true);
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  -- Lock order: month head first, then the reservation (the same order as reserve).
  PERFORM auth.model_spend_lock_month(v_row.company_id, v_row.project_id, v_row.month);
  SELECT * INTO v_row FROM public.model_spend_reservations x WHERE x.id = v_row.id FOR UPDATE;
  IF v_row.state = 'settled' THEN
    PERFORM set_config('app.definer', '', true);
    RETURN jsonb_build_object('outcome', 'already_settled', 'settledMicros', v_row.settled_micros,
      'reservedMicros', v_row.reserved_micros, 'exceededBound', v_row.exceeded_bound);
  END IF;
  IF v_row.state = 'released' THEN
    PERFORM set_config('app.definer', '', true);
    RETURN jsonb_build_object('outcome', 'released');
  END IF;
  v_actual := ceil((p_prompt_tokens::numeric * v_row.prompt_per_1k_micros
                    + p_completion_tokens::numeric * v_row.completion_per_1k_micros) / 1000)::bigint;
  v_exceeded := v_row.prompt_token_bound IS NOT NULL
    AND (p_prompt_tokens > v_row.prompt_token_bound OR p_completion_tokens > v_row.output_token_bound
         OR v_actual > v_row.reserved_micros);
  UPDATE public.model_spend_reservations x
     SET state = 'settled', prompt_tokens = p_prompt_tokens, completion_tokens = p_completion_tokens,
         settled_micros = v_actual, exceeded_bound = v_exceeded, resolved_at = now(),
         note = CASE WHEN v_exceeded THEN 'usage exceeded the authorized bound; this tariff is disabled for capped work'
                     ELSE x.note END
   WHERE x.id = v_row.id;
  UPDATE public.project_spend_months m
     SET held_micros = m.held_micros - v_row.reserved_micros, settled_micros = m.settled_micros + v_actual
   WHERE m.tenant_id = v_row.tenant_id AND m.project_id = v_row.project_id AND m.month = v_row.month;
  PERFORM set_config('app.definer', '', true);
  RETURN jsonb_build_object('outcome', 'settled', 'settledMicros', v_actual,
    'reservedMicros', v_row.reserved_micros, 'exceededBound', v_exceeded);
END $$;

-- Releases a hold in full: only on proof the request was never sent or was refused unbilled.
CREATE FUNCTION auth.model_spend_release(p_key text, p_note text)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_row public.model_spend_reservations;
BEGIN
  PERFORM set_config('app.definer', 'model-spend', true);
  SELECT * INTO v_row FROM public.model_spend_reservations x
   WHERE x.tenant_id = auth.current_tenant_id()
     AND x.attempt_key = auth.current_run_id()::text || ':' || p_key;
  IF NOT FOUND THEN
    PERFORM set_config('app.definer', '', true);
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;
  PERFORM auth.model_spend_lock_month(v_row.company_id, v_row.project_id, v_row.month);
  SELECT * INTO v_row FROM public.model_spend_reservations x WHERE x.id = v_row.id FOR UPDATE;
  IF v_row.state <> 'held' THEN
    PERFORM set_config('app.definer', '', true);
    RETURN jsonb_build_object('outcome', 'unchanged', 'state', v_row.state);
  END IF;
  UPDATE public.model_spend_reservations x
     SET state = 'released', resolved_at = now(), note = left(p_note, 500)
   WHERE x.id = v_row.id;
  UPDATE public.project_spend_months m
     SET held_micros = m.held_micros - v_row.reserved_micros
   WHERE m.tenant_id = v_row.tenant_id AND m.project_id = v_row.project_id AND m.month = v_row.month;
  PERFORM set_config('app.definer', '', true);
  RETURN jsonb_build_object('outcome', 'released');
END $$;

-- Keeps a hold in full when the call may have been sent and billed (timeout, lost response,
-- missing priced usage, cancellation in flight). Its amount stays in held_micros.
CREATE FUNCTION auth.model_spend_mark_ambiguous(p_key text, p_note text)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE n integer;
BEGIN
  PERFORM set_config('app.definer', 'model-spend', true);
  UPDATE public.model_spend_reservations x
     SET state = 'ambiguous', resolved_at = now(), note = left(p_note, 500)
   WHERE x.tenant_id = auth.current_tenant_id()
     AND x.attempt_key = auth.current_run_id()::text || ':' || p_key AND x.state = 'held';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('app.definer', '', true);
  RETURN jsonb_build_object('outcome', CASE WHEN n = 1 THEN 'ambiguous' ELSE 'unchanged' END);
END $$;

-- At the end of a run: every hold still open may have been sent (a crash after authorization).
CREATE FUNCTION auth.model_spend_close_run(p_note text)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE n integer;
BEGIN
  PERFORM set_config('app.definer', 'model-spend', true);
  UPDATE public.model_spend_reservations x
     SET state = 'ambiguous', resolved_at = now(), note = left(p_note, 500)
   WHERE x.tenant_id = auth.current_tenant_id() AND x.run_id = auth.current_run_id() AND x.state = 'held';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('app.definer', '', true);
  RETURN n;
END $$;

-- Whether a hard limit binds the current run's project this UTC month (private-pool planning).
CREATE FUNCTION auth.model_spend_capped()
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_project uuid; v boolean;
BEGIN
  PERFORM set_config('app.definer', 'model-spend', true);
  SELECT r.project_id INTO v_project FROM public.agent_runs r
   WHERE r.id = auth.current_run_id() AND r.tenant_id = auth.current_tenant_id();
  IF v_project IS NULL THEN
    SELECT d.project_id INTO v_project FROM public.plan_drafts d
     WHERE d.planning_run_id = auth.current_run_id() AND d.tenant_id = auth.current_tenant_id();
  END IF;
  SELECT EXISTS (SELECT 1 FROM public.project_spend_limits l
                  WHERE l.tenant_id = auth.current_tenant_id() AND l.project_id = v_project
                    AND l.effective_month <= date_trunc('month', now() AT TIME ZONE 'UTC')::date)
    INTO v;
  PERFORM set_config('app.definer', '', true);
  RETURN coalesce(v, false);
END $$;

REVOKE ALL ON FUNCTION auth.model_spend_reserve(text, text, integer, text, integer, bigint, bigint, bigint, bigint, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.model_spend_settle(text, bigint, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.model_spend_release(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.model_spend_mark_ambiguous(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.model_spend_close_run(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.model_spend_capped() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.model_spend_reserve(text, text, integer, text, integer, bigint, bigint, bigint, bigint, text, boolean) TO aicos_worker;
GRANT EXECUTE ON FUNCTION auth.model_spend_settle(text, bigint, bigint) TO aicos_worker;
GRANT EXECUTE ON FUNCTION auth.model_spend_release(text, text) TO aicos_worker;
GRANT EXECUTE ON FUNCTION auth.model_spend_mark_ambiguous(text, text) TO aicos_worker;
GRANT EXECUTE ON FUNCTION auth.model_spend_close_run(text) TO aicos_worker;
GRANT EXECUTE ON FUNCTION auth.model_spend_capped() TO aicos_worker;
`.execute(db);
}
