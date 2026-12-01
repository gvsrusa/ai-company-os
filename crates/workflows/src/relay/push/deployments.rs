use super::*;

pub(super) async fn candidates(tx: &mut Tx, ev: &Event) -> Result<Vec<Candidate>> {
    if ev.record_type != "deployment" {
        return Ok(vec![]);
    }
    let mut items = Vec::new();
    if matches!(
        ev.kind.as_str(),
        "DeploymentSucceeded"
            | "DeploymentVerificationLinked"
            | "DeploymentVerificationLinkWithdrawn"
            | "DeploymentVerificationRecorded"
    ) {
        items.extend(verification(tx, ev).await?);
    }
    if matches!(
        ev.kind.as_str(),
        "DeploymentSucceeded"
            | "DeploymentFailed"
            | "DeploymentRolledBack"
            | "DeploymentVerificationLinkWithdrawn"
            | "DeploymentVerificationRecorded"
    ) {
        items.extend(staging(tx, ev).await?);
    }
    Ok(items)
}

async fn verification(tx: &mut Tx, ev: &Event) -> Result<Option<Candidate>> {
    Ok(sqlx::query_as(
        "WITH possible AS (
           SELECT d.id,d.company_id,CASE
             WHEN v.id IS NULL AND $2<>'DeploymentVerificationLinkWithdrawn' AND EXISTS(
               SELECT 1 FROM deployment_verification_links l WHERE l.deployment_id=d.id
                 AND NOT EXISTS(SELECT 1 FROM deployment_verification_link_withdrawals w WHERE w.link_id=l.id)
             ) THEN 'unchecked'
             WHEN v.outcome='failed' AND $2='DeploymentVerificationRecorded' THEN 'failed:'||v.id
             WHEN $2='DeploymentVerificationLinkWithdrawn' AND EXISTS(
               SELECT 1 FROM deployment_verification_evidence e
               JOIN evidence_records r ON r.tenant_id=e.tenant_id AND r.id=e.evidence_id
               JOIN deployment_verification_links l ON l.tenant_id=e.tenant_id AND l.change_record_id=r.subject_id
               JOIN deployment_verification_link_withdrawals w ON w.tenant_id=l.tenant_id AND w.link_id=l.id
               WHERE e.verification_id=v.id AND r.subject_type='change_record' AND l.deployment_id=d.id
             ) THEN 'check:'||v.id
           END AS basis
           FROM deployments d LEFT JOIN LATERAL (
             SELECT v.id,v.outcome FROM deployment_verifications v WHERE v.deployment_id=d.id
               AND NOT EXISTS (SELECT 1 FROM deployment_verifications x WHERE x.tenant_id=v.tenant_id AND x.corrects_id=v.id)
             ORDER BY v.observed_at DESC,v.created_at DESC LIMIT 1
           ) v ON true
           WHERE d.id=$1::text::uuid AND d.environment='production' AND d.status='succeeded'
         ) SELECT 'verification_due','deployment',id::text,company_id::text,
            'verification:'||id||':'||basis,NULL::text[] FROM possible WHERE basis IS NOT NULL"
    ).bind(&ev.record).bind(&ev.kind).fetch_optional(&mut **tx).await?)
}

async fn staging(tx: &mut Tx, ev: &Event) -> Result<Vec<Candidate>> {
    Ok(sqlx::query_as(
        "WITH production AS (
           SELECT d.* FROM deployments d WHERE d.environment='production' AND d.status='succeeded'
            AND (d.id=$1::text::uuid OR d.staging_deployment_id=$1::text::uuid)
            AND d.staging_check_id IS NOT NULL AND d.staging_deployment_id IS NOT NULL
            AND d.id=(SELECT p.id FROM deployments p WHERE p.application_id=d.application_id
                       AND p.environment='production' AND p.status='succeeded'
                      ORDER BY p.finished_at DESC NULLS LAST,p.created_at DESC,p.id DESC LIMIT 1)
         ), invalidations AS (
           SELECT d.id,d.company_id,d.staging_deployment_id||':'||CASE
               WHEN s.status<>'succeeded' THEN 'status:'||s.status
               WHEN current.check_id IS DISTINCT FROM d.staging_check_id AND current.check_id IS NOT NULL
                    THEN 'check:'||current.check_id
               WHEN w.link_id IS NOT NULL THEN 'withdrawal:'||w.link_id
               ELSE 'check:'||COALESCE(current.check_id,d.staging_check_id) END AS key
              FROM production d JOIN deployments s ON s.id=d.staging_deployment_id
              LEFT JOIN LATERAL staging_verified_check(s.id,false) current ON true
              LEFT JOIN LATERAL (
                SELECT wd.link_id FROM deployment_verification_evidence e
                 JOIN evidence_records r ON r.tenant_id=e.tenant_id AND r.id=e.evidence_id
                 JOIN deployment_verification_links l ON l.tenant_id=e.tenant_id AND l.change_record_id=r.subject_id
                 JOIN deployment_verification_link_withdrawals wd ON wd.tenant_id=l.tenant_id AND wd.link_id=l.id
                WHERE e.verification_id=d.staging_check_id AND r.subject_type='change_record' AND l.deployment_id=s.id
                ORDER BY wd.created_at DESC,wd.link_id DESC LIMIT 1
              ) w ON true
              WHERE current.problem IS NOT NULL OR current.check_id IS DISTINCT FROM d.staging_check_id
         ) SELECT 'staging_invalidated','deployment',i.id::text,i.company_id::text,
            'staging:'||i.id||':'||i.key,NULL::text[] FROM invalidations i WHERE NOT EXISTS (
              SELECT 1 FROM deployment_verifications v WHERE v.deployment_id=i.id AND v.addresses_staging_invalidation=i.key
            )"
    ).bind(&ev.record).fetch_all(&mut **tx).await?)
}
