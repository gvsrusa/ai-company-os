SELECT json_build_object(
    'id',id,'companyId',company_id,'departmentId',department_id,'reportsToAgentId',reports_to_agent_id,
    'slug',slug,'name',name,'roleTitle',role_title,'instructions',instructions,'instructionsDigest',instructions_digest,
    'allowedTools',allowed_tools,'modelRoute',coalesce(model_routes[1],''),'modelRoutes',model_routes,
    'workerPoolId',worker_pool_id,'designRole',design_role,'status',status,'version',version,
    'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM agents
