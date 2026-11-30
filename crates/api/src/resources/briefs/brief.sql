SELECT json_build_object(
 'id',b.id,'projectId',b.project_id,'title',b.title,'problem',b.problem,'audience',b.audience,
 'journeys',b.journeys,'acceptanceCriteria',b.acceptance_criteria,'status',b.status,
 'approvedConceptId',b.approved_concept_id,'designSystemVersionId',b.design_system_version_id,
 'deviationThreshold',b.deviation_threshold,'createdBy',b.created_by,'version',b.version,
 'createdAt',to_char(b.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM design_briefs b
