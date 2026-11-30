SELECT m.id,m.company_id,a.owning_project_id AS project_id,a.name AS consumer,i.name AS iface,v.semantic_version AS old,
       e.environment,t.state,t.updated_at,i.id AS interface_id,e.id AS edge_id,
       ARRAY(SELECT a.semantic_version FROM interface_versions a WHERE a.interface_id=i.id AND a.lifecycle='active' ORDER BY a.semantic_version) AS versions,
       (SELECT coalesce(json_agg(json_build_object('id',d.id,'env',d.environment,'lifecycle',pv.lifecycle,'version',pv.semantic_version) ORDER BY pv.semantic_version,d.id),'[]')
        FROM dependency_edges d JOIN interface_versions pv ON pv.id=d.interface_version_id
        WHERE pv.interface_id=i.id AND d.consumer_application_id=a.id AND d.retired_at IS NULL AND d.provenance<>'inferred_candidate') AS pins
FROM consumer_migrations m JOIN tasks t ON t.id=m.migration_task_id JOIN interface_versions v ON v.id=m.interface_version_id
JOIN interfaces i ON i.id=v.interface_id JOIN dependency_edges e ON e.id=m.edge_id JOIN applications a ON a.id=m.consumer_application_id
WHERE m.status IN ('pending','in_progress') AND v.lifecycle='deprecated' AND t.state IN ('accepted','cancelled')
