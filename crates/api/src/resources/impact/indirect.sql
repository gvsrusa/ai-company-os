WITH RECURSIVE dep(src_type, src_id, dst_type, dst_id, steps) AS (
        -- src depends on dst directly
        SELECT r.from_type, r.from_id, r.to_type, r.to_id, jsonb_build_array(jsonb_build_object('fromType', r.from_type, 'fromId', r.from_id, 'relation', r.relation, 'toType', r.to_type, 'toId', r.to_id))
        FROM asset_relations r
        WHERE r.company_id = $1::text::uuid AND r.relation IN ('consumes','derives_from')
        UNION ALL
        -- src depends on an application through something the application produces
        SELECT r.from_type, r.from_id, p.from_type, p.from_id, jsonb_build_array(jsonb_build_object('fromType', p.from_type, 'fromId', p.from_id, 'relation', p.relation, 'toType', p.to_type, 'toId', p.to_id), jsonb_build_object('fromType', r.from_type, 'fromId', r.from_id, 'relation', r.relation, 'toType', r.to_type, 'toId', r.to_id))
        FROM asset_relations r
        JOIN asset_relations p
          ON p.tenant_id = r.tenant_id AND p.relation = 'produces'
         AND p.to_type = r.to_type AND p.to_id = r.to_id
        WHERE r.company_id = $1::text::uuid AND r.relation IN ('consumes','derives_from')
      ),
      walk(node_type, node_id, depth, path, steps) AS (
        SELECT 'interface'::text, $2::text::uuid, 0, ARRAY['interface:'||$2::text], '[]'::jsonb
        UNION ALL
        SELECT d.src_type, d.src_id, w.depth + 1, w.path || (d.src_type || ':' || d.src_id), w.steps || d.steps
        FROM walk w JOIN dep d ON d.dst_type = w.node_type AND d.dst_id = w.node_id
        WHERE w.depth < 4
          AND NOT ((d.src_type || ':' || d.src_id) = ANY (w.path))
      ), nodes AS (
      SELECT DISTINCT ON (node_type, node_id) node_type AS kind, node_id AS id, depth, steps
      FROM walk WHERE depth > 0
      ORDER BY node_type, node_id, depth),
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
SELECT jsonb_build_object('assetType',kind,'assetId',id,'name',coalesce(name,kind||':'||id),'depth',depth,'path',steps)::text FROM named WHERE NOT(kind='application' AND id=ANY($3::text[]::uuid[])) ORDER BY kind,id
