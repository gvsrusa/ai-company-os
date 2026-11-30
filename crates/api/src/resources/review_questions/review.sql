SELECT company_id::text,
 CASE WHEN state='in_review' THEN task_review_transition(tenant_id,id)::text END AS transition, reviewer_user_id::text
 FROM tasks WHERE id=$1::text::uuid
