WITH bounds AS (
    SELECT d.application_id,d.environment,
        date_trunc('milliseconds',coalesce(d.started_at,d.created_at))-interval '24 hours' AS earliest,
        date_trunc('milliseconds',least(statement_timestamp(),d.finished_at+interval '24 hours')) AS latest
    FROM deployments d WHERE id=$1::text::uuid
), nearby AS (
    SELECT s.* FROM signals s,bounds b WHERE s.application_id=b.application_id AND (s.environment=b.environment OR s.environment IS NULL)
        AND s.received_at BETWEEN b.earliest AND b.latest AND NOT EXISTS(
            SELECT 1 FROM deployment_verification_links l WHERE l.deployment_id=$1::text::uuid AND l.signal_id=s.id)
    ORDER BY s.received_at DESC,s.id DESC LIMIT 21
)
SELECT json_build_object('from',to_char(b.earliest AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'to',to_char(b.latest AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'items',(SELECT coalesce(json_agg(json_build_object('id',s.id,'kind',s.kind,'severity',s.severity,'title',s.title,
        'status',s.status,'environment',s.environment,'receivedAt',to_char(s.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        ORDER BY s.received_at DESC,s.id DESC),'[]') FROM (SELECT * FROM nearby ORDER BY received_at DESC,id DESC LIMIT 20) s),
    'truncated',(SELECT count(*)>20 FROM nearby))::text FROM bounds b
