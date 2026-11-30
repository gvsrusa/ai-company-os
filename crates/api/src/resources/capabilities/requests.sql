WITH selected AS (
  SELECT * FROM capability_requests
  WHERE company_id=$1::text::uuid OR id=$2::text::uuid
  ORDER BY created_at DESC,id DESC LIMIT 200
)
SELECT json_build_object(
  'id',r.id,'requesterProjectId',r.requester_project_id,'consumerApplicationId',r.consumer_application_id,
  'providerApplicationId',r.provider_application_id,'providerProjectId',r.provider_project_id,
  'title',r.title,'requestedOutcome',r.requested_outcome,'acceptanceCriteria',r.acceptance_criteria,
  'inspectedVersionIds',r.inspected_version_ids,'gapEvidence',r.gap_evidence,
  'targetEnvironment',r.target_environment,'dataClassification',r.data_classification,'priority',r.priority,
  'state',r.state,'providerTaskId',r.provider_task_id,'deliveredVersionId',r.delivered_version_id,
  'alternativeVersionId',r.alternative_version_id,
  'escalatedAt',to_char(r.escalated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'requestedBy',r.requested_by,
  'blockedTasks',ARRAY(
    SELECT json_build_object('id',t.id,'title',t.title,'state',t.state)
    FROM capability_request_links l JOIN tasks t ON t.id=l.blocked_task_id
    WHERE l.request_id=r.id ORDER BY l.created_at,t.id
  ),
  'providerPriority',r.provider_priority,'scheduledFor',r.scheduled_for,'capacityNote',r.capacity_note,
  'consolidatedIntoId',r.consolidated_into_id,'consolidatedRequestIds',ARRAY(
    SELECT c.id FROM capability_requests c WHERE c.consolidated_into_id=r.id ORDER BY c.created_at,c.id
  ),
  'decisions',ARRAY(
    SELECT json_build_object(
      'id',d.id,'kind',d.kind,'actorId',d.actor_id,'reason',d.reason,'fromState',d.from_state,'toState',d.to_state,
      'evidenceId',d.evidence_id,'providerPriority',d.provider_priority,'scheduledFor',d.scheduled_for,'capacityNote',d.capacity_note,
      'relatedRequestId',d.related_request_id,'createdAt',to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    ) FROM capability_decisions d WHERE d.request_id=r.id ORDER BY d.created_at,d.id
  ),
  'version',r.version,'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM selected r ORDER BY r.created_at DESC,r.id DESC
