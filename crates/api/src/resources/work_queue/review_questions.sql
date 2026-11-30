SELECT q.id,q.company_id,q.task_id,q.run_id,q.created_at,t.title,t.project_id,m.display_name AS reviewer_name
FROM task_review_questions q
JOIN tasks t ON t.id=q.task_id AND t.tenant_id=q.tenant_id
LEFT JOIN auth.tenant_members() m ON m.user_id=q.reviewer_user_id
WHERE q.status='open' AND q.assignee_user_id=(SELECT id FROM caller) AND q.return_reason IS NULL
  AND t.state='in_review' AND t.reviewer_user_id=q.reviewer_user_id
  AND q.review_transition_id=task_review_transition(q.tenant_id,q.task_id)
