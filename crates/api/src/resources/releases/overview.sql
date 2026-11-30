WITH page AS MATERIALIZED (
    SELECT id,name,created_at,tenant_id FROM applications WHERE company_id=$1::text::uuid
    AND ($2::text IS NULL OR (created_at,id)>($2::text::timestamptz,$3::text::uuid))
    ORDER BY created_at,id LIMIT $4
), cells AS (
    SELECT a.id,e.environment,
      json_build_object('lastSuccess',CASE WHEN live.id IS NULL THEN
        json_build_object('status','unknown','reason',CASE WHEN latest.id IS NULL THEN 'No deployment to ' ELSE 'No succeeded deployment to ' END || e.environment || ' is recorded.')
        ELSE json_build_object('status','known','value',json_build_object(
            'deploymentId',live.id,'revision',live.revision,'shortRevision',left(live.revision,12),
            'outcomeSource',CASE live.provider WHEN 'github' THEN 'github' ELSE 'platform' END,
            'finishedAt',to_char(live.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'recordedAt',to_char(live.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'verification',json_build_object('status',CASE WHEN deciding.id IS NULL OR withdrawn.present THEN 'unknown' ELSE deciding.outcome END,
                'checkId',CASE WHEN NOT withdrawn.present THEN deciding.id END,
                'observedAt',CASE WHEN NOT withdrawn.present THEN to_char(deciding.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
                'reason',CASE WHEN deciding.id IS NULL THEN 'No post-release check is recorded. A succeeded deployment is not treated as verified.'
                    WHEN withdrawn.present THEN 'The latest post-release check (' || deciding.outcome || ') relied on a withdrawn link, so it no longer decides; record a correction of it.'
                    WHEN deciding.outcome='verified' THEN 'The latest post-release check verified this deployment.' ELSE 'The latest post-release check failed.' END)))
        END,'latestAttempt',CASE WHEN latest.id IS DISTINCT FROM live.id THEN json_build_object('deploymentId',latest.id,
            'revision',latest.revision,'shortRevision',left(latest.revision,12),'status',latest.status,
            'updatedAt',to_char(latest.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END) AS cell
    FROM page a CROSS JOIN (VALUES ('staging'),('production')) e(environment)
    LEFT JOIN LATERAL (
        SELECT * FROM deployments d WHERE d.tenant_id=a.tenant_id AND d.application_id=a.id AND d.environment=e.environment AND d.status='succeeded'
        ORDER BY d.finished_at DESC NULLS LAST,d.created_at DESC,d.id DESC LIMIT 1
    ) live ON true
    LEFT JOIN LATERAL (
        SELECT * FROM deployments d WHERE d.tenant_id=a.tenant_id AND d.application_id=a.id AND d.environment=e.environment
        ORDER BY d.created_at DESC,d.id DESC LIMIT 1
    ) latest ON true
    LEFT JOIN LATERAL (
        SELECT c.id,c.outcome,c.observed_at FROM deployment_verifications c WHERE c.tenant_id=a.tenant_id AND c.deployment_id=live.id
        AND NOT EXISTS(SELECT 1 FROM deployment_verifications correction WHERE correction.tenant_id=c.tenant_id AND correction.deployment_id=c.deployment_id AND correction.corrects_id=c.id)
        ORDER BY date_trunc('milliseconds',c.observed_at) DESC,date_trunc('milliseconds',c.created_at) DESC,c.id DESC LIMIT 1
    ) deciding ON true
    CROSS JOIN LATERAL (SELECT EXISTS (
        SELECT 1 FROM deployment_verification_evidence ev JOIN evidence_records r ON r.tenant_id=ev.tenant_id AND r.id=ev.evidence_id
        JOIN deployment_verification_links l ON l.tenant_id=ev.tenant_id AND l.deployment_id=live.id AND l.change_record_id=r.subject_id
        JOIN deployment_verification_link_withdrawals w ON w.tenant_id=l.tenant_id AND w.link_id=l.id
        WHERE ev.tenant_id=a.tenant_id AND ev.verification_id=deciding.id AND r.subject_type='change_record'
    ) AS present) withdrawn
)
SELECT p.id::text,p.created_at::text AS ts,
    json_build_object('applicationId',p.id,'name',p.name,'staging',s.cell,'production',prod.cell)::text AS doc
FROM page p JOIN cells s ON s.id=p.id AND s.environment='staging' JOIN cells prod ON prod.id=p.id AND prod.environment='production'
ORDER BY p.created_at,p.id
