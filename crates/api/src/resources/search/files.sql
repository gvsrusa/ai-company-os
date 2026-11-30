WITH writes AS (
 SELECT run_id,payload->>'path' AS path,max(seq) AS seq,
   (count(*) FILTER (WHERE payload->>'tool'<>'workspace_delete'))::int AS writes,
   (count(*) FILTER (WHERE payload->>'tool'='workspace_delete'))::int AS deletes
 FROM run_events WHERE tenant_id=$1::text::uuid AND type='TOOL_SUCCEEDED'
 AND payload->>'tool' IN ('workspace_write','workspace_edit','workspace_delete') AND reverse(payload->>'path') LIKE $2
 GROUP BY run_id,payload->>'path'
), ranked AS (
 SELECT w.*,CASE WHEN w.path=$3 THEN 0 WHEN strpos($3,'/')=0 AND right(w.path,char_length($3)+1)='/'||$3 THEN 1 ELSE 2 END AS tier,
   e.created_at AS ts,e.payload->>'tool' AS tool,r.state,r.outcome,t.id AS task_id,t.title,p.id AS project_id,p.name AS project,
   c.id AS company_id,c.name AS company,g.id AS repository_id,g.owner_name||'/'||g.repo_name AS repository
 FROM writes w JOIN run_events e ON e.tenant_id=$1::text::uuid AND e.run_id=w.run_id AND e.seq=w.seq
 JOIN agent_runs r ON r.id=w.run_id AND r.tenant_id=e.tenant_id JOIN tasks t ON t.id=r.task_id AND t.tenant_id=r.tenant_id
 JOIN projects p ON p.id=r.project_id AND p.tenant_id=r.tenant_id JOIN companies c ON c.id=r.company_id AND c.tenant_id=r.tenant_id
 LEFT JOIN repositories g ON g.tenant_id=r.tenant_id AND g.id=CASE WHEN r.test_profile->>'repositoryId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     THEN (r.test_profile->>'repositoryId')::uuid ELSE t.repository_id END
 WHERE ($4::text IS NULL OR r.project_id=$4::text::uuid) AND ($5::text IS NULL OR g.id=$5::text::uuid)
 AND ($6::text IS NULL OR ($6='deleted')=(e.payload->>'tool'='workspace_delete'))
), page AS (
 SELECT * FROM ranked WHERE $7::int IS NULL OR tier>$7 OR (tier=$7 AND (
   (ts,run_id)<($8::text::timestamptz,$9::text::uuid) OR (ts=$8::text::timestamptz AND run_id=$9::text::uuid AND path COLLATE "C">$10 COLLATE "C")))
 ORDER BY tier,ts DESC,run_id DESC,path COLLATE "C" LIMIT $11
)
SELECT json_build_object('v',1,'tier',tier,'ts',ts::text,'run',run_id,'path',path)::text AS pos,
 json_build_object('runId',run_id,'path',path,'match',CASE tier WHEN 0 THEN 'path' WHEN 1 THEN 'basename' ELSE 'suffix' END,
   'taskId',task_id,'taskTitle',title,'projectId',project_id,'projectName',project,'companyId',company_id,'companyName',company,
   'repository',CASE WHEN repository_id IS NOT NULL AND repository IS NOT NULL THEN json_build_object('id',repository_id,'name',repository) END,
   'state',state,'outcome',outcome,'writes',writes,'deletes',deletes,'present',tool<>'workspace_delete',
   'latest',json_build_object('seq',page.seq,'tool',tool,'recordedAt',to_char(ts AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'place',json_build_object('seq',page.seq,'position',pos.position,'pageAfter',CASE WHEN pos.position<=$12 THEN -1 ELSE coalesce(prev.seq,-1) END)))::text AS doc
FROM page CROSS JOIN LATERAL (
 SELECT count(*)::int AS position FROM run_events e WHERE e.tenant_id=$1::text::uuid AND e.run_id=page.run_id AND e.seq<=page.seq
) pos LEFT JOIN LATERAL (
 SELECT e.seq FROM run_events e WHERE e.tenant_id=$1::text::uuid AND e.run_id=page.run_id ORDER BY e.seq
 OFFSET greatest(((pos.position-1)/$12)*$12-1,0) LIMIT 1
) prev ON true ORDER BY tier,ts DESC,run_id DESC,path COLLATE "C"
