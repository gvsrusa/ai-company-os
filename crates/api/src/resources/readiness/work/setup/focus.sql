SELECT json_build_object('id',t.id,'title',t.title,'state',t.state,'reviewer',t.reviewer_user_id,
   'version',t.version,'repo',t.repository_id,'reviewRole',m.role,'reviewState',m.state)::text AS task,
   (SELECT json_build_object('id',x.id,'actor',x.actor_id,'reason',x.reason,
       'at',to_char(x.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
    FROM task_transitions x WHERE x.task_id=t.id AND x.from_state='in_review' AND x.to_state='ready'
    ORDER BY x.created_at DESC,x.id DESC LIMIT 1) AS rework,
   (SELECT COALESCE(json_agg(json_build_object('id',p.id,'number',p.number,'checks',p.checks_status)
               ORDER BY p.created_at,p.id),'[]')::text FROM pull_requests p WHERE p.run_id=$2::text::uuid) AS prs,
   (SELECT count(*) FROM evidence_records e WHERE
         (e.subject_type='run' AND e.subject_id=$2::text::uuid) OR
         (e.subject_type='pull_request' AND e.subject_id IN (SELECT p.id FROM pull_requests p WHERE p.run_id=$2::text::uuid))) AS evidence
FROM tasks t LEFT JOIN memberships m ON m.user_id=t.reviewer_user_id AND m.tenant_id=t.tenant_id
WHERE t.id=$1::text::uuid
