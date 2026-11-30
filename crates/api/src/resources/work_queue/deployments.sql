SELECT d.id,d.company_id,a.owning_project_id AS project_id,a.name,a.on_call_user_id,m.state,m.role,
       d.revision,d.finished_at,d.created_at,d.staging_check_id,d.staging_deployment_id,
       d.application_id,d.status,sv.checked,sv.observed_at,
       (SELECT coalesce(json_agg(json_build_object('id',l.id,'createdAt',to_char(l.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'withdrawnAt',to_char(w.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))),'[]')
        FROM deployment_verification_links l LEFT JOIN deployment_verification_link_withdrawals w ON w.link_id=l.id AND w.tenant_id=l.tenant_id WHERE l.deployment_id=d.id) AS links
FROM (SELECT DISTINCT ON (application_id) * FROM deployments
      WHERE environment='production' AND status='succeeded'
        AND ($4::text IS NULL OR company_id=$4::text::uuid)
        AND ($1::text IS NULL OR application_id=(SELECT application_id FROM deployments WHERE id=$1::text::uuid))
      ORDER BY application_id,finished_at DESC NULLS LAST,created_at DESC,id DESC)d
JOIN applications a ON a.id=d.application_id
LEFT JOIN memberships m ON m.user_id=a.on_call_user_id AND m.tenant_id=a.tenant_id
LEFT JOIN deployment_verifications sv ON sv.id=d.staging_check_id
