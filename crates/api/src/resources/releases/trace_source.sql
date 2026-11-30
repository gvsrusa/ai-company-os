SELECT CASE WHEN a.id IS NOT NULL THEN json_build_object(
    'id',a.id,'name',a.name,'digest',a.digest,'kind',a.kind,'uri',a.uri,'via',CASE WHEN dep.from_id IS NULL THEN 'deployment_record' ELSE 'deployed_as' END,
    'build',json_build_object('id',b.id,'source',b.source,'status',b.status,'externalId',b.external_id,'url',b.url))::text END AS artifact,
    CASE WHEN r.id IS NOT NULL THEN json_build_object('id',r.id,'provider',r.provider,'ownerName',r.owner_name,'repoName',r.repo_name)::text END AS repository,
    CASE WHEN d.provider='github' AND nullif(d.external_id,'') IS NOT NULL THEN json_build_object(
        'lastReadAt',to_char(sr.last_read_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'trigger',sr.last_trigger,'result',sr.last_result,
        'detail',sr.last_detail,'consecutiveFailures',coalesce(sr.failures,0),'prompted',d.status='in_progress' AND sr.prompted_at IS NOT NULL,
        'nextReadAt',CASE WHEN d.status='in_progress' THEN to_char(sr.next_read_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END)::text END AS reads
FROM deployments d
LEFT JOIN LATERAL (SELECT rel.from_id FROM asset_relations rel WHERE rel.relation='deployed_as' AND rel.to_type='deployment'
    AND rel.to_id=d.id AND rel.from_type='artifact' LIMIT 1) dep ON true
LEFT JOIN (artifacts_built a JOIN builds b ON b.id=a.build_id)
    ON a.id=coalesce(dep.from_id,CASE WHEN d.status='requested' THEN d.artifact_id END)
LEFT JOIN LATERAL (SELECT p.id,p.provider,p.owner_name,p.repo_name FROM asset_relations rel JOIN repositories p ON p.id=rel.to_id
    WHERE rel.from_type='artifact' AND rel.from_id=a.id AND rel.relation='built_from' AND rel.to_type='repository' LIMIT 1) r ON true
LEFT JOIN deployment_status_reads sr ON sr.deployment_id=d.id
WHERE d.id=$1::text::uuid
