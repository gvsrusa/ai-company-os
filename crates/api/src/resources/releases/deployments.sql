SELECT json_build_object(
    'id', d.id,
    'companyId', d.company_id,
    'applicationId', d.application_id,
    'environment', d.environment,
    'repositoryId', d.repository_id,
    'buildId', d.build_id,
    'artifactId', d.artifact_id,
    'revision', d.revision,
    'artifactDigest', d.artifact_digest,
    'status', d.status,
    'requiresApproval', d.environment=ANY(coalesce(p.gated_environments,ARRAY['production']::text[])),
    'approvalRequestId', d.approval_request_id,
    'provider', d.provider,
    'externalId', d.external_id,
    'externalUrl', d.external_url,
    'environmentUrl', d.environment_url,
    'logUrl', d.log_url,
    'statusDetail', d.status_detail,
    'rollsBackDeploymentId', d.rolls_back_deployment_id,
    'restoresDeploymentId', d.restores_deployment_id,
    'stagingDeploymentId', d.staging_deployment_id,
    'stagingCheckId', d.staging_check_id,
    'requestedBy', d.requested_by,
    'promotedBy', d.promoted_by,
    'startedAt', to_char(d.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'finishedAt', to_char(d.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'version', d.version,
    'createdAt', to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(d.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text AS doc FROM deployments d
LEFT JOIN approval_policies p ON p.tenant_id=d.tenant_id AND p.company_id=d.company_id AND p.action='deployment.promote'
WHERE CASE WHEN $2 THEN d.id=$1::text::uuid ELSE d.application_id=$1::text::uuid END
AND ($3::text IS NULL OR d.environment=$3)
ORDER BY d.created_at DESC,d.id DESC LIMIT $4
