/**
 * ADR-0209: trace spans for model spend, outcome reconciliation and cross-agent handoffs.
 *
 * Completes the instrumented path of tasks 1d (admission → lease → model/tool authorization →
 * provider reconciliation) and adds the cross-agent links of 5b, using the trusted span outbox of
 * ADR-0200 (`trace_span_add`, observer taken from the login role, allowlisted attributes only):
 * - `model_spend_reservations`: one span when a task run's model call is reserved and one when the
 *   reservation is settled, released or left ambiguous (route, step, attempt, micro-dollars).
 * - `run_outcome_checks`: one span per change of reconciliation state (watching, unknown,
 *   recovered, closed) with the workflow status code and check count.
 * - `run_handoffs`: on the parent's trace, one span when a handoff starts or is refused, with a
 *   platform link to the child run's trace (and the reverse link on the child's admission).
 */
CREATE OR REPLACE FUNCTION public.trace_span_attribute_keys() RETURNS text[]
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT ARRAY['aicos.run.kind','aicos.run.state','aicos.run.outcome','aicos.run.execution_route',
               'aicos.refusal','aicos.correlation_id','aicos.caller_request_id',
               'aicos.effect.kind','aicos.effect.name','aicos.effect.seq',
               'aicos.company.generation','aicos.company.paused',
               'aicos.job.id','aicos.job.kind','aicos.job.attempt','aicos.job.detail',
               'aicos.job.polls','aicos.job.duration_ms','aicos.job.worker_reported_at',
               'aicos.approval.action','aicos.approval.status',
               'aicos.publication.outcome','aicos.publication.authorization_seq',
               'aicos.model.route','aicos.model.step','aicos.model.attempt',
               'aicos.spend.state','aicos.spend.reserved_micros',
               'aicos.outcome.state','aicos.outcome.workflow_status','aicos.outcome.checks',
               'aicos.handoff.role','aicos.handoff.state','aicos.handoff.reserved_micros']::text[]
$$;

ALTER TABLE trace_spans DROP CONSTRAINT trace_spans_name_check;
ALTER TABLE trace_spans ADD CONSTRAINT trace_spans_name_check CHECK (name IN ('agent_run','run.admitted','run.started','run.cancel_requested',
    'effect.authorized','company.paused','company.resumed','approval.executed','approval.failed',
    'publication.checked','pool_job.queued','pool_job.leased','pool_job.renewed',
    'pool_job.renewal_refused','pool_job.lease_ran_out','pool_job.completed','pool_job.failed',
    'pool_job.expired','pool_job.cancelled','pool_job.worker_stopped','pool_job.pickup_timeout',
    'pool_job.observed',
    'model.reserved','model.settled','model.released','model.ambiguous',
    'outcome.watching','outcome.unknown','outcome.recovered','outcome.closed',
    'handoff.started','handoff.refused','handoff.received'));

CREATE FUNCTION trace_spend_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_name text; v_effect text;
BEGIN
  IF NEW.agent_run_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    v_name := 'model.reserved'; v_effect := 'spend:' || NEW.id || ':held';
  ELSIF NEW.state IS DISTINCT FROM OLD.state THEN
    v_name := 'model.' || NEW.state; v_effect := 'spend:' || NEW.id || ':' || NEW.state;
  ELSE
    RETURN NULL;
  END IF;
  PERFORM public.trace_span_add(NEW.tenant_id, NEW.company_id, NEW.agent_run_id, v_effect,
    public.trace_id_for('run', NEW.agent_run_id), public.trace_span_id_for('run:' || NEW.agent_run_id::text),
    v_name, public.trace_observer(), CASE WHEN NEW.state = 'ambiguous' THEN 'error' ELSE 'ok' END,
    clock_timestamp(), clock_timestamp(),
    jsonb_build_object('aicos.model.route', left(regexp_replace(NEW.route, '[^A-Za-z0-9_.:-]', '_', 'g'), 64),
                       'aicos.model.step', left(regexp_replace(NEW.step, '[^A-Za-z0-9_.:-]', '_', 'g'), 64),
                       'aicos.model.attempt', NEW.attempt, 'aicos.spend.state', NEW.state,
                       'aicos.spend.reserved_micros', NEW.reserved_micros),
    '[]'::jsonb);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION trace_spend_record() FROM PUBLIC;
