/**
 * ADR-0200: a trusted trace span outbox (R10, H3; the exporter half of 1d and part of 5b).
 *
 * Critical decisions are already durable rows: run admission and its end (`agent_runs`), run
 * cancellation (`agent_runs.cancel_requested_at`), effect authorization (`run_effect_authorizations`;
 * a fence refusal ends the run with a `failure_reason` code), company pause and resume
 * (`company_admission_decisions`), private pool lease phases (`pool_job_phases`), execution of an
 * approved action (`approval_requests.status`) and the observation of a provider publication
 * (`run_publication_checks`). This migration derives one span per decision **in the same
 * transaction** as the decision, so the evidence is written before (and independently of) any
 * export:
 *
 * - `trace_spans`: append-only spans. `effect_id` is the stable identity of the fact
 *   (`run:<id>`, `effect:<authorization id>`, `pool_job_phase:<phase row>`, ...; unique per
 *   tenant, so a replayed decision yields no second span). `span_id` is derived from it and
 *   `trace_id` from the platform's own run id (or the company / approval / job id), never from a
 *   caller's X-Request-Id or traceparent. `observer` says who saw the fact: `api` (the API's
 *   `app_runtime` session), `pool_api` (the API serving a pool worker through the pool-token
 *   definers), `hosted_worker` (the run-bound `aicos_worker`), `database` (any other session,
 *   e.g. an operator's SQL) or `worker_reported` (a private worker's own claim, e.g. its stop
 *   report). The observer is read from the session (`session_user`), so a worker cannot label a
 *   fact as the API's by setting a GUC.
 * - Attributes are an allowlist of keys whose string values match `^[A-Za-z0-9_.:-]{1,64}$`: codes,
 *   ids, counts and enum values only. Free text (prompts, outputs, reasons, failure messages),
 *   tokens and secrets cannot be stored, by construction and by CHECK.
 * - A caller's `traceparent` / `X-Request-Id`, when the API passes them (validated) as
 *   `app.caller_traceparent` / `app.caller_request_id`, is recorded only as a link with
 *   `source: caller` / an attribute on spans the API itself observed. It never becomes a trace or
 *   span id and grants nothing.
 * - Writers: AFTER triggers (SECURITY DEFINER, owner policies keyed on `app.definer =
 *   'trace-spans'`). Nobody has INSERT, UPDATE or DELETE on the table. `app_runtime` members read
 *   their tenant's spans (tenant + active membership); `aicos_worker` has no access at all.
 * - Export state (`exported_at`, `export_attempts`, `last_export_error`) changes only through
 *   `auth.trace_export_claim` / `auth.trace_export_settle` (granted to the API's exporter), and
 *   the immutability trigger refuses any other change: span content never changes, an exported
 *   span is never re-opened, and no row is deleted.
 * - `auth.trace_export_metrics()`: pending count and oldest pending span (no ids) for /metrics.
 *
 * Decisions made before this migration have no spans (their history starts here).
 */
-- The FKs are declared on an empty table, but the referenced tables are FORCE RLS; relaxed for the
-- owner inside this migration's transaction only (0105, 0145, 0177, 0179).
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE companies NO FORCE ROW LEVEL SECURITY;

CREATE FUNCTION public.trace_span_attribute_keys() RETURNS text[]
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT ARRAY['aicos.run.kind','aicos.run.state','aicos.run.outcome','aicos.run.execution_route',
               'aicos.refusal','aicos.correlation_id','aicos.caller_request_id',
               'aicos.effect.kind','aicos.effect.name','aicos.effect.seq',
               'aicos.company.generation','aicos.company.paused',
               'aicos.job.id','aicos.job.kind','aicos.job.attempt','aicos.job.detail',
               'aicos.job.polls','aicos.job.duration_ms','aicos.job.worker_reported_at',
               'aicos.approval.action','aicos.approval.status',
               'aicos.publication.outcome','aicos.publication.authorization_seq']::text[]
$$;
REVOKE ALL ON FUNCTION public.trace_span_attribute_keys() FROM PUBLIC;

