SELECT json_build_object('id',rv.id,'transitionId',rv.transition_id,'outcome',rv.outcome,'reason',rv.reason,
    'followUp',CASE WHEN ft.id IS NOT NULL THEN json_build_object('taskId',ft.id,'title',ft.title,'state',ft.state) END,
    'decidedBy',rv.created_by,'decidedAt',to_char(rv.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
FROM knowledge_acceptance_reviews rv LEFT JOIN tasks ft ON ft.tenant_id=rv.tenant_id AND ft.id=rv.follow_up_task_id
WHERE rv.tenant_id=$1::text::uuid AND rv.knowledge_item_id=$2::text::uuid AND rv.transition_id=$3::text::uuid
  AND coalesce(rv.head_id,rv.knowledge_item_id)=coalesce($4::text::uuid,rv.knowledge_item_id) AND rv.head_invalidated=$5
ORDER BY rv.created_at LIMIT 1
