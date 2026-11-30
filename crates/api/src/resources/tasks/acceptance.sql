SELECT json_build_object(
    'kind',CASE WHEN r.transition_id IS NULL THEN 'historical' WHEN r.source='review' THEN 'recorded' ELSE 'workflow' END,
    'transitionId',t.id,'acceptedAt',to_char(t.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'acceptedBy',t.actor_id,'reason',t.reason,'taskVersion',r.task_version,
    'taskTitle',r.task_title,'acceptanceCriteria',r.acceptance_criteria,'reviewBasis',r.review_basis,
    'reviewedRunId',CASE WHEN r.transition_id IS NULL THEN t.reviewed_run_id ELSE r.reviewed_run_id END,
    'evidenceBasis',r.evidence_basis,'evidence',coalesce((SELECT json_agg(json_build_object('evidenceId',e.evidence_id,'evidenceType',e.evidence_type,
       'origin',e.origin,'artifactUri',e.artifact_uri,'summary',e.summary,'contentSha256',e.content_sha256,'observedAt',to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
       ORDER BY e.created_at,e.evidence_id) FROM task_transition_evidence e WHERE e.transition_id=r.transition_id),'[]'),
    'pullRequestSelection',r.pr_selection,'criterionAssessments',(SELECT json_agg(json_build_object(
        'position',c.position,'criterion',c.criterion,'assessment',c.assessment,'evidenceIds',ARRAY(SELECT x.evidence_id
         FROM task_acceptance_criterion_evidence x WHERE x.transition_id=c.transition_id AND x.position=c.position ORDER BY x.evidence_id)) ORDER BY c.position)
         FROM task_acceptance_criterion_assessments c WHERE c.transition_id=r.transition_id),
    'pullRequest',CASE WHEN r.pull_request_id IS NOT NULL AND r.pr_number IS NOT NULL AND r.pr_url IS NOT NULL AND r.pr_head_sha IS NOT NULL
         THEN json_build_object('id',r.pull_request_id,'number',r.pr_number,'url',r.pr_url,'headSha',r.pr_head_sha,'checksStatus',r.pr_checks_status,
         'checksHeadSha',r.pr_checks_head_sha,'checksObservationSha256',r.pr_observation_sha256) END
)::text FROM task_transitions t LEFT JOIN task_acceptance_receipts r ON r.transition_id=t.id
WHERE t.task_id=$1::text::uuid AND t.to_state='accepted' ORDER BY t.created_at DESC,t.id DESC LIMIT 1