CREATE FUNCTION public.trace_span_attributes_ok(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_typeof(p) = 'object' AND NOT EXISTS (
    SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(p) = 'object' THEN p ELSE '{}'::jsonb END) e
     WHERE e.key <> ALL (public.trace_span_attribute_keys())
        OR NOT (jsonb_typeof(e.value) IN ('number','boolean')
                OR (jsonb_typeof(e.value) = 'string'
                    AND (e.value #>> '{}') ~ '^[A-Za-z0-9_.:-]{1,64}$')))
$$;
REVOKE ALL ON FUNCTION public.trace_span_attributes_ok(jsonb) FROM PUBLIC;

-- Keeps only allowlisted keys with bounded scalar values (a decision never fails on its span).
CREATE FUNCTION public.trace_span_attributes(p jsonb) RETURNS jsonb
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
    FROM jsonb_each(CASE WHEN jsonb_typeof(p) = 'object' THEN p ELSE '{}'::jsonb END) e
   WHERE public.trace_span_attributes_ok(jsonb_build_object(e.key, e.value))
$$;
REVOKE ALL ON FUNCTION public.trace_span_attributes(jsonb) FROM PUBLIC;

CREATE FUNCTION public.trace_span_links_ok(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_typeof(p) = 'array' AND jsonb_array_length(p) <= 4 AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p) = 'array' THEN p ELSE '[]'::jsonb END) l
     WHERE CASE WHEN jsonb_typeof(l) <> 'object' THEN true
                ELSE EXISTS (SELECT 1 FROM jsonb_object_keys(l) k
                              WHERE k NOT IN ('traceId','spanId','source'))
                  OR coalesce(l->>'traceId', '') !~ '^[0-9a-f]{32}$'
                  OR coalesce(l->>'spanId', '') !~ '^[0-9a-f]{16}$'
                  OR coalesce(l->>'source', '') NOT IN ('caller','platform') END)
$$;
REVOKE ALL ON FUNCTION public.trace_span_links_ok(jsonb) FROM PUBLIC;

CREATE TABLE trace_spans (
  id bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid,
  effect_id text NOT NULL CHECK (effect_id ~ '^[a-z_]{1,40}:[A-Za-z0-9_.:-]{1,120}$'),
  trace_id text NOT NULL CHECK (trace_id ~ '^[0-9a-f]{32}$'),
  span_id text NOT NULL CHECK (span_id ~ '^[0-9a-f]{16}$'),
  parent_span_id text CHECK (parent_span_id ~ '^[0-9a-f]{16}$'),
  name text NOT NULL CHECK (name IN ('agent_run','run.admitted','run.started','run.cancel_requested',
    'effect.authorized','company.paused','company.resumed','approval.executed','approval.failed',
    'publication.checked','pool_job.queued','pool_job.leased','pool_job.renewed',
    'pool_job.renewal_refused','pool_job.lease_ran_out','pool_job.completed','pool_job.failed',
    'pool_job.expired','pool_job.cancelled','pool_job.worker_stopped','pool_job.pickup_timeout',
    'pool_job.observed')),
  observer text NOT NULL CHECK (observer IN ('api','pool_api','hosted_worker','database','worker_reported')),
  status text NOT NULL CHECK (status IN ('unset','ok','error')),
  started_at timestamptz NOT NULL,
  ended_at timestamptz NOT NULL,
  attributes jsonb NOT NULL CHECK (public.trace_span_attributes_ok(attributes)),
  links jsonb NOT NULL CHECK (public.trace_span_links_ok(links)),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  exported_at timestamptz,
  export_attempts integer NOT NULL DEFAULT 0 CHECK (export_attempts >= 0),
  last_export_error text CHECK (last_export_error ~ '^[a-z0-9_]{1,40}$'),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, effect_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  CHECK (ended_at >= started_at),
  CHECK (span_id IS DISTINCT FROM parent_span_id)
);
CREATE INDEX trace_spans_run ON trace_spans (tenant_id, run_id, started_at, id) WHERE run_id IS NOT NULL;
CREATE INDEX trace_spans_company ON trace_spans (tenant_id, company_id, started_at)
  WHERE name IN ('company.paused','company.resumed');
CREATE INDEX trace_spans_pending ON trace_spans (recorded_at, id) WHERE exported_at IS NULL;

ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE companies FORCE ROW LEVEL SECURITY;

-- Content never changes; export state moves forward only, and only through the export definers.
CREATE FUNCTION trace_span_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'trace_spans rows are immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('app.definer', true) IS DISTINCT FROM 'trace-spans-export'
     OR (NEW.tenant_id, NEW.id, NEW.company_id, NEW.run_id, NEW.effect_id, NEW.trace_id, NEW.span_id,
         NEW.parent_span_id, NEW.name, NEW.observer, NEW.status, NEW.started_at, NEW.ended_at,
         NEW.attributes, NEW.links, NEW.recorded_at)
        IS DISTINCT FROM
        (OLD.tenant_id, OLD.id, OLD.company_id, OLD.run_id, OLD.effect_id, OLD.trace_id, OLD.span_id,
         OLD.parent_span_id, OLD.name, OLD.observer, OLD.status, OLD.started_at, OLD.ended_at,
         OLD.attributes, OLD.links, OLD.recorded_at)
     OR OLD.exported_at IS NOT NULL
     OR NEW.export_attempts < OLD.export_attempts THEN
    RAISE EXCEPTION 'trace_spans rows are immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION trace_span_guard() FROM PUBLIC;
CREATE TRIGGER trace_spans_guard BEFORE UPDATE OR DELETE ON trace_spans
  FOR EACH ROW EXECUTE FUNCTION trace_span_guard();

ALTER TABLE trace_spans ENABLE ROW LEVEL SECURITY;
ALTER TABLE trace_spans FORCE ROW LEVEL SECURITY;
REVOKE ALL ON trace_spans FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY trace_spans_read ON trace_spans FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT ON trace_spans TO app_runtime;
CREATE POLICY trace_spans_writer ON trace_spans FOR INSERT TO aicos_owner
  WITH CHECK (current_setting('app.definer', true) = 'trace-spans');
CREATE POLICY trace_spans_export_read ON trace_spans FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) IN ('trace-spans','trace-spans-export'));
CREATE POLICY trace_spans_export ON trace_spans FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'trace-spans-export')
  WITH CHECK (current_setting('app.definer', true) = 'trace-spans-export');
