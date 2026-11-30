WITH run AS (
 SELECT id,task_id,feedback_transition_id FROM agent_runs WHERE id=$1::text::uuid
), decisions AS (
 SELECT t.id,t.reviewed_run_id,t.created_at,json_build_object(
   'transitionId',t.id,'reason',t.reason,'reviewedRunId',t.reviewed_run_id,'reviewerId',t.actor_id,
   'createdAt',to_char(t.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'evidence',coalesce((SELECT json_agg(json_build_object(
      'evidenceId',e.evidence_id,'evidenceType',e.evidence_type,'origin',e.origin,
      'artifactUri',e.artifact_uri,'summary',e.summary,'contentSha256',e.content_sha256,
      'observedAt',to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      ORDER BY e.created_at,e.evidence_id) FROM task_transition_evidence e WHERE e.transition_id=t.id),'[]')
 ) AS feedback
 FROM task_transitions t JOIN run r ON r.task_id=t.task_id
 WHERE t.from_state='in_review' AND t.to_state='ready' AND (t.id=r.feedback_transition_id OR t.reviewed_run_id=r.id)
)
SELECT json_build_object(
 'given',(SELECT feedback FROM decisions WHERE id=r.feedback_transition_id),
 'rejectedWith',(SELECT feedback FROM decisions WHERE reviewed_run_id=r.id ORDER BY created_at DESC LIMIT 1)
)::text FROM run r
