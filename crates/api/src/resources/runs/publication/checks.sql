SELECT json_build_object('id',c.id,'outcome',c.outcome,'effect',CASE
  WHEN c.outcome='verified' THEN 'verified'
  WHEN c.outcome IN ('branch_other_parent','branch_other_tree','pull_request_head_moved','pull_request_retargeted','pull_request_closed','pull_request_other_repository') THEN 'mismatch'
  ELSE 'unresolved' END,'attemptSeq',c.authorization_seq,'branch',c.branch,'expected',c.expected,'observed',c.observed,'comparison',c.comparison,'detail',c.detail,
  'pullRequest',CASE WHEN c.outcome='verified' AND c.pull_request_number IS NOT NULL AND c.pull_request_url IS NOT NULL THEN json_build_object('number',c.pull_request_number,'url',c.pull_request_url) END,
  'checkedBy',c.checked_by,'startedAt',to_char(c.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'checkedAt',to_char(c.checked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text FROM run_publication_checks c
