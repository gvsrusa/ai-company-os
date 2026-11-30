SELECT t.id,t.company_id,t.project_id,t.title,t.created_by,x.id AS transition_id,x.actor_id,x.reason,x.created_at,x.reviewed_run_id,rr.agent_id,rr.initiated_by,
       im.role AS initiator_role,im.state AS initiator_state,cm.role AS creator_role,cm.state AS creator_state,
       (SELECT coalesce(r.failure_reason,'the dispatch was refused') FROM agent_runs r WHERE r.feedback_transition_id=x.id ORDER BY r.created_at DESC,r.id DESC LIMIT 1) AS refused,
       (SELECT coalesce(json_agg(json_build_object('id',e.evidence_id,'evidenceType',e.evidence_type,'origin',e.origin,
           'observedAt',to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY e.created_at,e.evidence_id),'[]')
         FROM task_transition_evidence e WHERE e.transition_id=x.id) AS evidence,
       (SELECT json_build_object('pullRequestId',c.pull_request_id,'number',c.pr_number,'headSha',c.head_sha) FROM rework_continuations c WHERE c.transition_id=x.id) AS continuation
FROM tasks t JOIN LATERAL (SELECT * FROM task_transitions WHERE task_id=t.id AND from_state='in_review' AND to_state='ready' ORDER BY created_at DESC,id DESC LIMIT 1)x ON true
LEFT JOIN agent_runs rr ON rr.id=x.reviewed_run_id LEFT JOIN memberships im ON im.user_id=rr.initiated_by AND im.tenant_id=t.tenant_id
LEFT JOIN memberships cm ON cm.user_id=t.created_by AND cm.tenant_id=t.tenant_id
WHERE t.state='ready' AND NOT EXISTS(SELECT 1 FROM agent_runs r WHERE r.feedback_transition_id=x.id AND r.outcome IS DISTINCT FROM 'dispatch_failed')
