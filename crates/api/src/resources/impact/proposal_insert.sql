INSERT INTO change_proposals
    (id,tenant_id,company_id,interface_id,application_id,baseline_version_id,
     candidate_semantic_version,candidate_digest,candidate_contract_artifact_id,
     compatibility,findings,rules_version,known_consumers,indirect_consumers,
     coverage_note,required_checks,version_results,evidence_digest,proposed_by)
VALUES
    ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4::text::uuid,$5::text::uuid,
     $6::text::uuid,$7,$8,$9::text::uuid,$10,$11::text::jsonb,$12,$13::text::jsonb,
     $14::text::jsonb,$15,$16::text::jsonb,$17::text::jsonb,$18,$19::text::uuid)
