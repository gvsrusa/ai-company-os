SELECT d.id::text,d.created_by::text,d.company_id::text,d.objective_id::text,d.status,d.version,
       a.id::text AS assignment_id,a.revision,a.draft_version,a.assignee_id::text,a.previous_assignee_id::text,
       a.assigned_by::text,to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,a.note,
       coalesce(m.state='active' AND m.role IN ('member','admin','owner'),false) AS eligible
FROM plan_drafts d
LEFT JOIN LATERAL (
    SELECT * FROM plan_review_assignments WHERE draft_id=d.id ORDER BY revision DESC LIMIT 1
) a ON true
LEFT JOIN memberships m ON m.tenant_id=d.tenant_id AND m.user_id=coalesce(a.assignee_id,d.created_by)
WHERE d.id=$1::text::uuid
