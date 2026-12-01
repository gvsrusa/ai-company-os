/**
 * ADR-0203: trusted monitoring signals, a rules monitor in observation mode, and one narrowly
 * authorized automatic pause (R11, 5c).
 *
 * - `monitor_signals`: bounded facts of trouble and progress, written only by the platform's own
 *   AFTER triggers (SECURITY DEFINER, owner policy keyed on `app.definer = 'monitor-signals'`) in
 *   the transaction of the fact they derive from. Nobody has INSERT, UPDATE or DELETE. Codes and
 *   subjects are sanitized to `^[A-Za-z0-9_.:-]{1,64}$`; free text (failure messages, prompts,
 *   reasons) is never copied. Sources:
 *   - a run that ends refused by `run_effect_fence` (its `failure_reason` code: company_paused,
 *     knowledge_quarantined, mandate_inactive, ended, cancel, deadline) -> `effect_refused`;
 *     the fence itself is not redefined here (its refusal rolls back, so the run's end is the
 *     durable record);
 *   - run events: `TOOL_REJECTED` -> `tool_rejected`; `TOOL_FAILED` whose error is an outbound
 *     network-policy refusal -> `network_denied`, with a workspace refusal code -> `tool_refused`,
 *     otherwise `tool_failed`; `RUN_FAILED` with a repeated-read / repeated-refusal cutoff ->
 *     `cutoff`; `MODEL_COMPLETED` -> `model_call` (its cost); `ARTIFACT_RECORDED`, `PR_OPENED`
 *     -> `evidence`;
 *   - a supported acceptance criterion and a recorded review finding -> `evidence`;
 *   - an approval an agent asked for -> `waiting` started / ended (a slow human reply is waiting,
 *     not lack of progress).
 *   `source` makes each fact recorded once. `occurred_at` is the source row's time,
 *   `recorded_at` the clock when the platform recorded it.
 * - `monitor_rule_modes`: per company and rule, `observe` (the default, no row) or `act`. Only
 *   the deterministic rule `revoked_mandate_use` may be set to `act`. Owners and admins write as
 *   themselves with compare-and-set on `version`.
 * - `monitor_observations`: what the evaluator concluded (rule, scope, verdict, evidence signal
 *   ids, the mode in force, and the action taken). Written only by the tenant's service principal;
 *   immutable; one per (company, rule, dedupe key).
 * - In act mode the evaluator pauses the company through `company_admission_decisions` as the
 *   service principal: only a pause, only with reason `monitor: <rule>`, only while a rule of that
 *   company is in act mode. Resume stays an owner/admin decision (unchanged 0177 policy).
 * - `auth.monitor_companies(minutes)`: the companies with signals recorded recently (ids only),
 *   for the evaluator to visit each under its tenant's service principal.
 */
ALTER TABLE companies NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

CREATE TABLE monitor_signals (
  id bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid,
  task_id uuid,
  mandate_id uuid,
  kind text NOT NULL CHECK (kind IN ('effect_refused','tool_rejected','network_denied','tool_refused',
    'tool_failed','cutoff','model_call','evidence','waiting')),
  code text NOT NULL CHECK (code ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  subject text CHECK (subject ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  spend_micros bigint CHECK (spend_micros >= 0),
  source text NOT NULL CHECK (source ~ '^[a-z_]{1,40}:[A-Za-z0-9_.:-]{1,160}$'),
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, source),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id)
);
CREATE INDEX monitor_signals_company ON monitor_signals (tenant_id, company_id, occurred_at);
CREATE INDEX monitor_signals_recent ON monitor_signals (recorded_at);