-- The run's end links the pause that refused it.
CREATE POLICY company_admission_decisions_trace ON company_admission_decisions FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'trace-spans');

CREATE FUNCTION public.trace_id_for(p_kind text, p_id uuid) RETURNS text
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT md5('aicos-trace:' || p_kind || ':' || p_id::text) $$;
REVOKE ALL ON FUNCTION public.trace_id_for(text, uuid) FROM PUBLIC;

CREATE FUNCTION public.trace_span_id_for(p_effect text) RETURNS text
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT left(md5('aicos-span:' || p_effect), 16) $$;
REVOKE ALL ON FUNCTION public.trace_span_id_for(text) FROM PUBLIC;

-- Who is observing, from the session's login role (a GUC cannot promote a worker).
CREATE FUNCTION public.trace_observer() RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE session_user::text
           WHEN 'aicos_worker' THEN 'hosted_worker'
           WHEN 'app_runtime' THEN CASE WHEN current_setting('app.definer', true) = 'pool-jobs'
                                        THEN 'pool_api' ELSE 'api' END
           ELSE 'database' END
$$;
REVOKE ALL ON FUNCTION public.trace_observer() FROM PUBLIC;

-- The caller's traceparent (validated by the API and again here), as a link and nothing more.
CREATE FUNCTION public.trace_caller_links() RETURNS jsonb
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v text := coalesce(current_setting('app.caller_traceparent', true), '');
BEGIN
  IF session_user::text <> 'app_runtime'
     OR v !~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$'
     OR substr(v, 4, 32) = repeat('0', 32) OR substr(v, 37, 16) = repeat('0', 16) THEN
    RETURN '[]'::jsonb;
  END IF;
  RETURN jsonb_build_array(jsonb_build_object('traceId', substr(v, 4, 32),
                                              'spanId', substr(v, 37, 16), 'source', 'caller'));
