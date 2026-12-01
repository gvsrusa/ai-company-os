SELECT COALESCE(json_agg(json_build_object(
  'consumerApplicationId', e.consumer_application_id,
  'consumerName', a.name,
  'environment', e.environment,
  'semanticVersion', v.semantic_version
) ORDER BY e.environment,a.name,e.id), '[]')::text
FROM dependency_edges e
JOIN interface_versions v ON v.id=e.interface_version_id
JOIN applications a ON a.id=e.consumer_application_id
WHERE v.interface_id=$1::text::uuid AND e.retired_at IS NULL AND e.provenance<>'inferred_candidate'
