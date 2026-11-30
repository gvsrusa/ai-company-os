SELECT r.requester_project_id=$1::text::uuid AS consumer,r.provider_project_id=$1::text::uuid AS provider,
 json_build_object('id',r.id,'title',r.title,'state',r.state,'priority',r.priority,'counterpartProjectId',pp.id,'counterpartProjectName',pp.name,
 'updatedAt',to_char(r.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text AS as_consumer,
 json_build_object('id',r.id,'title',r.title,'state',r.state,'priority',r.priority,'counterpartProjectId',rp.id,'counterpartProjectName',rp.name,
 'updatedAt',to_char(r.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text AS as_provider
FROM capability_requests r JOIN projects pp ON pp.id=r.provider_project_id JOIN projects rp ON rp.id=r.requester_project_id
WHERE $1::text::uuid IN (r.requester_project_id,r.provider_project_id) AND r.state NOT IN ('verified_closed','rejected','cancelled','expired')
ORDER BY r.priority,r.created_at