END $$;
REVOKE ALL ON FUNCTION public.trace_caller_links() FROM PUBLIC;

-- Appends one span (callers: the owner's triggers below). Repeats of an effect are ignored.
CREATE FUNCTION public.trace_span_add(p_tenant uuid, p_company uuid, p_run uuid, p_effect text,
    p_trace text, p_parent text, p_name text, p_observer text, p_status text, p_start timestamptz,
    p_end timestamptz, p_attrs jsonb, p_links jsonb)
  RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  v_attrs jsonb := public.trace_span_attributes(p_attrs);
  v_links jsonb := coalesce(p_links, '[]'::jsonb);
  v_request text := coalesce(current_setting('app.caller_request_id', true), '');
BEGIN
  IF p_observer = 'api' THEN
    v_links := v_links || public.trace_caller_links();
    IF session_user::text = 'app_runtime'
       AND v_request ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      v_attrs := v_attrs || jsonb_build_object('aicos.caller_request_id', v_request);
    END IF;
  END IF;
  IF NOT public.trace_span_links_ok(v_links) THEN
    v_links := '[]'::jsonb;
  END IF;
  PERFORM set_config('app.definer', 'trace-spans', true);
  INSERT INTO public.trace_spans (tenant_id, company_id, run_id, effect_id, trace_id, span_id,
      parent_span_id, name, observer, status, started_at, ended_at, attributes, links)
  VALUES (p_tenant, p_company, p_run, p_effect, p_trace, public.trace_span_id_for(p_effect),
          p_parent, p_name, p_observer, p_status, least(p_start, p_end), p_end, v_attrs, v_links)
  ON CONFLICT DO NOTHING;
  PERFORM set_config('app.definer', v_prev, true);
END $$;
REVOKE ALL ON FUNCTION public.trace_span_add(uuid, uuid, uuid, text, text, text, text, text, text,
  timestamptz, timestamptz, jsonb, jsonb) FROM PUBLIC;

-- Why a run ended, as a code (never the failure text).
CREATE FUNCTION public.trace_refusal_code(p_reason text) RETURNS text
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN p_reason IS NULL THEN NULL
              WHEN p_reason ~ 'company_paused' THEN 'company_paused'
              WHEN p_reason ~ 'run_cancel_requested' THEN 'run_cancel_requested'
              WHEN p_reason ~ 'run_deadline_passed' THEN 'run_deadline_passed'
              WHEN p_reason ~ 'run_effect_refused' THEN 'run_effect_refused' END
$$;
REVOKE ALL ON FUNCTION public.trace_refusal_code(text) FROM PUBLIC;

/*
 * Runs: admitted (insert), started, cancellation requested, and the run's own span when it ends
 * (start = admission, end = the end; the root of the run's trace). A review run links the root of
 * the run it reviews; a run refused by a company pause links the pause decision's span.
 */
CREATE FUNCTION trace_run_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('app.definer', true), '');
  v_observer text := public.trace_observer();
  v_trace text := public.trace_id_for('run', NEW.id);
  v_root text := public.trace_span_id_for('run:' || NEW.id::text);
  v_links jsonb := '[]'::jsonb;
  v_refusal text;
  v_pause uuid;
