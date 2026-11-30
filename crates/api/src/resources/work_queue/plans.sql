SELECT d.id,d.company_id,d.project_id,d.version,d.status,d.project_name,d.planner_name,d.failure_reason,d.objective_id,
       o.title AS objective_title,o.version AS objective_now,p.objective_id AS linked_objective,
       coalesce((SELECT max(to_objective_version) FROM plan_draft_objective_confirmations WHERE draft_id=d.id),d.objective_version) AS served,
       (SELECT count(*) FROM plan_draft_tasks WHERE draft_id=d.id AND selected) AS selected,
       coalesce(a.assignee_id,d.created_by) AS holder,m.role,m.state,a.assigned_by,who.display_name,
       coalesce(a.revision,0) AS revision, CASE WHEN d.status='failed' THEN d.updated_at ELSE coalesce(a.created_at,d.generated_at,d.updated_at) END AS since
FROM plan_drafts d JOIN objectives o ON o.id=d.objective_id JOIN projects p ON p.id=d.project_id
LEFT JOIN LATERAL (SELECT assignee_id,assigned_by,revision,created_at FROM plan_review_assignments
    WHERE draft_id=d.id AND d.status='ready' ORDER BY revision DESC LIMIT 1)a ON true
LEFT JOIN memberships m ON m.user_id=coalesce(a.assignee_id,d.created_by) AND m.tenant_id=d.tenant_id
LEFT JOIN auth.tenant_members() who ON who.user_id=a.assigned_by
WHERE d.status IN ('ready','failed') AND NOT EXISTS(SELECT 1 FROM plan_draft_queue_dismissals x WHERE x.draft_id=d.id AND x.draft_version=d.version
    AND x.user_id=(SELECT id FROM caller) AND (d.status='failed' OR x.assignment_revision=coalesce(a.revision,0)))
  AND (d.status='ready' OR NOT EXISTS(SELECT 1 FROM plan_drafts n WHERE n.retry_of=d.id OR (n.objective_id=d.objective_id AND n.project_id=d.project_id AND n.created_at>d.created_at)))
