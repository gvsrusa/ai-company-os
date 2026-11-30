SELECT s.id::text, s.at::text AS cursor_ts, json_build_object(
    'id', s.id, 'at', to_char(s.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'kind', s.kind, 'actorType', s.actor_type, 'actorId', s.actor_id,
    'subject', json_build_object('type', s.subject_type, 'id', s.subject_id),
    'summary', s.summary
)::text AS item
FROM (
  SELECT x.id, x.created_at AS at, 'task_transition' AS kind, x.actor_type, x.actor_id,
         'task' AS subject_type, t.id AS subject_id,
         format('"%s": %s → %s. %s', t.title, x.from_state, x.to_state, x.reason) AS summary
    FROM task_transitions x JOIN tasks t ON t.id = x.task_id
   WHERE t.project_id = $1::text::uuid
  UNION ALL
  SELECT e.id, e.created_at, 'run_state',
         CASE WHEN e.type = 'RUN_QUEUED' THEN 'human' ELSE 'agent' END,
         CASE WHEN e.type = 'RUN_QUEUED' THEN r.initiated_by ELSE r.agent_id END,
         'agent_run', r.id,
         format('%s on "%s": %s', a.name, t.title, lower(replace(e.type, '_', ' ')))
    FROM run_events e JOIN agent_runs r ON r.id = e.run_id
    JOIN agents a ON a.id = r.agent_id JOIN tasks t ON t.id = r.task_id
   WHERE r.project_id = $1::text::uuid AND e.type IN ('RUN_QUEUED', 'RUN_STARTED', 'RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED', 'BUDGET_EXHAUSTED')
  UNION ALL
  SELECT pr.id, pr.created_at, 'pull_request_opened', 'agent', r.agent_id,
         'pull_request', pr.id,
         format('Pull request #%s opened for "%s"', pr.number, t.title)
    FROM pull_requests pr JOIN agent_runs r ON r.id = pr.run_id JOIN tasks t ON t.id = pr.task_id
   WHERE t.project_id = $1::text::uuid
  UNION ALL
  SELECT ev.id, ev.observed_at, 'pull_request_checks', 'human', ev.verifier_id,
         'pull_request', pr.id,
         format('Checks on pull request #%s: %s', pr.number, coalesce(ev.summary->>'status', 'observed'))
    FROM evidence_records ev JOIN pull_requests pr ON pr.id = ev.subject_id
    JOIN tasks t ON t.id = pr.task_id
   WHERE ev.subject_type = 'pull_request' AND ev.evidence_type = 'ci_check' AND t.project_id = $1::text::uuid
  UNION ALL
  SELECT dr.id, dr.created_at, 'design_review', 'human', dr.reviewer_id,
         'design_brief', b.id,
         format('%s concept "%s" of "%s"', replace(dr.decision, '_', ' '), c.title, b.title)
    FROM design_reviews dr JOIN design_briefs b ON b.id = dr.brief_id
    JOIN design_concepts c ON c.id = dr.concept_id
   WHERE b.project_id = $1::text::uuid
  UNION ALL
  SELECT d.id, d.created_at, 'capability_decision', 'human', d.actor_id,
         'capability_request', cr.id,
         format('"%s": %s (%s → %s). %s', cr.title, replace(d.kind, '_', ' '), d.from_state, d.to_state, d.reason)
    FROM capability_decisions d JOIN capability_requests cr ON cr.id = d.request_id
   WHERE cr.requester_project_id = $1::text::uuid OR cr.provider_project_id = $1::text::uuid
) s
WHERE ($2::text IS NULL OR (s.at, s.id) < ($2::text::timestamptz, $3::text::uuid))
ORDER BY s.at DESC, s.id DESC
LIMIT $4
