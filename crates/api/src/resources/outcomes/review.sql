WITH facts AS (
    SELECT r.*,c.state AS observed,c.workflow_status,c.detail,c.checks,c.last_checked_at,c.revision,
        (SELECT count(*) FROM model_spend_reservations WHERE agent_run_id=r.id) AS calls,
        (SELECT count(*) FROM run_effect_authorizations WHERE run_id=r.id AND kind='tool') AS tools,
        (SELECT count(*) FROM run_effect_authorizations WHERE run_id=r.id AND kind='publication') AS publications,
        (SELECT count(*) FROM run_events WHERE run_id=r.id) AS events,
        (SELECT max(created_at) FROM run_events WHERE run_id=r.id) AS last_event,
        (SELECT state FROM run_cancellations WHERE run_id=r.id) AS delivery,
        ARRAY_REMOVE(ARRAY[CASE WHEN r.state NOT IN ('queued','running') THEN 'run_ended' END,
            CASE WHEN r.cancel_requested_at IS NULL THEN 'not_fenced' END,
            CASE WHEN c.state IS DISTINCT FROM 'unknown' THEN 'outcome_not_unknown' END,
            CASE WHEN auth.membership_role(auth.current_tenant_id())<>'owner' THEN 'not_owner' END],null) AS blockers
    FROM agent_runs r LEFT JOIN run_outcome_checks c ON c.run_id=r.id WHERE r.id=$1::text::uuid
)
SELECT json_build_object('runId',f.id,'runState',f.state,'eligible',cardinality(f.blockers)=0,'blockers',f.blockers,
    'observation',CASE WHEN f.observed IS NOT NULL THEN json_build_object('state',f.observed,'workflowStatus',f.workflow_status,'detail',f.detail,'checks',f.checks,
        'lastCheckedAt',to_char(f.last_checked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'revision',f.revision) END,
    'cancellation',CASE WHEN f.cancel_requested_at IS NOT NULL THEN json_build_object(
        'requestedAt',to_char(f.cancel_requested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'requestedBy',f.cancel_requested_by,'delivery',f.delivery) END,
    'effects',json_build_object('modelCalls',f.calls,'toolEffects',f.tools,'publications',f.publications,'events',f.events,'lastEventAt',to_char(f.last_event AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    'unsettled',(SELECT json_build_object('calls',count(*),'micros',coalesce(sum(reserved_micros),0)) FROM model_spend_reservations WHERE agent_run_id=f.id AND state IN ('held','ambiguous') AND reserved_micros>0),
    'abandonment',
