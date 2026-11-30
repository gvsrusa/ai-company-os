SELECT json_build_object(
    'id',p.id,'number',p.number,'url',p.url,'state',p.state,'headSha',p.head_sha,'mergeCommitSha',p.merge_commit_sha,
    'matchedBy',CASE WHEN p.head_sha=$2 THEN 'head_sha' ELSE 'merge_commit_sha' END,'checksStatus',p.checks_status,'checksCompleteness',p.checks_completeness,
    'task',json_build_object('id',t.id,'projectId',t.project_id,'title',t.title,'state',t.state,
        'evidence',e.evidence,'tests',e.tests,'design',CASE
            WHEN t.design_brief_id IS NULL THEN json_build_object('status','unknown','reason','The task names no design brief.')
            WHEN b.id IS NULL THEN json_build_object('status','unknown','reason','The task’s design brief is not visible.')
            ELSE json_build_object('status','known','value',json_build_object('briefId',b.id,'title',b.title,'status',b.status,'version',b.version,
                'approvedConcept',CASE WHEN c.id IS NULL THEN json_build_object('status','unknown','reason','The design brief has no approved concept.')
                ELSE json_build_object('status','known','value',json_build_object('id',c.id,'title',c.title,'prototypeArtifactId',c.prototype_artifact_id,'authorType',c.author_type)) END)) END)
)::text FROM pull_requests p JOIN tasks t ON t.id=p.task_id
LEFT JOIN design_briefs b ON b.id=t.design_brief_id LEFT JOIN design_concepts c ON c.id=b.approved_concept_id
CROSS JOIN LATERAL (
    SELECT coalesce(json_agg(doc ORDER BY observed_at) FILTER(WHERE NOT test),'[]') AS evidence,
        coalesce(json_agg(doc ORDER BY observed_at) FILTER(WHERE test),'[]') AS tests FROM (
        SELECT r.observed_at,r.evidence_type IN ('ci_check','contract_test','consumer_test','provider_test') AS test,
            json_build_object('id',r.id,'subjectType',r.subject_type,'subjectId',r.subject_id,'evidenceType',r.evidence_type,'origin',r.origin,
                'artifactUri',r.artifact_uri,'contentSha256',r.content_sha256,'observedAt',to_char(r.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'revision',x.sha,'revisionMatch',CASE WHEN x.sha IS NULL THEN 'unknown' WHEN x.sha=$2 THEN 'deployed_revision' ELSE 'different_revision' END) AS doc
        FROM evidence_records r CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(r.summary->'headSha')='string' AND r.summary->>'headSha' ~ '^[0-9a-f]{40}$'
            THEN r.summary->>'headSha' END AS sha) x
        WHERE r.subject_id IN (SELECT t.id UNION ALL SELECT id FROM pull_requests WHERE task_id=t.id
            UNION ALL SELECT id FROM agent_runs WHERE task_id=t.id UNION ALL SELECT c.id)
    ) records
) e
WHERE p.repository_id=$1::text::uuid AND (p.head_sha=$2 OR p.merge_commit_sha=$2) ORDER BY p.created_at
