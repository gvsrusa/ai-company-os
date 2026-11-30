SELECT json_build_object('transitionId',c.transition_id,'pullRequestId',c.pull_request_id,'number',c.pr_number,
    'headSha',c.head_sha,'headBranch',c.head_branch,'baseBranch',c.base_branch,'pinnedBy',c.created_by,
    'pinnedAt',to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'replacement',(SELECT json_build_object('pullRequestId',p.id,'number',p.number,'url',p.url)
        FROM pull_requests p WHERE p.run_id=r.id AND p.continues_pull_request_id=c.pull_request_id LIMIT 1))::text
FROM agent_runs r JOIN rework_continuations c ON c.transition_id=r.feedback_transition_id WHERE r.id=$1::text::uuid
