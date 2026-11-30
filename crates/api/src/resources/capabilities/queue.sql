WITH primaries AS (
  SELECT r.* FROM capability_requests r LEFT JOIN capability_requests p ON p.id=r.consolidated_into_id
  WHERE r.provider_project_id=$1::text::uuid
    AND (r.consolidated_into_id IS NULL OR p.state IN ('cancelled','expired','rejected'))
    AND r.state IN ('submitted','triage','needs_clarification','accepted','provider_in_progress','provider_review')
  ORDER BY r.provider_priority NULLS LAST,r.scheduled_for NULLS LAST,r.created_at,r.id LIMIT 200
)
SELECT json_build_object('requestId',r.id,'title',r.title,'state',r.state,'requesterPriority',r.priority,
  'providerPriority',r.provider_priority,'scheduledFor',r.scheduled_for,'capacityNote',r.capacity_note,
  'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'ageDays',greatest(0,floor(extract(epoch FROM (now()-r.created_at))/86400)),
  'consumingApplications',cardinality(consumers.ids),'consumerApplicationIds',consumers.ids,
  'consolidatedRequestIds',kids.ids,'blockedTasks',(
    SELECT count(*) FROM capability_request_links l WHERE l.request_id=r.id OR l.request_id=ANY(kids.ids)
  ))::text
FROM primaries r
CROSS JOIN LATERAL (
  SELECT coalesce(array_agg(id ORDER BY created_at,id),'{}') AS ids,
         coalesce(array_agg(consumer_application_id ORDER BY created_at,id),'{}') AS apps
  FROM capability_requests WHERE consolidated_into_id=r.id
) kids
CROSS JOIN LATERAL (
  SELECT ARRAY(SELECT app FROM unnest(array_prepend(r.consumer_application_id,kids.apps)) WITH ORDINALITY x(app,idx)
    GROUP BY app ORDER BY min(idx)) AS ids
) consumers
ORDER BY r.provider_priority NULLS LAST,r.scheduled_for NULLS LAST,r.created_at,r.id
