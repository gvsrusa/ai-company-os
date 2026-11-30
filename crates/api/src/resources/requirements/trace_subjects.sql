, (SELECT json_build_object('id',p.id,'key',p.key,'statement',p.statement,'status',p.status)
   FROM requirements p WHERE p.id=r.replaces_id)::text AS predecessor
, (SELECT json_build_object('id',s.id,'key',s.key,'statement',s.statement,'status',s.status)
   FROM requirements s WHERE s.replaces_id=r.id)::text AS successor
, coalesce((SELECT json_agg(json_build_object('linkId',l.id,'id',b.id,'title',b.title,'status',b.status)
    ORDER BY l.created_at,l.id) FROM links l JOIN design_briefs b ON b.id=l.subject_id
    WHERE l.subject_type='design_brief'),'[]')::text AS briefs
, coalesce((SELECT json_agg(json_build_object('linkId',p.link_id,'id',p.id,'taskId',p.task_id,
    'number',p.number,'url',p.url,'state',p.state,'checksStatus',p.checks_status,'checksCompleteness',p.checks_completeness)
    ORDER BY p.created_at,p.id) FROM pulls p),'[]')::text AS pulls
, coalesce((SELECT json_agg(json_build_object('linkId',l.id,'id',v.id,'interfaceId',v.interface_id,'semanticVersion',v.semantic_version)
    ORDER BY l.created_at,l.id) FROM links l JOIN interface_versions v ON v.id=l.subject_id
    WHERE l.subject_type='interface_version'),'[]')::text AS versions
, coalesce((SELECT json_agg(json_build_object('id',e.id,'subjectType',e.subject_type,'subjectId',e.subject_id,
    'evidenceType',e.evidence_type,'origin',e.origin,
    'observedAt',to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'linkId',e.link_id)
    ORDER BY e.observed_at,e.id) FROM evidence e),'[]')::text AS evidence
, coalesce((SELECT json_agg(json_build_object('linkId',t.link_id,'id',t.id,'projectId',t.project_id,'title',t.title,
    'state',t.state,'evidenceCount',(SELECT count(*) FROM evidence e
    WHERE e.subject_id=t.id OR e.subject_id IN (SELECT ar.id FROM runs ar WHERE ar.task_id=t.id)),
    'acceptance',a.acceptance) ORDER BY t.linked_at,t.link_id) FROM linked_tasks t LEFT JOIN LATERAL (
