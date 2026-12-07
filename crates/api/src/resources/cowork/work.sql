-- Cowork work inbox (DECISIONS §4, 03): the company's tasks in one view, read as the caller
-- (RLS: tenant and active membership). The company and project predicates apply before the
-- ordering and the page limit; the per-task facts are read for the page's rows only.
-- $1 company, $2 project or NULL, $3 the view's states in order, $4 the states listed,
-- $5/$6/$7 cursor (updated_at, rank, id) or NULL, $8 page size + 1, $9 run timeline page size.
WITH visible AS (
  SELECT p.id, p.name FROM projects p
   WHERE p.company_id = $1::text::uuid AND ($2::text IS NULL OR p.id = $2::text::uuid)
), page AS (
  SELECT t.id, t.tenant_id, t.project_id, t.title, t.state, t.version, t.created_at, t.updated_at,
         t.assignee_agent_id, t.reviewer_user_id, v.name AS project_name,
         array_position($3::text[], t.state) - 1 AS rank
    FROM tasks t JOIN visible v ON v.id = t.project_id
   WHERE t.company_id = $1::text::uuid AND t.state = ANY($4::text[])
     AND ($5::text IS NULL
          OR array_position($3::text[], t.state) - 1 > $6
          OR (array_position($3::text[], t.state) - 1 = $6
              AND (t.updated_at < $5::text::timestamptz
                   OR (t.updated_at = $5::text::timestamptz AND t.id > $7::text::uuid))))
   ORDER BY rank, t.updated_at DESC, t.id
   LIMIT $8
)
SELECT json_build_object(
  'task', json_build_object(
    'id', c.id, 'title', c.title, 'state', c.state, 'version', c.version,
    'createdAt', to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  'project', json_build_object('id', c.project_id, 'name', c.project_name),
  'assignee', CASE WHEN a.id IS NULL THEN NULL ELSE json_build_object('id', a.id, 'name', a.name) END,
  'reviewerUserId', c.reviewer_user_id,
  'entered', CASE WHEN tr.id IS NULL THEN NULL ELSE json_build_object(
    'transitionId', tr.id,
    'at', to_char(tr.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'actorType', tr.actor_type, 'actorId', tr.actor_id) END,
  'latestRun', CASE WHEN lr.id IS NULL THEN NULL ELSE json_build_object(
    'id', lr.id, 'agent', json_build_object('id', lr.agent_id, 'name', lr.agent_name),
    'state', lr.state, 'outcome', lr.outcome,
    'queuedAt', to_char(lr.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'started', CASE WHEN st.seq IS NULL THEN NULL ELSE json_build_object(
      'at', to_char(st.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'place', json_build_object('seq', st.seq, 'position', st.position, 'pageAfter',
        CASE WHEN st.position <= $9 THEN -1 ELSE (
          SELECT b.seq FROM run_events b WHERE b.tenant_id = lr.tenant_id AND b.run_id = lr.id
           ORDER BY b.seq OFFSET ((st.position - 1) / $9) * $9 - 1 LIMIT 1) END)) END,
    'endedAt', to_char(lr.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END
)::text AS dto, c.updated_at::text AS ts, c.id::text AS id, c.rank
FROM page c
LEFT JOIN agents a ON a.tenant_id = c.tenant_id AND a.id = c.assignee_agent_id
LEFT JOIN LATERAL (
  SELECT x.id, x.created_at, x.actor_type, x.actor_id FROM task_transitions x
   WHERE x.tenant_id = c.tenant_id AND x.task_id = c.id AND x.to_state = c.state
   ORDER BY x.created_at DESC, x.id DESC LIMIT 1) tr ON true
LEFT JOIN LATERAL (
  SELECT r.id, r.tenant_id, r.agent_id, g.name AS agent_name, r.state, r.outcome, r.created_at,
         r.ended_at
    FROM agent_runs r JOIN agents g ON g.tenant_id = r.tenant_id AND g.id = r.agent_id
   WHERE r.tenant_id = c.tenant_id AND r.task_id = c.id
   ORDER BY r.created_at DESC, r.id DESC LIMIT 1) lr ON true
LEFT JOIN LATERAL (
  SELECT e.seq, e.created_at,
         (SELECT count(*)::int FROM run_events n
           WHERE n.tenant_id = e.tenant_id AND n.run_id = e.run_id AND n.seq <= e.seq) AS position
    FROM run_events e
   WHERE e.tenant_id = lr.tenant_id AND e.run_id = lr.id AND e.type = 'RUN_STARTED'
   ORDER BY e.seq LIMIT 1) st ON true
ORDER BY c.rank, c.updated_at DESC, c.id
