SELECT json_build_object(
    'id',t.id,'fromState',t.from_state,'toState',t.to_state,'actorType',t.actor_type,'actorId',t.actor_id,'reason',t.reason,
    'runId',t.run_id,'reviewedRunId',t.reviewed_run_id,'createdAt',to_char(t.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'citedEvidence',coalesce((SELECT json_agg(json_build_object('evidenceId',e.evidence_id,'evidenceType',e.evidence_type,'origin',e.origin,
      'artifactUri',e.artifact_uri,'summary',e.summary,'contentSha256',e.content_sha256,'observedAt',to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      ORDER BY e.created_at,e.evidence_id) FROM task_transition_evidence e WHERE t.from_state='in_review' AND e.transition_id=t.id),'[]')
)::text FROM task_transitions t WHERE task_id=$1::text::uuid ORDER BY created_at
