SELECT json_build_object(
  'id',p.id,'companyId',p.company_id,
  'requestIds',ARRAY(SELECT request_id FROM reuse_proposal_requests WHERE proposal_id=p.id ORDER BY request_id),
  'rationale',p.rationale,'proposedOwnerProjectId',p.proposed_owner_project_id,'status',p.status,
  'approvalRequestId',p.approval_request_id,'approvalStatus',a.status,'proposedBy',p.proposed_by,
  'acceptedAt',to_char(p.accepted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'version',p.version,'createdAt',to_char(p.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text
FROM reuse_proposals p LEFT JOIN approval_requests a ON a.id=p.approval_request_id
WHERE p.company_id=$1::text::uuid AND ($2::text IS NULL OR p.id=$2::text::uuid)
ORDER BY p.created_at DESC, p.id DESC LIMIT 100
