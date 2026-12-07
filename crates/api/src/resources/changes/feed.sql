-- Cowork 03: the page is chosen first (order, cursor, review filter, limit); only then is each run
-- event's place in its run timeline (ADR-0149: sequence, 1-based position, inspector page) read.
SELECT (to_jsonb(s) || jsonb_build_object('cursor_ts',s.at::text,'place',pl.place))::text FROM (
SELECT s.*, rv.reviewed_at FROM (
  SELECT 'task_transition' AS source_type, x.id, x.created_at AS at,
         'task_transition' AS kind, x.actor_type, x.actor_id,
         t.project_id, NULL::uuid AS counterpart_project_id,
         t.id AS task_id, t.title AS task_title, t.state AS task_state,
         'task' AS subject_type, t.id AS subject_id, t.title AS subject_title,
         jsonb_build_object('from', x.from_state, 'to', x.to_state, 'reason', x.reason) AS d
    FROM task_transitions x JOIN tasks t ON t.id = x.task_id
   WHERE x.company_id = $1::text::uuid AND t.project_id = ANY($2::text[]::uuid[]) AND x.created_at > $3::text::timestamptz AND x.created_at <= $4::text::timestamptz
  UNION ALL
  -- ADR-0193: a terminal event marked as an owner's closure of an unknown outcome is
  -- attributed to the person the same tenant's abandonment record for that run names
  -- (one row per run at most); free text alone never makes it one.
  SELECT 'run_event', e.id, e.created_at,
         CASE WHEN e.type = 'RUN_QUEUED' THEN 'run_queued'
              WHEN e.type = 'RUN_STARTED' THEN 'run_started' ELSE 'run_outcome' END,
         CASE WHEN e.type = 'RUN_QUEUED' OR ab.run_id IS NOT NULL THEN 'human'
              ELSE 'agent' END,
         CASE WHEN e.type = 'RUN_QUEUED' THEN r.initiated_by
              WHEN ab.run_id IS NOT NULL THEN ab.decided_by ELSE r.agent_id END,
         r.project_id, NULL::uuid,
         t.id, t.title, t.state,
         'agent_run', r.id, a.name,
         jsonb_build_object(
           'runId', r.id, 'agentName', a.name, 'seq', e.seq,
           'outcome', coalesce(r.outcome, CASE e.type
             WHEN 'RUN_COMPLETED' THEN 'completed_unverified'
             WHEN 'RUN_FAILED' THEN 'failed'
             WHEN 'RUN_CANCELLED' THEN 'cancelled'
             ELSE 'budget_exhausted' END),
           'failureReason', r.failure_reason,
           'closedBy', ab.decided_by, 'closedAt', ab.decided_at)
    FROM run_events e JOIN agent_runs r ON r.id = e.run_id
    JOIN agents a ON a.id = r.agent_id JOIN tasks t ON t.id = r.task_id
    LEFT JOIN run_abandonments ab
      ON ab.tenant_id = e.tenant_id AND ab.run_id = e.run_id
     AND e.type = 'RUN_FAILED' AND e.payload->'abandoned' = 'true'::jsonb
   WHERE e.company_id = $1::text::uuid AND r.project_id = ANY($2::text[]::uuid[])
     AND e.type IN ('RUN_QUEUED', 'RUN_STARTED', 'RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED', 'BUDGET_EXHAUSTED')
     AND e.created_at > $3::text::timestamptz AND e.created_at <= $4::text::timestamptz
  UNION ALL
  SELECT 'pull_request', pr.id, pr.created_at, 'pull_request_opened', 'agent', r.agent_id,
         t.project_id, NULL::uuid,
         t.id, t.title, t.state,
         'pull_request', pr.id, '#' || pr.number,
         jsonb_build_object('number', pr.number)
    FROM pull_requests pr JOIN agent_runs r ON r.id = pr.run_id
    JOIN tasks t ON t.id = pr.task_id
   WHERE pr.company_id = $1::text::uuid AND t.project_id = ANY($2::text[]::uuid[]) AND pr.created_at > $3::text::timestamptz AND pr.created_at <= $4::text::timestamptz
  UNION ALL
  SELECT 'evidence_record', ev.id, ev.observed_at, 'pull_request_checks', 'human', ev.verifier_id,
         t.project_id, NULL::uuid,
         t.id, t.title, t.state,
         'pull_request', pr.id, '#' || pr.number,
         jsonb_build_object('number', pr.number,
                            'status', coalesce(ev.summary->>'status', 'observed'))
    FROM evidence_records ev JOIN pull_requests pr ON pr.id = ev.subject_id
    JOIN tasks t ON t.id = pr.task_id
   WHERE ev.subject_type = 'pull_request' AND ev.evidence_type = 'ci_check'
     AND pr.company_id = $1::text::uuid AND t.project_id = ANY($2::text[]::uuid[]) AND ev.observed_at > $3::text::timestamptz AND ev.observed_at <= $4::text::timestamptz
  UNION ALL
  SELECT 'pull_request_state_change', sc.id, sc.created_at, 'pull_request_state',
         sc.actor_type, sc.actor_id,
         t.project_id, NULL::uuid,
         t.id, t.title, t.state,
         'pull_request', pr.id, '#' || pr.number,
         jsonb_build_object('number', pr.number, 'from', sc.from_state, 'to', sc.to_state,
                            'observedAt', sc.observed_at, 'headSha', sc.provider_head_sha,
                            'mergeCommitSha', sc.provider_merge_commit_sha,
                            'mergedAt', sc.provider_merged_at,
                            'mergedBy', sc.provider_merged_by, 'via', sc.via)
    FROM pull_request_state_changes sc JOIN pull_requests pr ON pr.id = sc.pull_request_id
    JOIN tasks t ON t.id = pr.task_id
   WHERE sc.company_id = $1::text::uuid AND t.project_id = ANY($2::text[]::uuid[]) AND sc.created_at > $3::text::timestamptz AND sc.created_at <= $4::text::timestamptz
  UNION ALL
  -- ADR-0121: a delivery is associated with an observation only when the first state
  -- change read after it arrived reached the reported state and no other report of the
  -- pull request arrived before that read started.
  SELECT 'pull_request_webhook_event', we.id, we.received_at, 'pull_request_reported',
         'service', we.connection_id,
         t.project_id, NULL::uuid,
         t.id, t.title, t.state,
         'pull_request', pr.id, '#' || pr.number,
         jsonb_build_object('number', we.number, 'action', we.action,
                            'merged', we.reported_merged, 'sender', we.sender_login,
                            'receivedAt', we.received_at, 'reportedAt', we.reported_at,
                            'deliveryId', we.delivery_id, 'refreshedState', pr.state,
                            'refreshedAt', pr.observed_at,
                            'confirmedId', cf.id, 'confirmedAt', cf.observed_at)
    FROM pull_request_webhook_events we JOIN pull_requests pr ON pr.id = we.pull_request_id
    JOIN tasks t ON t.id = pr.task_id
    LEFT JOIN LATERAL (
      SELECT sc.id, sc.observed_at, sc.to_state FROM pull_request_state_changes sc
       WHERE sc.pull_request_id = we.pull_request_id AND sc.observed_at >= we.received_at
       ORDER BY sc.observed_at, sc.created_at, sc.id LIMIT 1) nx ON true
    LEFT JOIN LATERAL (
      SELECT nx.id, nx.observed_at
       WHERE nx.to_state = CASE WHEN we.action = 'reopened' THEN 'open'
                                WHEN we.reported_merged THEN 'merged' ELSE 'closed' END
         AND NOT EXISTS (
           SELECT 1 FROM pull_request_webhook_events o
            WHERE o.pull_request_id = we.pull_request_id AND o.id <> we.id
              AND o.received_at >= we.received_at AND o.received_at <= nx.observed_at)) cf
      ON true
   WHERE we.company_id = $1::text::uuid AND t.project_id = ANY($2::text[]::uuid[]) AND we.received_at > $3::text::timestamptz AND we.received_at <= $4::text::timestamptz
  UNION ALL
  SELECT 'design_review', dr.id, dr.created_at, 'design_review', 'human', dr.reviewer_id,
         b.project_id, NULL::uuid,
         NULL::uuid, NULL, NULL,
         'design_brief', b.id, b.title,
         jsonb_build_object('decision', dr.decision, 'conceptTitle', dc.title)
    FROM design_reviews dr JOIN design_briefs b ON b.id = dr.brief_id
    JOIN design_concepts dc ON dc.id = dr.concept_id
   WHERE dr.company_id = $1::text::uuid AND b.project_id = ANY($2::text[]::uuid[]) AND dr.created_at > $3::text::timestamptz AND dr.created_at <= $4::text::timestamptz
  UNION ALL
  SELECT 'capability_decision', dd.id, dd.created_at, 'capability_decision', 'human', dd.actor_id,
         cr.requester_project_id,
         CASE WHEN cr.provider_project_id <> cr.requester_project_id
              THEN cr.provider_project_id END,
         NULL::uuid, NULL, NULL,
         'capability_request', cr.id, cr.title,
         jsonb_build_object('decision', dd.kind, 'from', dd.from_state, 'to', dd.to_state,
                            'reason', dd.reason)
    FROM capability_decisions dd JOIN capability_requests cr ON cr.id = dd.request_id
   WHERE dd.company_id = $1::text::uuid
     AND (cr.requester_project_id = ANY($2::text[]::uuid[]) OR cr.provider_project_id = ANY($2::text[]::uuid[]))
     AND dd.created_at > $3::text::timestamptz AND dd.created_at <= $4::text::timestamptz
  UNION ALL
  -- ADR-0126: as recorded by the person, at the versions they saw.
  SELECT 'requirement_decision', rd.id, rd.created_at, 'requirement_' || rd.kind,
         'human', rd.actor_id,
         rd.project_id, NULL::uuid,
         NULL::uuid, NULL, NULL,
         'requirement', r.id, r.statement,
         jsonb_build_object('key', r.key, 'fromVersion', rd.from_version,
                            'toVersion', rd.to_version, 'reason', rd.reason,
                            'successorId', sr.id, 'successorKey', sr.key)
    FROM requirement_decisions rd JOIN requirements r ON r.id = rd.requirement_id
    LEFT JOIN requirements sr ON sr.id = rd.successor_id
   WHERE rd.company_id = $1::text::uuid AND rd.project_id = ANY($2::text[]::uuid[]) AND rd.created_at > $3::text::timestamptz AND rd.created_at <= $4::text::timestamptz
  UNION ALL
  SELECT 'requirement_carry_forward', cf.id, cf.created_at, 'requirement_tasks_carried',
         'human', cf.created_by,
         cf.project_id, NULL::uuid,
         NULL::uuid, NULL, NULL,
         'requirement', sr.id, sr.statement,
         jsonb_build_object(
           'predecessorId', pr.id, 'predecessorKey', pr.key,
           'predecessorVersion', cf.predecessor_version,
           'successorId', sr.id, 'successorKey', sr.key,
           'successorVersion', cf.successor_version,
           'tasks', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'title', t.title)
                                               ORDER BY x.ord), '[]'::jsonb)
                       FROM unnest(cf.task_ids) WITH ORDINALITY x(id, ord)
                       JOIN tasks t ON t.id = x.id))
    FROM requirement_carry_forwards cf
    JOIN requirements sr ON sr.id = cf.successor_id
    JOIN requirements pr ON pr.id = cf.predecessor_id
   WHERE cf.company_id = $1::text::uuid AND cf.project_id = ANY($2::text[]::uuid[]) AND cf.created_at > $3::text::timestamptz AND cf.created_at <= $4::text::timestamptz
  UNION ALL
  -- ADR-0131: titles and keys are current display values, as elsewhere in the feed.
  SELECT 'task_follow_up', fu.id, fu.created_at, 'task_followed_up',
         'human', fu.created_by,
         fu.project_id, NULL::uuid,
         nt.id, nt.title, nt.state,
         'task', nt.id, nt.title,
         jsonb_build_object('followsId', ot.id, 'followsTitle', ot.title,
                            'successorId', sr.id, 'successorKey', sr.key,
                            'successorVersion', fu.requirement_version,
                            'predecessorId', pr.id, 'predecessorKey', pr.key)
    FROM task_follow_ups fu
    JOIN tasks nt ON nt.id = fu.task_id
    JOIN tasks ot ON ot.id = fu.predecessor_task_id
    JOIN requirements sr ON sr.id = fu.requirement_id
    JOIN requirements pr ON pr.id = fu.predecessor_requirement_id
   WHERE fu.company_id = $1::text::uuid AND fu.project_id = ANY($2::text[]::uuid[]) AND fu.created_at > $3::text::timestamptz AND fu.created_at <= $4::text::timestamptz
  UNION ALL
  -- ADR-0158: a handoff that asked a question, from its immutable assignment. The
  -- question text stays on the draft page; only who, whom and the version are read.
  SELECT 'plan_review_question', q.id, q.created_at, 'plan_review_requested',
         'human', q.assigned_by,
         d.project_id, NULL::uuid,
         NULL::uuid, NULL, NULL,
         'plan_draft', d.id, o.title,
         jsonb_build_object('objectiveId', o.id, 'objectiveTitle', o.title,
                            'draftId', d.id, 'assignmentId', q.id,
                            'askedBy', q.assigned_by, 'askedOf', q.assignee_id,
                            'draftVersion', q.draft_version)
    FROM plan_review_assignments q
    JOIN plan_drafts d ON d.id = q.draft_id
    JOIN objectives o ON o.id = d.objective_id
   WHERE q.company_id = $1::text::uuid AND d.project_id = ANY($2::text[]::uuid[]) AND q.note IS NOT NULL
     AND q.created_at > $3::text::timestamptz AND q.created_at <= $4::text::timestamptz
  UNION ALL
  -- ADR-0158: the answer and the return handoff committed with it, as one entry read
  -- from the immutable answer (the return assignment is never an entry of its own).
  SELECT 'plan_review_answer', x.id, x.created_at, 'plan_review_returned',
         'human', x.answered_by,
         d.project_id, NULL::uuid,
         NULL::uuid, NULL, NULL,
         'plan_draft', d.id, o.title,
         jsonb_build_object('objectiveId', o.id, 'objectiveTitle', o.title,
                            'draftId', d.id, 'assignmentId', q.id,
                            'answeredBy', x.answered_by, 'returnedTo', r.assignee_id,
                            'reviewedVersion', x.draft_version,
                            'askedAtVersion', q.draft_version)
    FROM plan_review_answers x
    JOIN plan_drafts d ON d.id = x.draft_id
    JOIN objectives o ON o.id = d.objective_id
    JOIN plan_review_assignments q
      ON q.tenant_id = x.tenant_id AND q.draft_id = x.draft_id
     AND q.revision = x.question_revision
    JOIN plan_review_assignments r
      ON r.tenant_id = x.tenant_id AND r.draft_id = x.draft_id
     AND r.revision = x.return_revision
   WHERE x.company_id = $1::text::uuid AND d.project_id = ANY($2::text[]::uuid[]) AND x.created_at > $3::text::timestamptz AND x.created_at <= $4::text::timestamptz
  UNION ALL
  -- ADR-0188: a task review question as asked; a successor (replaces_question_id) is
  -- the one entry of a redirect (its predecessor's withdrawal is not an entry). Text
  -- columns (question, answer, return_reason) are never read here.
  SELECT 'task_review_question', rq.id, rq.created_at,
         CASE WHEN rq.replaces_question_id IS NULL THEN 'task_review_asked'
              ELSE 'task_review_redirected' END,
         'human', rq.reviewer_user_id,
         t.project_id, NULL::uuid,
         t.id, t.title, t.state,
         'task', t.id, t.title,
         jsonb_build_object('questionId', rq.id, 'reviewTransitionId', rq.review_transition_id,
                            'from', rq.reviewer_user_id, 'to', rq.assignee_user_id,
                            'current', (t.state = 'in_review' AND task_review_transition(t.tenant_id,t.id)=rq.review_transition_id),
                            'replacesQuestionId', pq.id,
                            'previousAssignee', pq.assignee_user_id)
    FROM task_review_questions rq JOIN tasks t ON t.id = rq.task_id
    LEFT JOIN task_review_questions pq
      ON pq.tenant_id = rq.tenant_id AND pq.id = rq.replaces_question_id
   WHERE rq.company_id = $1::text::uuid AND t.project_id = ANY($2::text[]::uuid[]) AND rq.created_at > $3::text::timestamptz AND rq.created_at <= $4::text::timestamptz
  UNION ALL
  -- ADR-0188: the answer hands the decision back to the reviewer (recorded once).
  SELECT 'task_review_answer', rq.id, rq.answered_at, 'task_review_answered',
         'human', rq.assignee_user_id,
         t.project_id, NULL::uuid,
         t.id, t.title, t.state,
         'task', t.id, t.title,
         jsonb_build_object('questionId', rq.id, 'reviewTransitionId', rq.review_transition_id,
                            'from', rq.assignee_user_id, 'to', rq.reviewer_user_id,
                            'current', (t.state = 'in_review' AND task_review_transition(t.tenant_id,t.id)=rq.review_transition_id))
    FROM task_review_questions rq JOIN tasks t ON t.id = rq.task_id
   WHERE rq.company_id = $1::text::uuid AND t.project_id = ANY($2::text[]::uuid[]) AND rq.answered_at IS NOT NULL
     AND rq.answered_at > $3::text::timestamptz AND rq.answered_at <= $4::text::timestamptz
  UNION ALL
  -- ADR-0188: the teammate returned it to the reviewer (recorded once, never cleared).
  SELECT 'task_review_return', rq.id, rq.returned_at, 'task_review_returned',
         'human', rq.assignee_user_id,
         t.project_id, NULL::uuid,
         t.id, t.title, t.state,
         'task', t.id, t.title,
         jsonb_build_object('questionId', rq.id, 'reviewTransitionId', rq.review_transition_id,
                            'from', rq.assignee_user_id, 'to', rq.reviewer_user_id,
                            'current', (t.state = 'in_review' AND task_review_transition(t.tenant_id,t.id)=rq.review_transition_id))
    FROM task_review_questions rq JOIN tasks t ON t.id = rq.task_id
   WHERE rq.company_id = $1::text::uuid AND t.project_id = ANY($2::text[]::uuid[]) AND rq.returned_at IS NOT NULL
     AND rq.returned_at > $3::text::timestamptz AND rq.returned_at <= $4::text::timestamptz
) s
LEFT JOIN change_reviews rv
  ON rv.tenant_id = $5::text::uuid AND rv.company_id = $1::text::uuid
 AND rv.user_id = $6::text::uuid
 AND rv.source_type = s.source_type AND rv.source_id = s.id
WHERE ($7::text IS NULL OR (s.at,s.source_type,s.id)>($7::text::timestamptz,$8,$9::text::uuid))
  AND (NOT $10 OR rv.source_id IS NULL)
ORDER BY s.at, s.source_type, s.id
LIMIT $11
) s
LEFT JOIN LATERAL (
  SELECT jsonb_build_object('seq', n.seq, 'position', n.position, 'pageAfter',
           CASE WHEN n.position <= $12 THEN -1 ELSE (
             SELECT b.seq FROM run_events b WHERE b.tenant_id = $5::text::uuid AND b.run_id = n.run
              ORDER BY b.seq OFFSET ((n.position - 1) / $12) * $12 - 1 LIMIT 1) END) AS place
    FROM (SELECT (s.d->>'runId')::uuid AS run, (s.d->>'seq')::int AS seq,
                 (SELECT count(*)::int FROM run_events x
                   WHERE x.tenant_id = $5::text::uuid AND x.run_id = (s.d->>'runId')::uuid
                     AND x.seq <= (s.d->>'seq')::int) AS position) n
   WHERE s.source_type = 'run_event') pl ON true
ORDER BY s.at, s.source_type, s.id
