SELECT json_build_object('interfaceVersionId',v.id,'interfaceId',v.interface_id,'semanticVersion',v.semantic_version,'lifecycle',v.lifecycle,
    'deprecatedAt',to_char(v.deprecated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'sunsetDate',v.sunset_date,
    'replacementVersionId',v.replacement_version_id,'retiredAt',to_char(v.retired_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'lifecycleVersion',v.lifecycle_version,'migrations',coalesce((
        SELECT json_agg(json_build_object('id',m.id,'interfaceVersionId',m.interface_version_id,'edgeId',m.edge_id,
          'consumerApplicationId',m.consumer_application_id,'consumerName',a.name,'owningProjectId',m.owning_project_id,
          'environment',e.environment,'migrationTaskId',m.migration_task_id,'migrationTaskState',t.state,'status',m.status,
          'statusReason',m.status_reason,'exceptionApprovalId',m.exception_approval_id,
          'migratedAt',to_char(m.migrated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'completion',CASE WHEN ev.id IS NOT NULL THEN json_build_object('outcome',c.outcome,'environment',c.environment,
              'replacementVersionId',c.replacement_version_id,'replacementSemanticVersion',r.semantic_version,
              'replacementEdgeId',c.replacement_edge_id,'evidenceId',c.evidence_id,'evidenceType',ev.evidence_type,'evidenceOrigin',ev.origin,
              'evidenceArtifactUri',ev.artifact_uri,'reason',c.reason,'completedBy',c.completed_by,
              'completedAt',to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END,
          'version',m.version) ORDER BY a.name,e.environment,m.id)
        FROM consumer_migrations m JOIN applications a ON a.id=m.consumer_application_id JOIN tasks t ON t.id=m.migration_task_id
        JOIN dependency_edges e ON e.id=m.edge_id LEFT JOIN consumer_migration_completions c ON c.consumer_migration_id=m.id
        LEFT JOIN evidence_records ev ON ev.id=c.evidence_id LEFT JOIN interface_versions r ON r.id=c.replacement_version_id
        WHERE m.interface_version_id=v.id),'[]'),
    'unmigratedConsumerApplicationIds',CASE WHEN v.lifecycle='retired' THEN '[]'::json ELSE
        coalesce((SELECT json_agg(consumer_application_id ORDER BY consumer_application_id) FROM remaining),'[]') END)::text
FROM interface_versions v JOIN interfaces i ON i.id=v.interface_id WHERE v.id=$1::text::uuid
