SELECT json_build_object(
   'action', a.name,
   'requiredApprovals', coalesce(p.required_approvals,1),
   'approverRole', coalesce(p.approver_role,'admin'),
   'expiresAfterHours', coalesce(p.expires_after_hours,72),
   'version', coalesce(p.version,0),
   'isDefault', p.action IS NULL,
   'updatedAt', to_char(p.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'allowSoleApprover', coalesce(p.allow_sole_approver,false)
)::text AS policy, coalesce(p.gated_environments,ARRAY['production']::text[]) AS environments
FROM unnest($2::text[]) WITH ORDINALITY AS a(name,idx)
LEFT JOIN approval_policies p ON p.company_id=$1::text::uuid AND p.action=a.name
ORDER BY a.idx
