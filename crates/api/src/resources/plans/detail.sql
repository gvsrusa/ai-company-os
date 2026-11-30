SELECT json_build_object(
    'plannedObjective',json_build_object('title',d.objective_title,'description',d.objective_description),
    'servesObjectiveVersion',coalesce(confirmations.last_version,d.objective_version),
    'objectiveConfirmations',coalesce(confirmations.items,'[]'::json),
    'tasks',coalesce((
        SELECT json_agg(json_build_object('key',key,'position',position,'title',title,'description',description,
            'acceptanceCriteria',acceptance_criteria,'dependsOn',depends_on,'selected',selected,
            'createdTaskId',created_task_id,'requirementIds',requirement_ids) ORDER BY position)
        FROM plan_draft_tasks WHERE draft_id=d.id
    ),'[]'::json),
    'requirements',coalesce((
        SELECT json_agg(json_build_object('id',s.requirement_id,'key',s.key,'statement',s.statement,
            'version',s.requirement_version,'currentStatus',r.status,'currentVersion',r.version,
            'replacedBy',CASE WHEN n.id IS NOT NULL THEN json_build_object('id',n.id,'key',n.key,
                'status',n.status,'statement',n.statement,'version',n.version) END) ORDER BY s.position)
        FROM plan_draft_requirements s JOIN requirements r ON r.id=s.requirement_id AND r.tenant_id=s.tenant_id
        LEFT JOIN requirements n ON n.tenant_id=r.tenant_id AND n.replaces_id=r.id WHERE s.draft_id=d.id
    ),'[]'::json),
    'amendments',coalesce((
        SELECT json_agg(json_build_object('id',a.id,'predecessorId',a.predecessor_id,'predecessorKey',s.key,
            'successorId',a.successor_id,'successorKey',a.successor_key,'successorVersion',a.successor_version,
            'successorStatement',a.successor_statement,'successorCurrentStatus',r.status,'taskKeys',a.task_keys,
            'draftVersion',a.draft_version,'createdBy',a.created_by,
            'createdAt',to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY a.created_at,a.id)
        FROM plan_draft_requirement_amendments a
        JOIN plan_draft_requirements s ON s.tenant_id=a.tenant_id AND s.draft_id=a.draft_id AND s.requirement_id=a.predecessor_id
        JOIN requirements r ON r.tenant_id=a.tenant_id AND r.id=a.successor_id WHERE a.draft_id=d.id
    ),'[]'::json)
)::text FROM plan_drafts d
CROSS JOIN LATERAL (
    SELECT max(to_objective_version) AS last_version,
        json_agg(json_build_object('id',id,'draftVersion',draft_version,'fromObjectiveVersion',from_objective_version,
            'toObjectiveVersion',to_objective_version,'objectiveTitle',objective_title,'objectiveDescription',objective_description,
            'confirmedBy',confirmed_by,'confirmedAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
            ORDER BY to_objective_version) AS items
    FROM plan_draft_objective_confirmations WHERE draft_id=d.id
) confirmations WHERE d.id=$1::text::uuid
