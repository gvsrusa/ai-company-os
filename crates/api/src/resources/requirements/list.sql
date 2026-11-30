, json_build_object(
    'replacedBy',(SELECT json_build_object('id',s.id,'key',s.key,'statement',s.statement,'status',s.status)
                  FROM requirements s WHERE s.replaces_id=r.id),
    'linkCount',(SELECT count(*) FROM requirement_links l WHERE l.requirement_id=r.id),
    'trace',CASE WHEN EXISTS (
        SELECT 1 FROM requirement_links l JOIN tasks t ON t.id=l.subject_id
        WHERE l.requirement_id=r.id AND l.subject_type='task' AND t.state='accepted'
          AND EXISTS (SELECT 1 FROM evidence_records e WHERE e.subject_id=t.id
                      OR e.subject_id IN (SELECT ar.id FROM agent_runs ar WHERE ar.task_id=t.id))
    ) THEN 'verified' ELSE 'unverified' END,
    'acceptanceCitations',c.summary
  )::text AS extra
FROM (SELECT * FROM requirements WHERE project_id=$1::text::uuid ORDER BY seq LIMIT 500) r
CROSS JOIN LATERAL (
  SELECT json_build_object(
    'acceptedTasks',count(*),
    'acceptedWithCitedEvidence',count(*) FILTER (WHERE citation='cited'),
    'acceptedNoneCited',count(*) FILTER (WHERE citation='none_cited'),
    'acceptedNotStated',count(*) FILTER (WHERE citation='not_stated'),
    'acceptedByWorkflow',count(*) FILTER (WHERE citation='workflow'),
    'acceptedHistorical',count(*) FILTER (WHERE citation='historical')
  ) AS summary
  FROM (
    SELECT CASE WHEN rc.transition_id IS NULL THEN 'historical'
                WHEN rc.source <> 'review' THEN 'workflow'
                WHEN rc.evidence_basis='cited' AND EXISTS (
                   SELECT 1 FROM task_transition_evidence te WHERE te.tenant_id=rc.tenant_id
                     AND te.transition_id=rc.transition_id) THEN 'cited'
                WHEN rc.evidence_basis='none_cited' THEN 'none_cited'
                ELSE 'not_stated' END AS citation
      FROM requirement_links l
      JOIN tasks t ON t.id=l.subject_id
      LEFT JOIN LATERAL (
        SELECT tt.id FROM task_transitions tt WHERE tt.task_id=t.id AND tt.to_state='accepted'
         ORDER BY tt.created_at DESC,tt.id DESC LIMIT 1
      ) a ON true
      LEFT JOIN task_acceptance_receipts rc ON rc.transition_id=a.id
     WHERE l.requirement_id=r.id AND l.subject_type='task' AND t.state='accepted'
  ) accepted
) c
ORDER BY r.seq
