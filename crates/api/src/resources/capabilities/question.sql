SELECT r.company_id::text, r.id::text, r.version, r.requested_by::text,
       d.id::text AS decision, d.actor_id::text AS asked_by, d.reason,
       to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS asked_at,
       coalesce(a.assignee_id,r.requested_by)::text AS holder
FROM capability_requests r
JOIN LATERAL (
  SELECT id, actor_id, reason, created_at FROM capability_decisions
  WHERE request_id=r.id AND to_state='needs_clarification' ORDER BY created_at DESC,id DESC LIMIT 1
) d ON true
LEFT JOIN LATERAL (
  SELECT assignee_id FROM capability_question_assignments WHERE decision_id=d.id ORDER BY created_at DESC,id DESC LIMIT 1
) a ON true
WHERE r.id=$1::text::uuid AND r.state='needs_clarification'
