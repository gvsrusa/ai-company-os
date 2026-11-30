-- The failure and its acceptance transition were written in the same transaction. Compare their
-- full database timestamps before formatting either timestamp for the caller.
, records AS (
    SELECT f.*,tt.id AS transition,tt.created_at AS accepted_at,r.transition_id AS receipt,r.task_description,
        k.id AS summary,k.rebuilt_from_failure_id,
        CASE WHEN r.transition_id IS NOT NULL AND k.id IS NULL THEN
            EXISTS(SELECT 1 FROM task_transition_evidence te JOIN evidence_records e ON e.tenant_id=te.tenant_id AND e.id=te.evidence_id WHERE te.transition_id=tt.id)
            OR EXISTS(SELECT 1 FROM evidence_records e WHERE e.company_id=f.company_id AND e.created_at<=tt.created_at AND (
                (e.subject_type='task' AND e.subject_id=f.subject_id)
                OR (e.subject_type='run' AND EXISTS(SELECT 1 FROM agent_runs a WHERE a.id=e.subject_id AND a.task_id=f.subject_id))
                OR (e.subject_type='pull_request' AND EXISTS(SELECT 1 FROM pull_requests p WHERE p.id=e.subject_id AND p.task_id=f.subject_id))
            )) END AS has_evidence
    FROM failures f LEFT JOIN LATERAL (
        SELECT id,created_at FROM task_transitions WHERE company_id=f.company_id AND task_id=f.subject_id AND to_state='accepted'
            AND created_at=f.at AND correlation_id=f.correlation_id AND f.subject_type='task' ORDER BY id LIMIT 1
    ) tt ON true LEFT JOIN task_acceptance_receipts r ON r.transition_id=tt.id
    LEFT JOIN knowledge_items k ON k.origin_transition_id=tt.id
), recoveries AS (
    SELECT r.*,CASE WHEN r.subject_type<>'task' THEN NULL
        WHEN r.transition IS NULL THEN json_build_object('taskId',r.subject_id,'summaryId',null,
            'missing',ARRAY['The acceptance this failure belongs to is not recorded for the task.'],
            'state','not_reconstructable','transitionId',null,'acceptedAt',null)
        ELSE json_build_object('taskId',r.subject_id,'summaryId',r.summary,'missing',CASE
            WHEN r.summary IS NOT NULL AND r.rebuilt_from_failure_id IS NULL THEN ARRAY[]::text[]
            WHEN r.receipt IS NULL AND r.summary IS NULL THEN ARRAY['The acceptance receipt: this acceptance has none (it predates receipts), so the title, criteria, reason and cited evidence accepted were not frozen and are not reconstructed from today’s task.']
            WHEN r.summary IS NULL AND NOT r.has_evidence THEN ARRAY['Evidence: no evidence was linked to the task when it was accepted, so no summary was due.']
            WHEN r.task_description IS NULL THEN ARRAY['the task description as it read at acceptance (the receipt does not record it).']
            ELSE ARRAY[]::text[] END,
            'transitionId',r.transition,'acceptedAt',to_char(r.accepted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'state',CASE WHEN r.summary IS NOT NULL THEN 'rebuilt' WHEN r.receipt IS NOT NULL AND r.has_evidence THEN 'rebuildable' ELSE 'not_reconstructable' END) END AS recovery
    FROM records r
)
