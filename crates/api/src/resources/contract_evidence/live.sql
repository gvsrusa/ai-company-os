WITH eligible AS (
    SELECT id,source_path FROM interfaces WHERE application_id=$1::text::uuid AND source_repository_id=$2::text::uuid AND source_path IS NOT NULL
    ORDER BY created_at,id LIMIT 26
), versions AS (
    SELECT v.id,v.interface_id,v.contract_digest,
        row_number() OVER (PARTITION BY v.interface_id ORDER BY v.published_at DESC,v.id DESC) AS recency
    FROM interface_versions v JOIN eligible i ON i.id=v.interface_id
), edges AS (
    SELECT v.interface_id,e.interface_version_id,
        e.consumer_application_id::text||'|'||e.environment||'|'||v.semantic_version AS consumer
    FROM dependency_edges e JOIN interface_versions v ON v.id=e.interface_version_id
    JOIN applications a ON a.id=e.consumer_application_id JOIN eligible i ON i.id=v.interface_id
    WHERE e.retired_at IS NULL AND e.provenance<>'inferred_candidate'
)
SELECT json_build_object('interfaceId',i.id,'sourcePath',i.source_path,'baselineVersionId',latest.id,'baselineDigest',latest.contract_digest,
    'consumers',coalesce((SELECT json_agg(e.consumer ORDER BY e.consumer COLLATE "C") FROM edges e WHERE e.interface_id=i.id),'[]'),
    'versions',coalesce((SELECT json_agg(json_build_object('versionId',v.id,'digest',v.contract_digest) ORDER BY v.id)
        FROM versions v WHERE v.interface_id=i.id AND (v.recency=1 OR EXISTS (SELECT 1 FROM edges e WHERE e.interface_version_id=v.id))),'[]'))::text
FROM eligible i LEFT JOIN versions latest ON latest.interface_id=i.id AND latest.recency=1 ORDER BY i.id
