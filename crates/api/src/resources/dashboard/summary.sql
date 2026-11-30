WITH by_state AS (
 SELECT state,count(*) AS n FROM tasks WHERE project_id=$1::text::uuid GROUP BY state
), totals AS (
 SELECT count(*) AS runs, json_build_object(
    'steps',coalesce(sum((usage->>'steps')::bigint),0),'toolCalls',coalesce(sum((usage->>'toolCalls')::bigint),0),
    'promptTokens',coalesce(sum((usage->>'promptTokens')::bigint),0),'completionTokens',coalesce(sum((usage->>'completionTokens')::bigint),0),
    'costMicros',coalesce(sum((usage->>'costMicros')::bigint),0)
 ) AS usage FROM agent_runs WHERE project_id=$1::text::uuid
)
SELECT json_build_object(
 'project',json_build_object('id',p.id,'name',p.name,'slug',p.slug,'status',p.status),
 'objective',CASE WHEN o.id IS NOT NULL THEN json_build_object('id',o.id,'title',o.title,'status',o.status,'targetDate',o.target_date::text) END,
 'counts',json_build_object('tasksByState',coalesce((SELECT json_object_agg(state,n) FROM by_state),'{}'),
     'blocked',coalesce((SELECT n FROM by_state WHERE state='blocked'),0),'openCapabilityRequests',0,'pendingReviews',0,'runs',totals.runs),
 'usage',totals.usage
)::text FROM projects p LEFT JOIN objectives o ON o.id=p.objective_id CROSS JOIN totals WHERE p.id=$1::text::uuid
