SELECT r.company_id::text,r.state,t.repository_id::text,p.owner_name,p.repo_name,c.id::text AS connection_id,c.credential_ref,
    (p.provider='github' AND c.id IS NOT NULL) IS TRUE AS connected,
    coalesce((SELECT json_build_object('seq',a.seq,'authorizedAt',to_char(a.authorized_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
              FROM run_effect_authorizations a WHERE a.tenant_id=r.tenant_id AND a.run_id=r.id AND a.kind='publication' ORDER BY a.seq DESC LIMIT 1),'null') AS attempt,
    EXISTS(SELECT FROM pull_requests pr WHERE pr.tenant_id=r.tenant_id AND pr.run_id=r.id)
       OR EXISTS(SELECT FROM run_events e WHERE e.tenant_id=r.tenant_id AND e.run_id=r.id AND e.type='PR_OPENED') AS recorded,
    coalesce((SELECT e.payload::text FROM run_events e WHERE e.tenant_id=r.tenant_id AND e.run_id=r.id AND e.type='WORKSPACE_PREPARED' ORDER BY e.seq LIMIT 1),'null') AS prepared
FROM agent_runs r JOIN tasks t ON t.tenant_id=r.tenant_id AND t.id=r.task_id
LEFT JOIN repositories p ON p.tenant_id=t.tenant_id AND p.id=t.repository_id
LEFT JOIN connections c ON c.tenant_id=p.tenant_id AND c.id=p.connection_id AND c.provider='github' AND c.status='active'
WHERE r.tenant_id=$1::text::uuid AND r.id=$2::text::uuid
