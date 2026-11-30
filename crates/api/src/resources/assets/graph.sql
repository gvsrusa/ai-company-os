WITH RECURSIVE wired AS NOT MATERIALIZED (
    SELECT r.* FROM asset_relations r WHERE r.tenant_id=$6::text::uuid AND ($5::text IS NULL OR (
        (r.relation<>'consumes' OR EXISTS (
            SELECT 1 FROM dependency_edges de JOIN interface_versions v ON v.tenant_id=de.tenant_id AND v.id=de.interface_version_id
            WHERE de.tenant_id=r.tenant_id AND de.consumer_application_id=r.from_id AND r.to_type='interface' AND v.interface_id=r.to_id
              AND de.environment=$5 AND de.retired_at IS NULL AND de.provenance<>'inferred_candidate'))
        AND (r.relation<>'deployed_as' OR EXISTS (SELECT 1 FROM deployments d WHERE d.tenant_id=r.tenant_id AND d.id=r.to_id AND d.environment=$5))
    ))
), walk(kind,id,depth) AS (
    SELECT $1::text,$2::text::uuid,0
    UNION
    -- Only the shortest distance matters. Visit each (kind,id) once per level even on cycles.
    SELECT CASE WHEN $3='down' THEN r.to_type ELSE r.from_type END,
        CASE WHEN $3='down' THEN r.to_id ELSE r.from_id END,w.depth+1
    FROM walk w JOIN wired r ON
        (($3::text='down' AND (r.from_type,r.from_id)=(w.kind,w.id)) OR ($3='up' AND (r.to_type,r.to_id)=(w.kind,w.id)))
    WHERE w.depth<$4::int
), page AS (
    SELECT kind,id,min(depth) AS depth FROM walk GROUP BY kind,id ORDER BY depth,kind,id LIMIT 501
), nodes AS (SELECT * FROM page ORDER BY depth,kind,id LIMIT 500),
named AS (
    SELECT n.*,CASE n.kind
        WHEN 'product' THEN (SELECT name FROM products WHERE id=n.id)
        WHEN 'application' THEN (SELECT name FROM applications WHERE id=n.id)
        WHEN 'interface' THEN (SELECT name FROM interfaces WHERE id=n.id)
        WHEN 'data_asset' THEN (SELECT name FROM data_assets WHERE id=n.id)
        WHEN 'repository' THEN (SELECT owner_name||'/'||repo_name FROM repositories WHERE id=n.id)
        WHEN 'deployment' THEN (SELECT environment||' '||left(revision,12) FROM deployments WHERE id=n.id)
        WHEN 'artifact' THEN coalesce((SELECT name||' '||left(digest,19) FROM artifacts_built WHERE id=n.id),
            (SELECT kind||' '||left(sha256,19) FROM artifacts WHERE id=n.id))
    END AS name FROM nodes n
)
SELECT json_build_object('root',json_build_object('type',$1,'id',$2),'direction',$3,'depth',$4,'environment',$5,
    'nodes',(SELECT json_agg(json_build_object('type',kind,'id',id,'name',coalesce(name,kind||':'||id),'depth',depth) ORDER BY depth,kind,id) FROM named),
    'edges',coalesce((SELECT json_agg(
