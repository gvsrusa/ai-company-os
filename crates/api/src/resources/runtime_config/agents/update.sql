UPDATE agents SET name=coalesce(p->>'name',name),role_title=coalesce(p->>'roleTitle',role_title),instructions=coalesce(p->>'instructions',instructions),
  instructions_digest=CASE WHEN p ? 'instructions' THEN 'sha256:'||encode(sha256(convert_to(p->>'instructions','UTF8')),'hex') ELSE instructions_digest END,
  allowed_tools=CASE WHEN p ? 'allowedTools' THEN ARRAY(SELECT value FROM jsonb_array_elements_text(p->'allowedTools') WITH ORDINALITY AS t(value,seq) GROUP BY value ORDER BY min(seq)) ELSE allowed_tools END,
  model_routes=CASE WHEN p ? 'modelRoutes' THEN ARRAY(SELECT jsonb_array_elements_text(p->'modelRoutes')) WHEN p ? 'modelRoute' THEN ARRAY[p->>'modelRoute'] ELSE model_routes END,
  status=coalesce(p->>'status',status),design_role=coalesce(p->>'designRole',design_role),
  department_id=CASE WHEN p ? 'departmentId' THEN (p->>'departmentId')::uuid ELSE department_id END,
  reports_to_agent_id=CASE WHEN p ? 'reportsToAgentId' THEN (p->>'reportsToAgentId')::uuid ELSE reports_to_agent_id END,
  worker_pool_id=CASE WHEN p ? 'workerPoolId' THEN (p->>'workerPoolId')::uuid ELSE worker_pool_id END
FROM (VALUES($2::text::jsonb)) patch(p) WHERE id=$1::text::uuid
