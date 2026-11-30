), follow_ups AS (
    SELECT f.*,t.title FROM task_follow_ups f JOIN tasks t ON t.id=f.task_id
    WHERE f.requirement_id=$1::text::uuid
)
SELECT json_build_object('id',s.id,'key',s.key,'statement',s.statement,'status',s.status,'version',s.version)::text AS successor,
       CASE WHEN p.id IS NOT NULL THEN json_build_object('id',p.id,'key',p.key,'statement',p.statement,
           'status',p.status,'version',p.version)::text END AS predecessor,
       coalesce((SELECT json_agg(json_build_object('id',r.id,'predecessorId',r.predecessor_id,
           'predecessorVersion',r.predecessor_version,'successorId',r.successor_id,'successorVersion',r.successor_version,
           'taskIds',r.task_ids,'createdBy',r.created_by,'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
           ORDER BY r.created_at,r.id) FROM requirement_carry_forwards r WHERE r.successor_id=s.id),'[]')::text AS records,
       coalesce((SELECT json_agg(json_build_object('id',f.id,'taskId',f.task_id,'taskTitle',f.title,
           'predecessorTaskId',f.predecessor_task_id,'requirementId',f.requirement_id,'requirementVersion',f.requirement_version,
           'predecessorRequirementId',f.predecessor_requirement_id,'createdBy',f.created_by,
           'createdAt',to_char(f.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
           ORDER BY f.created_at,f.id) FROM follow_ups f),'[]')::text AS follow_ups,
       coalesce((SELECT json_agg(json_build_object('taskId',t.id,'title',t.title,'state',t.state,'projectId',t.project_id,
           'eligibility',t.eligibility,'description',t.description,'acceptanceCriteria',t.acceptance_criteria,
           'acceptance',CASE WHEN a.acceptance IS NOT NULL THEN json_build_object(
              'kind',a.acceptance->'kind','acceptedAt',a.acceptance->'acceptedAt','acceptedBy',a.acceptance->'acceptedBy',
              'taskVersion',a.acceptance->'taskVersion','evidenceBasis',a.acceptance->'evidenceBasis',
              'citedEvidenceIds',a.acceptance->'citedEvidenceIds','pullRequestNumber',a.acceptance->'pullRequestNumber',
              'pullRequestHeadSha',a.acceptance->'pullRequestHeadSha','pullRequestSelection',a.acceptance->'pullRequestSelection') END,
           'followUp',CASE WHEN f.task_id IS NOT NULL THEN json_build_object('taskId',f.task_id,'title',f.title) END)
           ORDER BY t.created_at,t.link_id) FROM candidates t LEFT JOIN follow_ups f ON f.predecessor_task_id=t.id
           LEFT JOIN LATERAL (
