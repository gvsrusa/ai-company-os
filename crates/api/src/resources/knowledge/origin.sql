SELECT json_build_object('taskId',task.id,'origin',(
    SELECT json_build_object('reviewId',rv.id,'decidedBy',rv.created_by,
        'decidedAt',to_char(rv.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'knowledge',json_build_object('id',c.id,'companyId',c.company_id,'title',c.title,'status',c.status),
        'correction',CASE WHEN rv.correction_kind='superseded' THEN json_build_object('kind','superseded',
            'successor',json_build_object('id',s.id,'title',s.title),'current',json_build_object('id',h.id,'title',h.title,'invalidated',rv.head_invalidated))
          ELSE json_build_object('kind','invalidated','at',to_char(c.invalidated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END,
        'stillCurrent',rv.correction_kind=c.status AND rv.head_id IS NOT DISTINCT FROM (CASE WHEN c.status='superseded' THEN c.head_id END)
            AND rv.successor_id IS NOT DISTINCT FROM c.superseded_by AND rv.head_invalidated=(c.status='superseded' AND c.head_status='invalidated'),
        'acceptance',json_build_object('transitionId',a.transition_id,'acceptedAt',to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'taskVersion',a.task_version,'taskTitle',a.task_title,'reviewedRunId',a.reviewed_run_id,
            'task',json_build_object('id',ta.id,'title',ta.title,'state',ta.state)))
    FROM decision rv JOIN corrections c ON c.id=rv.knowledge_item_id
    JOIN task_acceptance_receipts a ON a.tenant_id=rv.tenant_id AND a.transition_id=rv.transition_id
    JOIN tasks ta ON ta.tenant_id=a.tenant_id AND ta.id=a.task_id
    LEFT JOIN knowledge_items s ON s.tenant_id=rv.tenant_id AND s.id=rv.successor_id
    LEFT JOIN knowledge_items h ON h.tenant_id=rv.tenant_id AND h.id=rv.head_id
    WHERE a.reviewed_run_id IS NOT NULL AND (rv.correction_kind<>'superseded' OR (s.id IS NOT NULL AND h.id IS NOT NULL))
))::text FROM tasks task WHERE task.tenant_id=$1::text::uuid AND task.id=$2::text::uuid
