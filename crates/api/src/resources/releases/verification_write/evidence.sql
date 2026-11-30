SELECT e.id::text,e.company_id::text,e.subject_type,c.id IS NOT NULL AS has_change,s.application_id::text,s.environment,
    l.id IS NOT NULL AND w.link_id IS NULL AS linked,w.link_id IS NOT NULL AS withdrawn,
    other.application_id::text AS other_app,other.environment AS other_environment
FROM evidence_records e
LEFT JOIN change_records c ON c.id=e.subject_id AND e.subject_type='change_record'
LEFT JOIN signals s ON s.id=c.signal_id
LEFT JOIN deployment_verification_links l ON l.change_record_id=c.id AND l.deployment_id=$1::text::uuid
LEFT JOIN deployment_verification_link_withdrawals w ON w.link_id=l.id
LEFT JOIN LATERAL (
    SELECT d.application_id,d.environment FROM deployment_verification_links o JOIN deployments d ON d.id=o.deployment_id
    WHERE o.change_record_id=c.id AND o.deployment_id<>$1::text::uuid LIMIT 1
) other ON true
WHERE e.id=ANY($2::text[]::uuid[])
