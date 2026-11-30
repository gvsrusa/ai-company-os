SELECT json_build_object(
 'id', e.id, 'subjectType', e.subject_type, 'subjectId', e.subject_id, 'evidenceType', e.evidence_type,
 'origin', e.origin, 'artifactUri', e.artifact_uri, 'contentSha256', e.content_sha256, 'summary', e.summary,
 'observedAt', to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM evidence_records e WHERE e.subject_id IN (
 SELECT t.id FROM tasks t WHERE t.id=$1::text::uuid
 UNION ALL SELECT id FROM pull_requests WHERE task_id=$1::text::uuid
 UNION ALL SELECT id FROM agent_runs WHERE task_id=$1::text::uuid
 UNION ALL SELECT b.approved_concept_id FROM tasks t JOIN design_briefs b ON b.id=t.design_brief_id WHERE t.id=$1::text::uuid
) ORDER BY e.observed_at
