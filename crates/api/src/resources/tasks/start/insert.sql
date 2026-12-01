INSERT INTO agent_runs (
    id, tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest,
    agent_name_snapshot, role_title_snapshot, instructions_snapshot, brief_snapshot,
    model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, model_routes,
    routing, authz_ctx, worker_pool_id, initiated_by, correlation_id, feedback_transition_id,
    execution_route, test_repair, publish_only_if_green, repository_change_required, baseline_check_id,
    mandate_id
)
SELECT $1::text::uuid,t.tenant_id,t.company_id,t.project_id,t.id,a.id,a.version,a.instructions_digest,
       a.name,a.role_title,a.instructions,agent_run_brief(t.id),$4,$5,'pending','agent-run-'||$1,
       $6::text::jsonb,$7::text[],$8::text[],$9,$10::text::jsonb,a.worker_pool_id,$11::text::uuid,
       $12::text::uuid,$13::text::uuid,'ledger',$14,$15,$16,$17::text::uuid,$18::text::uuid
FROM tasks t JOIN agents a ON a.company_id=t.company_id AND a.id=$3::text::uuid
WHERE t.id=$2::text::uuid