BEGIN
  IF NEW.review_of_run_id IS NOT NULL THEN
    v_links := jsonb_build_array(jsonb_build_object(
      'traceId', public.trace_id_for('run', NEW.review_of_run_id),
      'spanId', public.trace_span_id_for('run:' || NEW.review_of_run_id::text), 'source', 'platform'));
  END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM public.trace_span_add(NEW.tenant_id, NEW.company_id, NEW.id, 'run_admitted:' || NEW.id,
      v_trace, v_root, 'run.admitted', v_observer, 'ok', NEW.created_at, NEW.created_at,
      jsonb_build_object('aicos.run.kind', CASE WHEN NEW.review_of_run_id IS NULL THEN 'task' ELSE 'review' END,
                         'aicos.run.execution_route', NEW.execution_route,
                         'aicos.correlation_id', NEW.correlation_id),
      v_links);
    RETURN NULL;
  END IF;
  IF OLD.cancel_requested_at IS NULL AND NEW.cancel_requested_at IS NOT NULL THEN
    PERFORM public.trace_span_add(NEW.tenant_id, NEW.company_id, NEW.id, 'run_cancel:' || NEW.id,
      v_trace, v_root, 'run.cancel_requested', v_observer, 'ok', NEW.cancel_requested_at,
      NEW.cancel_requested_at, '{}'::jsonb, '[]'::jsonb);
  END IF;
  IF OLD.state = 'queued' AND NEW.state = 'running' THEN
    PERFORM public.trace_span_add(NEW.tenant_id, NEW.company_id, NEW.id, 'run_started:' || NEW.id,
      v_trace, v_root, 'run.started', v_observer, 'ok', coalesce(NEW.started_at, clock_timestamp()),
      coalesce(NEW.started_at, clock_timestamp()), '{}'::jsonb, '[]'::jsonb);
  END IF;
  IF OLD.state IN ('queued','running') AND NEW.state IN ('succeeded','failed','cancelled') THEN
    v_refusal := public.trace_refusal_code(NEW.failure_reason);
    IF v_refusal = 'company_paused' THEN
      PERFORM set_config('app.definer', 'trace-spans', true);
      SELECT d.id INTO v_pause FROM public.company_admission_decisions d
       WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.paused
         AND d.created_at <= clock_timestamp()
       ORDER BY d.generation DESC LIMIT 1;
      PERFORM set_config('app.definer', v_prev, true);
      IF v_pause IS NOT NULL THEN
        v_links := v_links || jsonb_build_array(jsonb_build_object(
          'traceId', public.trace_id_for('company', NEW.company_id),
          'spanId', public.trace_span_id_for('company_admission:' || v_pause::text),
          'source', 'platform'));
      END IF;
    END IF;
    PERFORM public.trace_span_add(NEW.tenant_id, NEW.company_id, NEW.id, 'run:' || NEW.id,
      v_trace, NULL, 'agent_run', v_observer,
      CASE NEW.state WHEN 'succeeded' THEN 'ok' WHEN 'failed' THEN 'error' ELSE 'unset' END,
      NEW.created_at, coalesce(NEW.ended_at, clock_timestamp()),
      jsonb_build_object('aicos.run.kind', CASE WHEN NEW.review_of_run_id IS NULL THEN 'task' ELSE 'review' END,
                         'aicos.run.state', NEW.state, 'aicos.run.outcome', NEW.outcome,
                         'aicos.refusal', v_refusal, 'aicos.correlation_id', NEW.correlation_id),
      v_links);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION trace_run_record() FROM PUBLIC;
CREATE TRIGGER agent_runs_trace_admitted AFTER INSERT ON agent_runs
  FOR EACH ROW EXECUTE FUNCTION trace_run_record();
CREATE TRIGGER agent_runs_trace_changed AFTER UPDATE OF state, cancel_requested_at ON agent_runs
  FOR EACH ROW EXECUTE FUNCTION trace_run_record();

-- Tool and publication authorizations that passed the effect fence.
CREATE FUNCTION trace_effect_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM public.trace_span_add(NEW.tenant_id, NEW.company_id, NEW.run_id, 'effect:' || NEW.id,
    public.trace_id_for('run', NEW.run_id), public.trace_span_id_for('run:' || NEW.run_id::text),
    'effect.authorized', public.trace_observer(), 'ok', NEW.authorized_at, NEW.authorized_at,
    jsonb_build_object('aicos.effect.kind', NEW.kind, 'aicos.effect.name', NEW.name,
                       'aicos.effect.seq', NEW.seq),
    '[]'::jsonb);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION trace_effect_record() FROM PUBLIC;
CREATE TRIGGER run_effect_authorizations_trace AFTER INSERT ON run_effect_authorizations
  FOR EACH ROW EXECUTE FUNCTION trace_effect_record();

