json_build_object('id',id,'pullRequestId',pull_request_id,'checkId',check_id,'headSha',head_sha,
  'compatibility',compatibility,'reason',reason,'recordedBy',recorded_by,
  'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
