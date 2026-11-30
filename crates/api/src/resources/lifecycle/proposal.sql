SELECT json_build_object(
    'id',p.id,'interfaceId',p.interface_id,'applicationId',p.application_id,'baselineVersionId',p.baseline_version_id,
    'baselineSemanticVersion',b.semantic_version,'candidateSemanticVersion',p.candidate_semantic_version,'candidateDigest',p.candidate_digest,
    'compatibility',p.compatibility,'findings',p.findings,'rulesVersion',p.rules_version,'knownConsumers',p.known_consumers,
    'consumersByEnvironment','[]'::json,'indirectConsumers',p.indirect_consumers,'coverageNote',p.coverage_note,'requiredChecks',p.required_checks,
    'versionComparisons',p.version_results,'worstAcrossVersions',NULL,'evidenceDigest',p.evidence_digest,
    'status',p.status,'proposedBy',p.proposed_by,'decidedBy',p.decided_by,'decisionReason',p.decision_reason,
    'publishedVersionId',p.published_version_id,'version',p.version,
    'createdAt',to_char(p.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM change_proposals p JOIN interface_versions b ON b.id=p.baseline_version_id
