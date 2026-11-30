WITH decisions(kind,id,company_id,title,detail,state,by,at,can_decide,interface_id,app_id,task_id) AS (
  SELECT 'change_proposal',p.id,p.company_id,
         i.name||' '||b.semantic_version||' → '||p.candidate_semantic_version,
         'Change assessed as '||replace(p.compatibility,'_',' '),p.status,p.proposed_by,p.created_at,
         $2 AND p.proposed_by IS DISTINCT FROM $1::text::uuid,p.interface_id,p.application_id,NULL::uuid
    FROM change_proposals p JOIN interfaces i ON i.id=p.interface_id JOIN interface_versions b ON b.id=p.baseline_version_id
   WHERE p.status='pending_review' AND ($5::text IS NULL OR p.id=$5::text::uuid)
  UNION ALL
  SELECT 'access_grant',g.id,g.company_id,a.name||' → '||i.name||' ('||g.environment||')',
         array_to_string(g.operations,', '),g.status,g.requested_by,g.created_at,
         $2 AND g.requested_by IS DISTINCT FROM $1::text::uuid,g.interface_id,g.consumer_application_id,NULL::uuid
    FROM access_grants g JOIN applications a ON a.id=g.consumer_application_id JOIN interfaces i ON i.id=g.interface_id
   WHERE g.status='requested' AND ($5::text IS NULL OR g.id=$5::text::uuid)
  UNION ALL
  SELECT CASE WHEN c.state IN ('published','consumer_integration') THEN 'capability_verification' ELSE 'capability_decision' END,
         c.id,c.company_id,c.title,
         CASE WHEN c.state IN ('published','consumer_integration') THEN 'Delivered by the provider; the consumer team must verify it.'
              ELSE 'Waiting for the provider team ('||replace(c.state,'_',' ')||')' END,
         c.state,c.requested_by,c.created_at,
         CASE WHEN c.state IN ('published','consumer_integration') THEN $3 ELSE $2 AND c.requested_by IS DISTINCT FROM $1::text::uuid END,
         NULL::uuid,CASE WHEN c.state IN ('published','consumer_integration') THEN c.consumer_application_id ELSE c.provider_application_id END,NULL::uuid
    FROM capability_requests c
   WHERE c.state IN ('submitted','triage','provider_review','published','consumer_integration') AND ($5::text IS NULL OR c.id=$5::text::uuid)
  UNION ALL
  SELECT 'task_review',t.id,t.company_id,t.title,'Agent work is waiting for a human review.',t.state,NULL::uuid,t.updated_at,
         $4 AND EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id=t.tenant_id AND m.user_id=$1::text::uuid
                           AND m.state='active' AND m.role=ANY($6::text[]))
            AND CASE WHEN t.reviewer_user_id IS NOT NULL THEN t.reviewer_user_id=$1::text::uuid
              ELSE t.created_by IS DISTINCT FROM $1::text::uuid OR NOT EXISTS (
                SELECT 1 FROM memberships m WHERE m.tenant_id=t.tenant_id AND m.user_id<>$1::text::uuid
                  AND m.state='active' AND m.role=ANY($6::text[])) END,
         NULL::uuid,NULL::uuid,t.id
    FROM tasks t WHERE t.state='in_review' AND ($5::text IS NULL OR t.id=$5::text::uuid)
)
