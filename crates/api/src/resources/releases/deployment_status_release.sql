UPDATE deployment_status_reads
SET last_read_at = now(),
    last_trigger = $3,
    last_result = $4,
    last_detail = $5,
    failures = CASE WHEN $4 = 'failed' THEN failures + 1 ELSE 0 END,
    next_read_at = CASE WHEN prompted_at > claimed_at THEN now() ELSE
        now() + make_interval(secs => CASE WHEN $4 = 'failed'
            THEN least(60 * (1 << least(failures, 6)), 3600) ELSE 120 END) END,
    prompted_at = CASE WHEN prompted_at > claimed_at THEN prompted_at END,
    prompt_delivery_id = CASE WHEN prompted_at > claimed_at THEN prompt_delivery_id END,
    claim_token = NULL, claimed_at = NULL, claimed_until = NULL
WHERE deployment_id = $1::text::uuid AND claim_token = $2::text::uuid
