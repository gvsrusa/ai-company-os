/**
 * ADR-0209 (fix): an abandoned outcome check (ADR-0084 state `abandoned`) also adds a span.
 * Migration 0192 allowed only watching/unknown/recovered/closed, so abandoning a run failed.
 */
ALTER TABLE trace_spans DROP CONSTRAINT trace_spans_name_check;
ALTER TABLE trace_spans ADD CONSTRAINT trace_spans_name_check CHECK (name IN ('agent_run','run.admitted','run.started','run.cancel_requested',
    'effect.authorized','company.paused','company.resumed','approval.executed','approval.failed',
    'publication.checked','pool_job.queued','pool_job.leased','pool_job.renewed',
    'pool_job.renewal_refused','pool_job.lease_ran_out','pool_job.completed','pool_job.failed',
    'pool_job.expired','pool_job.cancelled','pool_job.worker_stopped','pool_job.pickup_timeout',
    'pool_job.observed',
    'model.reserved','model.settled','model.released','model.ambiguous',
    'outcome.watching','outcome.unknown','outcome.recovered','outcome.closed','outcome.abandoned',
    'handoff.started','handoff.refused','handoff.received',
    'broker.performed','broker.failed','broker.denied'));
