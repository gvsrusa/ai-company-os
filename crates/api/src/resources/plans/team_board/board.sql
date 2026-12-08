-- Cowork 16 team board (docs/design/cowork/BATCH2.md §16): the tasks one applied plan created,
-- each with the records the board links to, read as the caller (RLS: tenant and active
-- membership). Every per-task fact is read for this plan's tasks only.
-- $1 draft, $2 dependency cap, $3 approval cap, $4 evidence cap, $5 review cap,
-- $6 run timeline page size.
WITH plan AS (
  SELECT p.key, p.position, t.id, t.tenant_id, t.company_id, t.title, t.state, t.version,
         t.assignee_agent_id, t.reviewer_user_id
    FROM plan_draft_tasks p
    JOIN tasks t ON t.tenant_id = p.tenant_id AND t.id = p.created_task_id
   WHERE p.draft_id = $1::text::uuid
)
SELECT c.id::text AS task_id, c.state, c.company_id::text AS company_id,
  impl.agent_id::text AS implementer_id,
  dep.total AS dependency_total, dep.hidden AS dependency_hidden,
  blocker.id::text AS blocker_id, blocker.title AS blocker_title, blocker.state AS blocker_state,
  json_build_object(
  'key', c.key, 'position', c.position, 'taskId', c.id, 'title', c.title, 'state', c.state,
  'version', c.version,
  'implementer', CASE WHEN impl.agent_id IS NULL THEN NULL ELSE json_build_object(
    'id', impl.agent_id, 'name', ia.name, 'source', impl.source) END,
  'reviewerUserId', c.reviewer_user_id,
  'entered', CASE WHEN tr.id IS NULL THEN NULL ELSE json_build_object(
    'transitionId', tr.id,
    'at', to_char(tr.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'actorType', tr.actor_type, 'actorId', tr.actor_id) END,
  'dependencies', coalesce((SELECT json_agg(json_build_object(
      'taskId', d.id, 'title', d.title, 'state', d.state, 'key', d.key,
      'status', CASE WHEN d.satisfied_by IS NULL THEN 'blocking' ELSE 'satisfied' END,
      'satisfiedBy', d.satisfied_by, 'capabilityRequestId', d.request_id)
      ORDER BY d.created_at, d.id)
    FROM (
      SELECT e.created_at, x.id, x.title, x.state, k.key, cap.id AS request_id,
             CASE WHEN x.state IN ('accepted','cancelled') THEN x.state
                  WHEN cap.id IS NOT NULL THEN 'capability' END AS satisfied_by
        FROM task_dependencies e
        JOIN tasks x ON x.tenant_id = e.tenant_id AND x.id = e.depends_on_task_id
        LEFT JOIN plan_draft_tasks k ON k.tenant_id = e.tenant_id AND k.draft_id = $1::text::uuid
             AND k.created_task_id = x.id
        LEFT JOIN LATERAL (
          SELECT r.id FROM capability_request_links l
            JOIN capability_requests r ON r.tenant_id = l.tenant_id AND r.id = l.request_id
           WHERE l.tenant_id = e.tenant_id AND l.blocked_task_id = e.task_id
             AND r.provider_task_id = x.id
             AND r.state IN ('published','consumer_integration','verified_closed')
           ORDER BY r.id LIMIT 1) cap ON true
       WHERE e.tenant_id = c.tenant_id AND e.task_id = c.id
       ORDER BY e.created_at, x.id
       LIMIT $2) d), '[]'::json),
  'launch', CASE WHEN l.task_id IS NULL THEN NULL ELSE json_build_object(
    'outcome', l.outcome, 'agentId', l.agent_id, 'taskVersion', l.task_version, 'runId', l.run_id,
    'intentId', l.intent_id, 'intentState', i.state,
    'testRepair', coalesce(i.test_repair, lr.test_repair, false),
    'publishOnlyIfGreen', coalesce(i.publish_only_if_green, lr.publish_only_if_green, false),
    'repositoryChangeRequired', coalesce(i.repository_change_required, lr.repository_change_required, false),
    'baselineSha', lr.baseline_sha, 'createdBy', l.created_by,
    'createdAt', to_char(l.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END,
  'run', CASE WHEN r.id IS NULL THEN NULL ELSE json_build_object(
    'id', r.id, 'agent', json_build_object('id', r.agent_id, 'name', r.agent_name),
    'state', r.state, 'outcome', r.outcome, 'mandateId', r.mandate_id,
    'queuedAt', to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'started', CASE WHEN st.seq IS NULL THEN NULL ELSE json_build_object(
      'at', to_char(st.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'place', json_build_object('seq', st.seq, 'position', st.position, 'pageAfter',
        CASE WHEN st.position <= $6 THEN -1 ELSE (
          SELECT b.seq FROM run_events b WHERE b.tenant_id = r.tenant_id AND b.run_id = r.id
           ORDER BY b.seq OFFSET ((st.position - 1) / $6) * $6 - 1 LIMIT 1) END)) END,
    'endedAt', to_char(r.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'pullRequest', CASE WHEN pr.id IS NULL THEN NULL ELSE json_build_object(
      'id', pr.id, 'number', pr.number, 'url', pr.url, 'headSha', pr.head_sha) END) END,
  'reviews', coalesce((SELECT json_agg(json_build_object(
      'reviewRunId', v.run_id, 'agent', json_build_object('id', v.agent_id, 'name', v.agent_name),
      'state', v.state, 'outcome', v.outcome, 'headSha', v.head_sha, 'bundleDigest', v.digest,
      'requestedAt', to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'current', pr.head_sha IS NOT NULL AND pr.head_sha = v.head_sha,
      'mandateId', v.mandate_id,
      'findings', json_build_object('high', v.high, 'medium', v.medium, 'low', v.low))
      ORDER BY v.created_at DESC, v.run_id DESC)
    FROM (
      SELECT b.run_id, b.head_sha, b.digest, b.created_at, rr.agent_id, rr.agent_name_snapshot AS agent_name,
             rr.state, rr.outcome, rr.mandate_id,
             (SELECT count(*)::int FROM run_review_findings f WHERE f.tenant_id = b.tenant_id AND f.run_id = b.run_id AND f.severity = 'high') AS high,
             (SELECT count(*)::int FROM run_review_findings f WHERE f.tenant_id = b.tenant_id AND f.run_id = b.run_id AND f.severity = 'medium') AS medium,
             (SELECT count(*)::int FROM run_review_findings f WHERE f.tenant_id = b.tenant_id AND f.run_id = b.run_id AND f.severity = 'low') AS low
        FROM run_review_bundles b
        JOIN agent_runs rr ON rr.tenant_id = b.tenant_id AND rr.id = b.run_id
       WHERE b.tenant_id = r.tenant_id AND b.reviewed_run_id = r.id
       ORDER BY b.created_at DESC, b.run_id DESC
       LIMIT $5) v), '[]'::json),
  'approvals', coalesce((SELECT json_agg(json_build_object(
      'id', a.id, 'runId', a.run_id, 'action', a.action, 'status', a.status,
      'requestedAt', to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      ORDER BY a.pending DESC, a.created_at DESC, a.id)
    FROM (
      SELECT q.id, q.run_id, q.action, q.status, q.created_at, q.status = 'pending' AS pending
        FROM approval_requests q
        JOIN agent_runs qr ON qr.tenant_id = q.tenant_id AND qr.id = q.run_id
       WHERE qr.tenant_id = c.tenant_id AND qr.task_id = c.id
       ORDER BY q.status = 'pending' DESC, q.created_at DESC, q.id
       LIMIT $3) a), '[]'::json),
  'acceptance', CASE WHEN c.state <> 'accepted' OR acc.id IS NULL THEN NULL ELSE json_build_object(
    'transitionId', acc.id, 'acceptedBy', acc.actor_id, 'actorType', acc.actor_type,
    'acceptedAt', to_char(acc.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'receipt', CASE WHEN rc.transition_id IS NULL THEN NULL ELSE json_build_object(
      'taskVersion', rc.task_version, 'reviewedRunId', rc.reviewed_run_id,
      'evidenceBasis', rc.evidence_basis,
      'criteria', json_build_object(
        'total', jsonb_array_length(rc.acceptance_criteria),
        'supported', (SELECT count(*)::int FROM task_acceptance_criterion_assessments s
                       WHERE s.tenant_id = rc.tenant_id AND s.transition_id = rc.transition_id
                         AND s.assessment = 'supported'),
        'assessed', EXISTS (SELECT 1 FROM task_acceptance_criterion_assessments s
                       WHERE s.tenant_id = rc.tenant_id AND s.transition_id = rc.transition_id)))
      END) END,
  'evidence', coalesce((SELECT json_agg(json_build_object(
      'evidenceId', ev.id, 'evidenceType', ev.evidence_type, 'subjectType', ev.subject_type,
      'subjectId', ev.subject_id, 'origin', ev.origin, 'digest', ev.content_sha256,
      'observedAt', to_char(ev.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      ORDER BY ev.observed_at DESC, ev.id)
    FROM (
      SELECT er.id, er.evidence_type, er.subject_type, er.subject_id, er.origin, er.content_sha256,
             er.observed_at
        FROM evidence_records er
       WHERE er.tenant_id = c.tenant_id
         AND ((er.subject_type = 'task' AND er.subject_id = c.id)
              OR (er.subject_type = 'run' AND er.subject_id IN (
                    SELECT z.id FROM agent_runs z WHERE z.tenant_id = c.tenant_id AND z.task_id = c.id)))
       ORDER BY er.observed_at DESC, er.id
       LIMIT $4) ev), '[]'::json),
  'evidenceTruncated', evc.n > $4
)::text AS dto
FROM plan c
LEFT JOIN plan_draft_launches l ON l.tenant_id = c.tenant_id AND l.draft_id = $1::text::uuid AND l.task_id = c.id
LEFT JOIN task_run_intents i ON i.tenant_id = l.tenant_id AND i.id = l.intent_id
LEFT JOIN agent_runs lr ON lr.tenant_id = l.tenant_id AND lr.id = l.run_id
LEFT JOIN LATERAL (
  SELECT x.id, x.tenant_id, x.agent_id, g.name AS agent_name, x.state, x.outcome, x.mandate_id,
         x.created_at, x.ended_at
    FROM agent_runs x JOIN agents g ON g.tenant_id = x.tenant_id AND g.id = x.agent_id
   WHERE x.tenant_id = c.tenant_id AND x.task_id = c.id AND x.review_of_run_id IS NULL
   ORDER BY x.created_at DESC, x.id DESC LIMIT 1) r ON true
LEFT JOIN LATERAL (
  SELECT p.id, p.number, p.url, p.head_sha FROM pull_requests p
   WHERE p.tenant_id = r.tenant_id AND p.run_id = r.id
   ORDER BY p.created_at DESC LIMIT 1) pr ON true
LEFT JOIN LATERAL (
  SELECT e.seq, e.created_at,
         (SELECT count(*)::int FROM run_events n
           WHERE n.tenant_id = e.tenant_id AND n.run_id = e.run_id AND n.seq <= e.seq) AS position
    FROM run_events e
   WHERE e.tenant_id = r.tenant_id AND e.run_id = r.id AND e.type = 'RUN_STARTED'
   ORDER BY e.seq LIMIT 1) st ON true
LEFT JOIN LATERAL (
  SELECT coalesce(l.agent_id, r.agent_id, c.assignee_agent_id) AS agent_id,
         CASE WHEN l.agent_id IS NOT NULL THEN 'launch' WHEN r.agent_id IS NOT NULL THEN 'run'
              WHEN c.assignee_agent_id IS NOT NULL THEN 'assignee' END AS source) impl ON true
LEFT JOIN agents ia ON ia.tenant_id = c.tenant_id AND ia.id = impl.agent_id
LEFT JOIN LATERAL (
  SELECT x.id, x.created_at, x.actor_type, x.actor_id FROM task_transitions x
   WHERE x.tenant_id = c.tenant_id AND x.task_id = c.id AND x.to_state = c.state
   ORDER BY x.created_at DESC, x.id DESC LIMIT 1) tr ON true
LEFT JOIN LATERAL (
  SELECT x.id, x.created_at, x.actor_type, x.actor_id FROM task_transitions x
   WHERE x.tenant_id = c.tenant_id AND x.task_id = c.id AND x.to_state = 'accepted'
   ORDER BY x.created_at DESC, x.id DESC LIMIT 1) acc ON true
LEFT JOIN task_acceptance_receipts rc ON rc.tenant_id = c.tenant_id AND rc.transition_id = acc.id
-- Every edge of the task, and how many of them name a task the caller cannot read: a partial
-- read must not be taken for "nothing blocks it".
LEFT JOIN LATERAL (
  SELECT count(*)::int AS total, count(*) FILTER (WHERE x.id IS NULL)::int AS hidden
    FROM task_dependencies e
    LEFT JOIN tasks x ON x.tenant_id = e.tenant_id AND x.id = e.depends_on_task_id
   WHERE e.tenant_id = c.tenant_id AND e.task_id = c.id) dep ON true
LEFT JOIN LATERAL (
  SELECT count(*)::int AS n FROM evidence_records er
   WHERE er.tenant_id = c.tenant_id
     AND ((er.subject_type = 'task' AND er.subject_id = c.id)
          OR (er.subject_type = 'run' AND er.subject_id IN (
                SELECT z.id FROM agent_runs z WHERE z.tenant_id = c.tenant_id AND z.task_id = c.id)))) evc ON true
-- The first current blocker, in the launch rule's order (readiness::open_dependency).
LEFT JOIN LATERAL (
  SELECT x.id, x.title, x.state FROM task_dependencies e
    JOIN tasks x ON x.tenant_id = e.tenant_id AND x.id = e.depends_on_task_id
   WHERE e.tenant_id = c.tenant_id AND e.task_id = c.id AND x.state NOT IN ('accepted','cancelled')
     AND NOT EXISTS (SELECT 1 FROM capability_request_links cl
           JOIN capability_requests cr ON cr.tenant_id = cl.tenant_id AND cr.id = cl.request_id
          WHERE cl.tenant_id = e.tenant_id AND cl.blocked_task_id = e.task_id
            AND cr.provider_task_id = x.id
            AND cr.state IN ('published','consumer_integration','verified_closed'))
   ORDER BY e.created_at, e.depends_on_task_id LIMIT 1) blocker ON true
ORDER BY c.position
