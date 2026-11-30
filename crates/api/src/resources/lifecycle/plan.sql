SELECT json_build_object('proposalId',p.id,'proposalStatus',p.status,'proposedBy',p.proposed_by,'approvedBy',p.plan_approved_by,
    'approvedAt',to_char(p.plan_approved_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'approvalReason',p.plan_approval_reason,'version',p.version,'items',coalesce((
      SELECT json_agg(json_build_object('consumerApplicationId',c->>'consumerApplicationId','consumerName',c->>'consumerName',
        'owningProjectId',c->>'owningProjectId','owningProjectName',coalesce(pr.name,''),'environment',c->>'environment',
        'repositories',coalesce((SELECT json_agg(json_build_object('id',r.id,'sourceUri',r.source_uri,'defaultBranch',r.default_branch) ORDER BY r.source_uri,r.id)
            FROM repositories r WHERE r.application_id=(c->>'consumerApplicationId')::uuid),'[]'),
        'migrationTask',CASE WHEN t.id IS NOT NULL THEN json_build_object('id',t.id,'title',t.title,'state',t.state) END,
        'requiredContractTests',CASE WHEN t.id IS NULL THEN '[]'::json ELSE json_build_array(
            (c->>'consumerName')||' consumer contract tests pass against '||p.candidate_semantic_version||' ('||left(p.candidate_digest,19)||')') END,
        'status',CASE WHEN t.id IS NULL THEN 'not_required' WHEN t.state='accepted' THEN 'migrated' WHEN t.state='cancelled' THEN 'cancelled'
            WHEN t.state IN ('running','in_review') THEN 'in_progress' ELSE 'pending' END,
        'waitingOn',coalesce((SELECT json_agg(json_build_object('id',o.id,'title',o.title,'state',o.state) ORDER BY o.id)
            FROM task_dependencies d JOIN tasks o ON o.id=d.depends_on_task_id WHERE d.task_id=t.id AND o.state NOT IN ('accepted','cancelled')),'[]')) ORDER BY ordinal)
      FROM jsonb_array_elements(p.known_consumers) WITH ORDINALITY AS consumers(c,ordinal)
      LEFT JOIN projects pr ON pr.id=(c->>'owningProjectId')::uuid LEFT JOIN tasks t ON t.id=(c->>'migrationTaskId')::uuid),'[]'))::text
FROM change_proposals p WHERE p.id=$1::text::uuid
