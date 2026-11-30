WITH checks AS (
    SELECT * FROM deployment_verifications WHERE deployment_id=$1::text::uuid
)
SELECT json_build_object(
    'id',c.id,'deploymentId',c.deployment_id,'checked',c.checked,
    'observedAt',to_char(c.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'outcome',c.outcome,'evidenceIds',(SELECT coalesce(json_agg(e.evidence_id ORDER BY e.created_at),'[]')
        FROM deployment_verification_evidence e WHERE e.verification_id=c.id),
    'evidenceUrls',c.evidence_urls,'correctsId',c.corrects_id,'correctedById',(SELECT id FROM checks WHERE corrects_id=c.id),
    'reliesOnWithdrawnLinkIds',(SELECT coalesce(json_agg(DISTINCT l.id ORDER BY l.id),'[]')
        FROM deployment_verification_evidence e JOIN evidence_records r ON r.id=e.evidence_id
        JOIN deployment_verification_links l ON l.deployment_id=c.deployment_id AND l.change_record_id=r.subject_id
        JOIN deployment_verification_link_withdrawals w ON w.link_id=l.id AND w.tenant_id=l.tenant_id
        WHERE e.verification_id=c.id AND r.subject_type='change_record'),
    'responses',(SELECT coalesce(json_agg(json_build_object('id',r.id,'checkId',r.verification_id,'kind',r.kind,
        'task',CASE WHEN t.id IS NOT NULL THEN json_build_object('id',t.id,'title',t.title,'state',t.state) END,
        'rollback',CASE WHEN b.id IS NOT NULL THEN json_build_object('deploymentId',b.id,'revision',b.revision,
            'artifactDigest',b.artifact_digest,'status',b.status,'approvalRequestId',
            (SELECT a.id FROM approval_requests a WHERE a.action='deployment.promote' AND a.status IN ('pending','approved')
                AND a.expires_at>statement_timestamp() AND a.target->>'deploymentId'=b.id::text ORDER BY a.created_at DESC LIMIT 1)) END,
        'note',r.note,'active',coalesce(t.state<>'cancelled',b.status NOT IN ('failed','rolled_back'),false),'respondedBy',r.responded_by,
        'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY r.created_at,r.id),'[]')
        FROM deployment_check_responses r LEFT JOIN tasks t ON t.id=r.task_id AND r.kind='remediation_task'
        LEFT JOIN deployments b ON b.id=r.rollback_deployment_id AND r.kind='rollback' WHERE r.verification_id=c.id),
    'addressesStagingInvalidation',c.addresses_staging_invalidation,'recordedBy',c.recorded_by,
    'createdAt',to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM checks c
ORDER BY date_trunc('milliseconds',c.observed_at) DESC,date_trunc('milliseconds',c.created_at) DESC
