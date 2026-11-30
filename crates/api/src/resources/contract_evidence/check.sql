SELECT json_build_object('id',id,'pullRequestId',pull_request_id,'applicationId',application_id,'headSha',head_sha,
  'status',status,'compatibility',compatibility,'interfaces',results,'environments',environments,'coverageNote',coverage_note,
  'requestedBy',requested_by,'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'versions',version_results)::text
FROM pull_request_impact_checks
WHERE pull_request_id=$1::text::uuid AND ($2::text IS NULL OR id=$2::text::uuid)
ORDER BY created_at DESC,id DESC LIMIT 1
