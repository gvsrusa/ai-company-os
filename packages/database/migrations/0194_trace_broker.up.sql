/**
 * ADR-0209 (amended): trusted spans for credential broker calls (ADR-0207).
 *
 * Every broker receipt (performed, failed or denied) adds one span to the run's trace in the
 * receipt's transaction, through the same outbox as ADR-0200: the observer comes from the login
 * role, only allowlisted attributes are kept (method, outcome, status, denial code, credential
 * source and path; never the path, query, host or response). Receipts are written only by the
 * API's service principal, so no agent or worker can write an authoritative broker observation.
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
               'aicos.handoff.role','aicos.handoff.state','aicos.handoff.reserved_micros',
               'aicos.broker.method','aicos.broker.outcome','aicos.broker.status_code',
               'aicos.broker.denial_code','aicos.broker.credential_source',
               'aicos.broker.credential_path']::text[]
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
    'handoff.started','handoff.refused','handoff.received',
    'broker.performed','broker.failed','broker.denied'));

CREATE FUNCTION trace_broker_record() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM public.trace_span_add(NEW.tenant_id, NEW.company_id, NEW.run_id, 'broker:' || NEW.id,
    public.trace_id_for('run', NEW.run_id), public.trace_span_id_for('run:' || NEW.run_id::text),
    'broker.' || NEW.outcome, public.trace_observer(),
    CASE WHEN NEW.outcome = 'performed' THEN 'ok' ELSE 'error' END, NEW.created_at, NEW.created_at,
    jsonb_strip_nulls(jsonb_build_object('aicos.broker.method', NEW.method, 'aicos.broker.outcome', NEW.outcome,
      'aicos.broker.status_code', NEW.status_code, 'aicos.broker.denial_code', NEW.denial_code,
      'aicos.broker.credential_source', NEW.credential_source,
      'aicos.broker.credential_path', NEW.credential_path, 'aicos.effect.seq', NEW.tool_seq)),
    '[]'::jsonb);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION trace_broker_record() FROM PUBLIC;
CREATE TRIGGER credential_broker_receipts_trace AFTER INSERT ON credential_broker_receipts
  FOR EACH ROW EXECUTE FUNCTION trace_broker_record();
