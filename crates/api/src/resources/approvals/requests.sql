WITH page AS (
  SELECT r.* FROM approval_requests r
  WHERE ($1::text IS NULL OR r.company_id=$1::text::uuid)
    AND ($2::text IS NULL OR r.id=$2::text::uuid)
    AND ($3::text IS NULL OR r.status=$3)
    AND (NOT $7 OR (r.status IN ('pending','approved') AND r.expires_at>date_trunc('milliseconds',statement_timestamp())))
  ORDER BY r.created_at DESC,r.id DESC LIMIT $4
), eligible AS (
  SELECT r.*, a.project_id AS run_project_id, r.requested_by_type='human' AND r.requested_by_id=$5::text::uuid AS requester,
         coalesce(a.initiated_by=$5::text::uuid,false) AS starter,
         coalesce(array_position(ARRAY['member','admin','owner'],$6),0)>=array_position(ARRAY['member','admin','owner'],r.approver_role) AS meets,
         date_trunc('milliseconds',r.expires_at)>date_trunc('milliseconds',statement_timestamp()) AS live,
         coalesce(p.allow_sole_approver,false) AS allows_sole
    FROM page r LEFT JOIN agent_runs a ON a.id=r.run_id
    LEFT JOIN approval_policies p ON p.company_id=r.company_id AND p.action=r.action
), rights AS (
  SELECT r.*, r.status='pending' AND r.meets AND (r.requester OR r.starter) AND r.allows_sole
         AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id=r.tenant_id AND m.state='active'
             AND m.user_id<>$5::text::uuid AND array_position(ARRAY['member','admin','owner'],m.role)>=array_position(ARRAY['member','admin','owner'],r.approver_role)) AS sole
    FROM eligible r
)
SELECT json_build_object(
 'id',r.id,'companyId',r.company_id,'action',r.action,'title',NULL,'target',r.target,'targetDigest',r.target_digest,
 'requestedBy',json_build_object('type',r.requested_by_type,'id',r.requested_by_id),
 'runId',r.run_id,'correlationId',r.correlation_id,'reason',r.reason,'evidenceIds',r.evidence_ids,
 'status',r.status,'expiresAt',to_char(r.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
 'policy',json_build_object('version',r.policy_version,'requiredApprovals',r.required_approvals,'approverRole',r.approver_role),
 'approvals',d.approvals,'decisions',coalesce(d.items,'[]'::json),
 'execution',CASE WHEN r.executed_by IS NOT NULL AND r.executed_at IS NOT NULL THEN json_build_object(
    'by',r.executed_by,'at',to_char(r.executed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'result',r.execution_result,'error',r.error) END,
 'canDecide',r.status='pending' AND r.live AND r.meets AND ((NOT r.requester AND NOT r.starter) OR r.sole) AND NOT coalesce(d.voted,false),
 'decideAsSoleApprover',r.sole,'canExecute',r.status='approved' AND r.live AND (r.meets OR r.requester),
 'revocation',CASE WHEN r.status='revoked' AND r.revoked_by IS NOT NULL AND r.revoked_at IS NOT NULL AND coalesce(r.revoke_reason,'')<>'' THEN json_build_object(
    'by',r.revoked_by,'at',to_char(r.revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'reason',r.revoke_reason) END,
 'canRevoke',r.status IN ('pending','approved') AND r.live AND $6 IN ('owner','admin'),
 'version',r.version,'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text, r.run_project_id::text FROM rights r
CROSS JOIN LATERAL (
 SELECT count(DISTINCT d.actor_id) FILTER(WHERE d.policy_version=r.policy_version AND d.decision='approved') AS approvals,
        bool_or(d.policy_version=r.policy_version AND d.actor_id=$5::text::uuid) AS voted,
        json_agg(json_build_object('id',d.id,'actorId',d.actor_id,'decision',d.decision,'reason',d.reason,
            'soleApprover',d.sole_approver,'policyVersion',d.policy_version,'createdAt',to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
            ORDER BY d.created_at) AS items
 FROM approval_decisions d WHERE d.request_id=r.id
) d ORDER BY r.created_at DESC,r.id DESC
