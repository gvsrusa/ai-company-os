SELECT json_build_object(
    'id',id,'companyId',company_id,'alias',alias,'routePrefix','openai-compatible:'||alias||':',
    'baseUrl',base_url,'credentialRef',credential_ref,'pricePer1kPromptMicros',price_per_1k_prompt_micros,
    'pricePer1kCompletionMicros',price_per_1k_completion_micros,'storeCompletions',store_completions,'version',version,
    'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt',to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM model_endpoints
