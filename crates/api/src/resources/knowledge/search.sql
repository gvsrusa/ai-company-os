WITH ranked AS (SELECT k.*,
    coalesce(ts_rank_cd(k.search,websearch_to_tsquery('english',$4::text)),0::real) AS rank
    FROM knowledge_items k WHERE k.company_id=$1::text::uuid AND ($2 OR k.classification<>'restricted')
    AND ($4 IS NULL OR k.search @@ websearch_to_tsquery('english',$4))
    AND ($5::text IS NULL OR k.scope_type=$5) AND ($6::text IS NULL OR k.scope_id=$6::text::uuid)
    AND ($7::text IS NULL OR k.kind=$7)
    AND (k.status=$8::text OR ($8 IS NULL AND k.status IN ('current','stale')))
    -- ADR-0199: a quarantined version and every version derived from it are never retrieved.
    AND NOT knowledge_withheld(k.tenant_id,k.id)
) SELECT json_build_object(
    'id',k.id,'companyId',k.company_id,'scopeType',k.scope_type,'scopeId',k.scope_id,'kind',k.kind,'title',k.title,'excerpt',k.body,
    'classification',k.classification,'authorType',k.author_type,'authorId',k.author_id,
    'provenance',json_build_object('sourceType',k.source_type,'sourceUri',k.source_uri,'sourceRevision',k.source_revision,
        'capturedAt',to_char(k.captured_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    'freshness',json_build_object('status',k.status,'ageDays',greatest(0,floor(($3::bigint-floor(extract(epoch FROM k.captured_at)*1000))/86400000))::integer,
        'validUntil',to_char(k.valid_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'isExpired',coalesce(floor(extract(epoch FROM k.valid_until)*1000)<=$3,false)),
    'rank',k.rank,'version',k.version,'createdAt',to_char(k.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
FROM ranked k ORDER BY k.rank DESC,k.captured_at DESC,k.id LIMIT $9
