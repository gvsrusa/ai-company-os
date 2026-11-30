INSERT INTO execution_policies(tenant_id,company_id,updated_by,allowed_tools,allowed_model_routes,max_steps,max_tool_calls,max_total_tokens,max_duration_seconds,max_cost_micros,routing,updated_at)
SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,
       ARRAY(SELECT value FROM jsonb_array_elements_text(p->'allowedTools') WITH ORDINALITY AS t(value,seq) GROUP BY value ORDER BY min(seq)),
       ARRAY(SELECT value FROM jsonb_array_elements_text(p->'allowedModelRoutes') WITH ORDINALITY AS t(value,seq) GROUP BY value ORDER BY min(seq)),
       (p->>'maxSteps')::int,(p->>'maxToolCalls')::int,(p->>'maxTotalTokens')::int,(p->>'maxDurationSeconds')::int,
       (p->>'maxCostMicros')::bigint,p->>'routing',now()
FROM (VALUES($4::text::jsonb)) body(p) WHERE $5::bigint=0
ON CONFLICT (tenant_id,company_id) DO NOTHING RETURNING version
