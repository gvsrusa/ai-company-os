import type { Migration } from 'kysely/migration';
import * as m0001 from './0001_core.js';
import * as m0002 from './0002_rls.js';
import * as m0003 from './0003_catalog.js';
import * as m0004 from './0004_runtime.js';
import * as m0005 from './0005_engineering.js';
import * as m0006 from './0006_invitations.js';
import * as m0007 from './0007_reuse.js';
import * as m0008 from './0008_operations.js';
import * as m0009 from './0009_work.js';
import * as m0010 from './0010_traceability.js';
import * as m0011 from './0011_knowledge.js';
import * as m0012 from './0012_asset_relations.js';
import * as m0013 from './0013_approvals.js';
import * as m0014 from './0014_approval_hardening.js';
import * as m0015 from './0015_model_routing.js';
import * as m0016 from './0016_worker_pools.js';
import * as m0017 from './0017_integrations.js';
import * as m0018 from './0018_reconciliation.js';
import * as m0019 from './0019_releases.js';
import * as m0020 from './0020_portfolio.js';
import * as m0021 from './0021_portfolio_hardening.js';
import * as m0022 from './0022_design_systems.js';
import * as m0023 from './0023_design_acceptance_gate.js';
import * as m0024 from './0024_signals.js';
import * as m0025 from './0025_signal_fixes.js';
import * as m0026 from './0026_blueprints_trackers.js';
import * as m0027 from './0027_observability.js';
import * as m0028 from './0028_interface_protocols.js';
import * as m0029 from './0029_final_review_hardening.js';
import * as m0030 from './0030_pool_jobs.js';
import * as m0031 from './0031_tenant_secrets.js';
import * as m0032 from './0032_secret_rotation_owner_only.js';
import * as m0033 from './0033_service_credential_self.js';
import * as m0034 from './0034_model_quality.js';
import * as m0035 from './0035_tracker_sync_schedule.js';
import * as m0036 from './0036_signal_recurrence.js';
import * as m0037 from './0037_restricted_count_any_actor.js';
import * as m0038 from './0038_pool_hardening.js';
import * as m0039 from './0039_review_fixes.js';
import * as m0040 from './0040_event_redelivery.js';
import * as m0041 from './0041_pool_jobs_member_cancel_only.js';
import * as m0042 from './0042_sole_approver.js';
import * as m0043 from './0043_project_spend_targets.js';
import * as m0044 from './0044_review_feedback_run_intents.js';
import * as m0045 from './0045_push_notifications.js';
import * as m0046 from './0046_plan_drafts.js';
import * as m0047 from './0047_pull_request_impact_checks.js';
import * as m0048 from './0048_plan_outcomes_and_launch.js';
import * as m0049 from './0049_contract_evidence_for_merge.js';
import * as m0050 from './0050_deployment_verifications.js';
import * as m0051 from './0051_run_dispatches.js';
import * as m0052 from './0052_impact_check_version_results.js';
import * as m0053 from './0053_verification_link_withdrawals.js';
import * as m0054 from './0054_planning_vault_credentials.js';
import * as m0055 from './0055_project_spend_limits.js';
import * as m0056 from './0056_change_proposal_version_evidence.js';
import * as m0057 from './0057_ci_check_coverage.js';
import * as m0058 from './0058_verification_due_push.js';
import * as m0059 from './0059_spend_limit_put_lock.js';
import * as m0060 from './0060_test_profiles_rework_continuation.js';
import * as m0061 from './0061_merge_target_and_revocation.js';
import * as m0062 from './0062_deployment_check_responses.js';
import * as m0063 from './0063_consumer_migration_completions.js';
import * as m0064 from './0064_acceptance_receipts.js';
import * as m0065 from './0065_rollback_restores_deployment.js';
import * as m0066 from './0066_required_checks_for_merge.js';
import * as m0067 from './0067_acceptance_pr_selection.js';
import * as m0068 from './0068_spend_ledger_worker_fence.js';
import * as m0069 from './0069_repository_merge_modes.js';
import * as m0070 from './0070_model_spend_reconciliation.js';
import * as m0071 from './0071_promotion_replaces_live.js';
import * as m0072 from './0072_staging_provenance_and_run_attempts.js';
import * as m0073 from './0073_plan_dispatches.js';
import * as m0074 from './0074_exact_artifact_rollbacks.js';
import * as m0075 from './0075_run_cost_ceiling_and_stored_receipts.js';
import * as m0076 from './0076_deployment_status_reads.js';
import * as m0077 from './0077_outstanding_spend_holds.js';
import * as m0078 from './0078_ci_history_and_plan_cancellation.js';
import * as m0079 from './0079_run_cancellation_fence_and_deadline.js';
import * as m0080 from './0080_run_outcome_checks.js';
import * as m0082 from './0082_identifier_search_and_plan_queue.js';
import * as m0083 from './0083_member_suspension_and_release_push.js';
import * as m0084 from './0084_run_abandonment.js';
import * as m0088 from './0088_plan_ready_push_and_member_reinstatement.js';
import * as m0092 from './0092_requirement_search_and_criterion_assessments.js';
import * as m0089 from './0089_run_prompt_snapshot.js';
import * as m0090 from './0090_plan_requirements_and_failed_plans.js';
import * as m0091 from './0091_run_outcome_unknown_since.js';
import * as m0093 from './0093_run_brief_snapshot.js';
import * as m0095 from './0095_review_handoff_push_and_push_retries.js';
import * as m0096 from './0096_company_changes_indexes.js';
import * as m0097 from './0097_requirement_successors.js';
import * as m0098 from './0098_capability_decision_order.js';
import * as m0101 from './0101_plan_successor_amendments.js';
import * as m0103 from './0103_pull_request_state_changes.js';
import * as m0104 from './0104_rework_requested_push.js';
import * as m0105 from './0105_repository_baseline_checks.js';
import * as m0108 from './0108_requirement_carry_forward_and_pr_webhook_events.js';
import * as m0109 from './0109_run_test_repair.js';
import * as m0111 from './0111_acceptance_summary_origin.js';
import * as m0112 from './0112_capability_question_handoff.js';
import * as m0113 from './0113_requirement_decisions_and_follow_up_tasks.js';
import * as m0115 from './0115_tested_baseline_start_and_deferred_test_repair.js';
import * as m0116 from './0116_pool_lease_worker_version.js';
import * as m0117 from './0117_stranded_question_push.js';
import * as m0118 from './0118_acceptance_receipt_description.js';
import * as m0119 from './0119_pool_job_needs_and_same_worker_recovery.js';
import * as m0121 from './0121_persistent_unknown_outcome_push.js';
import * as m0122 from './0122_change_reviews.js';
import * as m0125 from './0125_plan_review_handoff.js';
import * as m0127 from './0127_push_subscription_labels.js';
import * as m0128 from './0128_push_delivery_last_attempt.js';
import * as m0129 from './0129_pool_planning_calls.js';
import * as m0130 from './0130_workspace_edit_jobs.js';
import * as m0131 from './0131_plan_objective_confirmations_and_handoff_notes.js';
import * as m0133 from './0133_outstanding_invitations_and_delivery_history.js';
import * as m0134 from './0134_workspace_search_and_page_revision_jobs.js';
import * as m0136 from './0136_plan_review_answers.js';
import * as m0137 from './0137_invitation_redeem_requires_active_or_new_member.js';
import * as m0139 from './0139_workspace_children_jobs.js';
import * as m0140 from './0140_run_write_path_search_index.js';
import * as m0142 from './0142_write_precondition_and_compact_recovery.js';
import * as m0143 from './0143_knowledge_receipts.js';
import * as m0144 from './0144_run_file_starts.js';
import * as m0145 from './0145_pool_job_attempts_and_stop_reports.js';
import * as m0146 from './0146_review_questions_and_tracker_conflict_push.js';
import * as m0147 from './0147_workspace_delete.js';
import * as m0150 from './0150_run_publication_checks.js';
import * as m0151 from './0151_review_question_push.js';
import * as m0152 from './0152_publish_only_if_green.js';
import * as m0153 from './0153_intent_file_source_and_publication_evidence.js';
import * as m0155 from './0155_review_answer_reads_and_question_redirects.js';
import * as m0156 from './0156_run_path_operation_search_index.js';
import * as m0157 from './0157_intent_publish_gate.js';
import * as m0159 from './0159_knowledge_acceptance_reviews.js';
import * as m0161 from './0161_review_question_returns.js';
import * as m0162 from './0162_repository_change_required.js';
import * as m0165 from './0165_project_next_tasks.js';
import * as m0166 from './0166_review_question_returned_push.js';
import * as m0169 from './0169_knowledge_reopened_push.js';
import * as m0175 from './0175_task_coordinators.js';
import * as m0176 from './0176_push_device_pause.js';

