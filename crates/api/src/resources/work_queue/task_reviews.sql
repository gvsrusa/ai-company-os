SELECT t.id,t.title,t.company_id,t.project_id,t.updated_at,b.basis,
       CASE WHEN b.basis='named_reviewer' THEN (
         SELECT json_build_object(
             'answers',coalesce(json_agg(json_build_object('questionId',q.id,'assigneeUserId',q.assignee_user_id,'cited',CASE WHEN q.run_id IS NULL THEN 'evidence' ELSE 'run' END,
                    'answeredAt',to_char(q.answered_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY q.created_at,q.id) FILTER (WHERE q.status='answered' AND q.answered_at IS NOT NULL),'[]'),
             'needsAnotherTeammate',coalesce(json_agg(json_build_object('questionId',q.id,'assigneeUserId',q.assignee_user_id,'reason',why.reason) ORDER BY q.created_at,q.id)
                   FILTER (WHERE q.status='open' AND why.reason IS NOT NULL),'[]'))
         FROM task_review_questions q
         LEFT JOIN memberships m ON m.user_id=q.assignee_user_id AND m.tenant_id=q.tenant_id
         CROSS JOIN LATERAL (SELECT CASE WHEN q.return_reason IS NOT NULL THEN 'returned' WHEN m.user_id IS NULL THEN 'not_a_member'
             WHEN m.state='suspended' THEN 'suspended' WHEN m.state='invited' THEN 'invited' WHEN m.state<>'active' THEN 'not_a_member'
             WHEN m.role NOT IN ('owner','admin','member') THEN 'role_cannot_answer' END AS reason)why
         WHERE q.task_id=t.id AND q.reviewer_user_id=(SELECT id FROM caller) AND q.review_transition_id=task_review_transition(q.tenant_id,q.task_id)
         AND (q.status='open' OR (q.status='answered' AND NOT EXISTS(SELECT 1 FROM task_review_answer_reads rr WHERE rr.question_id=q.id AND rr.user_id=q.reviewer_user_id AND rr.tenant_id=q.tenant_id)))
       ) END AS questions
FROM tasks t CROSS JOIN LATERAL (SELECT
