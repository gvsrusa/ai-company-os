SELECT consumer_application_id FROM consumer_migrations
WHERE interface_version_id=$1::text::uuid AND status NOT IN ('migrated','removed')
UNION
SELECT consumer_application_id FROM dependency_edges
WHERE interface_version_id=$1::text::uuid AND retired_at IS NULL AND provenance<>'inferred_candidate'
