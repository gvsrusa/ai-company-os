SELECT json_build_object('intentId',i.id,'agentName',a.name,'taskVersion',i.task_version,
   'expiresAt',to_char(i.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'current',i.task_version=t.version,'startsFrom',CASE WHEN i.start_from_run_id IS NOT NULL
      AND i.start_from_terminal_seq IS NOT NULL AND i.start_from_manifest_digest IS NOT NULL THEN
      json_build_object('runId',i.start_from_run_id,'terminalSeq',i.start_from_terminal_seq,
                        'manifestDigest',i.start_from_manifest_digest) END)::text
FROM task_run_intents i JOIN agents a ON a.id=i.agent_id JOIN tasks t ON t.id=i.task_id
WHERE i.task_id=$1::text::uuid AND i.state='active' AND i.run_id IS NULL AND i.expires_at>now() LIMIT 1