CREATE TRIGGER model_spend_reservations_trace AFTER INSERT OR UPDATE OF state ON model_spend_reservations
  FOR EACH ROW EXECUTE FUNCTION trace_spend_record();

CREATE POLICY agent_runs_trace_outcome ON agent_runs FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'trace-outcome');
CREATE FUNCTION trace_outcome_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_company uuid; v_prev text := coalesce(current_setting('app.definer', true), '');
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.state IS NOT DISTINCT FROM OLD.state THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.definer', 'trace-outcome', true);
  SELECT r.company_id INTO v_company FROM public.agent_runs r WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id;
  PERFORM set_config('app.definer', v_prev, true);
  IF v_company IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM public.trace_span_add(NEW.tenant_id, v_company, NEW.run_id,
    'outcome:' || NEW.run_id || ':' || NEW.state || ':' || NEW.checks,
    public.trace_id_for('run', NEW.run_id), public.trace_span_id_for('run:' || NEW.run_id::text),
    'outcome.' || NEW.state, public.trace_observer(),
    CASE WHEN NEW.state = 'unknown' THEN 'error' ELSE 'ok' END, clock_timestamp(), clock_timestamp(),
    jsonb_build_object('aicos.outcome.state', NEW.state, 'aicos.outcome.checks', NEW.checks)
      || CASE WHEN NEW.workflow_status IS NOT NULL
              THEN jsonb_build_object('aicos.outcome.workflow_status', NEW.workflow_status) ELSE '{}'::jsonb END,
    '[]'::jsonb);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION trace_outcome_record() FROM PUBLIC;
CREATE TRIGGER run_outcome_checks_trace AFTER INSERT OR UPDATE OF state ON run_outcome_checks
  FOR EACH ROW EXECUTE FUNCTION trace_outcome_record();

CREATE FUNCTION trace_handoff_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_links jsonb := '[]'::jsonb;
BEGIN
  IF NEW.state IS NOT DISTINCT FROM OLD.state OR NEW.state = 'requested' THEN
    RETURN NULL;
  END IF;
  IF NEW.child_run_id IS NOT NULL THEN
    v_links := jsonb_build_array(jsonb_build_object(
      'traceId', public.trace_id_for('run', NEW.child_run_id),
      'spanId', public.trace_span_id_for('run:' || NEW.child_run_id::text), 'source', 'platform'));
    -- The child's side: its admission links back to the parent's trace.
    PERFORM public.trace_span_add(NEW.tenant_id, NEW.company_id, NEW.child_run_id,
      'handoff_in:' || NEW.id, public.trace_id_for('run', NEW.child_run_id),
      public.trace_span_id_for('run:' || NEW.child_run_id::text), 'handoff.received',
      public.trace_observer(), 'ok', clock_timestamp(), clock_timestamp(),
      jsonb_build_object('aicos.handoff.role', NEW.role, 'aicos.handoff.state', NEW.state),
      jsonb_build_array(jsonb_build_object(
        'traceId', public.trace_id_for('run', NEW.parent_run_id),
        'spanId', public.trace_span_id_for('run:' || NEW.parent_run_id::text), 'source', 'platform')));
  END IF;
  PERFORM public.trace_span_add(NEW.tenant_id, NEW.company_id, NEW.parent_run_id,
    'handoff:' || NEW.id || ':' || NEW.state, public.trace_id_for('run', NEW.parent_run_id),
    public.trace_span_id_for('run:' || NEW.parent_run_id::text), 'handoff.' || NEW.state,
    public.trace_observer(), CASE WHEN NEW.state = 'refused' THEN 'error' ELSE 'ok' END,
    clock_timestamp(), clock_timestamp(),
    jsonb_build_object('aicos.handoff.role', NEW.role, 'aicos.handoff.state', NEW.state)
      || CASE WHEN NEW.reserved_micros IS NOT NULL
              THEN jsonb_build_object('aicos.handoff.reserved_micros', NEW.reserved_micros) ELSE '{}'::jsonb END,
    v_links);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION trace_handoff_record() FROM PUBLIC;
CREATE TRIGGER run_handoffs_trace AFTER UPDATE OF state ON run_handoffs
  FOR EACH ROW EXECUTE FUNCTION trace_handoff_record();
