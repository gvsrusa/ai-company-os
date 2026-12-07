-- Cowork company roster (DECISIONS.md §4, 02). $1 tenant, $2 company, $3 project filter (or
-- NULL), $4/$5 cursor (name, id) or NULL, $6 page size + 1.
-- The visible project set is fixed first; active runs and outstanding review waits are
-- aggregated from it independently and only then joined to the employees, so a project outside
-- the set never contributes a count, a title or a wait. RLS (tenant AND active member) decides
-- what exists for the caller in every table read here.
WITH visible AS (
  SELECT p.id, p.name FROM projects p
   WHERE p.tenant_id=$1::text::uuid AND p.company_id=$2::text::uuid
     AND ($3::text IS NULL OR p.id=$3::text::uuid)
), live AS (
  SELECT r.agent_id,
         count(DISTINCT r.id) FILTER (WHERE r.state='queued') AS queued,
         count(DISTINCT r.id) FILTER (WHERE r.state='running') AS running,
         to_json((array_agg(json_build_object(
           'runId',r.id,'state',r.state,'taskId',t.id,'taskTitle',t.title,
           'projectId',v.id,'projectName',v.name,
           'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
           ORDER BY r.created_at DESC, r.id DESC))[1:5]) AS runs
    FROM agent_runs r
    JOIN visible v ON v.id=r.project_id
    JOIN tasks t ON t.tenant_id=r.tenant_id AND t.id=r.task_id
   WHERE r.tenant_id=$1::text::uuid AND r.company_id=$2::text::uuid AND r.state IN ('queued','running')
   GROUP BY r.agent_id
), review AS (
  -- A task in review waits for a person; the wait belongs to the employee whose run put it there
  -- (the current review episode's transition, written by that run with the agent as actor).
  SELECT x.actor_id AS agent_id,
         count(DISTINCT x.id) AS waiting,
         to_json((array_agg(json_build_object(
           'kind','task_review','taskId',t.id,'taskTitle',t.title,
           'projectId',v.id,'projectName',v.name,'runId',x.run_id,'reviewId',x.id,
           'since',to_char(x.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
           ORDER BY x.created_at, x.id))[1:5]) AS waits
    FROM tasks t
    JOIN visible v ON v.id=t.project_id
    JOIN task_transitions x ON x.tenant_id=t.tenant_id AND x.id=task_review_transition(t.tenant_id,t.id)
   WHERE t.tenant_id=$1::text::uuid AND t.company_id=$2::text::uuid AND t.state='in_review'
     AND x.actor_type='agent'
   GROUP BY x.actor_id
)
SELECT a.id::text AS id, a.name, a.role_title, a.status, a.model_routes,
       a.worker_pool_id::text AS worker_pool_id,
       coalesce(l.queued,0)::bigint AS queued, coalesce(l.running,0)::bigint AS running,
       coalesce(w.waiting,0)::bigint AS waiting,
       coalesce(l.runs,'[]'::json)::text AS runs, coalesce(w.waits,'[]'::json)::text AS waits
  FROM agents a
  LEFT JOIN live l ON l.agent_id=a.id
  LEFT JOIN review w ON w.agent_id=a.id
 WHERE a.tenant_id=$1::text::uuid AND a.company_id=$2::text::uuid
   -- A retired employee leaves the roster once nothing of theirs is in flight or waiting.
   AND (a.status<>'retired' OR l.agent_id IS NOT NULL OR w.agent_id IS NOT NULL)
   AND ($4::text IS NULL OR (a.name COLLATE "C", a.id)>($4::text COLLATE "C", $5::text::uuid))
 ORDER BY a.name COLLATE "C", a.id
 LIMIT $6
