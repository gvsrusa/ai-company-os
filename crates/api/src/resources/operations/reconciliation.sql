SELECT x.company_id::text,ep.id::text AS endpoint_id,ep.base_url,
       ep.credential_ref,ep.store_completions,
       l.limit_micros, coalesce(m.settled_micros,0)::bigint AS settled, coalesce(m.held_micros,0)::bigint AS held,
       json_build_object(
           'reservationId',x.id,'projectId',x.project_id,'month',to_char(x.month,'YYYY-MM'),'state',x.state,
           'route',x.route,'reservedMicros',x.reserved_micros,'providerResponseId',x.provider_response_id,
           'matched',false,'unmatched',null,'endpoint',CASE WHEN ep.version=x.endpoint_version THEN
               json_build_object('alias',ep.alias,'baseUrl',ep.base_url,'version',ep.version) END,
           'tariff',json_build_object('promptPer1kMicros',x.prompt_per_1k_micros,'completionPer1kMicros',x.completion_per_1k_micros,
               'promptTokenBound',x.prompt_token_bound,'outputTokenBound',x.output_token_bound),
           'usage',null,'settlement',null,'available',null
       )::text AS preview
FROM model_spend_reservations x JOIN projects p ON p.id=x.project_id
LEFT JOIN model_endpoints ep ON ep.company_id=x.company_id AND ep.alias=split_part(x.route,':',2)
    AND split_part(x.route,':',1)='openai-compatible'
LEFT JOIN project_spend_limits l ON l.project_id=p.id AND l.effective_month<=x.month
LEFT JOIN project_spend_months m ON m.project_id=l.project_id AND m.month=x.month
WHERE p.id=$1::text::uuid AND x.id=$2::text::uuid
