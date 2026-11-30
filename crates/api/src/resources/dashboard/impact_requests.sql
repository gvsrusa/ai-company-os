SELECT l.blocked_task_id::text AS waiting,r.id::text,r.provider_task_id::text AS provider_task,
 json_build_object('blocker',json_build_object('kind','capability_request','request',json_build_object('id',r.id,'title',r.title,'state',r.state,'providerProjectId',pp.id,'providerProjectName',pp.name)),
    'nextAction',CASE WHEN r.state IN ('published','consumer_integration') THEN 'Verify the delivered capability.'
        WHEN r.state='needs_clarification' THEN 'The person who asked answers the provider team’s question.'
        WHEN r.state='draft' THEN 'Submit the request.' ELSE format('The provider team decides and delivers (%s).',replace(r.state,'_',' ')) END,
    'owner',CASE WHEN r.state='needs_clarification' THEN json_build_object('type','user','userId',r.requested_by)
        WHEN r.state IN ('draft','published','consumer_integration') THEN json_build_object('type','project','projectId',rp.id,'projectName',rp.name)
        ELSE json_build_object('type','project','projectId',pp.id,'projectName',pp.name) END)::text AS body
 FROM capability_request_links l JOIN capability_requests r ON r.id=l.request_id JOIN tasks w ON w.id=l.blocked_task_id
 JOIN projects pp ON pp.id=r.provider_project_id JOIN projects rp ON rp.id=r.requester_project_id
 WHERE r.company_id=$1::text::uuid AND w.state NOT IN ('accepted','cancelled') AND r.state NOT IN ('verified_closed','rejected','cancelled','expired')
 ORDER BY l.created_at
