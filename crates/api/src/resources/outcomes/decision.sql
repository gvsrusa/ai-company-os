CASE WHEN a.run_id IS NOT NULL THEN json_build_object('runId',a.run_id,'decidedBy',a.decided_by,
    'decidedAt',to_char(a.decided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'reason',a.reason,'checkRevision',a.check_revision,'workflowStatus',a.workflow_status,
    'lastCheckedAt',to_char(a.last_checked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'cancelRequestedAt',to_char(a.cancel_requested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'unsettledCalls',a.unsettled_calls,'unsettledMicros',a.unsettled_micros) END