-- Company pause and resume: one trace per company's admission line. The reason is free text and
-- stays in the decision row.
CREATE FUNCTION trace_company_admission_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM public.trace_span_add(NEW.tenant_id, NEW.company_id, NULL,
    'company_admission:' || NEW.id, public.trace_id_for('company', NEW.company_id), NULL,
    CASE WHEN NEW.paused THEN 'company.paused' ELSE 'company.resumed' END,
    public.trace_observer(), 'ok', NEW.created_at, NEW.created_at,
    jsonb_build_object('aicos.company.generation', NEW.generation, 'aicos.company.paused', NEW.paused),
    '[]'::jsonb);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION trace_company_admission_record() FROM PUBLIC;
CREATE TRIGGER company_admission_decisions_trace AFTER INSERT ON company_admission_decisions
  FOR EACH ROW EXECUTE FUNCTION trace_company_admission_record();

/*
 * Private pool job phases (ADR-0196). The phase's own observer is kept, but never above the
 * session that wrote it: a worker's claim is `worker_reported`, and a phase written by the
 * run-bound worker's session is `hosted_worker` whatever GUC it set.
 */
CREATE FUNCTION trace_pool_phase_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_observer text;
  v_end timestamptz := NEW.at;
BEGIN
  v_observer := CASE WHEN NEW.source = 'worker' THEN 'worker_reported'
                     WHEN session_user::text = 'aicos_worker' THEN 'hosted_worker'
                     WHEN NEW.observer = 'pool_api' AND session_user::text = 'app_runtime' THEN 'pool_api'
                     WHEN NEW.observer = 'hosted_activity' THEN 'hosted_worker'
                     ELSE public.trace_observer() END;
  PERFORM public.trace_span_add(NEW.tenant_id, NEW.company_id, NEW.run_id,
    'pool_job_phase:' || NEW.id,
    CASE WHEN NEW.run_id IS NOT NULL THEN public.trace_id_for('run', NEW.run_id)
         ELSE public.trace_id_for('pool_job', NEW.job_id) END,
    CASE WHEN NEW.run_id IS NOT NULL THEN public.trace_span_id_for('run:' || NEW.run_id::text) END,
    'pool_job.' || NEW.phase, v_observer,
    CASE WHEN NEW.phase IN ('failed','expired','pickup_timeout','renewal_refused') THEN 'error' ELSE 'ok' END,
    v_end - make_interval(secs => coalesce(NEW.duration_ms, 0) / 1000.0), v_end,
    jsonb_build_object('aicos.job.id', NEW.job_id, 'aicos.job.kind', NEW.kind,
                       'aicos.job.attempt', NEW.attempt, 'aicos.job.detail', NEW.detail,
                       'aicos.job.polls', NEW.polls, 'aicos.job.duration_ms', NEW.duration_ms,
                       'aicos.job.worker_reported_at',
                       to_char(NEW.worker_reported_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    '[]'::jsonb);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION trace_pool_phase_record() FROM PUBLIC;
CREATE TRIGGER pool_job_phases_trace AFTER INSERT ON pool_job_phases
  FOR EACH ROW EXECUTE FUNCTION trace_pool_phase_record();

-- Execution of an approved action (its outcome; the target and result stay in the request).
CREATE FUNCTION trace_approval_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_at timestamptz := coalesce(NEW.executed_at, clock_timestamp());
BEGIN
  IF NEW.status IN ('executed','failed') AND OLD.status IS DISTINCT FROM NEW.status THEN
    PERFORM public.trace_span_add(NEW.tenant_id, NEW.company_id, NEW.run_id, 'approval:' || NEW.id,
      CASE WHEN NEW.run_id IS NOT NULL THEN public.trace_id_for('run', NEW.run_id)
           ELSE public.trace_id_for('approval', NEW.id) END,
      CASE WHEN NEW.run_id IS NOT NULL THEN public.trace_span_id_for('run:' || NEW.run_id::text) END,
      'approval.' || NEW.status, public.trace_observer(),
      CASE NEW.status WHEN 'executed' THEN 'ok' ELSE 'error' END, v_at, v_at,
      jsonb_build_object('aicos.approval.action', NEW.action, 'aicos.approval.status', NEW.status),
      '[]'::jsonb);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION trace_approval_record() FROM PUBLIC;
CREATE TRIGGER approval_requests_trace AFTER UPDATE OF status ON approval_requests
  FOR EACH ROW EXECUTE FUNCTION trace_approval_record();

-- A read-only observation of what a publication left at the provider (ADR-0167).
CREATE FUNCTION trace_publication_check_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM public.trace_span_add(NEW.tenant_id, NEW.company_id, NEW.run_id,
    'publication_check:' || NEW.id, public.trace_id_for('run', NEW.run_id),
    public.trace_span_id_for('run:' || NEW.run_id::text), 'publication.checked',
    public.trace_observer(), CASE WHEN NEW.outcome = 'verified' THEN 'ok' ELSE 'error' END,
    NEW.started_at, NEW.checked_at,
    jsonb_build_object('aicos.publication.outcome', NEW.outcome,
                       'aicos.publication.authorization_seq', NEW.authorization_seq),
    '[]'::jsonb);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION trace_publication_check_record() FROM PUBLIC;
CREATE TRIGGER run_publication_checks_trace AFTER INSERT ON run_publication_checks
  FOR EACH ROW EXECUTE FUNCTION trace_publication_check_record();

/*
 * The exporter (the API, `app_runtime`): claim pending spans in recording order with row locks
 * (SKIP LOCKED, so concurrent API instances never send the same span), then settle them in the
 * same transaction once the collector answered: exported, or one more failed attempt with a
 * bounded error code. Times are microseconds since the epoch.
 */
CREATE FUNCTION auth.trace_export_claim(p_limit integer)
  RETURNS TABLE (tenant_id uuid, id bigint, company_id uuid, run_id uuid, effect_id text,
                 trace_id text, span_id text, parent_span_id text, name text, observer text,
                 status text, start_us bigint, end_us bigint, attributes jsonb, links jsonb,
                 attempts integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
    RETURN;
  END IF;
  PERFORM set_config('app.definer', 'trace-spans-export', true);
  RETURN QUERY
    SELECT s.tenant_id, s.id, s.company_id, s.run_id, s.effect_id, s.trace_id, s.span_id,
           s.parent_span_id, s.name, s.observer, s.status,
           (extract(epoch FROM s.started_at) * 1000000)::bigint,
           (extract(epoch FROM s.ended_at) * 1000000)::bigint,
           s.attributes, s.links, s.export_attempts
      FROM public.trace_spans s
     WHERE s.exported_at IS NULL
     ORDER BY s.recorded_at, s.id
     LIMIT p_limit
     FOR UPDATE SKIP LOCKED;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.trace_export_claim(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.trace_export_claim(integer) TO app_runtime;

CREATE FUNCTION auth.trace_export_settle(p_tenants uuid[], p_ids bigint[], p_error text)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_n integer;
BEGIN
  IF p_tenants IS NULL OR p_ids IS NULL OR cardinality(p_tenants) <> cardinality(p_ids)
     OR cardinality(p_ids) > 1000 OR (p_error IS NOT NULL AND p_error !~ '^[a-z0-9_]{1,40}$') THEN
    RETURN 0;
  END IF;
  PERFORM set_config('app.definer', 'trace-spans-export', true);
  UPDATE public.trace_spans s
     SET exported_at = CASE WHEN p_error IS NULL THEN clock_timestamp() END,
         export_attempts = s.export_attempts + 1,
         last_export_error = p_error
    FROM unnest(p_tenants, p_ids) AS k(t, i)
   WHERE s.tenant_id = k.t AND s.id = k.i AND s.exported_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('app.definer', '', true);
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION auth.trace_export_settle(uuid[], bigint[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.trace_export_settle(uuid[], bigint[], text) TO app_runtime;

-- The export gap, across tenants and without ids: what is still pending and since when.
CREATE FUNCTION auth.trace_export_metrics()
  RETURNS TABLE (pending bigint, failing bigint, oldest_pending_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.definer', 'trace-spans-export', true);
  RETURN QUERY
    SELECT count(*), count(*) FILTER (WHERE s.export_attempts > 0), min(s.recorded_at)
      FROM public.trace_spans s WHERE s.exported_at IS NULL;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.trace_export_metrics() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.trace_export_metrics() TO app_runtime;
