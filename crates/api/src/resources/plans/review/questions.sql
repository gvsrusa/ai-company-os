SELECT q.id::text,q.revision,q.draft_version,q.note,q.assigned_by::text,q.assignee_id::text,
       to_char(q.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS asked_at,
       x.answer,x.answered_by::text,x.draft_version AS reviewed_version,r.assignee_id::text AS returned_to,
       to_char(x.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS answered_at
FROM plan_review_assignments q
LEFT JOIN plan_review_answers x ON x.tenant_id=q.tenant_id AND x.draft_id=q.draft_id AND x.question_revision=q.revision
LEFT JOIN plan_review_assignments r ON r.tenant_id=x.tenant_id AND r.draft_id=x.draft_id AND r.revision=x.return_revision
WHERE q.draft_id=$1::text::uuid AND q.note IS NOT NULL ORDER BY q.revision DESC LIMIT 50
