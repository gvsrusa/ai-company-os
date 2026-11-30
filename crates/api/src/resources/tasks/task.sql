json_build_object(
    'id',t.id,'projectId',t.project_id,'companyId',t.company_id,'title',t.title,'description',t.description,
    'acceptanceCriteria',t.acceptance_criteria,'state',t.state,'assigneeAgentId',t.assignee_agent_id,'repositoryId',t.repository_id,
    'designBriefId',t.design_brief_id,'reviewerUserId',t.reviewer_user_id,'source',t.source,'sourceRef',t.source_ref,'createdBy',t.created_by,
    'version',t.version,'createdAt',to_char(t.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt',to_char(t.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text