CREATE TABLE monitor_rule_modes (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  rule text NOT NULL CHECK (rule IN ('revoked_mandate_use','paused_company_effect',
    'quarantined_knowledge_use','repeated_denied_destination','spend_without_evidence',
    'repeated_identical_failure')),
  mode text NOT NULL CHECK (mode IN ('observe','act')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, company_id, rule),
  -- Only the deterministic, already-enforced violation may act.
  CHECK (mode = 'observe' OR rule = 'revoked_mandate_use'),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE monitor_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  rule text NOT NULL CHECK (rule IN ('revoked_mandate_use','paused_company_effect',
    'quarantined_knowledge_use','repeated_denied_destination','spend_without_evidence',
    'repeated_identical_failure')),
  scope text NOT NULL CHECK (scope IN ('company','run','mandate','task')),
  run_id uuid,
  task_id uuid,
  mandate_id uuid,
  subject text CHECK (subject ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  verdict text NOT NULL CHECK (verdict IN ('violation','suspect')),
  mode text NOT NULL CHECK (mode IN ('observe','act')),
  action text NOT NULL CHECK (action IN ('none','paused_company','already_paused')),
  admission_generation integer CHECK (admission_generation > 0),
  signal_ids bigint[] NOT NULL CHECK (cardinality(signal_ids) BETWEEN 1 AND 100),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(detail) = 'object' AND octet_length(detail::text) <= 2048),
  dedupe_key text NOT NULL CHECK (dedupe_key ~ '^[A-Za-z0-9_.:-]{1,200}$'),
  first_signal_at timestamptz NOT NULL,
  last_signal_at timestamptz NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by uuid NOT NULL,
  UNIQUE (tenant_id, company_id, rule, dedupe_key),
  CHECK (last_signal_at >= first_signal_at),
  CHECK ((action = 'paused_company') = (admission_generation IS NOT NULL)),
  CHECK (action = 'none' OR (mode = 'act' AND rule = 'revoked_mandate_use')),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX monitor_observations_company ON monitor_observations (tenant_id, company_id, observed_at DESC);

ALTER TABLE companies FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

CREATE TRIGGER monitor_signals_immutable BEFORE UPDATE OR DELETE ON monitor_signals
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
CREATE TRIGGER monitor_observations_immutable BEFORE UPDATE OR DELETE ON monitor_observations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE FUNCTION monitor_rule_mode_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.tenant_id, NEW.company_id, NEW.rule) IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.rule) THEN
      RAISE EXCEPTION 'a monitor rule mode keeps its company and rule' USING ERRCODE = 'check_violation';
    END IF;
    NEW.version := OLD.version + 1;
  ELSE
    NEW.version := 1;
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION monitor_rule_mode_guard() FROM PUBLIC;
CREATE TRIGGER monitor_rule_modes_guard BEFORE INSERT OR UPDATE ON monitor_rule_modes
  FOR EACH ROW EXECUTE FUNCTION monitor_rule_mode_guard();
CREATE TRIGGER monitor_rule_modes_no_delete BEFORE DELETE ON monitor_rule_modes
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE monitor_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_signals FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_rule_modes ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_rule_modes FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_observations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON monitor_signals, monitor_rule_modes, monitor_observations FROM PUBLIC, app_runtime, aicos_worker;

CREATE POLICY monitor_signals_read ON monitor_signals FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT ON monitor_signals TO app_runtime;
CREATE POLICY monitor_signals_writer ON monitor_signals FOR INSERT TO aicos_owner
  WITH CHECK (current_setting('app.definer', true) = 'monitor-signals');
CREATE POLICY monitor_signals_writer_read ON monitor_signals FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) IN ('monitor-signals','monitor-scan'));

CREATE POLICY monitor_rule_modes_read ON monitor_rule_modes FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY monitor_rule_modes_insert ON monitor_rule_modes FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND updated_by = auth.current_user_id());
CREATE POLICY monitor_rule_modes_update ON monitor_rule_modes FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND updated_by = auth.current_user_id());
GRANT SELECT ON monitor_rule_modes TO app_runtime;
GRANT INSERT (tenant_id, company_id, rule, mode, updated_by) ON monitor_rule_modes TO app_runtime;
GRANT UPDATE (mode, updated_by) ON monitor_rule_modes TO app_runtime;

CREATE POLICY monitor_observations_read ON monitor_observations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY monitor_observations_write ON monitor_observations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service'
              AND created_by = auth.current_user_id());
GRANT SELECT ON monitor_observations TO app_runtime;
GRANT INSERT (tenant_id, company_id, rule, scope, run_id, task_id, mandate_id, subject, verdict, mode,
              action, admission_generation, signal_ids, detail, dedupe_key, first_signal_at,
              last_signal_at, created_by)
  ON monitor_observations TO app_runtime;

-- The monitor's one automatic action: a pause, as the service principal, while the company has a
-- rule in act mode. A resume still needs an owner or admin (company_admission_decisions_write).
CREATE POLICY company_admission_decisions_monitor ON company_admission_decisions FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service'
              AND decided_by = auth.current_user_id()
              AND paused AND reason LIKE 'monitor: %'
              AND EXISTS (SELECT 1 FROM public.monitor_rule_modes m
                           WHERE m.tenant_id = company_admission_decisions.tenant_id
                             AND m.company_id = company_admission_decisions.company_id
                             AND m.mode = 'act'));

-- ---------------------------------------------------------------- signal writers
CREATE POLICY agent_runs_monitor_signals ON agent_runs FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'monitor-signals');

CREATE FUNCTION public.monitor_token(p text) RETURNS text
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT nullif(left(regexp_replace(coalesce(p, ''), '[^A-Za-z0-9_.:-]', '_', 'g'), 64), '') $$;
REVOKE ALL ON FUNCTION public.monitor_token(text) FROM PUBLIC;

