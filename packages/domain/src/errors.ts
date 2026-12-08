/**
 * Stable application error codes (SAD §8.3). HTTP mapping lives in the API layer;
 * the domain only names what went wrong.
 */
export const ERROR_CODES = {
  validation_failed: 400,
  invalid_cursor: 400,
  tenant_context_required: 400,
  unauthenticated: 401,
  /** ADR-0207: the credential broker brokers only allowed reads of a connection's scope. Listed
   * before forbidden so that a generic 403 still maps to forbidden. */
  broker_destination_denied: 403,
  /** ADR-0207: a brokered call names no authorized tool call of the run. */
  broker_call_unauthorized: 403,
  /** ADR-0243 (14e): only the turn's starter, or the session's owner or a manager, decides on a
   * turn's questions, invocations and command stops. Listed before forbidden. */
  session_decision_authority_required: 403,
  /** ADR-0219: only an enrolled installation's own credential registers roots or answers reads;
   * the shared pool token cannot. Listed before forbidden. */
  installation_required: 403,
  /** ADR-0226: the project has no current stage or publish grant of the folder. Listed before
   * forbidden. */
  folder_write_grant_required: 403,
  /** ADR-0230: the caller does not act for the sender assignment (or did not send the message).
   * Listed before forbidden. */
  team_mail_sender_unauthorized: 403,
  /** ADR-0230: only a steward of the addressed assignment reads, acknowledges or opens its
   * mail. Listed before forbidden. */
  team_mail_recipient_required: 403,
  /** ADR-0230 (17b): the caller does not act for the leader assignment (or the run is not the
   * leader's current mandated run). Listed before forbidden. */
  team_assignment_leader_required: 403,
  /** ADR-0230 (17b): only the parent sponsor, or an owner or admin, decides a delegation. Listed
   * before forbidden. */
  team_assignment_authority_required: 403,
  /** ADR-0230 (17b): only a steward of the child assignment binds its run or stages results.
   * Listed before forbidden. */
  team_assignment_child_steward_required: 403,
  /** ADR-0230 (17b): the reviewer is not independent of the aggregate (author, proposer,
   * submitter or leader steward). Listed before forbidden. */
  team_assignment_review_ineligible: 403,
  /** ADR-0230 (17c): only an owner, admin or steward of the leader sets up or edits a team's
   * roster. Listed before forbidden. */
  team_roster_authority_required: 403,
  /** ADR-0230 (17c): only an owner, admin, a steward of the leader or of the seat's assignment
   * controls a seat. Listed before forbidden. */
  team_seat_control_forbidden: 403,
  /** ADR-0246 (18): only an owner, admin or the parent task's reviewer selects a comparison
   * result. Listed before forbidden. */
  comparison_selector_required: 403,
  /** ADR-0246 (18): only an eligible selector or the person who started the group stops it.
   * Listed before forbidden. */
  comparison_stop_forbidden: 403,
  /** ADR-0231: only an owner approves a routine with positive unattended spend. Listed before
   * forbidden. */
  routine_owner_required: 403,
  /** ADR-0231: only the sponsor, an owner or an admin cancels a routine. Listed before
   * forbidden. */
  routine_cancel_forbidden: 403,
  /** ADR-0231 addendum 2 (19c): only the sponsor, an owner or an admin runs a routine now. Listed
   * before forbidden. */
  routine_run_now_forbidden: 403,
  /** ADR-0227 (13b): the address is outside the browser session's approved destinations, or is
   * not a public http(s) address. Nothing was sent. Listed before forbidden. */
  browser_destination_denied: 403,
  /** ADR-0244 (14f): only the message's author, or the source's owner or a manager, shares an
   * excerpt of it. Listed before forbidden. */
  session_disclosure_forbidden: 403,
  /** ADR-0244 (14f): only the person who authorized the turn grants or revokes its allowance.
   * Listed before forbidden. */
  session_allowance_sponsor_required: 403,
  /** ADR-0244 (14f): the run holds no usable allowance (none, revoked, or its sponsor lost
   * access). Listed before forbidden. */
  session_creation_not_allowed: 403,
  forbidden: 403,
  not_found: 404,
  /** A gated action has no approved request yet (ADR-0033). Listed before conflict so that a
   * generic 409 still maps to conflict. */
  approval_required: 409,
  /** The action needs an integration connection that is missing or not active. */
  integration_not_connected: 409,
  /** A protected merge needs a fresh impact check, clean or with a recorded exception (ADR-0063). */
  contract_evidence_required: 409,
  /** The impact check a merge is bound to no longer describes the pull request (ADR-0063). */
  contract_evidence_stale: 409,
  /** A required CI check of the repository has no completed success at the head (ADR-0079). */
  required_checks_unmet: 409,
  /** The required-check policy or the qualifying runs a merge is bound to changed (ADR-0079). */
  required_checks_stale: 409,
  /** The repository's merge mode changed after a merge request was raised (ADR-0082). */
  merge_mode_changed: 409,
  /** An externally completed merge has not been observed on GitHub yet (ADR-0082). */
  external_merge_pending: 409,
  /** The pull request was closed on GitHub without being merged (ADR-0082). */
  pull_request_closed_unmerged: 409,
  /** The approved change proposal no longer describes what a gated publication would change:
   * versions, pins, consumers or outcomes moved, or it predates per-version evidence (ADR-0070). */
  publication_evidence_stale: 409,
  /** The project's hard monthly model-spend limit has nothing left for this work (ADR-0069). */
  project_spend_limit_exceeded: 409,
  /** A paid model call whose cost cannot be bounded before it is sent, on a capped project
   * (ADR-0069): no enforced output ceiling, or a paid private-pool route. */
  model_cost_unbounded: 409,
  /** A hard limit below what the month already settled or holds (ADR-0069). */
  spend_limit_below_obligations: 409,
  /** The pull request head or CI read a reviewer accepted is no longer current (ADR-0080). */
  review_observation_stale: 409,
  /** No provider usage record matches an ambiguous hold's attempt; it stays held (ADR-0083). */
  spend_reconciliation_unmatched: 409,
  /** Provider evidence that belongs to another attempt, endpoint or usage (ADR-0083). */
  spend_reconciliation_conflict: 409,
  /** A promotion approval reviewed one live release, and another is live now, or it predates
   * that binding (ADR-0084). */
  release_predecessor_stale: 409,
  /** The application promotes to production only an artifact verified in staging (ADR-0085). */
  staging_evidence_required: 409,
  /** The staging evidence a production deployment is bound to no longer holds, or its deciding
   * check changed (ADR-0085). */
  staging_evidence_stale: 409,
  /** A revision and digest match several recorded build artifacts; choose one by artifactId
   * (ADR-0087). The problem lists the choices. */
  artifact_ambiguous: 409,
  /** Closing a run with an unknown outcome needs its cancellation committed first (ADR-0097). */
  run_cancellation_required: 409,
  /** The run's outcome is not unknown (not checked yet, running or ended) (ADR-0097). */
  run_outcome_not_unknown: 409,
  /** A plan maps a task to a requirement that is no longer agreed in the draft's project, or
   * the selection names one that is not (ADR-0103): change the mapping or the selection. */
  plan_requirement_unavailable: 409,
  /** Tasks are carried forward only to an agreed successor of a replaced requirement (ADR-0121). */
  requirement_successor_unavailable: 409,
  /** A chosen task is not an unstarted task of the project linked to the predecessor (ADR-0121). */
  carry_forward_task_ineligible: 409,
  /** The task cannot be followed up on this successor: not a task of the project linked to the
   * predecessor, still eligible to carry forward, or already followed up (ADR-0126). */
  follow_up_source_ineligible: 409,
  /** The knowledge correction shown on an accepted-work row changed (a new lineage head, or the
   * head invalidated) before the decision was submitted (ADR-0176). */
  knowledge_correction_changed: 409,
  /** The corrected knowledge of the reviewed run changed (another version corrected, a new
   * lineage head, a head invalidated) since the acceptance form showed it (ADR-0186). */
  review_knowledge_changed: 409,
  /** A baseline check of this repository on this execution environment is still open (ADR-0118). */
  baseline_check_in_progress: 409,
  /** The repository or the employee's execution environment cannot run a baseline check now:
   * not a verified GitHub repository on an active connection, or a revoked pool (ADR-0118). */
  baseline_check_unavailable: 409,
  /** A final-test repair was asked for a run that publishes no pull request: its task has no
   * repository or the employee holds no workspace tools (ADR-0122). */
  test_repair_unavailable: 409,
  publish_gate_unavailable: 409,
  /** ADR-0194: the company paused new task runs; nothing started. */
  company_paused: 409,
  /** ADR-0194: the company is already in the requested admission state; nothing was recorded. */
  admission_unchanged: 409,
  /** ADR-0202: the platform operator stopped all agent work on the deployment. */
  fleet_stopped: 409,
  /** ADR-0203: only the deterministic rule revoked_mandate_use may act; other monitor rules observe. */
  monitor_rule_not_actable: 409,
  /** ADR-0197: the run cannot be reviewed now (no published change, a review, or the reviewer cannot run). */
  review_unavailable: 409,
  /** ADR-0197: the reviewer is the AI employee that made the change. */
  reviewer_not_independent: 409,
  /** ADR-0197: a review of this run is already queued or running. */
  review_in_progress: 409,
  /** ADR-0201: the mandate does not allow this now (revoked, expired, used, other task/employee). */
  mandate_unavailable: 409,
  /** ADR-0205: a renewal only extends time; a broader term needs a new mandate. */
  mandate_change_requires_consent: 409,
  /** ADR-0207: the run's mandate was revoked or expired; the broker made no call. */
  mandate_inactive: 409,
  /** ADR-0207: the run's effect fence refused (cancelled, ended or past its deadline). */
  run_effect_refused: 409,
  /** ADR-0207: the integration grant is no longer active (connection revoked, tool removed). */
  integration_grant_inactive: 409,
  /** ADR-0207: the connection requires the sponsor's own delegated credential; none exists. */
  delegation_required: 409,
  /** ADR-0207: the person a run acts for is no longer an active member. */
  sponsor_inactive: 409,
  /** ADR-0207: the accountable owner of a service-owned AI employee is no longer active. */
  service_owner_inactive: 409,
  /** ADR-0207: the AI employee is paused or retired. */
  agent_inactive: 409,
  /** ADR-0207: the selected credential cannot be resolved by the broker. */
  credential_unavailable: 409,
  /** ADR-0207: the caller already has an active delegation on the connection. */
  delegation_exists: 409,
  /** ADR-0207: the reference is a shared connection credential or someone else's delegation. */
  delegation_credential_conflict: 409,
  /** ADR-0207: the delegation is already revoked. */
  delegation_unavailable: 409,
  /** ADR-0199: the knowledge version is already quarantined, or a proposal cites quarantined knowledge. */
  knowledge_quarantined: 409,
  /** ADR-0199: a reflection can be proposed only from a finished run. */
  reflection_unavailable: 409,
  /** ADR-0199: the reflection proposal was already promoted or rejected. */
  reflection_decided: 409,
  /** ADR-0195: another installation of the pool holds the lease (or the shared token presented
   * an installation's lease, or the reverse); nothing changed. */
  installation_mismatch: 409,
  /** ADR-0195: the pool's owner closed enrollment of new installations. */
  installation_enrollment_closed: 409,
  /** ADR-0195: the key was already enrolled and is revoked or belongs to another pool. */
  installation_key_retired: 409,
  /** ADR-0220: the installation already recorded a different CLI inventory report under this ID. */
  cli_inventory_report_conflict: 409,
  /** ADR-0220: the installation already recorded a CLI inventory report with this or a later
   * sequence; nothing changed. */
  cli_inventory_out_of_order: 409,
  /** ADR-0236: the ACP registration is revoked; nothing changed. */
  acp_registration_revoked: 409,
  /** ADR-0241: gateway pairing refusals (route, challenge, endpoint, generation); nothing changed. */
  gateway_installation_inactive: 409,
  gateway_route_revoked: 409,
  gateway_route_unpaired: 409,
  gateway_route_fenced: 409,
  gateway_route_disconnected: 409,
  gateway_route_unknown: 409,
  gateway_challenge_unknown: 409,
  gateway_challenge_replayed: 409,
  gateway_challenge_closed: 409,
  gateway_challenge_expired: 409,
  gateway_endpoint_unapproved: 409,
  gateway_generation_stale: 409,
  /** ADR-0236: the resolution names an unknown or revoked registration or a stale revision. */
  acp_resolution_stale: 409,
  /** ADR-0224: MCP intake review and detected configuration. */
  mcp_intake_wrong_actor: 409,
  mcp_intake_already_applied: 409,
  mcp_intake_review_expired: 409,
  mcp_intake_review_changed: 409,
  mcp_intake_alias_taken: 409,
  mcp_intake_policy_denied: 409,
  mcp_intake_installation_revoked: 409,
  mcp_intake_not_opted_in: 409,
  mcp_intake_inventory_stale: 409,
  mcp_intake_inventory_replaced: 409,
  mcp_intake_nothing_detected: 409,
  mcp_config_report_conflict: 409,
  mcp_config_out_of_order: 409,
  /** ADR-0224: connection-bound OAuth and revocation. */
  mcp_oauth_not_configured: 409,
  mcp_oauth_discovery_failed: 409,
  mcp_oauth_state_invalid: 409,
  mcp_oauth_wrong_actor: 409,
  mcp_oauth_wrong_connection: 409,
  mcp_oauth_state_replayed: 409,
  mcp_oauth_state_expired: 409,
  mcp_oauth_wrong_issuer: 409,
  mcp_oauth_denied: 409,
  mcp_oauth_exchange_failed: 409,
  mcp_oauth_not_authorized: 409,
  /** "Repository change required" was asked for a run that cannot change a repository: its task
   * has no repository or the employee holds no workspace write tool (ADR-0179). */
  repository_change_unavailable: 409,
  /** The baseline check to recover already ended: its worker finished it or another recovery
   * replaced it (ADR-0123). */
  baseline_check_already_finished: 409,
  /** The private worker that last reported for the pool is a release too old for the platform's
   * pool jobs; upgrade it before starting a run (ADR-0123). */
  pool_worker_outdated: 409,
  /** The acceptance records a faithful summary needs are missing; the problem lists what
   * (ADR-0124). */
  summary_not_reconstructable: 409,
  /** The provider question a handoff names is not the request's open question (ADR-0125). */
  question_not_current: 409,
  /** The teammate cannot be handed the question: not an active member who may write the catalog,
   * its current holder, or someone who made a provider decision on the request (ADR-0125). */
  question_assignee_ineligible: 409,
  /** The baseline check a run was to start from no longer describes the selection: the branch
   * head moved, the test profile or runner image changed, or another repository or execution
   * environment (ADR-0128). Nothing was started. */
  baseline_start_stale: 409,
  /** The run cannot start from that baseline check: it did not complete passing, the provider
   * head could not be read, or the task continues a reviewed pull request (ADR-0128). */
  baseline_start_unavailable: 409,
  /** The teammate cannot be handed a ready plan's review: not an active member here whose role
   * may apply plans, or the person it already waits for (ADR-0139). */
  plan_reviewer_ineligible: 409,
  /** The invitation is no longer open: it was redeemed, revoked or expired; the problem says
   * which (ADR-0150). */
  invitation_not_open: 409,
  /** ADR-0163: the teammate cannot be asked about a review's evidence: not an active owner,
   * admin or member here, or the reviewer themselves. */
  review_teammate_ineligible: 409,
  /** ADR-0163: the review question is no longer open (answered, withdrawn, or its review ended
   * or changed hands); the problem says which. */
  review_question_closed: 409,
  /** ADR-0172: the question's teammate can still answer it, so it is not asked of someone else
   * (they were reinstated, or never lost answering authority). */
  review_question_not_stranded: 409,
  /** ADR-0178: its teammate returned the question to the reviewer: it is not answered, and is
   * returned once. */
  review_question_returned: 409,
  /** ADR-0148: a plan is drafted only for an open objective and a linked project that is not
   * archived; the objective was closed or the project archived. */
  plan_scope_unavailable: 409,
  /** ADR-0148: none of a pool planner's model routes can be used on its private worker pool
   * (no endpoint for the route, or only a secret-store credential the pool never receives). */
  plan_route_unavailable: 409,
  /** ADR-0148: the objective changed since the plan was drafted or last confirmed; review the
   * objective changes on the plan, or draft a new one. */
  plan_objective_changed: 409,
  /** ADR-0154: the blueprint plan recomputed at apply time is not the one confirmed (another
   * company, version or policy choice, or a relevant target changed); nothing was written. */
  blueprint_plan_changed: 409,
  /** ADR-0161: a run cannot start from that attempt's files (`reason`): not an eligible
   * unpublished terminal attempt of the task, or not a start that can inherit them. */
  file_start_unavailable: 409,
  /** ADR-0165: the run's tools need a working copy, and the task's repository cannot give one
   * (local git, unverified, no active GitHub connection or no credential); `reason` says which. */
  repository_not_codable: 409,
  /** ADR-0167: the run's publication cannot be checked on GitHub (not ended, never authorized, a
   * pull request recorded, nothing to compare, unverified files, no connection, too many checks). */
  publication_check_unavailable: 409,
  /** ADR-0170: a verified pull request cannot be attached to the task: GitHub no longer shows
   * the same pull request at the same head, base, branch and tree, the run recorded its own pull
   * request, or the check is not a verified one (`reason` says which). Nothing was recorded. */
  publication_evidence_unavailable: 409,
  /** ADR-0171: a first project was asked for, and the company already has a project (perhaps a
   * teammate's, created while the form was open); nothing was created. */
  first_project_exists: 409,
  /** ADR-0182: the task chosen as a project's next task was accepted or cancelled (perhaps while
   * the form was open); the choice was not recorded. */
  next_task_unavailable: 409,
  /** ADR-0192: the task was accepted or cancelled (perhaps while the form was open), so its
   * coordinator cannot change; nothing was recorded. */
  task_coordination_closed: 409,
  /** ADR-0191: the Next task names a repository of another project's application, so it is not
   * a repository-free task and no repository-free employee check applies. */
  next_task_repository_outside_project: 409,
  /** ADR-0219: another active installation registered this folder handle. */
  folder_root_handle_taken: 409,
  /** ADR-0219: a registration named a lower root generation than the one recorded. */
  folder_root_stale_generation: 409,
  /** ADR-0219: the folder was replaced or its installation revoked; nothing was granted or read. */
  folder_root_inactive: 409,
  /** ADR-0219: the listing a request names is of an earlier root generation or expired. */
  folder_manifest_stale: 409,
  /** ADR-0219: the project's grant of the folder is already revoked. */
  folder_grant_revoked: 409,
  /** ADR-0219: the grant, folder or installation changed since the revision was reviewed. */
  folder_grant_changed: 409,
  /** ADR-0219: the read is not a finished preview of one file that can be pinned. */
  folder_read_not_ready: 409,
  /** ADR-0219: the reviewed read, entry or digest is not the one named, or another project's. */
  folder_pin_mismatch: 409,
  /** ADR-0219: this reviewed revision is already pinned to the task. */
  folder_pin_exists: 409,
  /** ADR-0219: the deployment has no approved private path to deliver file bytes to a browser;
   * nothing was requested from the installation. */
  preview_unavailable: 409,
  /** ADR-0223: a skill package's bytes do not match its manifest or the digest that was
   * reviewed; nothing was previewed, installed or approved. */
  skill_digest_mismatch: 409,
  /** ADR-0223: a revoked skill version is never installed or approved again. */
  skill_revoked: 409,
  /** ADR-0226: write-back to private folders is not qualified on this deployment. */
  folder_write_unavailable: 409,
  /** ADR-0226: the folder's installation is not opted in as a dedicated host. */
  folder_write_not_dedicated: 409,
  /** ADR-0226: the batch is not in a state that can be published, reconciled or discarded. */
  file_batch_not_publishable: 409,
  /** ADR-0226: the reviewed manifest digest is not the batch's staged manifest. */
  file_batch_manifest_changed: 409,
  /** ADR-0226: a selected operation has a collision, missing or refused source, or is
   * unsupported. */
  file_batch_operation_blocked: 409,
  /** ADR-0226: an overwrite or delete was not confirmed by its exact file name. */
  file_batch_confirmation_required: 409,
  /** Cowork 10b: an installation of a selected folder cannot hash for duplicates. */
  file_duplicate_scan_unsupported: 409,
  /** Cowork 10b: the selection is not distinct identical copies of the survivor in one scan. */
  file_duplicate_selection_invalid: 409,
  /** Cowork 10b: the scan, a folder or a grant changed since the cleanup was reviewed. */
  file_duplicate_review_changed: 409,
  /** Cowork 10b: the installation does not prove the survivor guard (`dedup-guard-v1`). */
  file_duplicate_guard_unavailable: 409,
  /** Cowork 10c: the folder's installation does not inspect or change Git indexes. */
  git_inspection_unsupported: 409,
  /** Cowork 10c: changes are reviewed from a completed inspection only. */
  git_inspection_not_ready: 409,
  /** Cowork 10c: a selected path has no exact reviewable diff or no such change. */
  git_change_unsupported: 409,
  /** Cowork 10c: the inspection, worktree or a grant changed since the change was reviewed. */
  git_change_review_changed: 409,
  /** Cowork 10c: removing an untracked file was not confirmed by its exact name. */
  git_change_confirmation_required: 409,
  /** ADR-0230: the client message id was used for a different message from this assignment. */
  team_mail_key_reused: 409,
  /** ADR-0230: an attachment or related approval does not come from the sender (or recipient)
   * assignment's own runs, or its bytes no longer match. */
  team_mail_reference_ineligible: 409,
  /** ADR-0230: the message was not delivered. */
  team_mail_undelivered: 409,
  /** ADR-0230: the sender's membership revision or mandate has ended; attachments are blocked. */
  team_mail_authority_expired: 409,
  /** ADR-0230: the sender revoked the attachment; the delivery record is unchanged. */
  team_mail_attachment_revoked: 409,
  /** ADR-0230: the attachment's bytes are no longer available as they were sent. */
  team_mail_attachment_inaccessible: 409,
  /** ADR-0230 (17b): the client request id was used for a different delegation from this leader. */
  team_assignment_key_reused: 409,
  /** ADR-0230 (17b): the leader's parent mandate is missing, revoked or expired. */
  team_assignment_parent_inactive: 409,
  /** ADR-0230 (17b): the cap or expiry exceeds the parent mandate's envelope or expiry. */
  team_assignment_scope_exceeded: 409,
  /** ADR-0230 (17b): the parent envelope has too little headroom left for this child's cap. */
  team_assignment_headroom_exhausted: 409,
  /** ADR-0230 (17b): the delegation is not in a state that allows this decision. */
  team_assignment_state_conflict: 409,
  /** ADR-0230 (17b): the child assignment is closed or held by no AI employee. */
  team_assignment_child_unavailable: 409,
  /** ADR-0230 (17b): the run is not an eligible child run of this delegation. */
  team_assignment_run_ineligible: 409,
  /** ADR-0230 (17b): the result is not the bound child run's verified bytes inside its scope. */
  team_assignment_result_ineligible: 409,
  /** ADR-0230 (17b): a staged result's bytes no longer match its recorded digest. */
  team_assignment_result_inaccessible: 409,
  /** ADR-0230 (17b): selected results conflict on one base and the conflict is not resolved. */
  team_assignment_conflict_unresolved: 409,
  /** ADR-0230 (17b): the reviewer has not opened every selected result. */
  team_assignment_result_unopened: 409,
  /** ADR-0230 (17b): the child run's delegation ended, expired or lost its parent mandate. */
  team_assignment_inactive: 409,
  /** ADR-0230 (17c): a different request already used this client request id. */
  team_key_reused: 409,
  /** ADR-0230 (17c): the applied plan already has an active team. */
  team_plan_taken: 409,
  /** ADR-0230 (17c): the seat's assignment, employee or role is not valid for the team. */
  team_seat_invalid: 409,
  /** ADR-0230 (17c): the team was closed. */
  team_closed: 409,
  /** ADR-0230 (17c): the control is not offered in the seat's current state. */
  team_seat_control_unavailable: 409,
  /** ADR-0230 (17c): a paused seat holds back admission of its delegations. */
  team_seat_paused: 409,
  /** ADR-0230 (17c): the run belongs to a superseded reasoning generation of its seat. */
  team_seat_superseded: 409,
  /** ADR-0230 (17c): the run's team seat was removed. */
  team_seat_removed: 409,
  /** ADR-0230 (17c): a result comes from a superseded generation or a removed seat. */
  team_seat_result_superseded: 409,
  /** ADR-0246 (18): the joint headroom does not cover both attempts' reservations. */
  comparison_headroom_insufficient: 409,
  /** ADR-0246 (18): the task already has a running comparison group. */
  comparison_group_running: 409,
  /** ADR-0246 (18): a different request already used this client request id. */
  comparison_key_reused: 409,
  /** ADR-0246 (18): the task or an attempt's employee cannot take part in a comparison. */
  comparison_unavailable: 409,
  /** ADR-0246 (18): another result of this group was already selected. */
  comparison_already_selected: 409,
  /** ADR-0246 (18): the comparison group was stopped; it admits no further effect. */
  comparison_group_stopped: 409,
  /** ADR-0246 (18): the selector has not opened this attempt's evidence at this digest. */
  comparison_evidence_unopened: 409,
  /** ADR-0246 (18): the attempt has not ended or its files cannot be selected. */
  comparison_output_ineligible: 409,
  /** ADR-0246 (18): only the selected attempt's result enters publication. */
  comparison_not_selected: 409,
  /** ADR-0246 (18): an attempt's task and files stay isolated from other tasks and attempts. */
  comparison_attempt_isolated: 409,
  /** ADR-0246 (18): an attempt run never publishes itself. */
  comparison_attempt_unpublished: 409,
  /** ADR-0219 (09b): no approved private path for intake bytes; nothing was sent or requested. */
  folder_intake_unavailable: 409,
  /** ADR-0219 (09b): the folder's installation runs a worker without that capability. */
  folder_worker_unsupported: 409,
  /** ADR-0219 (09b): the private relay is full; nothing was sent. */
  folder_intake_capacity: 409,
  /** ADR-0219 (09b): the intake expired before the file was pinned. */
  folder_intake_expired: 409,
  /** ADR-0219 (09b): the file is not in a state for that (not pinned, or changed). */
  folder_intake_item_state: 409,
  /** ADR-0219 (09b): someone else's download of this file is in progress. */
  folder_intake_item_busy: 409,
  /** ADR-0219 (09b): the download link is stale (relay forgot the bytes, or the grant changed). */
  folder_intake_download_expired: 409,
  /** ADR-0219 (09b): the intake was already saved to the project folder. */
  folder_intake_saved: 409,
  /** ADR-0219 (09b): the save names another destination than the one reviewed. */
  folder_intake_destination_changed: 409,
  /** ADR-0219 (09b): the roots are on different installations; no qualified private path. */
  folder_transfer_boundary: 409,
  /** ADR-0219 (09b): the roots a search cursor was bound to changed. */
  folder_cursor_stale: 409,
  /** ADR-0219 (09b): the bytes are not the declared size and digest. */
  folder_intake_digest_mismatch: 422,
  /** ADR-0219 (09b): the relay no longer holds the bytes; they must be sent again. */
  folder_intake_bytes_gone: 410,
  /** ADR-0245 (14g): the bytes are not a supported image or audio file. */
  session_media_unsupported: 422,
  /** ADR-0245 (14g): the declared type or modality is not what the bytes are. */
  session_media_type_mismatch: 422,
  /** ADR-0245 (14g): the media was already sent; it is revoked, not discarded or sent again. */
  session_media_already_sent: 409,
  /** ADR-0245 (14g): the media was discarded or expired and its bytes were removed. */
  session_media_disposed: 410,
  /** ADR-0231: the employee, policy or project no longer allows the routine's run. */
  routine_terms_unavailable: 409,
  /** ADR-0231: the routine already fired, ended or was cancelled. */
  routine_not_cancellable: 409,
  /** ADR-0231 addendum (19b): the schedule's authority (draft, enabled, paused, ended) does not
   * allow the action now. */
  routine_authority_conflict: 409,
  /** Cowork 21: the provider account is missing or not verified, so nothing can be paired. */
  channel_account_unverified: 409,
  /** Cowork 21: new credentials name another provider account while conversations are bound. */
  channel_account_in_use: 409,
  /** Cowork 21: personal WeChat has no permitted integration. */
  channel_provider_not_permitted: 409,
  /** Cowork 21: the adapter has no path for this operation or payload at this build. */
  channel_operation_unsupported: 409,
  /** Cowork 21: the adapter is not qualified, so its provider callbacks are not accepted. */
  channel_adapter_unavailable: 409,
  /** ADR-0232: the company has no verified Telegram bot, so no chat can be bound. */
  channel_bot_unverified: 409,
  /** ADR-0232: the new token is another bot while chats are bound to the current one. */
  channel_bot_in_use: 409,
  /** ADR-0232: the chat, external account or person is already bound to this bot. */
  channel_binding_exists: 409,
  /** ADR-0232: the binding challenge expired, was replaced, used, or not claimed yet. */
  channel_challenge_closed: 409,
  /** ADR-0232: the confirmed chat is not the one that claimed the challenge. */
  channel_identity_mismatch: 409,
  /** ADR-0232: the chat binding is already disconnected. */
  channel_binding_disconnected: 409,
  /** ADR-0232: the web sign-in handoff expired, was used or was replaced. */
  channel_handoff_expired: 409,
  /** ADR-0232 addendum (20b): the file request expired, was declined or decided otherwise. */
  channel_return_closed: 409,
  /** ADR-0232 addendum (20b): the chat's binding or the bot changed since the request. */
  channel_return_destination_changed: 409,
  /** ADR-0232 addendum (20b): the reviewer or requester may not share that file to the chat. */
  channel_return_source_ineligible: 409,
  /** ADR-0232 addendum (20b): the bot's credentials have no current passing test. */
  channel_provider_test_required: 409,
  /** ADR-0239: the company has no support destination; the report is kept as a draft. */
  support_destination_missing: 409,
  /** ADR-0239: delivery to the destination is not available here (not yet qualified, or its
   * credentials cannot be used); the report is kept as a draft. */
  support_destination_unavailable: 409,
  /** ADR-0239: the destination changed after the attempt was sent, so it cannot be checked. */
  support_destination_changed: 409,
  /** ADR-0239: the payload or destination changed since the review; nothing was sent. */
  feedback_review_stale: 409,
  /** ADR-0239: the report was already sent and its delivery is not settled. */
  feedback_already_submitted: 409,
  /** ADR-0239: the report was already delivered or discarded. */
  feedback_report_closed: 409,
  /** ADR-0239: the attempt is being sent right now. */
  feedback_delivery_in_progress: 409,
  /** ADR-0239: the attempt's outcome is already known. */
  feedback_nothing_to_reconcile: 409,
  /** ADR-0227 (13b): this deployment runs no isolated browser; the citation opens externally. */
  browser_isolation_unavailable: 409,
  /** ADR-0227 (13b): the browser session's state does not accept the action. */
  browser_session_inactive: 409,
  /** ADR-0227 (13b): the employee holds control of the session; take it back first. */
  browser_control_required: 409,
  /** ADR-0227 (13b): the session reached its navigation limit. */
  browser_navigation_limit: 409,
  /** ADR-0233 (22c): the evidence cannot be edited now (stale, not text, too large, missing). */
  artifact_edit_unavailable: 409,
  /** ADR-0233 (22c): a successor is saved only to the task whose criterion cites the evidence. */
  artifact_edit_destination_mismatch: 409,
  /** ADR-0233 (22c): the text equals the head it would follow; nothing was saved. */
  artifact_edit_unchanged: 409,
  /** ADR-0234 (25): the registry no longer lists the version, or withdrew it. */
  skill_registry_version_unavailable: 409,
  /** ADR-0234 (25): the registry lists (or has since served) other bytes for the version than
   * the ones reviewed; a fresh review is needed. Nothing was imported or installed. */
  skill_upstream_changed: 409,
  /** ADR-0233 (22d): the tab's evidence cannot be opened, edited or snapshotted now. */
  artifact_workbench_tab_unavailable: 409,
  /** ADR-0233 (22d): a closed tab still holds a draft; save, discard it or cancel the close. */
  artifact_workbench_draft_pending: 409,
  /** ADR-0233 (22d): the restore confirmed other bytes than the snapshot holds. */
  artifact_workbench_snapshot_mismatch: 409,
  /** ADR-0237 (14c): a pinned file is no longer qualified for the session's project. */
  session_turn_pin_unavailable: 409,
  /** ADR-0242 (14d): the queued draft was sent, or its delivery is not settled yet. */
  session_draft_not_editable: 409,
  /** ADR-0242 (14d): the person's queue for the session holds its maximum of unsent drafts. */
  session_draft_queue_full: 409,
  /** ADR-0242 (14d): the named turn's backend has not declared the interjection protocol. */
  session_interjection_unsupported: 409,
  /** ADR-0242 (14d): the named turn has ended; the draft is retargeted explicitly. */
  session_interjection_target_completed: 409,
  /** ADR-0242 (14d): a backend acknowledged another payload than the one sent. */
  session_interjection_digest_mismatch: 409,
  /** ADR-0242 (14d): a backend acknowledged an interjection it never fetched. */
  session_interjection_unfetched: 409,
  /** ADR-0242 (14d): the interjection is already settled otherwise. */
  session_interjection_decided: 409,
  /** ADR-0244 (14f): the destination is not a conversation of the source's project the person
   * can write in (or does not exist); nothing about it is revealed. */
  session_disclosure_destination_unavailable: 409,
  /** ADR-0244 (14f): the message is itself a delivered excerpt; excerpts travel one hop. */
  session_disclosure_forwarding_refused: 409,
  /** ADR-0244 (14f): the turn's run already holds an allowance with other terms. */
  session_allowance_exists: 409,
  /** ADR-0244 (14f): the turn has ended; its run can no longer be granted an allowance. */
  session_allowance_turn_ended: 409,
  /** ADR-0244 (14f): every slot of the run's allowance is used. */
  session_creation_allowance_exhausted: 409,
  /** ADR-0244 (14f): the run's allowance expired. */
  session_creation_allowance_expired: 409,
  /** ADR-0244 (14f): the run's effect fence (stop, pause, cancellation, end) refused it. */
  session_creation_run_fenced: 409,
  /** ADR-0238 (23a): an input, employee, skill or task cannot be produced from now; nothing ran. */
  artifact_production_unavailable: 409,
  /** ADR-0238 (23a): the route the inputs or employee require has no qualified producer. */
  artifact_production_route_unqualified: 409,
  /** ADR-0238 (23a): the job does not accept this action in its current state. */
  artifact_production_inactive: 409,
  /** ADR-0224 addendum (07d): the session's MCP configuration ended; its tools cannot change. */
  session_mcp_selection_ended: 409,
  /** ADR-0243 (14e): the question or invocation was already decided; nothing changed. */
  session_decision_resolved: 409,
  /** ADR-0243 (14e): the request expired or its turn ended; nothing was decided or used. */
  session_decision_expired: 409,
  /** ADR-0243 (14e): the tool is not granted, or the revision is not the turn's; nothing asked. */
  session_invocation_unavailable: 409,
  /** ADR-0243 (14e): the invocation was not allowed (pending or denied); it must not run. */
  session_invocation_not_allowed: 409,
  /** ADR-0243 (14e): an allow applies once; this one was already used. */
  session_invocation_used: 409,
  /** ADR-0243 (14e): arguments, tool revision or authority changed; a new decision is needed. */
  session_invocation_changed: 409,
  /** ADR-0243 (14e): the turn's reviewed maximum charge is used up at effect time. */
  session_invocation_spend_exhausted: 409,
  /** ADR-0243 (14e): the backend running the command advertised no stop for it. */
  session_command_stop_unsupported: 409,
  /** ADR-0243 (14e): the command already ended; there is nothing to stop or end again. */
  session_command_terminal: 409,
  /** ADR-0243 (14e): a stop of this command was already requested. */
  session_command_stop_requested: 409,
  /** ADR-0243 (14e): a stop receipt for a command nobody asked to stop. */
  session_command_stop_not_requested: 409,
  /** ADR-0243 (14e): the instance id and generation are already registered for the run. */
  session_command_instance_taken: 409,
  conflict: 409,
  /** ADR-0168: the review a form was opened in is no longer the one the task is in (it ended,
   * or a later review began, even with the same reviewer); nothing was recorded. Listed before
   * precondition_failed so that a generic 412 still maps to precondition_failed. */
  review_changed: 412,
  /** ADR-0192: someone took or handed off the task since its coordinator was read (another
   * claim won); nothing was recorded. Listed before precondition_failed (see above). */
  task_coordinator_changed: 412,
  /** ADR-0231: what the routine would run changed since the preview being approved. Listed
   * before precondition_failed. */
  routine_preview_stale: 412,
  /** ADR-0231 addendum 2 (19c): the routine's terms revision changed since it was shown. Listed
   * before precondition_failed. */
  routine_terms_changed: 412,
  /** ADR-0233 (22c): someone saved a successor since the head the person edited; nothing was
   * saved. Listed before precondition_failed (see above). */
  artifact_edit_head_changed: 412,
  /** ADR-0233 (22d): the person's workbench layout changed since it was loaded; nothing was
   * changed. Listed before precondition_failed (see above). */
  artifact_workbench_layout_changed: 412,
  /** ADR-0237 (14c): what the turn's command would do changed since its review. Listed before
   * precondition_failed. */
  session_turn_preview_stale: 412,
  /** ADR-0245 (14g): the destination, audience or charge changed since the media was reviewed;
   * nothing was sent. Listed before precondition_failed. */
  session_media_consent_stale: 412,
  /** ADR-0242 (14d): the named turn is not the session's turn as the client saw it. Listed
   * before precondition_failed. */
  session_interjection_target_stale: 412,
  /** ADR-0238 (23a): what would be produced changed since the preview was reviewed. Listed
   * before precondition_failed. */
  artifact_production_preview_stale: 412,
  /** ADR-0224 addendum (07d): the grant, policy or discovery changed since the selection was
   * reviewed. Listed before precondition_failed. */
  session_mcp_selection_stale: 412,
  /** ADR-0243 (14e): the reviewed request digest is not the request's. Listed before
   * precondition_failed. */
  session_decision_stale: 412,
  /** ADR-0243 (14e): the command identity names another generation now. Listed before
   * precondition_failed. */
  session_command_generation_changed: 412,
  /** ADR-0244 (14f): what the fork would copy changed since its review. Listed before
   * precondition_failed. */
  session_fork_review_stale: 412,
  /** ADR-0244 (14f): the excerpt, destination or its people changed since the review. Listed
   * before precondition_failed. */
  session_disclosure_review_stale: 412,
  /** ADR-0244 (14f): the disclosure review expired before it was confirmed. Listed before
   * precondition_failed. */
  session_disclosure_review_expired: 412,
  precondition_failed: 412,
  /** ADR-0245 (14g): over the media size, dimension or duration bound. Listed before
   * payload_too_large. */
  session_media_too_large: 413,
  payload_too_large: 413,
  /** ADR-0234 (25): the registry's archive is not a readable ZIP of exactly one package. */
  skill_registry_archive_invalid: 422,
  idempotency_key_reuse: 422,
  /** ADR-0244 (14f): the excerpt is not exactly part of the message (or nothing of it is
   * shareable). */
  session_disclosure_excerpt_mismatch: 422,
  /** Two records that cannot be compared (e.g. deployments of different applications). */
  not_comparable: 422,
  /** ADR-0192: a task's coordinator must be an active owner, admin or member of the tenant. */
  coordinator_not_eligible: 422,
  /** A signal, change record or evidence of another application or environment (ADR-0064). */
  verification_out_of_scope: 422,
  /** ADR-0231: the local time occurs twice in the zone (DST fold); choose earlier or later. */
  routine_time_ambiguous: 422,
  /** ADR-0231: the local time does not occur in the zone (DST gap). */
  routine_time_nonexistent: 422,
  precondition_required: 428,
  rate_limited: 429,
  internal_error: 500,
  /** ADR-0234 (25): a registry redirect left its approved origin. Listed before
   * broker_upstream_failed so that a generic 502 still maps to broker_upstream_failed. */
  skill_registry_redirect_refused: 502,
  /** ADR-0234 (25): the registry's answer was malformed or exceeded its bound. */
  skill_registry_response_invalid: 502,
  /** ADR-0234 (25): the downloaded bytes are not the digest the registry lists. */
  skill_registry_digest_mismatch: 502,
  /** ADR-0207: the brokered call could not reach the service; the failure is recorded. */
  broker_upstream_failed: 502,
  /** The agent's private worker pool has not been seen recently (RUN-012). Listed before
   * not_ready so that a generic 503 still maps to not_ready. */
  pool_offline: 503,
  /** Browser push is off: the deployment has no VAPID keys (ADR-0058). Listed before not_ready
   * so that a generic 503 still maps to not_ready. */
  push_not_configured: 503,
  /** ADR-0234 (25): no qualified public skill registry is reachable. Listed before not_ready. */
  skill_registry_unavailable: 503,
  not_ready: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export class DomainError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly detail: string,
    readonly extra: Readonly<Record<string, unknown>> = {},
  ) {
    super(`${code}: ${detail}`);
    this.name = 'DomainError';
  }

  get status(): number {
    return ERROR_CODES[this.code];
  }
}
