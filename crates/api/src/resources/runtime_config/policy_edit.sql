UPDATE execution_policies SET
    allowed_tools=ARRAY(SELECT value FROM jsonb_array_elements_text(p->'allowedTools') WITH ORDINALITY AS t(value,seq) GROUP BY value ORDER BY min(seq)),
    allowed_model_routes=ARRAY(SELECT value FROM jsonb_array_elements_text(p->'allowedModelRoutes') WITH ORDINALITY AS t(value,seq) GROUP BY value ORDER BY min(seq)),
    max_steps=(p->>'maxSteps')::int,max_tool_calls=(p->>'maxToolCalls')::int,max_total_tokens=(p->>'maxTotalTokens')::int,
    max_duration_seconds=(p->>'maxDurationSeconds')::int,max_cost_micros=(p->>'maxCostMicros')::bigint,routing=p->>'routing',updated_at=now(),updated_by=$3::text::uuid
FROM (VALUES($4::text::jsonb)) body(p) WHERE tenant_id=$1::text::uuid AND company_id=$2::text::uuid AND version=$5::bigint RETURNING version
