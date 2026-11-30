SELECT json_build_object(
  'id',c.id,'title',c.title,'state',c.state,'requesterProjectId',c.requester_project_id,
  'consumerApplicationId',c.consumer_application_id,'similarity',round(s.similarity::text::numeric,3)
)::text
FROM capability_requests r JOIN capability_requests c ON c.provider_application_id=r.provider_application_id AND c.id<>r.id
CROSS JOIN LATERAL (SELECT extensions.similarity(c.title || ' ' || c.requested_outcome, r.title || ' ' || r.requested_outcome) AS similarity) s
WHERE r.id=$1::text::uuid AND c.state NOT IN ('rejected','cancelled','expired','verified_closed') AND s.similarity >= 0.45
ORDER BY s.similarity DESC,c.created_at,c.id LIMIT 10