/** Ordered, static registry so migrations ship inside the built package. */
export const migrations: Record<string, Migration> = {
  '0001_core': m0001,
  '0002_rls': m0002,
  '0003_catalog': m0003,
  '0004_runtime': m0004,
  '0005_engineering': m0005,
  '0006_invitations': m0006,
  '0007_reuse': m0007,
  '0008_operations': m0008,
  '0009_work': m0009,
  '0010_traceability': m0010,
  '0011_knowledge': m0011,
  '0012_asset_relations': m0012,
  '0013_approvals': m0013,
  '0014_approval_hardening': m0014,
  '0015_model_routing': m0015,
  '0016_worker_pools': m0016,
  '0017_integrations': m0017,
  '0018_reconciliation': m0018,
  '0019_releases': m0019,
  '0020_portfolio': m0020,
  '0021_portfolio_hardening': m0021,
  '0022_design_systems': m0022,
  '0023_design_acceptance_gate': m0023,
  '0024_signals': m0024,
  '0025_signal_fixes': m0025,
  '0026_blueprints_trackers': m0026,
  '0027_observability': m0027,
  '0028_interface_protocols': m0028,
  '0029_final_review_hardening': m0029,
  '0030_pool_jobs': m0030,
  '0031_tenant_secrets': m0031,
  '0032_secret_rotation_owner_only': m0032,
  '0033_service_credential_self': m0033,
  '0034_model_quality': m0034,
  '0035_tracker_sync_schedule': m0035,
  '0036_signal_recurrence': m0036,
  '0037_restricted_count_any_actor': m0037,
  '0038_pool_hardening': m0038,
  '0039_review_fixes': m0039,
  '0040_event_redelivery': m0040,
  '0041_pool_jobs_member_cancel_only': m0041,
  '0042_sole_approver': m0042,
  '0043_project_spend_targets': m0043,
  '0044_review_feedback_run_intents': m0044,
  '0045_push_notifications': m0045,
  '0046_plan_drafts': m0046,
  '0047_pull_request_impact_checks': m0047,
  '0048_plan_outcomes_and_launch': m0048,
  '0049_contract_evidence_for_merge': m0049,
  '0050_deployment_verifications': m0050,
  '0051_run_dispatches': m0051,
  '0052_impact_check_version_results': m0052,
  '0053_verification_link_withdrawals': m0053,
  '0054_planning_vault_credentials': m0054,
  '0055_project_spend_limits': m0055,
  '0056_change_proposal_version_evidence': m0056,
  '0057_ci_check_coverage': m0057,
  '0058_verification_due_push': m0058,
  '0059_spend_limit_put_lock': m0059,
  '0060_test_profiles_rework_continuation': m0060,
  '0061_merge_target_and_revocation': m0061,
  '0062_deployment_check_responses': m0062,
  '0063_consumer_migration_completions': m0063,
  '0064_acceptance_receipts': m0064,
  '0065_rollback_restores_deployment': m0065,
  '0066_required_checks_for_merge': m0066,
  '0067_acceptance_pr_selection': m0067,
  '0068_spend_ledger_worker_fence': m0068,
  '0069_repository_merge_modes': m0069,
  '0070_model_spend_reconciliation': m0070,
  '0071_promotion_replaces_live': m0071,
  '0072_staging_provenance_and_run_attempts': m0072,
  '0073_plan_dispatches': m0073,
  '0074_exact_artifact_rollbacks': m0074,
  '0075_run_cost_ceiling_and_stored_receipts': m0075,
  '0076_deployment_status_reads': m0076,
  '0077_outstanding_spend_holds': m0077,
  '0078_ci_history_and_plan_cancellation': m0078,
  '0079_run_cancellation_fence_and_deadline': m0079,
  '0080_run_outcome_checks': m0080,
  '0082_identifier_search_and_plan_queue': m0082,
  '0083_member_suspension_and_release_push': m0083,
  '0084_run_abandonment': m0084,
  '0088_plan_ready_push_and_member_reinstatement': m0088,
  '0089_run_prompt_snapshot': m0089,
  '0090_plan_requirements_and_failed_plans': m0090,
  '0091_run_outcome_unknown_since': m0091,
  '0092_requirement_search_and_criterion_assessments': m0092,
  '0093_run_brief_snapshot': m0093,
  '0095_review_handoff_push_and_push_retries': m0095,
  '0096_company_changes_indexes': m0096,
  '0097_requirement_successors': m0097,
  '0098_capability_decision_order': m0098,
  '0101_plan_successor_amendments': m0101,
  '0103_pull_request_state_changes': m0103,
  '0104_rework_requested_push': m0104,
  '0105_repository_baseline_checks': m0105,
  '0108_requirement_carry_forward_and_pr_webhook_events': m0108,
  '0109_run_test_repair': m0109,
  '0111_acceptance_summary_origin': m0111,
  '0112_capability_question_handoff': m0112,
  '0113_requirement_decisions_and_follow_up_tasks': m0113,
  '0115_tested_baseline_start_and_deferred_test_repair': m0115,
  '0116_pool_lease_worker_version': m0116,
  '0117_stranded_question_push': m0117,
  '0118_acceptance_receipt_description': m0118,
  '0119_pool_job_needs_and_same_worker_recovery': m0119,
  '0121_persistent_unknown_outcome_push': m0121,
  '0122_change_reviews': m0122,
  '0125_plan_review_handoff': m0125,
  '0127_push_subscription_labels': m0127,
  '0128_push_delivery_last_attempt': m0128,
  '0129_pool_planning_calls': m0129,
  '0130_workspace_edit_jobs': m0130,
  '0131_plan_objective_confirmations_and_handoff_notes': m0131,
  '0133_outstanding_invitations_and_delivery_history': m0133,
  '0134_workspace_search_and_page_revision_jobs': m0134,
  '0136_plan_review_answers': m0136,
  '0137_invitation_redeem_requires_active_or_new_member': m0137,
  '0139_workspace_children_jobs': m0139,
  '0140_run_write_path_search_index': m0140,
  '0142_write_precondition_and_compact_recovery': m0142,
  '0143_knowledge_receipts': m0143,
  '0144_run_file_starts': m0144,
  '0145_pool_job_attempts_and_stop_reports': m0145,
  '0146_review_questions_and_tracker_conflict_push': m0146,
  '0147_workspace_delete': m0147,
  '0150_run_publication_checks': m0150,
  '0151_review_question_push': m0151,
  '0152_publish_only_if_green': m0152,
  '0153_intent_file_source_and_publication_evidence': m0153,
  '0155_review_answer_reads_and_question_redirects': m0155,
  '0156_run_path_operation_search_index': m0156,
  '0157_intent_publish_gate': m0157,
  '0159_knowledge_acceptance_reviews': m0159,
  '0161_review_question_returns': m0161,
  '0162_repository_change_required': m0162,
  '0165_project_next_tasks': m0165,
  '0166_review_question_returned_push': m0166,
  '0169_knowledge_reopened_push': m0169,
  '0175_task_coordinators': m0175,
  '0176_push_device_pause': m0176,
};