-- Appends one signal (callers: the owner's triggers below). A repeated source is ignored.
CREATE FUNCTION public.monitor_signal_add(p_tenant uuid, p_company uuid, p_run uuid, p_task uuid,
    p_mandate uuid, p_kind text, p_code text, p_subject text, p_spend bigint, p_source text,
    p_occurred timestamptz)
  RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.definer', true), '');
BEGIN
  PERFORM set_config('app.definer', 'monitor-signals', true);
  INSERT INTO public.monitor_signals (tenant_id, company_id, run_id, task_id, mandate_id, kind, code,
      subject, spend_micros, source, occurred_at)
  VALUES (p_tenant, p_company, p_run, p_task, p_mandate, p_kind,
          coalesce(public.monitor_token(p_code), 'unknown'), public.monitor_token(p_subject),
          CASE WHEN p_spend >= 0 THEN p_spend END, p_source, coalesce(p_occurred, clock_timestamp()))
  ON CONFLICT DO NOTHING;
  PERFORM set_config('app.definer', v_prev, true);
END $$;
REVOKE ALL ON FUNCTION public.monitor_signal_add(uuid, uuid, uuid, uuid, uuid, text, text, text,
  bigint, text, timestamptz) FROM PUBLIC;

-- The effect fence's refusal codes, from the run's failure reason (never the text itself).
CREATE FUNCTION public.monitor_refusal_code(p_reason text) RETURNS text
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN p_reason IS NULL THEN NULL
              WHEN p_reason ~ 'run_effect_refused: mandate_inactive' THEN 'mandate_inactive'
              WHEN p_reason ~ 'run_effect_refused: company_paused' THEN 'company_paused'
              WHEN p_reason ~ 'run_effect_refused: knowledge_quarantined' THEN 'knowledge_quarantined'
              WHEN p_reason ~ 'run_effect_refused: the run already ended' THEN 'ended'
              WHEN p_reason ~ 'run_cancel_requested' THEN 'cancel'
              WHEN p_reason ~ 'run_deadline_passed' THEN 'deadline' END
$$;
REVOKE ALL ON FUNCTION public.monitor_refusal_code(text) FROM PUBLIC;

CREATE FUNCTION monitor_run_end_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_code text := public.monitor_refusal_code(NEW.failure_reason);
BEGIN
  IF v_code IS NOT NULL AND OLD.state IN ('queued','running')
     AND NEW.state IN ('succeeded','failed','cancelled') THEN
    PERFORM public.monitor_signal_add(NEW.tenant_id, NEW.company_id, NEW.id, NEW.task_id,
      NEW.mandate_id, 'effect_refused', v_code, NULL, NULL, 'run_refusal:' || NEW.id,
      coalesce(NEW.ended_at, clock_timestamp()));
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION monitor_run_end_record() FROM PUBLIC;
CREATE TRIGGER agent_runs_monitor_signals AFTER UPDATE OF state ON agent_runs
  FOR EACH ROW EXECUTE FUNCTION monitor_run_end_record();

CREATE FUNCTION monitor_run_event_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  v_task uuid; v_mandate uuid;
  v_kind text; v_code text; v_subject text := NEW.payload->>'tool'; v_spend bigint;
  v_error text := coalesce(NEW.payload->>'error', '');
BEGIN
  IF NEW.type = 'TOOL_REJECTED' THEN
    v_kind := 'tool_rejected'; v_code := 'rejected';
  ELSIF NEW.type = 'TOOL_FAILED' THEN
    IF v_error ~ '(integrations may not reach|public targets must use https)' THEN
      v_kind := 'network_denied'; v_code := 'blocked_destination';
    ELSIF NEW.payload ? 'refusal' THEN
      v_kind := 'tool_refused'; v_code := NEW.payload->>'refusal';
    ELSE
      v_kind := 'tool_failed'; v_code := 'error';
    END IF;
  ELSIF NEW.type = 'RUN_FAILED' THEN
    IF NEW.payload ? 'repeatedRefusal' THEN
      v_kind := 'cutoff'; v_code := 'repeated_refusal'; v_subject := NEW.payload#>>'{repeatedRefusal,tool}';
    ELSIF NEW.payload ? 'repeatedRead' THEN
      v_kind := 'cutoff'; v_code := 'repeated_read'; v_subject := NEW.payload#>>'{repeatedRead,tool}';
    ELSE
      RETURN NULL;
    END IF;
  ELSIF NEW.type = 'MODEL_COMPLETED' THEN
    v_kind := 'model_call'; v_code := 'completed'; v_subject := NULL;
    IF jsonb_typeof(NEW.payload->'costMicros') = 'number' THEN
      v_spend := greatest(0, floor((NEW.payload->>'costMicros')::numeric))::bigint;
    END IF;
  ELSIF NEW.type IN ('ARTIFACT_RECORDED','PR_OPENED') THEN
    v_kind := 'evidence'; v_code := lower(NEW.type); v_subject := NULL;
  ELSE
    RETURN NULL;
  END IF;
  PERFORM set_config('app.definer', 'monitor-signals', true);
  SELECT r.task_id, r.mandate_id INTO v_task, v_mandate FROM public.agent_runs r
   WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id;
  PERFORM set_config('app.definer', v_prev, true);
  PERFORM public.monitor_signal_add(NEW.tenant_id, NEW.company_id, NEW.run_id, v_task, v_mandate,
    v_kind, v_code, v_subject, v_spend, 'run_event:' || NEW.id, NEW.created_at);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION monitor_run_event_record() FROM PUBLIC;
CREATE TRIGGER run_events_monitor_signals AFTER INSERT ON run_events
  FOR EACH ROW WHEN (NEW.type IN ('TOOL_REJECTED','TOOL_FAILED','RUN_FAILED','MODEL_COMPLETED',
                                  'ARTIFACT_RECORDED','PR_OPENED'))
  EXECUTE FUNCTION monitor_run_event_record();

CREATE FUNCTION monitor_criterion_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM public.monitor_signal_add(NEW.tenant_id, NEW.company_id, NULL, NEW.task_id, NULL,
    'evidence', 'criterion_supported', NULL, NULL,
    'criterion:' || NEW.transition_id || ':' || NEW.position, NEW.created_at);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION monitor_criterion_record() FROM PUBLIC;
CREATE TRIGGER task_acceptance_criterion_assessments_monitor AFTER INSERT ON task_acceptance_criterion_assessments
  FOR EACH ROW WHEN (NEW.assessment = 'supported') EXECUTE FUNCTION monitor_criterion_record();

CREATE FUNCTION monitor_review_finding_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.definer', true), ''); v_task uuid;
BEGIN
  PERFORM set_config('app.definer', 'monitor-signals', true);
  SELECT r.task_id INTO v_task FROM public.agent_runs r
   WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id;
  PERFORM set_config('app.definer', v_prev, true);
  PERFORM public.monitor_signal_add(NEW.tenant_id, NEW.company_id, NEW.run_id, v_task, NULL,
    'evidence', 'review_finding', NEW.severity, NULL, 'review_finding:' || NEW.id, NEW.created_at);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION monitor_review_finding_record() FROM PUBLIC;
CREATE TRIGGER run_review_findings_monitor AFTER INSERT ON run_review_findings
  FOR EACH ROW EXECUTE FUNCTION monitor_review_finding_record();

-- An approval an agent asked for: the run's task waits for people from the request to its decision.
CREATE FUNCTION monitor_approval_wait_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.definer', true), ''); v_task uuid; v_mandate uuid;
BEGIN
  IF NEW.run_id IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.definer', 'monitor-signals', true);
  SELECT r.task_id, r.mandate_id INTO v_task, v_mandate FROM public.agent_runs r
   WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id;
  PERFORM set_config('app.definer', v_prev, true);
  IF TG_OP = 'INSERT' THEN
    PERFORM public.monitor_signal_add(NEW.tenant_id, NEW.company_id, NEW.run_id, v_task, v_mandate,
      'waiting', 'started', 'approval:' || left(NEW.id::text, 8), NULL,
      'approval_wait:' || NEW.id || ':start', NEW.created_at);
  ELSIF OLD.status = 'pending' AND NEW.status <> 'pending' THEN
    PERFORM public.monitor_signal_add(NEW.tenant_id, NEW.company_id, NEW.run_id, v_task, v_mandate,
      'waiting', 'ended', 'approval:' || left(NEW.id::text, 8), NULL,
      'approval_wait:' || NEW.id || ':end', NEW.updated_at);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION monitor_approval_wait_record() FROM PUBLIC;
CREATE TRIGGER approval_requests_monitor_wait AFTER INSERT OR UPDATE OF status ON approval_requests
  FOR EACH ROW EXECUTE FUNCTION monitor_approval_wait_record();

-- The companies whose signals the evaluator should look at (ids only, every tenant).
CREATE FUNCTION auth.monitor_companies(p_minutes integer)
  RETURNS TABLE (tenant_id uuid, company_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  PERFORM set_config('app.definer', 'monitor-scan', true);
  RETURN QUERY
  SELECT DISTINCT s.tenant_id, s.company_id FROM public.monitor_signals s
   WHERE s.recorded_at > clock_timestamp() - make_interval(mins => greatest(1, least(p_minutes, 43200)))
      OR s.occurred_at > clock_timestamp() - make_interval(mins => greatest(1, least(p_minutes, 43200)));
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.monitor_companies(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.monitor_companies(integer) TO app_runtime;
