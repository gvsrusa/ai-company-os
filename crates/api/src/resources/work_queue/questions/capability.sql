SELECT c.id,c.company_id,rp.id AS project_id, pp.id AS provider_id, rp.name AS requester, pp.name AS provider,
       c.title,c.requested_by,d.id AS decision,d.reason,d.actor_id,d.created_at AS asked_at,
       a.id AS assignment,a.kind,a.previous_assignee_id,a.assigned_by,a.reason AS assignment_reason,a.created_at AS assigned_at,
       coalesce(a.assignee_id,c.requested_by) AS holder,m.role,m.state,who.display_name,s.id AS suspension,s.created_at AS suspended_at,
       (SELECT count(*) FROM auth.tenant_members() u
        WHERE u.state='active' AND u.role IN ('owner','admin','member') AND u.user_id<>coalesce(a.assignee_id,c.requested_by)
        AND NOT EXISTS (SELECT 1 FROM capability_decisions v WHERE v.request_id=c.id AND v.actor_id=u.user_id AND v.kind IN
          ('triage','accepted','rejected','needs_clarification','alternative_proposed','provider_started','provider_review','provider_rework','published','scheduled','consolidated'))) AS recipients
FROM capability_requests c
JOIN projects rp ON rp.id=c.requester_project_id
JOIN projects pp ON pp.id=c.provider_project_id
JOIN LATERAL (SELECT * FROM capability_decisions d WHERE d.request_id=c.id AND to_state='needs_clarification' ORDER BY d.created_at DESC,d.id DESC LIMIT 1)d ON true
LEFT JOIN LATERAL (SELECT * FROM capability_question_assignments a WHERE decision_id=d.id ORDER BY created_at DESC,id DESC LIMIT 1)a ON true
LEFT JOIN memberships m ON m.tenant_id=c.tenant_id AND m.user_id=coalesce(a.assignee_id,c.requested_by)
LEFT JOIN auth.tenant_members() who ON who.user_id=coalesce(a.assignee_id,c.requested_by)
LEFT JOIN LATERAL (SELECT s.id,s.created_at FROM membership_suspensions s WHERE s.user_id=m.user_id AND s.tenant_id=m.tenant_id AND m.state='suspended'
  AND NOT EXISTS (SELECT 1 FROM membership_reinstatements r WHERE r.suspension_id=s.id AND r.tenant_id=s.tenant_id)
  ORDER BY s.created_at DESC,s.id DESC LIMIT 1)s ON true
WHERE c.state='needs_clarification'
