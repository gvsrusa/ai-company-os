SELECT json_build_object(
    'id',p.id,'repositoryId',p.repository_id,'taskId',p.task_id,'runId',p.run_id,
    'number',p.number,'url',p.url,'headBranch',p.head_branch,'headSha',p.head_sha,
    'baseBranch',p.base_branch,'baseSha',p.base_sha,'state',p.state,
    'checksStatus',p.checks_status,'checks',p.checks,'checksHeadSha',p.checks_head_sha,
    'checksCompleteness',p.checks_completeness,'checksTotal',p.checks_total,
    'observedAt',to_char(p.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'needsRefresh',p.needs_refresh,'mergeCommitSha',p.merge_commit_sha,'continuesPullRequestId',p.continues_pull_request_id
)::text FROM pull_requests p
