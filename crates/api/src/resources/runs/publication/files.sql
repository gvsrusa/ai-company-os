SELECT f.path, coalesce(to_jsonb(f)->>'deleted','false')='true' AS deleted, f.sha256 AS digest, a.bytes,a.sha256 AS stored,f.ordinal AS o,-1 AS seq
FROM run_file_start_files f LEFT JOIN artifacts a ON a.tenant_id=f.tenant_id AND a.id=f.artifact_id AND a.run_id=f.run_id
WHERE f.tenant_id=$1::text::uuid AND f.run_id=$2::text::uuid
UNION ALL
SELECT e.payload->>'path',e.payload->>'tool'='workspace_delete',e.payload->>'sha256',a.bytes,a.sha256,0,e.seq
FROM run_events e LEFT JOIN artifacts a ON a.tenant_id=e.tenant_id AND a.run_id=e.run_id AND a.id::text=e.payload->>'artifactId'
WHERE e.tenant_id=$1::text::uuid AND e.run_id=$2::text::uuid AND e.type='TOOL_SUCCEEDED' AND e.payload->>'tool' IN ('workspace_write','workspace_edit','workspace_delete')
ORDER BY seq,o
