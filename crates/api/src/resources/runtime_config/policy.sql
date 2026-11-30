SELECT json_build_object(
    'companyId',company_id,'isDefault',false,'version',version,'allowedTools',allowed_tools,'allowedModelRoutes',allowed_model_routes,
    'maxSteps',max_steps,'maxToolCalls',max_tool_calls,'maxTotalTokens',max_total_tokens,'maxDurationSeconds',max_duration_seconds,
    'maxCostMicros',max_cost_micros,'routing',routing,'sandboxNetwork',sandbox_network
)::text FROM execution_policies WHERE company_id=$1::text::uuid
