SELECT json_build_object(
    'id',l.id,'deploymentId',l.deployment_id,'note',l.note,'linkedBy',l.linked_by,
    'createdAt',to_char(l.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'withdrawal',CASE WHEN w.link_id IS NOT NULL THEN json_build_object('reason',w.reason,'withdrawnBy',w.withdrawn_by,
        'withdrawnAt',to_char(w.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END,
    'target',CASE WHEN s.id IS NOT NULL THEN json_build_object('type','signal','id',s.id,'kind',s.kind,
        'severity',s.severity,'title',s.title,'status',s.status,'environment',s.environment,
        'receivedAt',to_char(s.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'closingChangeRecordId',s.closing_change_record_id,'changeRecords',
        (SELECT coalesce(json_agg(json_build_object('id',c.id,'summary',c.summary,'status',c.status)
            ORDER BY c.created_at),'[]') FROM change_records c WHERE c.signal_id=s.id))
    ELSE json_build_object('type','change_record','id',c.id,'taskId',c.task_id,'signalId',c.signal_id,
        'summary',c.summary,'status',c.status,'evidenceIds',
        (SELECT coalesce(json_agg(e.id ORDER BY e.observed_at),'[]') FROM evidence_records e
            WHERE e.subject_type='change_record' AND e.subject_id=c.id)) END
)::text FROM deployment_verification_links l
LEFT JOIN deployment_verification_link_withdrawals w ON w.tenant_id=l.tenant_id AND w.link_id=l.id
LEFT JOIN signals s ON s.id=l.signal_id
LEFT JOIN change_records c ON c.id=l.change_record_id
WHERE l.deployment_id=$1::text::uuid AND (s.id IS NOT NULL OR c.id IS NOT NULL)
ORDER BY l.created_at,l.id
