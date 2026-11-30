WITH source AS (
    SELECT d.id,d.status,d.updated_at,c.id AS deciding,c.outcome,c.corrects_id,c.created_at AS checked_at,
        w.link_id,w.reason AS withdrawal,w.created_at AS withdrawn_at
    FROM deployments d LEFT JOIN deployment_verifications c ON c.id=$3::text::uuid
    LEFT JOIN LATERAL (
        SELECT w.link_id,w.reason,w.created_at FROM deployment_verification_evidence ev JOIN evidence_records r ON r.id=ev.evidence_id
        JOIN deployment_verification_links l ON l.change_record_id=r.subject_id AND l.deployment_id=d.id
        JOIN deployment_verification_link_withdrawals w ON w.link_id=l.id
        WHERE ev.verification_id=$2::text::uuid AND r.subject_type='change_record' ORDER BY w.created_at DESC,w.link_id DESC LIMIT 1
    ) w ON true WHERE d.id=$1::text::uuid
), cause AS (
    SELECT *,CASE WHEN status<>'succeeded' THEN 'status' WHEN deciding IS NOT NULL AND deciding<>$2::text::uuid THEN 'check'
                  WHEN link_id IS NOT NULL THEN 'withdrawal' ELSE 'fallback' END AS kind FROM source
), event AS (
    SELECT *,id::text||':'||CASE kind WHEN 'status' THEN 'status:'||status WHEN 'withdrawal' THEN 'withdrawal:'||link_id::text
             ELSE 'check:'||coalesce(deciding::text,$2) END AS key FROM cause
)
SELECT json_build_object('key',e.key,'cause',CASE kind WHEN 'status' THEN 'staging_not_live' WHEN 'withdrawal' THEN 'link_withdrawn' ELSE 'check_superseded' END,
    'reason',CASE kind WHEN 'status' THEN coalesce($4::text,'The staging deployment is '||replace(status,'_',' ')||'.')
        WHEN 'check' THEN (CASE WHEN corrects_id=$2::text::uuid THEN 'The staging check it was promoted on was corrected; the correction is '||outcome||'.'
            ELSE 'A later staging check ('||outcome||') now decides instead of the one it was promoted on.' END) ||
            (CASE WHEN outcome='verified' AND $4 IS NOT NULL THEN ' '||$4 ELSE '' END)
        WHEN 'withdrawal' THEN 'A link the staging check relied on was withdrawn: '||withdrawal
        ELSE coalesce($4::text,'The staging evidence no longer holds.') END,
    'since',to_char((CASE kind WHEN 'check' THEN checked_at WHEN 'withdrawal' THEN withdrawn_at ELSE updated_at END) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'decidingCheckId',CASE WHEN kind IN ('check','fallback') THEN deciding END,
    'addressedByCheckId',(SELECT v.id FROM deployment_verifications v WHERE v.deployment_id=$5::text::uuid AND v.addresses_staging_invalidation=e.key
        ORDER BY v.created_at,v.id LIMIT 1))::text FROM event e
