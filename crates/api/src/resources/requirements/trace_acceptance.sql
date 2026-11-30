SELECT json_build_object(
    'kind', CASE WHEN r.transition_id IS NULL THEN 'historical' WHEN r.source='review' THEN 'recorded' ELSE 'workflow' END,
    'acceptedAt',to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'acceptedBy',a.actor_id,'taskVersion',r.task_version,'evidenceBasis',r.evidence_basis,
    'citedEvidenceIds',coalesce(e.ids,'[]'),'transitionId',a.id,'citedEvidence',coalesce(e.items,'[]'),
    'criterionAssessments',(SELECT json_agg(json_build_object(
        'position',c.position,'criterion',c.criterion,'assessment',c.assessment,
        'evidenceIds',ARRAY(SELECT x.evidence_id FROM task_acceptance_criterion_evidence x
                             WHERE x.transition_id=c.transition_id AND x.position=c.position ORDER BY x.evidence_id)
    ) ORDER BY c.position) FROM task_acceptance_criterion_assessments c WHERE c.transition_id=r.transition_id),
    'pullRequestNumber',r.pr_number,'pullRequestHeadSha',r.pr_head_sha,'pullRequestSelection',r.pr_selection
) AS acceptance
FROM (SELECT * FROM task_transitions WHERE task_id=t.id AND to_state='accepted'
      ORDER BY created_at DESC,id DESC LIMIT 1) a
LEFT JOIN task_acceptance_receipts r ON r.transition_id=a.id
CROSS JOIN LATERAL (
    SELECT json_agg(v.evidence_id ORDER BY v.created_at,v.evidence_id) AS ids,
           json_agg(json_build_object('evidenceId',v.evidence_id,'evidenceType',v.evidence_type,
               'origin',v.origin,'contentSha256',v.content_sha256,
               'observedAt',to_char(v.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
           ) ORDER BY v.created_at,v.evidence_id) AS items
    FROM task_transition_evidence v WHERE v.transition_id=r.transition_id
) e
