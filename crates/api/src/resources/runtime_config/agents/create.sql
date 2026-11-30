INSERT INTO agents(tenant_id,company_id,slug,name,role_title,instructions,instructions_digest,allowed_tools,model_routes,worker_pool_id,design_role,created_by)
SELECT $1::text::uuid,$2::text::uuid,p->>'slug',p->>'name',p->>'roleTitle',p->>'instructions','sha256:'||encode(sha256(convert_to(p->>'instructions','UTF8')),'hex'),
       ARRAY(SELECT value FROM jsonb_array_elements_text(p->'allowedTools') WITH ORDINALITY AS t(value,seq) GROUP BY value ORDER BY min(seq)),
       ARRAY(SELECT jsonb_array_elements_text(coalesce(p->'modelRoutes',jsonb_build_array(p->'modelRoute')))),
       (p->>'workerPoolId')::uuid,p->>'designRole',$3::text::uuid FROM (VALUES($4::text::jsonb)) body(p)
RETURNING id::text
