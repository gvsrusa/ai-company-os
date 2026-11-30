SELECT json_build_object('taskId',t.id,'taskTitle',t.title,'transitionId',x.id,
   'acceptedAt',to_char(x.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'acceptedBy',x.actor_id,'attribution',CASE WHEN rc.transition_id IS NULL THEN 'unspecified' ELSE 'receipt' END,
   'runId',rc.reviewed_run_id,'pullRequest',CASE WHEN rc.pr_selection='reviewed' AND rc.pull_request_id IS NOT NULL
        AND rc.pr_number IS NOT NULL AND rc.pr_head_sha IS NOT NULL THEN
        json_build_object('id',rc.pull_request_id,'number',rc.pr_number,'headSha',rc.pr_head_sha) END)::text
FROM task_transitions x JOIN tasks t ON t.id=x.task_id
LEFT JOIN task_acceptance_receipts rc ON rc.transition_id=x.id
WHERE t.project_id=$1::text::uuid AND x.to_state='accepted' AND x.actor_type='human'
ORDER BY x.created_at,x.id LIMIT 1
