//! Detection identities retain the historical order of keys used to fingerprint acknowledged findings.
pub(super) const SOURCES:[(&str,&str);3]=[
    ("stale_repository",r#"SELECT id::text,json_build_object('reason',reason)::text,
        json_build_object('reason',reason,'sourceUri',source_uri,'verificationStatus',verification_status,
        'observedAt',to_char(observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
        FROM (SELECT *,CASE WHEN verification_status IN ('unreachable','stale') THEN verification_status ELSE 'not_observed_recently' END AS reason
                FROM repositories WHERE company_id=$1::text::uuid AND observed_at IS NOT NULL
                  AND (verification_status IN ('unreachable','stale') OR observed_at<now()-interval '24 hours')) r"#),
    ("stale_dependency",r#"SELECT id::text,json_build_object('reason',reason,'v',interface_version_id)::text,
        json_build_object('reason',reason,'consumerApplicationId',consumer_application_id,'providerApplicationId',provider_application_id,
        'interfaceVersionId',interface_version_id,'semanticVersion',semantic_version,'environment',environment,'providerLifecycle',lifecycle_state,
        'versionLifecycle',lifecycle,'lastObservedAt',to_char(last_observed AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
        FROM (SELECT e.*,v.semantic_version,v.lifecycle,a.lifecycle_state,coalesce(e.verified_at,e.created_at) AS last_observed,
                    CASE WHEN v.lifecycle='retired' OR a.lifecycle_state='retired' THEN 'retired_version' ELSE 'not_observed_90_days' END AS reason
                FROM dependency_edges e JOIN applications a ON a.id=e.provider_application_id JOIN interface_versions v ON v.id=e.interface_version_id
               WHERE e.company_id=$1::text::uuid AND e.retired_at IS NULL AND e.provenance<>'inferred_candidate'
                 AND (v.lifecycle='retired' OR a.lifecycle_state='retired' OR coalesce(e.verified_at,e.created_at)<now()-interval '90 days')) d"#),
    ("consumer_missing_version","SELECT g.id::text,json_build_object('grant',g.id)::text,
        json_build_object('reason','no_dependency_version_recorded','consumerApplicationId',g.consumer_application_id,'interfaceId',g.interface_id,'environment',g.environment)::text
        FROM access_grants g WHERE g.company_id=$1::text::uuid AND g.status='approved' AND g.expires_at>now() AND NOT EXISTS (
          SELECT 1 FROM dependency_edges e JOIN interface_versions v ON v.id=e.interface_version_id
           WHERE e.consumer_application_id=g.consumer_application_id AND v.interface_id=g.interface_id AND e.environment=g.environment AND e.retired_at IS NULL)")
];
