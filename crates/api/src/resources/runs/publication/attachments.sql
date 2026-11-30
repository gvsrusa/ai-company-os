SELECT json_build_object('id',e.id,'evidenceId',e.evidence_id,'taskId',e.task_id,'runId',e.run_id,'attemptSeq',e.authorization_seq,
  'repository',r.owner_name||'/'||r.repo_name,'pullRequest',json_build_object('number',e.pull_request_number,'url',e.pull_request_url),'headSha',e.head_sha,
  'baseSha',o.expected->>'baseSha','treeSha',o.observed->>'treeSha','branch',o.branch,'selectedCheckId',e.selected_check_id,'observationCheckId',e.observation_check_id,
  'observedAt',to_char(o.checked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'attachedBy',e.attached_by,
  'attachedAt',to_char(e.attached_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text FROM task_publication_evidence e
JOIN repositories r ON r.tenant_id=e.tenant_id AND r.id=e.repository_id
JOIN run_publication_checks o ON o.tenant_id=e.tenant_id AND o.id=e.observation_check_id
