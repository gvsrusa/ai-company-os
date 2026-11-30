SELECT json_build_object(
    'id',k.id,'companyId',k.company_id,'scopeType',k.scope_type,'scopeId',k.scope_id,'kind',k.kind,'title',k.title,'body',k.body,
    'classification',k.classification,'authorType',k.author_type,'authorId',k.author_id,
    'provenance',json_build_object('sourceType',k.source_type,'sourceUri',k.source_uri,'sourceRevision',k.source_revision,
        'capturedAt',to_char(k.captured_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    'freshness',json_build_object('status',k.status,'ageDays',greatest(0,floor(($3::bigint-floor(extract(epoch FROM k.captured_at)*1000))/86400000))::integer,
        'validUntil',to_char(k.valid_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'isExpired',coalesce(floor(extract(epoch FROM k.valid_until)*1000)<=$3,false)),
    'supersededBy',k.superseded_by,'supersedes',(SELECT p.id FROM knowledge_items p WHERE p.tenant_id=k.tenant_id AND p.superseded_by=k.id),
    'invalidation',CASE WHEN k.invalidation_reason IS NOT NULL AND k.invalidated_by IS NOT NULL AND k.invalidated_at IS NOT NULL THEN
        json_build_object('reason',k.invalidation_reason,'by',k.invalidated_by,'at',to_char(k.invalidated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END,
    'origin',CASE WHEN k.origin_task_id IS NOT NULL THEN json_build_object('type','task','id',k.origin_task_id)
                  WHEN k.origin_interface_version_id IS NOT NULL THEN json_build_object('type','interface_version','id',k.origin_interface_version_id) END,
    'evidenceIds',ARRAY(SELECT evidence_id FROM knowledge_evidence e WHERE e.tenant_id=k.tenant_id AND e.knowledge_item_id=k.id ORDER BY e.created_at,e.evidence_id),
    'version',k.version,'createdAt',to_char(k.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt',to_char(k.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
FROM knowledge_items k WHERE k.id=$1::text::uuid AND ($2 OR k.classification<>'restricted')
