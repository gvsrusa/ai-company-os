SELECT json_build_object(
    'id',p.id,'number',p.number,'url',p.url,'state',p.state,'headSha',p.head_sha,
    'mergeCommitSha',p.merge_commit_sha,'matchedBy',CASE WHEN p.merge_commit_sha=ANY($2::text[])
        THEN 'merge_commit_sha' ELSE 'head_sha' END,
    'checksStatus',p.checks_status,'checksCompleteness',p.checks_completeness,'checks',p.checks,
    'observedAt',to_char(p.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'task',json_build_object('id',t.id,'projectId',t.project_id,'title',t.title,'state',t.state)
)::text FROM pull_requests p JOIN tasks t ON t.id=p.task_id
WHERE p.repository_id=$1::text::uuid AND (p.merge_commit_sha=ANY($2) OR p.head_sha=ANY($2))
ORDER BY p.number
