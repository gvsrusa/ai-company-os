WITH target AS (
    SELECT d.id,d.application_id,d.environment,d.status,d.rolls_back_deployment_id,
        p.id AS prior,p.status AS prior_status,date_trunc('milliseconds',p.finished_at) AS bound,p.revision,p.artifact_digest,p.artifact_id
    FROM deployments d LEFT JOIN deployments p ON p.tenant_id=d.tenant_id AND p.id=CASE WHEN $2 THEN d.id ELSE d.rolls_back_deployment_id END
    WHERE d.id=$1::text::uuid
), state AS (
    SELECT t.*,CASE WHEN $2 THEN NULL WHEN t.rolls_back_deployment_id IS NULL THEN 'This deployment is not a rollback.'
        WHEN t.status<>'requested' THEN 'This rollback is ' || replace(t.status,'_',' ') || '; what it restores is fixed.'
        WHEN t.prior_status IS DISTINCT FROM 'succeeded' OR t.bound IS NULL THEN
            'The deployment this rollback was meant to replace is ' || coalesce(t.prior_status,'gone') || ', so the rollback no longer applies. Request a new one from what is live now.'
        WHEN newer.id IS NOT NULL THEN 'A newer release (' || left(newer.revision,12) || ') went live in ' || t.environment ||
            ' after this rollback was requested, so it no longer applies. Request a new one from what is live now.'
        END AS reason
    FROM target t LEFT JOIN LATERAL (
        SELECT d.id,d.revision FROM deployments d WHERE d.application_id=t.application_id AND d.environment=t.environment
            AND d.status='succeeded' AND d.id<>t.prior AND d.finished_at>t.bound
        ORDER BY d.finished_at DESC LIMIT 1
    ) newer ON true
), recent AS (
    SELECT d.id,d.revision,d.artifact_digest,d.artifact_id,d.finished_at
    FROM state s JOIN deployments d ON d.application_id=s.application_id AND d.environment=s.environment
    WHERE s.reason IS NULL AND d.status IN ('succeeded','rolled_back') AND d.id<>s.prior AND d.finished_at<=s.bound
        AND (d.revision<>s.revision OR d.artifact_digest<>s.artifact_digest)
    ORDER BY d.finished_at DESC,d.id DESC LIMIT 100
), picked AS (
    SELECT * FROM (SELECT DISTINCT ON (artifact_id) * FROM recent ORDER BY artifact_id,finished_at DESC,id DESC) per_artifact
    ORDER BY finished_at DESC,id DESC LIMIT 10
), identities AS (
    SELECT a.id,json_build_object('buildId',b.id,'artifactId',a.id,'repositoryId',b.repository_id,'source',b.source,
        'name',b.name,'externalId',b.external_id,'runAttempt',b.run_attempt,
        'finishedAt',to_char(b.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS doc
    FROM artifacts_built a JOIN builds b ON b.tenant_id=a.tenant_id AND b.id=a.build_id
    WHERE a.id IN (SELECT artifact_id FROM picked UNION ALL SELECT artifact_id FROM state)
)
SELECT json_build_object(
    'items',coalesce(items.rows,'[]'::json),
    'replaces',CASE WHEN s.reason IS NULL THEN json_build_object('deploymentId',s.prior,'revision',s.revision,'artifactDigest',s.artifact_digest,
        'build',(SELECT doc FROM identities WHERE id=s.artifact_id)) END,
    'unavailable',CASE WHEN s.reason IS NOT NULL THEN s.reason WHEN items.rows IS NULL THEN
        'No earlier release of this application went live in ' || s.environment || ' with another revision or artifact.' END
)::text FROM state s CROSS JOIN LATERAL (
    SELECT json_agg(json_build_object('deploymentId',p.id,'revision',p.revision,'artifactDigest',p.artifact_digest,
        'finishedAt',to_char(p.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'build',i.doc,
        'sameRevision',p.revision=s.revision) ORDER BY p.finished_at DESC,p.id DESC) AS rows
    FROM picked p JOIN identities i ON i.id=p.artifact_id
) items
