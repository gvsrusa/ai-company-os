import { z } from 'zod';
import { createDocument, type ZodOpenApiOperationObject } from 'zod-openapi';

export type OpenApiDocument = ReturnType<typeof createDocument>;
import { ListQuery, Problem, Uuid } from './common.js';
import { RunnableWork, RunnableWorkQuery } from './runnable-work.js';
import {
  ProjectNextTask,
  ProjectNextTaskQuery,
  ProjectNextTaskUpdate,
} from './project-next-task.js';
import { TaskCoordinator, TaskCoordinatorUpdate } from './task-coordinator.js';
import { CompanyAdmission, CompanyAdmissionUpdate, StopReport } from './company-admission.js';
import { CompanyAdmissionLimits, CompanyAdmissionLimitsUpdate } from './admission-reservations.js';
import { AdmissionRequestStatus, RunAdmission } from './admission-status.js';
import { CompanyMonitor, MonitorRuleName, MonitorRuleUpdate } from './monitor.js';
import { RunReviewCreate, RunReviewList } from './run-reviews.js';
import {
  RunMandate,
  RunMandatePreview,
  RunMandateRenew,
  RunMandateRevoke,
  RunMandateTerms,
} from './run-mandates.js';
import {
  AgentServiceOwner,
  AgentServiceOwnerUpdate,
  BrokeredCallRequest,
  BrokeredCallResult,
  BrokerReceiptList,
  ConnectionDelegation,
  ConnectionDelegationCreate,
  ConnectionDelegationList,
  ConnectionDelegationPolicy,
  ConnectionDelegationPolicyUpdate,
  CredentialCoverage,
} from './credential-broker.js';
import {
  KnowledgeQuarantineCreate,
  KnowledgeQuarantineList,
  KnowledgeQuarantineView,
  ReflectionProposal,
  ReflectionProposalCreate,
  ReflectionProposalDecision,
  ReflectionProposalList,
} from './knowledge-quarantine.js';
import { RunnableBlockers, RunnableBlockersQuery } from './runnable-blockers.js';
import { RunFileStart } from './file-start.js';
import { FileStartAttempts, FileStartAttemptsQuery } from './file-start-attempts.js';
import { RunKnowledgeChanges } from './knowledge-changes.js';
import {
  KnowledgeAcceptedWork,
  KnowledgeAcceptedWorkQuery,
  KnowledgeAcceptedWorkReviewCreate,
  KnowledgeAcceptedWorkReviewResult,
  TaskKnowledgeOrigin,
} from './knowledge-accepted-work.js';
import {
  PublicationEvidenceAttach,
  RunPublicationCheck,
  RunPublicationChecks,
  TaskPublicationEvidence,
} from './publication-checks.js';
import {
  RunLeaseAttempts,
  WorkerPoolJobStopped,
  WorkerPoolJobStopRecorded,
} from './pool-attempts.js';
import { RunPoolTimeline } from './pool-timeline.js';
import { RunTrace } from './run-trace.js';
import { RuntimeExposure, RuntimeExposureQuery } from './runtime-inventory.js';
import {
  FileWriteSearchPage,
  FileWriteSearchQuery,
  RunFileCompareQuery,
  RunFileComparison,
  RunFilesQuery,
  RunFilesWritten,
} from './run-files.js';
import { ChangeReviewCreate, ChangeReviewResult, ChangesPage, ChangesQuery } from './changes.js';
import { CoworkRosterPage, CoworkRosterQuery } from './cowork-roster.js';
import {
  CriterionEvidence,
  CriterionEvidencePngQuery,
  CriterionEvidenceQuery,
} from './criterion-evidence.js';
import {
  ArtifactDerivative,
  ArtifactDerivativePage,
  ArtifactDerivativePageQuery,
  ArtifactDerivativeQuery,
} from './artifact-derivatives.js';
import {
  HtmlExcerptAttach,
  HtmlExcerptAttached,
  HtmlExcerptPreview,
  HtmlExcerptPreviewRequest,
  WorkbenchViewerDerivative,
  WorkbenchViewerPage,
  WorkbenchViewerProfile,
} from './workbench-viewers.js';
import {
  ArtifactProductionConfirm,
  ArtifactProductionPreview,
  ArtifactProductionReaderReceiptCreate,
  ArtifactProductionRequest,
} from './artifact-production.js';
import {
  DeckProductionConfirm,
  DeckProductionPreview,
  DeckProductionRequest,
  DeckReaderReceiptCreate,
} from './deck-production.js';
import {
  ImageProductionConfirm,
  ImageProductionOperations,
  ImageProductionPreview,
  ImageProductionRequest,
  ImageReaderReceiptCreate,
  ProductionJob,
  ProductionJobList,
} from './image-production.js';
import {
  ConversionProductionConfirm,
  ConversionProductionPreview,
  ConversionProductionRequest,
  ConversionReaderReceiptCreate,
} from './conversion-production.js';
import {
  WordProductionConfirm,
  WordProductionPreview,
  WordProductionRequest,
  WordReaderReceiptCreate,
} from './word-production.js';
import {
  ArtifactEditCompareQuery,
  ArtifactEditComparison,
  ArtifactEditContent,
  ArtifactEditDocument,
  ArtifactEditHeadChanged,
  ArtifactEditQuery,
  ArtifactEditSave,
  ArtifactEditSaved,
} from './artifact-edits.js';
import {
  ArtifactWorkbench,
  ArtifactWorkbenchDraft,
  ArtifactWorkbenchDraftWrite,
  ArtifactWorkbenchLayoutChanged,
  ArtifactWorkbenchRestore,
  ArtifactWorkbenchRestoreReceipt,
  ArtifactWorkbenchSnapshot,
  ArtifactWorkbenchSnapshotComparison,
  ArtifactWorkbenchSnapshotContent,
  ArtifactWorkbenchSnapshotCreate,
  ArtifactWorkbenchSnapshotList,
  ArtifactWorkbenchUpdate,
} from './artifact-workbench.js';
import { EmployeeMcpGrantUpdate, EmployeeMcpGrantView } from './employee-mcp-grants.js';
import {
  AssistantDuplicate,
  AssistantDuplicateReceipt,
  AssistantOrderUpdate,
  AssistantSettings,
  AssistantSettingsList,
  AssistantSettingsUpdate,
  PickerDefaultsQuery,
  PickerDefaultsUpdate,
  ResolvedPickerDefaults,
} from './assistant-defaults.js';
import {
  AssistantProposal,
  AssistantProposalCreate,
  AssistantProposalReject,
  AssistantProposalRefresh,
  RoleplayCardPreview,
  RoleplayCardPreviewCreate,
} from './assistant-proposals.js';
import {
  McpConfigIntakeOptIn,
  McpConfigIntakeOptInResult,
  McpConfigReceipt,
  McpConfigReport,
  McpConnectionOAuth,
  McpIntakeApply,
  McpIntakeApplyReceipt,
  McpIntakePreviewRequest,
  McpIntakeReview,
  McpIntakeSources,
  McpOAuthCallback,
  McpOAuthGranted,
  McpOAuthStart,
  McpOAuthState,
  McpRevocationResult,
} from './mcp-intake.js';
import {
  RunSkillReceipt,
  SkillActivation,
  SkillActivationQuery,
  SkillAssignment,
  SkillAssignmentUpdate,
  SkillCatalog,
  SkillCatalogQuery,
  SkillDetail,
  SkillImport,
  SkillInstall,
  SkillInstallReceipt,
  SkillKey,
  SkillPreview,
  SkillReview,
  SkillRevocationCreate,
  SkillRevocationReceipt,
  SkillTaskExclusions,
} from './skill-versions.js';
import {
  SkillRegistryIntake,
  SkillRegistryIntakeCreate,
  SkillRegistryPackage,
  SkillRegistrySearch,
  SkillRegistrySearchQuery,
  SkillRegistryVersionsQuery,
} from './skill-registry.js';
import {
  PlanDraftSkillReceipt,
  SkillIntake,
  SkillIntakeCreate,
  SkillIntakeInstallReceipt,
  SkillIntakeItemDetail,
  SkillIntakeSelection,
  SkillRevocationBatch,
  SkillRevocationBatchCreate,
  SkillRevocationImpact,
  SkillRevocationSet,
  SkillUsedBy,
  SkillVersionFile,
  SkillVersionFileQuery,
} from './skill-intake.js';
import {
  SkillChatDraft,
  SkillChatDraftCreate,
  SkillChatDraftEdit,
  SkillChatDraftList,
  SkillChatDraftPreview,
  SkillChatDraftSelection,
  SkillChatDraftSubmission,
  SkillChatDraftSubmit,
} from './skill-chat-drafts.js';
import {
  ModelRouteVerificationList,
  ModelRouteVerificationRequest,
  ModelRouteVerificationResult,
} from './model-route-verification.js';
import {
  ModelCapabilityDeclaration,
  ModelCapabilityDeclarationInput,
  ModelCapabilityList,
  ModelQualificationRequest,
  ModelQualificationResult,
} from './model-capabilities.js';
import {
  ModelKeyAttempt,
  ModelKeyBatch,
  ModelKeyBatchRequest,
  ModelKeyGroup,
  ModelKeyGroupInput,
  ModelKeyGroupList,
} from './model-key-groups.js';
import {
  FolderReadAnswer,
  FolderReadFailure,
  FolderReadLease,
  FolderReadLeaseRequest,
  FolderReadRenew,
  FolderReadRequest,
  FolderReadResult,
  FolderRootList,
  FolderRootRegistered,
  FolderRootRegistration,
  ProjectFolderGrant,
  ProjectFolderGrantList,
  ProjectFolderGrantUpdate,
  TaskFolderPin,
  TaskFolderPinCreate,
  TaskFolderPinList,
} from './folder-grants.js';
import {
  FileBatch,
  FileBatchAnswer,
  FileBatchCreate,
  FileBatchEmpty,
  FileBatchFailure,
  FileBatchLease,
  FileBatchLeaseRequest,
  FileBatchList,
  FileBatchPublish,
  FileBatchReceiptAck,
  FileBatchReceiptReport,
  FileBatchRenew,
  FileBatchRenewed,
  FolderWriteGrant,
  FolderWriteGrantUpdate,
  FolderWriteOptIn,
  FolderWriteOptInResult,
  FolderWriteSettings,
} from './file-batches.js';
import {
  FileDuplicateCleanup,
  FileDuplicateCleanupConfirm,
  FileDuplicateCleanupPreview,
  FileDuplicateCleanupRequest,
  FileDuplicateScan,
  FileDuplicateScanCreate,
  FileDuplicateScanFailure,
  FileDuplicateScanLease,
  FileDuplicateScanRenew,
  FileDuplicateScanRenewed,
  FileDuplicateScanResult,
} from './file-duplicates.js';
import {
  GitChangeConfirm,
  GitChangePreview,
  GitChangeRequest,
  GitIndexAttempt,
  GitIndexFailure,
  GitIndexLease,
  GitIndexRenew,
  GitIndexRenewed,
  GitIndexResult,
  GitInspectionCreate,
} from './git-changes.js';
import {
  FolderBatchStaged,
  FolderCapabilitiesRecorded,
  FolderCapabilitiesReport,
  FolderExplorer,
  FolderExplorerQuery,
  FolderIntake,
  FolderIntakeAnswer,
  FolderIntakeCreate,
  FolderIntakeEmpty,
  FolderIntakeFailure,
  FolderIntakeLease,
  FolderIntakeLeaseRequest,
  FolderIntakePreview,
  FolderIntakePreviewRequest,
  FolderIntakeRenew,
  FolderIntakeRenewed,
  FolderIntakeSave,
  FolderIntakeTransfer,
  FolderTransferCreate,
} from './folder-intake.js';
import { CoworkWorkPage, CoworkWorkQuery } from './cowork-work.js';
import {
  CoworkSessionCreate,
  CoworkSessionCreated,
  CoworkSessionDetail,
  SessionAppend,
  SessionAppended,
  SessionDraft,
  SessionDraftSave,
  SessionMessagePage,
  SessionMessagesQuery,
  SessionRecent,
  SessionRecentQuery,
} from './cowork-sessions.js';
import {
  SessionGroupCreate,
  SessionGroupCreated,
  SessionGroup,
  SessionGroupUpdate,
  SessionHistory,
  SessionHistoryQuery,
  SessionLifecyclePreview,
  SessionLifecyclePreviewRequest,
  SessionLifecycleRequest,
  SessionLifecycleResult,
  SessionMessageWindow,
  SessionParticipantPut,
  SessionPins,
  SessionPinsUpdate,
  SessionReadPosition,
  SessionReadPositionUpdate,
  SessionRename,
  SessionSearchPage,
  SessionSearchQuery,
  SessionSharing,
  SessionWindowQuery,
} from './session-history.js';
import {
  SessionTurnList,
  TurnActions,
  TurnCreate,
  TurnCreated,
  TurnDetail,
  TurnEventPage,
  TurnEventsQuery,
  TurnPreview,
  TurnPreviewRequest,
} from './session-turns.js';
import { TurnUsage } from './session-usage.js';
import {
  CommandStopRequest,
  DecisionOutcome,
  InvocationDecision,
  QuestionAnswer,
  QuestionDecline,
  SessionCommandReceipt,
  SessionCommandRecord,
  SessionCommandRegister,
  SessionCommandStops,
  SessionDecisionAsk,
  SessionDecisionRequestState,
  SessionInvocationUse,
  SessionInvocationUsed,
  TurnDecisions,
} from './session-command-decisions.js';
import {
  SessionMedia,
  SessionMediaDisposed,
  SessionMediaIntake,
  SessionMediaList,
  SessionMediaPreview,
  SessionMediaPreviewRequest,
  SessionMediaSend,
  SessionMediaSent,
  SessionMediaTranscription,
  SessionMediaTranscriptionRequest,
} from './session-media.js';
import {
  SessionMcpCleanupReceipt,
  SessionMcpCleanupRequest,
  SessionMcpSelectionUpdate,
  SessionMcpSelectionView,
} from './session-mcp-selection.js';
import {
  DraftQueue,
  DraftQueueCreate,
  DraftQueueOrder,
  DraftQueueSubmit,
  DraftQueueUpdate,
  InterjectionCreate,
  QueuedDraftResult,
  RunInterjectionAcknowledge,
  RunInterjectionAcknowledgement,
  RunInterjectionList,
} from './session-draft-queue.js';
import {
  AgentSessionCreate,
  AgentSessionCreated,
  Disclosure,
  DisclosureCreate,
  DisclosureCreated,
  DisclosurePreview,
  DisclosurePreviewRequest,
  ForkCreate,
  ForkCreated,
  ForkPreview,
  ForkPreviewRequest,
  SessionAllowanceCreate,
  SessionAllowanceView,
  SessionLineage,
} from './session-lineage.js';
import { TeamBoard, TeamBoardQuery } from './team-board.js';
import {
  BrowserSession,
  BrowserSessionClear,
  BrowserSessionControl,
  BrowserSessionCreate,
  BrowserSessionNavigate,
  BrowserSessionStop,
  RunBrowserSessions,
} from './browser-sessions.js';
import {
  AnyChannelBinding,
  ChannelBindingConfirm,
  ChannelBindingDisconnect,
  ChannelBindingDisconnected,
  ChannelChallengeView,
  ChannelChallengeCreate,
  ChannelChallengeCreated,
  ChannelDeliveryList,
  ChannelDeliveryPass,
  ChannelDraft,
  ChannelHandoff,
  ChannelHandoffCreate,
  ChannelHandoffRedeem,
  ChannelHandoffRedeemed,
  TelegramBotConfigure,
  TelegramChannelSetup,
  TelegramWebhookAck,
} from './channel-bindings.js';
import {
  ChannelPairingApprove,
  ChannelPairingApproved,
  ChannelPairingOverview,
  ChannelPairingReject,
  ChannelPairingRejected,
  ChannelProviderTest,
  ChannelProviderTestRun,
  ChannelReturnConfirm,
  ChannelReturnDecided,
  ChannelReturnPass,
  ChannelReturnPreview,
  ChannelReturnReject,
  ChannelReturnRequest,
  ChannelReturnSourceList,
} from './channel-pairing.js';
import {
  ChannelAccountConfigure,
  ChannelAdapterChallengeCreate,
  ChannelAdapterChallengeCreated,
  ChannelAdapterOverview,
  ChannelAdapterProvider,
  ChannelAdapterTest,
  ChannelAdapterTestRun,
  ChannelIngressAck,
} from './channel-adapters.js';
import {
  FeedbackOverview,
  FeedbackPreview,
  FeedbackReconcile,
  FeedbackReport,
  FeedbackReportCreate,
  FeedbackReportEdit,
  FeedbackRevision,
  FeedbackScreenshotPut,
  FeedbackSubmit,
  SupportDestinationConfigure,
} from './feedback.js';
import {
  TeamMailMailbox,
  TeamMailMailboxQuery,
  TeamMailMessage,
  TeamMailRevoke,
  TeamMailRunSend,
  TeamMailSend,
} from './team-mail.js';
import {
  TeamAssignment,
  TeamAssignmentAdmit,
  TeamAssignmentAggregate,
  TeamAssignmentAggregateReview,
  TeamAssignmentBindRun,
  TeamAssignmentBoard,
  TeamAssignmentPropose,
  TeamAssignmentQuery,
  TeamAssignmentReconcile,
  TeamAssignmentReconciliation,
  TeamAssignmentRemove,
  TeamAssignmentResolution,
  TeamAssignmentResolve,
  TeamAssignmentResult,
  TeamAssignmentResultStage,
  TeamAssignmentReview,
  TeamAssignmentRunPropose,
} from './team-assignments.js';
import {
  Team,
  TeamCreate,
  TeamList,
  TeamQuery,
  TeamSeatAdd,
  TeamSeatControl,
  TeamSeatControlReceipt,
  TeamSeatUpdate,
  TeamUpdate,
} from './team-seats.js';
import {
  ComparisonAttemptEvidence,
  ComparisonGroup,
  ComparisonGroupCreate,
  ComparisonGroupList,
  ComparisonGroupPreview,
  ComparisonGroupPreviewRequest,
  ComparisonSelect,
  ComparisonStop,
} from './comparison-groups.js';
import {
  CoworkNotificationPreferences,
  CoworkNotificationPreferencesUpdate,
  DeviceTestRequest,
  DeviceTestResult,
} from './notification-preferences.js';
import {
  OneShotRoutine,
  OneShotRoutineApproval,
  OneShotRoutineList,
  OneShotRoutinePreview,
  OneShotRoutineTerms,
} from './oneshot-routines.js';
import {
  RecurringDraftApproval,
  RecurringResumePreview,
  RecurringRoutine,
  RecurringRoutineApproval,
  RecurringRoutineList,
  RecurringRoutinePreview,
  RecurringRoutineProposal,
  RecurringRoutineResume,
  RecurringRoutineTerms,
} from './routine-recurrence.js';
import {
  ConversationRoutineList,
  RoutineDraftApproval,
  RoutineDraftPreview,
  RoutineDraftTerms,
  RoutineOccurrencePage,
  RoutinePresetList,
  RoutineRunNow,
  RoutineRunNowResult,
} from './routine-presets.js';
import {
  CliInventoryReceipt,
  CliInventoryReport,
  InstallationCliInventory,
} from './cli-inventory.js';
import {
  HarnessAttempt,
  HarnessAttemptRequest,
  HarnessTupleRevocation,
  HarnessTupleRevocationRequest,
  InstallationHarnessCertification,
} from './harness-certification.js';
import {
  AcpHandshakeAttempt,
  AcpHandshakeAttemptRequest,
  AcpRegistration,
  AcpRegistrationCreate,
  AcpRegistrationPreview,
  AcpRegistrationPreviewRequest,
  AcpRegistrationRepair,
  AcpRegistrationRevocation,
  AcpRegistrationRevocationRequest,
  AcpResolutionRecorded,
  AcpResolutionReport,
  AcpWorkerRegistrations,
  InstallationAcpRegistrations,
} from './acp-registration.js';
import {
  GatewayClaim,
  GatewayClaimed,
  GatewayConnectionObservation,
  GatewayConnectionRecorded,
  GatewayModeTest,
  GatewayModeTestRequest,
  GatewayPairingIssued,
  GatewayPairingRequest,
  GatewayPeer,
  GatewayRevocation,
  GatewayRevocationRequest,
  GatewayWorkerRoutes,
  InstallationGateways,
} from './gateway-pairing.js';
import { RunWebRetrievalDetail, RunWebRetrievals } from './web-retrieval.js';
import {
  RunAbandonmentReview,
  RunAbandonment,
  RunAbandonRequest,
  RunOutcomeCheck,
} from './run-outcome.js';
import { ReviewerAssignment, ReviewerCandidates } from './review-assignment.js';
import {
  ReviewQuestion,
  ReviewQuestionAnswer,
  ReviewQuestionCreate,
  ReviewQuestionList,
  ReviewQuestionWithdraw,
  ReviewQuestionRedirect,
  ReviewQuestionReturn,
  ReviewQuestionSearchPage,
  ReviewQuestionSearchQuery,
  ReviewAnswerSeen,
  ReviewAnswerRead,
} from './review-questions.js';
import { TaskListQuery } from './task-list.js';
import {
  ChangeRecord,
  ChangeRecordCreate,
  ChangeRecordList,
  ChangeRecordRollback,
  ChangeRecordVerify,
  OnCallUpdate,
  OperationsSettings,
  OperationsSettingsUpdate,
  PolicyAttestation,
  PolicyAttestationCreate,
  PolicyAttestationList,
  SecurityAlertSyncResult,
  ServiceOwner,
  ServiceOwnershipList,
  Signal,
  SignalClose,
  SignalCreate,
  SignalDetail,
  SignalIntake,
  SignalList,
  SignalQuery,
  SignalSource,
  SignalSourceCreate,
  SignalSourceList,
  SignalTriage,
  SignalWebhookBody,
} from './signals.js';
import {
  BlueprintApply,
  BlueprintCapture,
  BlueprintCreate,
  Blueprint,
  BlueprintDetail,
  BlueprintList,
  BlueprintPlan,
  BlueprintVersion,
  BlueprintVersionSummary,
} from './blueprints.js';
import {
  RoleHireCreate,
  RoleHirePreview,
  RoleHirePreviewQuery,
  RoleHireReceipt,
} from './role-hire.js';
import { RoleQualificationList } from './role-qualification.js';
import {
  TrackerConflict,
  TrackerConflictList,
  TrackerConflictResolve,
  TrackerLink,
  TrackerLinkCreate,
  TrackerLinkUpdate,
  TrackerSyncResult,
} from './trackers.js';
import {
  Invitation,
  InvitationCreate,
  InvitationCreated,
  InvitationList,
  InvitationListQuery,
  InvitationRedeem,
  InvitationRedeemed,
  Me,
  Member,
  MemberList,
  MemberSuspend,
  MemberSuspensionImpact,
  MemberReinstate,
  MemberReinstatementImpact,
} from './identity.js';
import { Tenant, TenantCreate } from './tenants.js';
import { TenantSecret, TenantSecretList, TenantSecretName, TenantSecretPut } from './secrets.js';
import {
  DesignImplReview,
  DesignImplReviewCreate,
  DesignImplReviewDecision,
  DesignSystem,
  DesignSystemCreate,
  DesignSystemDetail,
  DesignSystemList,
  DesignSystemVersion,
  DesignSystemVersionCreate,
  MemberDesignRolesUpdate,
  ProjectDesignSystem,
  ProjectDesignSystemUpdate,
} from './design-system.js';
import {
  KnowledgeCreate,
  KnowledgeIngestFailureList,
  KnowledgeSummaryRebuildResult,
  KnowledgeIngestFailureQuery,
  KnowledgeInvalidate,
  KnowledgeItem,
  KnowledgeSearchQuery,
  KnowledgeSearchResult,
  KnowledgeUpdate,
  KnowledgeReceiptsQuery,
  KnowledgeVersionReceipts,
  RunKnowledgeReceived,
} from './knowledge.js';
import {
  AssetGraph,
  AssetGraphQuery,
  AssetRelation,
  AssetRelationCreate,
  AssetType,
} from './assets.js';
import {
  AccessGrant,
  AccessGrantDecision,
  AccessGrantList,
  AccessGrantRequest,
  CapabilityAction,
  CapabilityConsolidate,
  CapabilityQueue,
  CapabilityRequest,
  CapabilityRequestCreate,
  CapabilityRequestList,
  CapabilityQuestion,
  CapabilityQuestionAssign,
  CapabilitySchedule,
  ConsumerMigrationComplete,
  ConsumerMigrationUpdate,
  InterfaceVersionDeprecate,
  InterfaceVersionRetire,
  MigrationPlan,
  MigrationPlanApprove,
  ReuseCandidateList,
  ReuseProposal,
  ReuseProposalCreate,
  ReuseProposalList,
  VersionDeprecation,
  ChangeProposal,
  ChangeProposalCreate,
  ChangeProposalDecision,
  ChangeProposalList,
  ChangeSimulation,
  ChangeSimulationRequest,
  ConsumerVerification,
  Escalation,
  ProviderDelivery,
  ServiceCredential,
  ServiceCredentialCreate,
  ServiceCredentialIssued,
  ServiceCredentialList,
  ServiceToken,
  ServiceTokenRequest,
} from './reuse.js';
import {
  ApprovalDecisionCreate,
  ApprovalRevoke,
  ApprovalPolicy,
  ApprovalPolicyList,
  ApprovalPolicyUpdate,
  ApprovalRequest,
  ApprovalRequestCreate,
  ApprovalRequestList,
  ApprovalRequestQuery,
  DeploymentLiveRelease,
} from './approvals.js';
import {
  ApprovalList,
  AuditEventPage,
  DriftFinding,
  DriftFindingList,
  DriftFindingQuery,
  DriftFindingResolve,
  OperationsSummary,
  ReconciliationResult,
  ReconciliationRunList,
  ReconciliationSchedule,
  ReconciliationScheduleUpdate,
  DeliveryCost,
  DeliveryCostQuery,
  MonthlyUsage,
  ProjectSpendTarget,
  SpendTargetUpdate,
  ProjectSpendLimit,
  SpendLimitUpdate,
  SpendReconciliation,
  SpendReconciliationPreview,
  SpendReconciliationRequest,
  OutstandingHoldPage,
  OutstandingHoldsQuery,
  LedgerWorkerAvailability,
  UsageQuery,
  WorkQueuePage,
  WorkQueueQuery,
} from './operations.js';
import { Company, CompanyCreate, CompanyPage, CompanyUpdate } from './companies.js';
import { Project, ProjectCreate, ProjectPage, ProjectUpdate } from './projects.js';
import {
  BlockerImpact,
  CodingSetup,
  CodingSetupQuery,
  Objective,
  ObjectiveCreate,
  ObjectiveDetail,
  ObjectiveList,
  ObjectiveUpdate,
  ProjectDashboard,
  Requirement,
  RequirementCreate,
  RequirementLink,
  RequirementLinkCreate,
  RequirementLinkCandidatePage,
  RequirementLinkCandidateQuery,
  RequirementList,
  RequirementTrace,
  RequirementUpdate,
  RequirementSupersede,
  RequirementSupersedeResult,
  RequirementCarryForward,
  RequirementCarryForwardCreate,
  TaskFollowUp,
  TaskFollowUpCreate,
  TaskDependency,
  TaskDependencyCreate,
  TimelinePage,
} from './work.js';
import { FirstDeliverableQuery, FirstDeliverableResume } from './first-deliverable.js';
import {
  PlanDraft,
  PlanDraftCreate,
  PlanDraftLaunch,
  PlanDraftLaunchResult,
  PlanDraftLaunchView,
  PlanDraftList,
  PlanDraftUpdate,
  PlanDraftCancel,
  PlanDraftQueueDismiss,
  PlanDraftQueueDismissal,
  PlanDraftRetry,
  PlanDraftSuccessorRemap,
  PlanLaunchPreview,
  PlanLaunchPreviewQuery,
  PlanReview,
  PlanReviewHandoff,
  PlanReviewAnswer,
  PlanDraftObjectiveConfirm,
  PlanDraftPreview,
  PlanDraftPreviewQuery,
} from './planning.js';
import {
  Connection,
  ConnectionCreate,
  ConnectionList,
  ConnectionQuery,
  ConnectionQueryResult,
  ConnectionToolPolicy,
  DataExportRequest,
  EventDeliveryList,
  EventRedelivery,
  EventRedeliveryCreate,
  EventSubscription,
  EventSubscriptionCreate,
  EventSubscriptionList,
  DesignBrief,
  DesignBriefCreate,
  DesignBriefDetail,
  DesignBriefList,
  DesignConcept,
  DesignConceptSubmit,
  DesignReview,
  DesignReviewCreate,
  PullRequest,
  PullRequestImpactCheck,
  PullRequestImpactCheckCreate,
  PullRequestImpactCheckLatest,
  RepositoryVerify,
  TaskEvidence,
} from './engineering.js';
import {
  ContractEvidence,
  ContractEvidenceException,
  ContractEvidenceExceptionCreate,
  RepositoryMergePolicy,
  RepositoryMergePolicyUpdate,
} from './contract-evidence.js';
import {
  RepositoryCheckPolicy,
  RepositoryCheckPolicyUpdate,
  RequiredChecksState,
} from './required-checks.js';
import { MergeCompletion, RepositoryMergeMode, RepositoryMergeModeUpdate } from './merge-mode.js';
import {
  RepositoryTestProfile,
  RepositoryTestProfileUpdate,
  RunContinuation,
} from './test-profiles.js';
import {
  BaselineCheck,
  BaselineCheckRecover,
  BaselineCheckRecovery,
  BaselineCheckRequest,
  BaselineCheckSelection,
} from './baseline-checks.js';
import {
  Agent,
  AgentCreate,
  AgentList,
  AgentRun,
  AgentRunHistory,
  AgentUpdate,
  ExecutionPolicy,
  ExecutionPolicyUpdate,
  RunEventList,
  RunEvidence,
  RunPreview,
  RunPreviewQuery,
  RunStart,
  Task,
  TaskCreate,
  TaskDetail,
  TaskPage,
  TaskTransitionRequest,
  TaskTransitionResult,
  TaskUpdate,
  RunIntent,
  RunIntentPut,
  RunIntentRenew,
  RunReviewFeedback,
  RunBrief,
} from './runtime.js';
import {
  ModelEndpoint,
  ModelEndpointCreate,
  ModelEndpointList,
  ModelEndpointUpdate,
} from './models.js';
import {
  WorkerPool,
  WorkerPoolCreate,
  WorkerPoolHeartbeat,
  WorkerPoolHeartbeatResult,
  WorkerInstallation,
  WorkerInstallationChallenge,
  WorkerInstallationCredential,
  WorkerInstallationCredentialRequest,
  WorkerInstallationEnroll,
  WorkerInstallationEnrolled,
  WorkerInstallationList,
  WorkerPoolAccessUpdate,
  WorkerPoolIssued,
  WorkerPoolJob,
  WorkerPoolJobFailure,
  WorkerPoolJobRenew,
  WorkerPoolJobRenewed,
  WorkerPoolJobResult,
  WorkerPoolLease,
  WorkerPoolList,
} from './pools.js';
import {
  ApplicationCreate,
  ApplicationDetail,
  ApplicationListQuery,
  ApplicationPage,
  ApplicationUpdate,
  CatalogSearchResult,
  DataAsset,
  DataAssetCreate,
  Department,
  DepartmentCreate,
  DepartmentList,
  DepartmentUpdate,
  DependencyDeclare,
  DependencyEdge,
  Interface,
  InterfaceCreate,
  InterfaceDetail,
  InterfaceSourceUpdate,
  InterfaceVersion,
  InterfaceVersionDetail,
  InterfaceVersionPublish,
  Application,
  Product,
  ProductCreate,
  ProductPage,
  Repository,
  RepositoryRegister,
} from './catalog.js';
import {
  Build,
  BuildCreate,
  BuildList,
  BuildSyncResult,
  CiHistoryLoadList,
  CiHistoryLoadResult,
  StagingPromotionCreate,
  ApplicationReleasePolicy,
  ApplicationReleasePolicyUpdate,
  Deployment,
  DeploymentAbandon,
  DeploymentCreate,
  DeploymentList,
  DeploymentQuery,
  DeploymentReport,
  DeploymentTrace,
  DeploymentComparison,
  DeploymentCompareQuery,
  DeploymentUpdate,
  DeploymentRestoreCandidates,
  ReleaseOverviewPage,
  DeploymentVerification,
  DeploymentVerificationLinkCreate,
  DeploymentVerificationLinkWithdraw,
  DeploymentCheckCreate,
  DeploymentCheckRemediationCreate,
  DeploymentCheckRollbackCreate,
} from './releases.js';
import {
  ProjectRequirementSearchPage,
  ProjectRequirementSearchQuery,
  RunSearchQuery,
  SearchPage,
  SearchQuery,
  SignalSearchQuery,
} from './search.js';
import { TaskDependencyCandidatePage, TaskDependencyCandidateQuery } from './dependencies.js';
import {
  PushDeliveryAction,
  PushDeliveryPage,
  PushSubscription,
  PushSubscriptionCreate,
  PushSubscriptionList,
  PushSubscriptionUpdate,
  PushSubscriptionPause,
} from './notifications.js';

const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });
const problem = (description: string) => ({
  description,
  content: { 'application/problem+json': { schema: Problem } },
});
const errors = {
  '400': problem('Validation failed'),
  '401': problem('Unauthenticated'),
  '403': problem('Forbidden'),
  '404': problem('Not found or not disclosed'),
};
const tenantHeader = z.object({
  'x-tenant-id': Uuid.meta({ description: 'Selected tenant; verified against active membership' }),
});
const idempotencyHeader = z.object({
  'idempotency-key': z.string().min(8).max(128).optional(),
});
const etag = {
  ETag: { schema: { type: 'string' as const }, description: 'Quoted record version' },
};

/** Single source of truth for the public M1 route surface (express-style paths). */
export const API_ROUTES = [
  ['get', '/v1/me'],
  ['get', '/v1/me/push-subscriptions'],
  ['post', '/v1/me/push-subscriptions'],
  ['patch', '/v1/me/push-subscriptions/:subscriptionId'],
  ['delete', '/v1/me/push-subscriptions/:subscriptionId'],
  ['get', '/v1/me/push-subscriptions/:subscriptionId/deliveries'],
  ['get', '/v1/me/push-subscriptions/:subscriptionId/deliveries/:deliveryId/action'],
  // ADR-0193: pause one of the caller's browsers until a chosen time, or resume it now.
  ['put', '/v1/me/push-subscriptions/:subscriptionId/pause'],
  ['delete', '/v1/me/push-subscriptions/:subscriptionId/pause'],
  // ADR-0247 (Cowork 19d): per-device Cowork event choices and an owner-triggered device test.
  ['get', '/v1/me/push-subscriptions/:subscriptionId/cowork-preferences'],
  ['put', '/v1/me/push-subscriptions/:subscriptionId/cowork-preferences'],
  ['post', '/v1/me/push-subscriptions/:subscriptionId/cowork-preferences/test'],
  ['post', '/v1/tenants'],
  ['get', '/v1/tenants/:tenantId'],
  ['post', '/v1/tenants/:tenantId/companies'],
  ['get', '/v1/tenants/:tenantId/companies'],
  ['get', '/v1/companies/:companyId'],
  ['patch', '/v1/companies/:companyId'],
  ['post', '/v1/companies/:companyId/projects'],
  ['get', '/v1/companies/:companyId/projects'],
  ['get', '/v1/projects/:projectId'],
  ['get', '/health/live'],
  ['post', '/v1/companies/:companyId/departments'],
  ['get', '/v1/companies/:companyId/departments'],
  ['post', '/v1/companies/:companyId/products'],
  ['get', '/v1/companies/:companyId/products'],
  ['get', '/v1/products/:productId'],
  ['post', '/v1/companies/:companyId/applications'],
  ['get', '/v1/companies/:companyId/applications'],
  ['get', '/v1/applications/:applicationId'],
  ['post', '/v1/applications/:applicationId/repositories'],
  ['post', '/v1/applications/:applicationId/interfaces'],
  ['post', '/v1/applications/:applicationId/data-assets'],
  ['post', '/v1/applications/:applicationId/dependencies'],
  ['get', '/v1/interfaces/:interfaceId'],
  ['post', '/v1/interfaces/:interfaceId/versions'],
  ['get', '/v1/interface-versions/:versionId'],
  ['get', '/v1/companies/:companyId/catalog/search'],
  ['post', '/v1/companies/:companyId/agents'],
  ['get', '/v1/companies/:companyId/agents'],
  ['get', '/v1/agents/:agentId'],
  ['get', '/v1/agents/:agentId/runs'],
  // Cowork 02: the company roster (working now, waiting for a person, eligible to start).
  ['get', '/v1/companies/:companyId/cowork/roster'],
  // Cowork 07b: one employee's grant to one MCP server.
  ['get', '/v1/agents/:agentId/mcp-grants/:connectionId'],
  ['put', '/v1/agents/:agentId/mcp-grants/:connectionId'],
  // Cowork 07c (ADR-0224): MCP intake, connection-bound OAuth and revocation.
  ['post', '/v1/companies/:companyId/mcp-intake/preview'],
  ['get', '/v1/companies/:companyId/mcp-intake/sources'],
  ['get', '/v1/companies/:companyId/mcp-intake/:reviewId'],
  ['post', '/v1/companies/:companyId/mcp-intake/:reviewId/apply'],
  ['get', '/v1/connections/:connectionId/oauth'],
  ['post', '/v1/connections/:connectionId/oauth/start'],
  ['post', '/v1/connections/:connectionId/oauth/callback'],
  ['post', '/v1/connections/:connectionId/oauth/revoke'],
  ['put', '/v1/worker-pools/:poolId/installations/:installationId/mcp-config-intake'],
  ['post', '/v1/worker-pools/installations/:installationId/mcp-config'],
  // Cowork 05b (ADR-0222): installed assistant settings, order, duplicates and picker defaults.
  ['get', '/v1/agents/:agentId/assistant-settings'],
  ['patch', '/v1/agents/:agentId/assistant-settings'],
  ['get', '/v1/companies/:companyId/assistant-settings'],
  ['put', '/v1/companies/:companyId/assistant-order'],
  ['post', '/v1/agents/:agentId/duplicates'],
  ['get', '/v1/companies/:companyId/assistant-defaults'],
  ['put', '/v1/companies/:companyId/assistant-defaults'],
  // Cowork 05c (ADR-0240): contextual assistant proposals and roleplay card previews.
  ['post', '/v1/companies/:companyId/assistant-proposals'],
  ['get', '/v1/companies/:companyId/assistant-proposals/:proposalId'],
  ['post', '/v1/companies/:companyId/assistant-proposals/:proposalId/reject'],
  ['post', '/v1/companies/:companyId/assistant-proposals/:proposalId/refresh'],
  ['post', '/v1/companies/:companyId/roleplay-card-previews'],
  // Cowork 06 (ADR-0223): versioned skills, their installation, assignment, exclusion and receipts.
  ['get', '/v1/companies/:companyId/skills'],
  ['get', '/v1/companies/:companyId/skills/:key'],
  ['post', '/v1/companies/:companyId/skill-previews'],
  ['post', '/v1/companies/:companyId/skill-installations'],
  ['post', '/v1/companies/:companyId/skills/:key/approvals'],
  ['post', '/v1/companies/:companyId/skills/:key/revocations'],
  ['put', '/v1/agents/:agentId/skills/:key'],
  ['get', '/v1/agents/:agentId/skill-activation'],
  ['put', '/v1/tasks/:taskId/skill-exclusions/:key'],
  ['delete', '/v1/tasks/:taskId/skill-exclusions/:key'],
  ['get', '/v1/runs/:runId/skills'],
  // Cowork 06b (ADR-0223 addendum): package intake, used-by, exact files and batch revocation.
  ['post', '/v1/companies/:companyId/skill-intakes'],
  ['get', '/v1/companies/:companyId/skill-intakes/:intakeId'],
  ['get', '/v1/companies/:companyId/skill-intakes/:intakeId/items/:itemId'],
  ['post', '/v1/companies/:companyId/skill-intakes/:intakeId/installations'],
  ['get', '/v1/companies/:companyId/skills/:key/used-by'],
  ['get', '/v1/companies/:companyId/skill-versions/:versionId/files'],
  ['post', '/v1/companies/:companyId/skill-revocation-previews'],
  ['post', '/v1/companies/:companyId/skill-revocation-batches'],
  ['get', '/v1/plan-drafts/:draftId/skills'],
  // Cowork 06c (ADR-0223): draft or revise a skill from selected conversation history.
  ['post', '/v1/cowork-sessions/:sessionId/skill-drafts/preview'],
  ['post', '/v1/cowork-sessions/:sessionId/skill-drafts'],
  ['get', '/v1/companies/:companyId/skill-drafts'],
  ['get', '/v1/companies/:companyId/skill-drafts/:draftId'],
  ['patch', '/v1/companies/:companyId/skill-drafts/:draftId'],
  ['post', '/v1/companies/:companyId/skill-drafts/:draftId/submit'],
  // Cowork 25 (ADR-0234): read-only public skill registry search, versions and import.
  ['get', '/v1/companies/:companyId/skill-registry/search'],
  ['get', '/v1/companies/:companyId/skill-registry/versions'],
  ['post', '/v1/companies/:companyId/skill-registry/intakes'],
  ['get', '/v1/companies/:companyId/skill-registry/intakes/:intakeId'],
  ['get', '/v1/companies/:companyId/execution-policy'],
  ['put', '/v1/companies/:companyId/execution-policy'],
  ['post', '/v1/companies/:companyId/model-endpoints'],
  ['get', '/v1/companies/:companyId/model-endpoints'],
  ['get', '/v1/model-endpoints/:endpointId'],
  ['patch', '/v1/model-endpoints/:endpointId'],
  // Cowork 07a: verify a configured model route (metadata only) and read its receipts.
  ['post', '/v1/companies/:companyId/model-route-verifications'],
  ['get', '/v1/companies/:companyId/model-route-verifications'],
  // Cowork 08 (ADR-0225): capability declarations and per-operation qualification.
  ['get', '/v1/companies/:companyId/model-capabilities'],
  ['post', '/v1/companies/:companyId/model-capabilities'],
  ['post', '/v1/companies/:companyId/model-qualifications'],
  // Cowork 08b (ADR-0225 addendum): provider key groups, discovery and bounded checks.
  ['get', '/v1/companies/:companyId/model-key-groups'],
  ['put', '/v1/companies/:companyId/model-key-groups/:endpointId'],
  ['post', '/v1/companies/:companyId/model-key-groups/:endpointId/batches'],
  ['get', '/v1/companies/:companyId/model-key-batches/:batchId'],
  ['get', '/v1/companies/:companyId/model-key-attempts/:attemptId'],
  ['post', '/v1/companies/:companyId/worker-pools'],
  ['get', '/v1/companies/:companyId/worker-pools'],
  ['get', '/v1/worker-pools/:poolId'],
  ['post', '/v1/worker-pools/:poolId/revoke'],
  // ADR-0195: per-installation identity, revocation and the shared token's job access.
  ['get', '/v1/worker-pools/:poolId/installations'],
  ['post', '/v1/worker-pools/:poolId/installations/:installationId/revoke'],
  ['put', '/v1/worker-pools/:poolId/access'],
  ['post', '/v1/worker-pools/installations'],
  ['post', '/v1/worker-pools/installations/:installationId/challenge'],
  ['post', '/v1/worker-pools/installations/:installationId/credentials'],
  // ADR-0220: CLI inventory an installation detected (report: its credential; read: owner/admin).
  ['post', '/v1/worker-pools/installations/:installationId/cli-inventory'],
  ['get', '/v1/worker-pools/:poolId/installations/:installationId/cli-inventory'],
  // ADR-0229: mediated harness certification (owner/admin; attempts are refused until 2a/2b).
  ['get', '/v1/worker-pools/:poolId/installations/:installationId/harness-certification'],
  ['post', '/v1/worker-pools/:poolId/installations/:installationId/harness-certification/attempts'],
  ['post', '/v1/harness-tuples/:tupleId/revocation'],
  // ADR-0236 (12b): custom ACP registration, repair, handshake attempts and resolution.
  ['get', '/v1/worker-pools/:poolId/installations/:installationId/acp-registrations'],
  ['post', '/v1/worker-pools/:poolId/installations/:installationId/acp-registrations'],
  ['post', '/v1/worker-pools/:poolId/installations/:installationId/acp-registrations/preview'],
  ['post', '/v1/acp-registrations/:registrationId/revisions'],
  ['post', '/v1/acp-registrations/:registrationId/handshake-attempts'],
  ['post', '/v1/acp-registrations/:registrationId/revocation'],
  ['get', '/v1/worker-pools/installations/:installationId/acp-registrations'],
  ['post', '/v1/worker-pools/installations/:installationId/acp-resolutions'],
  // ADR-0241 (12c): OpenClaw gateway pairing, mode tests, revocation and the installation side.
  ['get', '/v1/worker-pools/:poolId/installations/:installationId/gateways'],
  ['post', '/v1/worker-pools/:poolId/installations/:installationId/gateways'],
  ['get', '/v1/worker-pools/:poolId/installations/:installationId/gateways/:peerId'],
  ['post', '/v1/worker-pools/:poolId/installations/:installationId/gateways/:peerId/tests'],
  ['post', '/v1/worker-pools/:poolId/installations/:installationId/gateways/:peerId/revocation'],
  ['post', '/v1/worker-pools/installations/:installationId/gateway-claims'],
  ['get', '/v1/worker-pools/installations/:installationId/gateways'],
  ['post', '/v1/worker-pools/installations/:installationId/gateway-connections'],
  ['post', '/v1/worker-pools/heartbeat'],
  ['post', '/v1/worker-pools/jobs/lease'],
  ['post', '/v1/worker-pools/jobs/:jobId/renew'],
  ['post', '/v1/worker-pools/jobs/:jobId/result'],
  ['post', '/v1/worker-pools/jobs/:jobId/fail'],
  // ADR-0162: a worker's report that it stopped one attempt (diagnostic, append-only).
  ['post', '/v1/worker-pools/jobs/:jobId/stopped'],
  // ADR-0219: private folder roots, project read grants, bounded reads and task pins.
  ['put', '/v1/worker-pools/installations/:installationId/folder-roots/:rootHandle'],
  ['post', '/v1/worker-pools/installations/:installationId/folder-reads/lease'],
  ['post', '/v1/worker-pools/installations/:installationId/folder-reads/:readId/renew'],
  ['post', '/v1/worker-pools/installations/:installationId/folder-reads/:readId/result'],
  ['post', '/v1/worker-pools/installations/:installationId/folder-reads/:readId/fail'],
  ['get', '/v1/companies/:companyId/folder-roots'],
  ['get', '/v1/projects/:projectId/folder-grants'],
  ['put', '/v1/projects/:projectId/folder-grants/:rootHandle'],
  ['delete', '/v1/projects/:projectId/folder-grants/:rootHandle'],
  ['post', '/v1/projects/:projectId/folder-grants/:rootHandle/reads'],
  ['get', '/v1/folder-reads/:readId'],
  ['post', '/v1/tasks/:taskId/folder-pins'],
  ['get', '/v1/tasks/:taskId/folder-pins'],
  // ADR-0226: reviewed file batches (dedicated installation opt-in, stage/publish grants,
  // staged manifests, publication with per-path receipts, reconciliation).
  ['post', '/v1/worker-pools/installations/:installationId/file-batch-jobs/lease'],
  ['post', '/v1/worker-pools/installations/:installationId/file-batch-jobs/:attemptId/renew'],
  ['post', '/v1/worker-pools/installations/:installationId/file-batch-jobs/:attemptId/receipts'],
  ['post', '/v1/worker-pools/installations/:installationId/file-batch-jobs/:attemptId/result'],
  ['post', '/v1/worker-pools/installations/:installationId/file-batch-jobs/:attemptId/fail'],
  ['get', '/v1/companies/:companyId/folder-write'],
  ['put', '/v1/companies/:companyId/folder-write/installations/:installationId'],
  ['put', '/v1/projects/:projectId/folder-grants/:rootHandle/write/:capability'],
  ['delete', '/v1/projects/:projectId/folder-grants/:rootHandle/write/:capability'],
  ['post', '/v1/projects/:projectId/folder-grants/:rootHandle/file-batches'],
  ['get', '/v1/companies/:companyId/file-batches'],
  ['get', '/v1/file-batches/:batchId'],
  ['post', '/v1/file-batches/:batchId/publish'],
  ['post', '/v1/file-batches/:batchId/reconcile'],
  ['post', '/v1/file-batches/:batchId/discard'],
  // ADR-0226 addendum (10b): duplicate scans and guarded cleanups.
  ['post', '/v1/worker-pools/installations/:installationId/file-duplicate-jobs/lease'],
  ['post', '/v1/worker-pools/installations/:installationId/file-duplicate-jobs/:scanId/renew'],
  ['post', '/v1/worker-pools/installations/:installationId/file-duplicate-jobs/:scanId/result'],
  ['post', '/v1/worker-pools/installations/:installationId/file-duplicate-jobs/:scanId/fail'],
  ['post', '/v1/projects/:projectId/file-duplicate-scans'],
  ['get', '/v1/file-duplicate-scans/:scanId'],
  ['post', '/v1/file-duplicate-scans/:scanId/cleanup-preview'],
  ['post', '/v1/file-duplicate-scans/:scanId/cleanups'],
  // ADR-0235 (10c): Git worktree inspection and reviewed index changes.
  ['post', '/v1/worker-pools/installations/:installationId/git-index-jobs/lease'],
  ['post', '/v1/worker-pools/installations/:installationId/git-index-jobs/:attemptId/renew'],
  ['post', '/v1/worker-pools/installations/:installationId/git-index-jobs/:attemptId/result'],
  ['post', '/v1/worker-pools/installations/:installationId/git-index-jobs/:attemptId/fail'],
  ['post', '/v1/projects/:projectId/folder-grants/:rootHandle/git-inspections'],
  ['get', '/v1/git-index-attempts/:attemptId'],
  ['post', '/v1/git-index-attempts/:attemptId/mutation-preview'],
  ['post', '/v1/git-index-attempts/:attemptId/mutations'],
  // ADR-0219 addendum (09b): file intake, multi-root explorer, save and copy.
  ['put', '/v1/worker-pools/installations/:installationId/folder-capabilities'],
  ['post', '/v1/worker-pools/installations/:installationId/folder-intake-jobs/lease'],
  ['post', '/v1/worker-pools/installations/:installationId/folder-intake-jobs/:transferId/renew'],
  ['post', '/v1/worker-pools/installations/:installationId/folder-intake-jobs/:transferId/result'],
  ['post', '/v1/worker-pools/installations/:installationId/folder-intake-jobs/:transferId/fail'],
  ['get', '/v1/worker-pools/installations/:installationId/folder-intake-jobs/:transferId/content'],
  ['put', '/v1/worker-pools/installations/:installationId/folder-intake-jobs/:transferId/content'],
  ['post', '/v1/projects/:projectId/folder-intakes/preview'],
  ['post', '/v1/projects/:projectId/folder-intakes'],
  ['get', '/v1/projects/:projectId/folder-explorer'],
  ['post', '/v1/projects/:projectId/folder-transfers'],
  ['get', '/v1/folder-intakes/:intakeId'],
  ['put', '/v1/folder-intakes/:intakeId/items/:itemId/content'],
  ['post', '/v1/folder-intakes/:intakeId/items/:itemId/downloads'],
  ['post', '/v1/folder-intakes/:intakeId/save'],
  ['get', '/v1/folder-intake-transfers/:transferId'],
  ['get', '/v1/folder-intake-transfers/:transferId/content'],
  ['post', '/v1/projects/:projectId/tasks'],
  ['get', '/v1/projects/:projectId/tasks'],
  ['get', '/v1/tasks/:taskId'],
  ['get', '/v1/tasks/:taskId/run-preview'],
  ['put', '/v1/tasks/:taskId/run-intent'],
  ['delete', '/v1/tasks/:taskId/run-intent'],
  // ADR-0190: renew the pending authorization, changing only its expiry.
  ['post', '/v1/tasks/:taskId/run-intent/renew'],
  ['post', '/v1/tasks/:taskId/transitions'],
  ['post', '/v1/tasks/:taskId/runs'],
  ['get', '/v1/agent-runs/:runId'],
  ['get', '/v1/agent-runs/:runId/events'],
  ['get', '/v1/agent-runs/:runId/evidence'],
  // ADR-0162: the run's private-worker lease timeline.
  ['get', '/v1/agent-runs/:runId/lease-attempts'],
  // ADR-0196: the phases of the run's private pool jobs and who observed each.
  ['get', '/v1/agent-runs/:runId/pool-timeline'],
  // ADR-0200: the run's spans from the durable trace outbox, with observers and export state.
  ['get', '/v1/agent-runs/:runId/trace'],
  // Cowork 13 (ADR-0227): the run's bounded, sourced web searches and their receipts.
  ['get', '/v1/agent-runs/:runId/web-retrievals'],
  ['get', '/v1/agent-runs/:runId/web-retrievals/:toolSeq'],
  // ADR-0227 addendum (Cowork 13b): a citation opened in a controlled, isolated browser session.
  ['get', '/v1/agent-runs/:runId/browser-sessions'],
  ['post', '/v1/agent-runs/:runId/browser-sessions'],
  ['get', '/v1/browser-sessions/:sessionId'],
  ['post', '/v1/browser-sessions/:sessionId/navigation'],
  ['post', '/v1/browser-sessions/:sessionId/control'],
  ['post', '/v1/browser-sessions/:sessionId/stop'],
  ['post', '/v1/browser-sessions/:sessionId/clear'],
  // ADR-0167: read-only check of what a terminal publication left on GitHub.
  ['get', '/v1/agent-runs/:runId/publication-checks'],
  ['post', '/v1/agent-runs/:runId/publication-checks'],
  // ADR-0170: attach a verified pull request to the run's task as dated evidence.
  ['post', '/v1/agent-runs/:runId/publication-checks/:checkId/task-evidence'],
  ['get', '/v1/agent-runs/:runId/files'],
  // ADR-0157: one recorded write compared with the path's previous write.
  ['get', '/v1/agent-runs/:runId/files/compare'],
  // ADR-0161: whether a fresh run can start from this attempt's files, and what it inherited.
  ['get', '/v1/agent-runs/:runId/file-start'],
  ['get', '/v1/agent-runs/:runId/knowledge-received'],
  // ADR-0166: the task's attempts as start sources; corrected knowledge a run received.
  ['get', '/v1/tasks/:taskId/file-start-attempts'],
  ['get', '/v1/agent-runs/:runId/knowledge-changes'],
  ['get', '/v1/agent-runs/:runId/review-feedback'],
  ['get', '/v1/agent-runs/:runId/brief'],
  ['post', '/v1/agent-runs/:runId/cancel'],
  ['post', '/v1/companies/:companyId/connections'],
  ['get', '/v1/companies/:companyId/connections'],
  ['post', '/v1/connections/:connectionId/verify'],
  ['post', '/v1/connections/:connectionId/revoke'],
  ['put', '/v1/connections/:connectionId/tool-policy'],
  ['post', '/v1/connections/:connectionId/query'],
  ['post', '/v1/connections/:connectionId/exports'],
  ['post', '/v1/companies/:companyId/event-subscriptions'],
  ['get', '/v1/companies/:companyId/event-subscriptions'],
  ['post', '/v1/event-subscriptions/:subscriptionId/revoke'],
  ['get', '/v1/event-subscriptions/:subscriptionId/deliveries'],
  ['post', '/v1/event-subscriptions/:subscriptionId/redeliveries'],
  ['post', '/v1/repositories/:repositoryId/verify'],
  ['post', '/v1/pull-requests/:pullRequestId/refresh'],
  ['get', '/v1/pull-requests/:pullRequestId'],
  ['post', '/v1/pull-requests/:pullRequestId/impact-checks'],
  ['get', '/v1/pull-requests/:pullRequestId/impact-checks/latest'],
  ['get', '/v1/repositories/:repositoryId/merge-policy'],
  ['put', '/v1/repositories/:repositoryId/merge-policy'],
  // ADR-0074: repository test profiles and rework continuation.
  ['get', '/v1/repositories/:repositoryId/test-profile'],
  ['put', '/v1/repositories/:repositoryId/test-profile'],
  ['get', '/v1/agent-runs/:runId/continuation'],
  // ADR-0118: baseline checks of the selected pair's repository test profile.
  ['get', '/v1/tasks/:taskId/baseline-check'],
  ['post', '/v1/tasks/:taskId/baseline-checks'],
  ['get', '/v1/baseline-checks/:checkId'],
  // ADR-0123: recovery of a baseline check whose worker was lost.
  ['post', '/v1/tasks/:taskId/baseline-checks/:checkId/recover'],
  // ADR-0093: the outcome reconciler's last look at a dispatched run.
  ['get', '/v1/agent-runs/:runId/outcome-check'],
  // ADR-0097: an owner closes a fenced run whose outcome is unknown.
  ['get', '/v1/agent-runs/:runId/abandonment'],
  ['post', '/v1/agent-runs/:runId/abandon'],
  ['get', '/v1/pull-requests/:pullRequestId/contract-evidence'],
  ['post', '/v1/pull-requests/:pullRequestId/impact-checks/:checkId/exception'],
  ['get', '/v1/approval-requests/:requestId/contract-evidence'],
  // ADR-0079: required named CI checks before merge.
  ['get', '/v1/repositories/:repositoryId/required-checks'],
  ['put', '/v1/repositories/:repositoryId/required-checks'],
  ['get', '/v1/approval-requests/:requestId/required-checks'],
  // ADR-0082: destination-safe merge mode.
  ['get', '/v1/repositories/:repositoryId/merge-mode'],
  ['put', '/v1/repositories/:repositoryId/merge-mode'],
  ['get', '/v1/approval-requests/:requestId/merge-completion'],
  ['get', '/v1/tasks/:taskId/evidence'],
  // Cowork 22a: one criterion's evidence, verified, beside review (reuses ADR-0214).
  ['get', '/v1/tasks/:taskId/criterion-evidence'],
  ['get', '/v1/tasks/:taskId/criterion-evidence/png'],
  // Cowork 22b (ADR-0233): criterion-bound derivatives of the exact reviewed source.
  ['get', '/v1/tasks/:taskId/artifact-derivatives'],
  ['post', '/v1/tasks/:taskId/artifact-derivatives'],
  ['get', '/v1/tasks/:taskId/artifact-derivatives/pages/:page'],
  ['get', '/v1/tasks/:taskId/artifact-derivatives/pages/:page/image'],
  // Cowork 22e (ADR-0233 addendum): qualified viewer profiles and a reviewed HTML excerpt.
  ['get', '/v1/tasks/:taskId/artifact-derivatives/profiles/:profile'],
  ['post', '/v1/tasks/:taskId/artifact-derivatives/profiles/:profile'],
  ['get', '/v1/tasks/:taskId/artifact-derivatives/profiles/:profile/pages/:page'],
  ['post', '/v1/tasks/:taskId/html-excerpts/preview'],
  ['post', '/v1/cowork-sessions/:sessionId/html-excerpts'],
  // Cowork 22c (ADR-0233): edit criterion evidence as successor revisions.
  ['get', '/v1/tasks/:taskId/artifact-edits'],
  ['post', '/v1/tasks/:taskId/artifact-edits/revisions'],
  ['get', '/v1/tasks/:taskId/artifact-edits/revisions/:revision'],
  // Cowork 23a (ADR-0238): produce an editable workbook and validate it independently.
  ['post', '/v1/tasks/:taskId/artifact-productions/preview'],
  ['get', '/v1/tasks/:taskId/artifact-productions'],
  ['post', '/v1/tasks/:taskId/artifact-productions'],
  ['get', '/v1/tasks/:taskId/artifact-productions/:jobId'],
  ['post', '/v1/tasks/:taskId/artifact-productions/:jobId/attempts'],
  ['get', '/v1/tasks/:taskId/artifact-productions/:jobId/outputs/:role'],
  ['post', '/v1/tasks/:taskId/artifact-productions/:jobId/reader-receipts'],
  // Cowork 23b (ADR-0238 addendum): image operations and identified batch outputs.
  ['get', '/v1/tasks/:taskId/artifact-productions/image-operations'],
  ['get', '/v1/tasks/:taskId/artifact-productions/:jobId/outputs/:role/:outputId'],
  ['get', '/v1/tasks/:taskId/artifact-edits/compare'],
  // Cowork 22d (ADR-0233): the personal artifact workbench of one project.
  ['get', '/v1/projects/:projectId/artifact-workbench'],
  ['put', '/v1/projects/:projectId/artifact-workbench'],
  ['put', '/v1/projects/:projectId/artifact-workbench/tabs/:tabId/draft'],
  ['delete', '/v1/projects/:projectId/artifact-workbench/tabs/:tabId/draft'],
  ['get', '/v1/projects/:projectId/artifact-workbench/snapshots'],
  ['post', '/v1/projects/:projectId/artifact-workbench/snapshots'],
  ['get', '/v1/projects/:projectId/artifact-workbench/snapshots/:snapshotId'],
  ['get', '/v1/projects/:projectId/artifact-workbench/snapshots/:snapshotId/compare'],
  ['post', '/v1/projects/:projectId/artifact-workbench/snapshots/:snapshotId/restore'],
  ['get', '/v1/artifacts/:artifactId'],
  ['post', '/v1/projects/:projectId/design-briefs'],
  ['get', '/v1/projects/:projectId/design-briefs'],
  ['get', '/v1/design-briefs/:briefId'],
  ['post', '/v1/design-briefs/:briefId/concepts'],
  ['post', '/v1/design-concepts/:conceptId/render'],
  ['post', '/v1/design-briefs/:briefId/reviews'],
  ['post', '/v1/companies/:companyId/design-systems'],
  ['get', '/v1/companies/:companyId/design-systems'],
  ['get', '/v1/design-systems/:designSystemId'],
  ['post', '/v1/design-systems/:designSystemId/versions'],
  ['get', '/v1/projects/:projectId/design-system'],
  ['put', '/v1/projects/:projectId/design-system'],
  ['post', '/v1/design-briefs/:briefId/implementation-reviews'],
  ['get', '/v1/design-implementation-reviews/:reviewId'],
  ['post', '/v1/design-implementation-reviews/:reviewId/decision'],
  ['put', '/v1/tenants/:tenantId/members/:userId/design-roles'],
  ['post', '/webhooks/github/:connectionId'],
  ['post', '/v1/tenants/:tenantId/invitations'],
  ['get', '/v1/tenants/:tenantId/invitations'],
  ['post', '/v1/tenants/:tenantId/invitations/:invitationId/revoke'],
  ['post', '/v1/invitations/redeem'],
  ['post', '/v1/access-grants'],
  ['get', '/v1/applications/:applicationId/access-grants'],
  ['post', '/v1/access-grants/:grantId/decision'],
  ['post', '/v1/access-grants/:grantId/revoke'],
  ['post', '/v1/applications/:applicationId/service-credentials'],
  ['post', '/v1/service-tokens'],
  ['get', '/v1/applications/:applicationId/service-credentials'],
  ['post', '/v1/service-credentials/:credentialId/revoke'],
  ['post', '/v1/interfaces/:interfaceId/change-proposals'],
  ['get', '/v1/interfaces/:interfaceId/change-proposals'],
  ['get', '/v1/change-proposals/:proposalId'],
  ['post', '/v1/interfaces/:interfaceId/change-simulations'],
  ['post', '/v1/change-proposals/:proposalId/decision'],
  ['post', '/v1/companies/:companyId/capability-requests'],
  ['get', '/v1/companies/:companyId/capability-requests'],
  ['get', '/v1/capability-requests/:requestId'],
  ['post', '/v1/capability-requests/:requestId/actions'],
  ['post', '/v1/capability-requests/:requestId/delivery'],
  ['post', '/v1/capability-requests/:requestId/verification'],
  ['post', '/v1/capability-requests/:requestId/escalation'],
  ['post', '/v1/capability-requests/:requestId/consolidate'],
  ['post', '/v1/capability-requests/:requestId/schedule'],
  ['get', '/v1/capability-requests/:requestId/question'],
  ['post', '/v1/capability-requests/:requestId/question/assignment'],
  ['get', '/v1/projects/:projectId/capability-queue'],
  ['get', '/v1/companies/:companyId/reuse-candidates'],
  ['post', '/v1/companies/:companyId/reuse-proposals'],
  ['get', '/v1/companies/:companyId/reuse-proposals'],
  ['get', '/v1/interface-versions/:versionId/migrations'],
  ['post', '/v1/interface-versions/:versionId/deprecate'],
  ['post', '/v1/interface-versions/:versionId/retire'],
  ['post', '/v1/consumer-migrations/:migrationId/status'],
  ['post', '/v1/consumer-migrations/:migrationId/complete'],
  ['get', '/v1/change-proposals/:proposalId/migration-plan'],
  ['post', '/v1/change-proposals/:proposalId/approve-plan'],
  ['get', '/.well-known/aicos-service-jwks.json'],
  ['get', '/v1/tenants/:tenantId/approvals'],
  ['get', '/v1/tenants/:tenantId/search'],
  ['get', '/v1/tenants/:tenantId/run-search'],
  ['get', '/v1/tenants/:tenantId/signal-search'],
  // ADR-0157: runs by a path they wrote.
  ['get', '/v1/tenants/:tenantId/file-search'],
  ['get', '/v1/projects/:projectId/requirement-search'],
  ['get', '/v1/tenants/:tenantId/audit-events'],
  ['get', '/v1/tenants/:tenantId/operations'],
  ['get', '/v1/tenants/:tenantId/work-queue'],
  ['get', '/v1/tenants/:tenantId/first-deliverable'],
  ['get', '/v1/tenants/:tenantId/usage'],
  ['get', '/v1/tenants/:tenantId/delivery-cost'],
  ['put', '/v1/projects/:projectId/spend-target'],
  ['get', '/v1/projects/:projectId/spend-limit'],
  ['put', '/v1/projects/:projectId/spend-limit'],
  ['get', '/v1/projects/:projectId/spend-limit/holds'],
  ['get', '/v1/projects/:projectId/spend-limit/holds/:reservationId/reconciliation'],
  ['post', '/v1/projects/:projectId/spend-limit/holds/:reservationId/reconciliation'],
  ['get', '/v1/tenants/:tenantId/ledger-workers'],
  ['post', '/v1/companies/:companyId/reconciliation'],
  ['patch', '/v1/departments/:departmentId'],
  ['patch', '/v1/agents/:agentId'],
  ['post', '/v1/companies/:companyId/objectives'],
  ['get', '/v1/companies/:companyId/objectives'],
  ['get', '/v1/objectives/:objectiveId'],
  ['patch', '/v1/objectives/:objectiveId'],
  ['patch', '/v1/projects/:projectId'],
  ['patch', '/v1/tasks/:taskId'],
  ['post', '/v1/tasks/:taskId/dependencies'],
  ['get', '/v1/tasks/:taskId/dependency-candidates'],
  ['delete', '/v1/tasks/:taskId/dependencies/:dependsOnTaskId'],
  ['get', '/v1/projects/:projectId/dashboard'],
  ['get', '/v1/projects/:projectId/coding-setup'],
  ['get', '/v1/projects/:projectId/runnable-work'],
  // ADR-0182: the project's Next task (compare-and-set).
  ['get', '/v1/projects/:projectId/next-task'],
  ['put', '/v1/projects/:projectId/next-task'],
  // ADR-0192: a task's coordinator (compare-and-set on its own revision).
  ['get', '/v1/tasks/:taskId/coordinator'],
  ['put', '/v1/tasks/:taskId/coordinator'],
  // ADR-0194: pause or resume new task runs for one company (compare-and-set on generation).
  ['get', '/v1/companies/:companyId/admission'],
  ['put', '/v1/companies/:companyId/admission'],
  // ADR-0221: the owner's authorization of unattended paid work and this company's requests.
  ['get', '/v1/companies/:companyId/admission-limits'],
  ['put', '/v1/companies/:companyId/admission-limits'],
  // Cowork 15b: one admission request's read-only status, by request or by run.
  ['get', '/v1/companies/:companyId/admission-requests/:requestId'],
  ['get', '/v1/agent-runs/:runId/admission'],
  // ADR-0202: what is stopped and what is still unresolved, per company and for the fleet.
  ['get', '/v1/tenants/:tenantId/stop-report'],
  // ADR-0203: the rules monitor (observations; one deterministic rule may pause the company).
  ['get', '/v1/companies/:companyId/monitor'],
  ['put', '/v1/companies/:companyId/monitor-rules/:rule'],
  // ADR-0197: independent read-only review of a finished run.
  ['get', '/v1/agent-runs/:runId/reviews'],
  ['post', '/v1/agent-runs/:runId/reviews'],
  // ADR-0201: a sponsor's mandate for one task and its reviewer handoff.
  ['post', '/v1/tasks/:taskId/mandates/preview'],
  ['post', '/v1/tasks/:taskId/mandates'],
  ['get', '/v1/mandates/:mandateId'],
  ['post', '/v1/mandates/:mandateId/revoke'],
  ['post', '/v1/mandates/:mandateId/renew'],
  // ADR-0207: credential broker, delegated connector credentials and service-owned employees.
  ['post', '/v1/agent-runs/:runId/brokered-calls'],
  ['get', '/v1/companies/:companyId/brokered-calls'],
  ['get', '/v1/companies/:companyId/credential-coverage'],
  ['put', '/v1/connections/:connectionId/delegation-policy'],
  ['get', '/v1/connections/:connectionId/delegations'],
  ['post', '/v1/connections/:connectionId/delegations'],
  ['post', '/v1/connection-delegations/:delegationId/revoke'],
  ['get', '/v1/agents/:agentId/service-owner'],
  ['put', '/v1/agents/:agentId/service-owner'],
  ['get', '/v1/tenants/:tenantId/reviewer-candidates'],
  ['get', '/v1/tasks/:taskId/reviewer-assignment'],
  ['get', '/v1/tasks/:taskId/review-questions'],
  ['post', '/v1/tasks/:taskId/review-questions'],
  ['post', '/v1/review-questions/:questionId/answer'],
  ['post', '/v1/review-questions/:questionId/withdrawal'],
  ['post', '/v1/review-questions/:questionId/redirection'],
  ['post', '/v1/review-questions/:questionId/answer-seen'],
  // ADR-0178: the teammate returns a question to its reviewer; review question search.
  ['post', '/v1/review-questions/:questionId/return'],
  ['get', '/v1/tenants/:tenantId/review-question-search'],
  ['get', '/v1/companies/:companyId/blocker-impact'],
  ['get', '/v1/companies/:companyId/runnable-blockers'],
  ['get', '/v1/projects/:projectId/timeline'],
  ['get', '/v1/companies/:companyId/changes'],
  ['get', '/v1/companies/:companyId/cowork/work'],
  // Cowork 14 (ADR-0228): project-scoped, person-owned sessions.
  ['post', '/v1/projects/:projectId/cowork-sessions'],
  ['get', '/v1/projects/:projectId/cowork-sessions'],
  ['get', '/v1/companies/:companyId/cowork-sessions'],
  ['get', '/v1/cowork-sessions/:sessionId'],
  ['delete', '/v1/cowork-sessions/:sessionId'],
  ['get', '/v1/cowork-sessions/:sessionId/messages'],
  ['post', '/v1/cowork-sessions/:sessionId/messages'],
  ['put', '/v1/cowork-sessions/:sessionId/draft'],
  ['delete', '/v1/cowork-sessions/:sessionId/draft'],
  // Cowork 14b (ADR-0228 addendum): history search, organization and shared lifecycle.
  ['get', '/v1/companies/:companyId/cowork-session-search'],
  ['get', '/v1/cowork-sessions/:sessionId/message-window'],
  ['get', '/v1/companies/:companyId/cowork-session-history'],
  ['put', '/v1/companies/:companyId/cowork-session-pins'],
  ['put', '/v1/cowork-sessions/:sessionId/read-position'],
  ['post', '/v1/companies/:companyId/cowork-session-groups'],
  ['patch', '/v1/cowork-session-groups/:groupId'],
  ['delete', '/v1/cowork-session-groups/:groupId'],
  ['get', '/v1/cowork-sessions/:sessionId/sharing'],
  ['patch', '/v1/cowork-sessions/:sessionId/sharing'],
  ['put', '/v1/cowork-sessions/:sessionId/participants/:userId'],
  ['delete', '/v1/cowork-sessions/:sessionId/participants/:userId'],
  ['post', '/v1/companies/:companyId/cowork-session-lifecycle/preview'],
  ['post', '/v1/companies/:companyId/cowork-session-lifecycle'],
  // Cowork 14c (ADR-0237): governed live turns and their resumable events.
  ['get', '/v1/cowork-sessions/:sessionId/turn-actions'],
  ['post', '/v1/cowork-sessions/:sessionId/turns/preview'],
  ['post', '/v1/cowork-sessions/:sessionId/turns'],
  ['get', '/v1/cowork-sessions/:sessionId/turns'],
  ['get', '/v1/cowork-sessions/:sessionId/turns/:turnId'],
  ['get', '/v1/cowork-sessions/:sessionId/turns/:turnId/events'],
  ['get', '/v1/cowork-sessions/:sessionId/turns/:turnId/usage'], // Cowork 08c
  // Cowork 14e (ADR-0243): questions, invocation decisions and command stops.
  ['get', '/v1/cowork-sessions/:sessionId/turns/:turnId/decisions'],
  ['post', '/v1/cowork-sessions/:sessionId/turns/:turnId/questions/:requestId/answer'],
  ['post', '/v1/cowork-sessions/:sessionId/turns/:turnId/questions/:requestId/decline'],
  ['post', '/v1/cowork-sessions/:sessionId/turns/:turnId/invocations/:requestId/decision'],
  ['post', '/v1/cowork-sessions/:sessionId/turns/:turnId/commands/:commandId/stop'],
  ['post', '/v1/agent-runs/:runId/session-decisions'],
  ['get', '/v1/agent-runs/:runId/session-decisions/:requestId'],
  ['post', '/v1/agent-runs/:runId/session-decisions/:requestId/use'],
  ['post', '/v1/agent-runs/:runId/session-commands'],
  ['get', '/v1/agent-runs/:runId/session-command-stops'],
  ['post', '/v1/agent-runs/:runId/session-commands/:commandId/receipts'],
  // Cowork 14g (ADR-0245): consented session media, transcription attempts and disposal.
  ['get', '/v1/cowork-sessions/:sessionId/media'],
  ['post', '/v1/cowork-sessions/:sessionId/media'],
  ['delete', '/v1/cowork-sessions/:sessionId/media/:mediaId'],
  ['get', '/v1/cowork-sessions/:sessionId/media/:mediaId/content'],
  ['post', '/v1/cowork-sessions/:sessionId/media/:mediaId/preview'],
  ['post', '/v1/cowork-sessions/:sessionId/media/:mediaId/send'],
  ['post', '/v1/cowork-sessions/:sessionId/media/:mediaId/transcriptions'],
  ['get', '/v1/cowork-sessions/:sessionId/media/:mediaId/transcriptions/:attemptId'],
  // Cowork 07d (ADR-0224 addendum): narrow MCP tools for one session; end its configuration.
  ['get', '/v1/cowork-sessions/:sessionId/mcp-selection/:agentId'],
  ['put', '/v1/cowork-sessions/:sessionId/mcp-selection/:agentId'],
  ['get', '/v1/cowork-sessions/:sessionId/mcp-cleanup'],
  ['post', '/v1/cowork-sessions/:sessionId/mcp-cleanup'],
  // Cowork 14d (ADR-0242): personal draft queue, queued sends and targeted interjection.
  ['get', '/v1/cowork-sessions/:sessionId/draft-queue'],
  ['post', '/v1/cowork-sessions/:sessionId/draft-queue'],
  ['delete', '/v1/cowork-sessions/:sessionId/draft-queue'],
  ['put', '/v1/cowork-sessions/:sessionId/draft-queue/order'],
  ['patch', '/v1/cowork-sessions/:sessionId/draft-queue/:draftId'],
  ['delete', '/v1/cowork-sessions/:sessionId/draft-queue/:draftId'],
  ['post', '/v1/cowork-sessions/:sessionId/draft-queue/:draftId/submit'],
  ['post', '/v1/cowork-sessions/:sessionId/turns/:turnId/interjections'],
  ['get', '/v1/agent-runs/:runId/interjections'],
  ['post', '/v1/agent-runs/:runId/interjections/:interjectionId/acknowledgement'],
  // Cowork 14f (ADR-0244): fork at a message, reviewed @@ disclosure, agent-created chats.
  ['post', '/v1/cowork-sessions/:sessionId/forks/preview'],
  ['post', '/v1/cowork-sessions/:sessionId/forks'],
  ['get', '/v1/cowork-sessions/:sessionId/lineage'],
  ['post', '/v1/cowork-sessions/:sessionId/disclosures/preview'],
  ['post', '/v1/cowork-sessions/:sessionId/disclosures'],
  ['get', '/v1/cowork-sessions/:sessionId/disclosures/:disclosureId'],
  ['get', '/v1/cowork-sessions/:sessionId/turns/:turnId/session-allowance'],
  ['post', '/v1/cowork-sessions/:sessionId/turns/:turnId/session-allowance'],
  ['delete', '/v1/cowork-sessions/:sessionId/turns/:turnId/session-allowance'],
  ['post', '/v1/agent-runs/:runId/cowork-sessions'],
  // ADR-0204: the company's runs that executed one runtime component (for an operator's retirement).
  ['get', '/v1/companies/:companyId/runtime-exposure'],
  ['post', '/v1/companies/:companyId/changes/reviews'],
  ['post', '/v1/projects/:projectId/requirements'],
  ['get', '/v1/projects/:projectId/requirements'],
  ['patch', '/v1/requirements/:requirementId'],
  ['post', '/v1/requirements/:requirementId/supersede'],
  ['post', '/v1/requirements/:requirementId/links'],
  ['delete', '/v1/requirements/:requirementId/links/:linkId'],
  ['get', '/v1/requirements/:requirementId/trace'],
  ['get', '/v1/requirements/:requirementId/link-candidates'],
  ['get', '/v1/requirements/:requirementId/carry-forward'],
  ['post', '/v1/requirements/:requirementId/carry-forward'],
  ['post', '/v1/requirements/:requirementId/follow-ups'],
  ['get', '/v1/tenants/:tenantId/members'],
  ['get', '/v1/tenants/:tenantId/members/:userId/suspension'],
  ['post', '/v1/tenants/:tenantId/members/:userId/suspension'],
  ['get', '/v1/tenants/:tenantId/members/:userId/reinstatement'],
  ['post', '/v1/tenants/:tenantId/members/:userId/reinstatement'],
  ['post', '/v1/companies/:companyId/knowledge'],
  ['get', '/v1/companies/:companyId/knowledge/search'],
  ['get', '/v1/knowledge/:knowledgeId'],
  ['patch', '/v1/knowledge/:knowledgeId'],
  ['post', '/v1/knowledge/:knowledgeId/invalidate'],
  // ADR-0199: quarantine a knowledge version; read-only reflection proposals.
  ['get', '/v1/knowledge/:knowledgeId/quarantine'],
  ['post', '/v1/knowledge/:knowledgeId/quarantine'],
  ['get', '/v1/companies/:companyId/knowledge-quarantines'],
  ['post', '/v1/agent-runs/:runId/reflection-proposals'],
  ['get', '/v1/companies/:companyId/reflection-proposals'],
  ['post', '/v1/reflection-proposals/:proposalId/decision'],
  ['get', '/v1/knowledge/:knowledgeId/receipts'],
  ['get', '/v1/knowledge/:knowledgeId/accepted-work'],
  ['post', '/v1/knowledge/:knowledgeId/accepted-work/reviews'],
  ['get', '/v1/tasks/:taskId/knowledge-origin'],
  ['get', '/v1/companies/:companyId/knowledge/ingest-failures'],
  ['post', '/v1/knowledge/ingest-failures/:failureId/rebuild'],
  ['post', '/v1/companies/:companyId/asset-relations'],
  ['get', '/v1/assets/:assetType/:assetId/graph'],
  ['get', '/v1/companies/:companyId/approval-policies'],
  ['put', '/v1/companies/:companyId/approval-policies/:action'],
  ['post', '/v1/companies/:companyId/approval-requests'],
  ['get', '/v1/companies/:companyId/approval-requests'],
  ['get', '/v1/approval-requests/:requestId'],
  ['post', '/v1/approval-requests/:requestId/decisions'],
  ['post', '/v1/approval-requests/:requestId/execute'],
  ['post', '/v1/approval-requests/:requestId/revoke'],
  ['get', '/v1/companies/:companyId/reconciliation-schedule'],
  ['put', '/v1/companies/:companyId/reconciliation-schedule'],
  ['get', '/v1/companies/:companyId/reconciliation-runs'],
  ['get', '/v1/companies/:companyId/drift-findings'],
  ['post', '/v1/drift-findings/:findingId/resolve'],
  ['patch', '/v1/interfaces/:interfaceId'],
  ['patch', '/v1/applications/:applicationId'],
  ['post', '/v1/applications/:applicationId/builds'],
  ['get', '/v1/applications/:applicationId/builds'],
  ['post', '/v1/repositories/:repositoryId/sync-builds'],
  ['get', '/v1/builds/:buildId'],
  ['post', '/v1/builds/:buildId/ci-history'],
  ['post', '/v1/deployments/:deploymentId/ci-history'],
  ['get', '/v1/applications/:applicationId/ci-history'],
  ['post', '/v1/applications/:applicationId/deployments'],
  ['get', '/v1/applications/:applicationId/deployments'],
  ['get', '/v1/deployments/:deploymentId'],
  ['patch', '/v1/deployments/:deploymentId'],
  ['get', '/v1/deployments/:deploymentId/restore-candidates'],
  ['get', '/v1/deployments/:deploymentId/live-release'],
  ['post', '/v1/deployments/:deploymentId/promote'],
  ['post', '/v1/deployments/:deploymentId/report'],
  ['post', '/v1/deployments/:deploymentId/refresh'],
  ['post', '/v1/deployments/:deploymentId/abandon'],
  ['get', '/v1/deployments/:deploymentId/trace'],
  ['post', '/v1/deployments/:deploymentId/promote-verified-staging'],
  ['get', '/v1/applications/:applicationId/release-policy'],
  ['put', '/v1/applications/:applicationId/release-policy'],
  ['get', '/v1/deployments/:deploymentId/compare'],
  ['get', '/v1/deployments/:deploymentId/verification'],
  ['post', '/v1/deployments/:deploymentId/verification-links'],
  ['post', '/v1/deployments/:deploymentId/verification-links/:linkId/withdraw'],
  ['post', '/v1/deployments/:deploymentId/checks'],
  ['post', '/v1/deployments/:deploymentId/checks/:checkId/remediation-tasks'],
  ['post', '/v1/deployments/:deploymentId/checks/:checkId/rollbacks'],
  ['get', '/v1/companies/:companyId/release-overview'],
  ['post', '/v1/companies/:companyId/signals'],
  ['get', '/v1/companies/:companyId/signals'],
  ['get', '/v1/signals/:signalId'],
  ['patch', '/v1/signals/:signalId'],
  ['post', '/v1/signals/:signalId/close'],
  ['post', '/v1/companies/:companyId/signal-sources'],
  ['get', '/v1/companies/:companyId/signal-sources'],
  ['post', '/v1/signal-sources/:sourceId/disable'],
  ['post', '/v1/repositories/:repositoryId/sync-security-alerts'],
  ['get', '/v1/companies/:companyId/operations-settings'],
  ['put', '/v1/companies/:companyId/operations-settings'],
  ['get', '/v1/companies/:companyId/service-ownership'],
  ['put', '/v1/applications/:applicationId/on-call'],
  ['post', '/v1/companies/:companyId/policy-attestations'],
  ['get', '/v1/companies/:companyId/policy-attestations'],
  ['post', '/v1/tasks/:taskId/change-records'],
  ['get', '/v1/tasks/:taskId/change-records'],
  ['get', '/v1/change-records/:changeRecordId'],
  ['post', '/v1/change-records/:changeRecordId/approve'],
  ['post', '/v1/change-records/:changeRecordId/implement'],
  ['post', '/v1/change-records/:changeRecordId/verify'],
  ['post', '/v1/change-records/:changeRecordId/rollback'],
  ['post', '/webhooks/signals/:sourceId'],
  ['post', '/v1/companies/:companyId/blueprints'],
  ['get', '/v1/blueprints'],
  ['get', '/v1/blueprints/:blueprintId'],
  ['post', '/v1/companies/:companyId/blueprints/:blueprintId/versions'],
  ['get', '/v1/blueprint-versions/:versionId'],
  ['post', '/v1/companies/:companyId/apply-blueprint'],
  // Cowork 05 (ADR-0218): preview and hire one role of a blueprint version.
  ['get', '/v1/companies/:companyId/role-hire-preview'],
  ['post', '/v1/companies/:companyId/role-hires'],
  // Cowork 23f: which canonical roles are qualified and installable here.
  ['get', '/v1/companies/:companyId/role-qualifications'],
  ['post', '/v1/tasks/:taskId/tracker-link'],
  ['get', '/v1/tasks/:taskId/tracker-link'],
  ['patch', '/v1/tracker-links/:linkId'],
  ['post', '/v1/tracker-links/:linkId/sync'],
  ['get', '/v1/tracker-links/:linkId/conflicts'],
  ['post', '/v1/tracker-conflicts/:conflictId/resolve'],
  ['put', '/v1/companies/:companyId/secrets/:name'],
  ['get', '/v1/companies/:companyId/secrets'],
  ['delete', '/v1/companies/:companyId/secrets/:name'],
  ['post', '/v1/objectives/:objectiveId/plan-drafts'],
  ['get', '/v1/objectives/:objectiveId/plan-drafts'],
  ['get', '/v1/plan-drafts/:draftId'],
  ['patch', '/v1/plan-drafts/:draftId'],
  ['post', '/v1/plan-drafts/:draftId/apply'],
  ['post', '/v1/plan-drafts/:draftId/cancel'],
  ['post', '/v1/plan-drafts/:draftId/queue-dismissal'],
  ['post', '/v1/plan-drafts/:draftId/retry'],
  ['post', '/v1/plan-drafts/:draftId/successor-remaps'],
  ['get', '/v1/plan-drafts/:draftId/launch'],
  ['post', '/v1/plan-drafts/:draftId/launch'],
  ['get', '/v1/plan-drafts/:draftId/launch-preview'],
  ['get', '/v1/plan-drafts/:draftId/review'],
  ['post', '/v1/plan-drafts/:draftId/review-handoffs'],
  ['get', '/v1/objectives/:objectiveId/plan-draft-preview'],
  // Cowork 16: an applied plan of the objective as a team board.
  ['get', '/v1/objectives/:objectiveId/team-board'],
  // ADR-0230 (Cowork 17a): recipient-bound team mail between assignments of an applied plan.
  ['get', '/v1/objectives/:objectiveId/team-mail'],
  ['post', '/v1/objectives/:objectiveId/team-mail'],
  ['get', '/v1/team-mail/:messageId'],
  ['post', '/v1/team-mail/:messageId/acknowledgement'],
  ['get', '/v1/team-mail/:messageId/attachments/:position'],
  ['post', '/v1/team-mail/:messageId/attachments/:position/revocation'],
  // ADR-0230 addendum (Cowork 17b): bounded child delegations and their independent review.
  ['post', '/v1/agent-runs/:runId/team-mail'],
  ['get', '/v1/objectives/:objectiveId/team-assignments'],
  ['post', '/v1/objectives/:objectiveId/team-assignments'],
  ['post', '/v1/agent-runs/:runId/team-assignments'],
  ['get', '/v1/team-assignments/:assignmentId'],
  ['post', '/v1/team-assignments/:assignmentId/review'],
  ['post', '/v1/team-assignments/:assignmentId/admission'],
  ['post', '/v1/team-assignments/:assignmentId/removal'],
  ['post', '/v1/team-assignments/:assignmentId/child-run'],
  ['post', '/v1/team-assignments/:assignmentId/results'],
  ['get', '/v1/team-assignment-results/:resultId/content'],
  ['post', '/v1/objectives/:objectiveId/team-assignments/reconciliation'],
  ['post', '/v1/objectives/:objectiveId/team-assignments/resolutions'],
  ['post', '/v1/objectives/:objectiveId/team-assignments/reviews'],
  // ADR-0230 addendum (Cowork 17c): team seats, generations and controls.
  ['get', '/v1/objectives/:objectiveId/teams'],
  ['post', '/v1/objectives/:objectiveId/teams'],
  ['get', '/v1/teams/:teamId'],
  ['patch', '/v1/teams/:teamId'],
  ['post', '/v1/teams/:teamId/seats'],
  ['patch', '/v1/teams/:teamId/seats/:seatId'],
  ['post', '/v1/teams/:teamId/seats/:seatId/controls'],
  // ADR-0246 (Cowork 18): comparison groups, single-result selection and stop.
  ['get', '/v1/tasks/:taskId/comparison-groups'],
  ['post', '/v1/tasks/:taskId/comparison-groups'],
  ['post', '/v1/tasks/:taskId/comparison-groups/preview'],
  ['get', '/v1/comparison-groups/:groupId'],
  ['get', '/v1/comparison-groups/:groupId/attempts/:attemptId/evidence'],
  ['post', '/v1/comparison-groups/:groupId/selection'],
  ['post', '/v1/comparison-groups/:groupId/stop'],
  // ADR-0231 (Cowork 19a): one-shot routines.
  ['post', '/v1/companies/:companyId/routines/preview'],
  ['get', '/v1/companies/:companyId/routines'],
  ['post', '/v1/companies/:companyId/routines'],
  ['get', '/v1/routines/:routineId'],
  ['post', '/v1/routines/:routineId/cancel'],
  // ADR-0231 addendum (Cowork 19b): recurring routines.
  ['post', '/v1/companies/:companyId/recurring-routines/preview'],
  ['get', '/v1/companies/:companyId/recurring-routines'],
  ['post', '/v1/companies/:companyId/recurring-routines'],
  ['get', '/v1/recurring-routines/:routineId'],
  ['post', '/v1/recurring-routines/:routineId/revisions'],
  ['post', '/v1/recurring-routines/:routineId/approval'],
  ['post', '/v1/recurring-routines/:routineId/pause'],
  ['get', '/v1/recurring-routines/:routineId/resume-preview'],
  ['post', '/v1/recurring-routines/:routineId/resume'],
  ['post', '/v1/recurring-routines/:routineId/cancel'],
  ['post', '/v1/agent-runs/:runId/routine-proposals'],
  // ADR-0231 addendum 2 (Cowork 19c): presets, conversation drafts, Run now and the ledger.
  ['get', '/v1/companies/:companyId/routine-presets'],
  ['post', '/v1/cowork-sessions/:sessionId/routine-drafts/preview'],
  ['post', '/v1/cowork-sessions/:sessionId/routine-drafts'],
  ['get', '/v1/cowork-sessions/:sessionId/routines'],
  ['get', '/v1/recurring-routines/:routineId/occurrences'],
  ['post', '/v1/recurring-routines/:routineId/run-now'],
  // ADR-0232 (Cowork 20): Telegram chat bindings, chat drafts and the web sign-in handoff.
  ['get', '/v1/companies/:companyId/channels/telegram'],
  ['put', '/v1/companies/:companyId/channels/telegram'],
  ['post', '/v1/companies/:companyId/channels/telegram/challenges'],
  ['post', '/v1/companies/:companyId/channels/telegram/deliveries/retry'],
  ['post', '/v1/companies/:companyId/channels/handoffs'],
  ['get', '/v1/channel-challenges/:challengeId'],
  ['post', '/v1/channel-challenges/:challengeId/confirm'],
  ['post', '/v1/channel-bindings/:bindingId/disconnect'],
  ['get', '/v1/channel-bindings/:bindingId/deliveries'],
  ['get', '/v1/channel-drafts/:draftId'],
  ['post', '/v1/channel-handoffs/redeem'],
  ['post', '/webhooks/telegram/:endpointId'],
  // ADR-0232 addendum (Cowork 20b): pairing queue, provider tests and file return.
  ['get', '/v1/companies/:companyId/channels/pairing'],
  ['post', '/v1/companies/:companyId/channels/telegram/tests'],
  ['post', '/v1/companies/:companyId/channels/telegram/returns/retry'],
  ['post', '/v1/channel-pairings/:challengeId/approve'],
  ['post', '/v1/channel-pairings/:challengeId/reject'],
  ['get', '/v1/channel-return-requests/:requestId'],
  ['get', '/v1/channel-return-requests/:requestId/sources'],
  ['get', '/v1/channel-return-requests/:requestId/preview'],
  ['post', '/v1/channel-return-requests/:requestId/confirm'],
  ['post', '/v1/channel-return-requests/:requestId/reject'],
  // Cowork 21 (ADR-0232, shared identity of 0235): six further adapters, qualified per operation.
  ['get', '/v1/companies/:companyId/channels/:provider'],
  ['put', '/v1/companies/:companyId/channels/:provider'],
  ['post', '/v1/companies/:companyId/channels/:provider/challenges'],
  ['post', '/v1/companies/:companyId/channels/:provider/tests'],
  ['post', '/v1/companies/:companyId/channels/:provider/deliveries/retry'],
  ['post', '/v1/channel-ingress/:provider/:endpointId'],
  // Cowork 21b (ADR-0248): WeCom's URL verification handshake.
  ['get', '/v1/channel-ingress/:provider/:endpointId'],
  // ADR-0239 (Cowork 27): reviewed support reports and confirmed delivery.
  ['get', '/v1/companies/:companyId/feedback'],
  ['put', '/v1/companies/:companyId/feedback/destination'],
  ['post', '/v1/companies/:companyId/feedback/reports'],
  ['get', '/v1/feedback/reports/:reportId'],
  ['patch', '/v1/feedback/reports/:reportId'],
  ['get', '/v1/feedback/reports/:reportId/screenshot'],
  ['put', '/v1/feedback/reports/:reportId/screenshot'],
  ['post', '/v1/feedback/reports/:reportId/preview'],
  ['post', '/v1/feedback/reports/:reportId/discard'],
  ['post', '/v1/feedback/reports/:reportId/submit'],
  ['post', '/v1/feedback/reports/:reportId/reconcile'],
  ['post', '/v1/plan-drafts/:draftId/objective-confirmations'],
  ['post', '/v1/plan-drafts/:draftId/review-answers'],
] as const;

const tenantPost = (
  path: Record<string, z.ZodType>,
  body: z.ZodType | null,
  schema: z.ZodType,
  status: '200' | '201' = '200',
) =>
  op({
    requestParams: { path: z.object(path), header: tenantHeader },
    ...(body ? { requestBody: json(body) } : {}),
    responses: {
      [status]: { description: 'OK', ...json(schema) },
      ...errors,
      '409': problem('Conflict'),
    },
  });
/** Cowork 14e: an operation of the run itself (its signed run envelope as bearer). */
const runEnvelopeOp = (
  path: Record<string, z.ZodType>,
  body: z.ZodType | null,
  schema: z.ZodType,
  status: '200' | '201' = '200',
) =>
  op({
    security: [{ bearer: [] }],
    requestParams: { path: z.object(path) },
    ...(body ? { requestBody: json(body) } : {}),
    responses: {
      [status]: { description: 'OK', ...json(schema) },
      ...(status === '201' ? { '200': { description: 'Replayed', ...json(schema) } } : {}),
      '400': errors['400'],
      '401': problem('No valid run envelope for this run'),
      '404': errors['404'],
      '409': problem('Refused by the run fence, the decision state or the command state'),
      '412': problem('Another command generation (`session_command_generation_changed`)'),
      '422': problem('The client request ID was used for another request'),
    },
  });
/** Catalog operations share one shape: X-Tenant-Id, optional idempotency, standard errors. */
const tenantGet = (path: Record<string, z.ZodType>, schema: z.ZodType, query?: z.ZodObject) =>
  op({
    requestParams: { path: z.object(path), header: tenantHeader, ...(query ? { query } : {}) },
    responses: { '200': { description: 'OK', ...json(schema) }, ...errors },
  });
const tenantCreate = (path: Record<string, z.ZodType>, body: z.ZodType, schema: z.ZodType) =>
  op({
    requestParams: { path: z.object(path), header: tenantHeader.extend(idempotencyHeader.shape) },
    requestBody: json(body),
    responses: {
      '201': { description: 'Created', ...json(schema) },
      ...errors,
      '409': problem('Conflicts with an existing record'),
      '422': problem('Idempotency key reused with different body'),
    },
  });

/** Optimistic update of a versioned record: If-Match required (428), stale version 412. */
const tenantPatch = (path: Record<string, z.ZodType>, body: z.ZodType, schema: z.ZodType) =>
  op({
    requestParams: {
      path: z.object(path),
      header: tenantHeader.extend({ 'if-match': z.string() }),
    },
    requestBody: json(body),
    responses: {
      '200': { description: 'Updated', headers: etag, ...json(schema) },
      ...errors,
      '409': problem('Conflict (cycle, terminal state or illegal transition)'),
      '412': problem('Stale version'),
      '428': problem('If-Match required'),
    },
  });

/** A versioned state change with no body fields beyond the optional body: If-Match required. */
const tenantIfMatch = (
  path: Record<string, z.ZodType>,
  body: z.ZodType | null,
  schema: z.ZodType,
) =>
  op({
    requestParams: {
      path: z.object(path),
      header: tenantHeader.extend({ 'if-match': z.string() }),
    },
    ...(body ? { requestBody: json(body) } : {}),
    responses: {
      '200': { description: 'Updated', headers: etag, ...json(schema) },
      ...errors,
      '409': problem('Conflict (terminal state or wrong kind)'),
      '412': problem('Stale version'),
      '428': problem('If-Match required'),
    },
  });

const op = (o: ZodOpenApiOperationObject) => ({ security: [{ bearer: [] }], ...o });

/** ADR-0226: the file-batch routes (installation transport and people's endpoints). */
/** ADR-0227 addendum (Cowork 13b): isolated browser sessions opened from a search citation. */
function browserSessionPaths() {
  const session = { sessionId: Uuid };
  const change = (body: z.ZodType, what: string) =>
    op({
      requestParams: {
        path: z.object(session),
        header: tenantHeader.extend({ 'if-match': z.string() }),
      },
      requestBody: json(body),
      responses: {
        '200': { description: what, ...json(BrowserSession) },
        ...errors,
        '403': problem(
          'Wrong role, or the address is outside the approved destinations (`browser_destination_denied`)',
        ),
        '409': problem(
          'The session does not accept the action (`browser_session_inactive`), the employee holds control (`browser_control_required`) or the navigation limit was reached (`browser_navigation_limit`)',
        ),
        '412': problem('Stale session version'),
        '428': problem('If-Match required'),
      },
    });
  return {
    '/v1/agent-runs/{runId}/browser-sessions': {
      get: tenantGet({ runId: Uuid }, RunBrowserSessions),
      post: op({
        requestParams: { path: z.object({ runId: Uuid }), header: tenantHeader },
        requestBody: json(BrowserSessionCreate),
        responses: {
          '200': { description: 'The open session for this citation', ...json(BrowserSession) },
          '201': { description: 'Requested (or denied) session', ...json(BrowserSession) },
          ...errors,
          '403': problem('Wrong role, or the citation is not an http(s) address'),
          '409': problem(
            'No isolated browser on this deployment (`browser_isolation_unavailable`); nothing recorded',
          ),
        },
      }),
    },
    '/v1/browser-sessions/{sessionId}': { get: tenantGet(session, BrowserSession) },
    '/v1/browser-sessions/{sessionId}/navigation': {
      post: change(BrowserSessionNavigate, 'Navigation queued for the worker'),
    },
    '/v1/browser-sessions/{sessionId}/control': {
      post: change(BrowserSessionControl, 'Control granted or taken back'),
    },
    '/v1/browser-sessions/{sessionId}/stop': {
      post: change(BrowserSessionStop, 'Stopped, or stop requested'),
    },
    '/v1/browser-sessions/{sessionId}/clear': {
      post: change(BrowserSessionClear, 'Cleared, or clear requested'),
    },
  };
}

/** ADR-0232 (Cowork 20): Telegram chat bindings, chat drafts and the web sign-in handoff. */
/** ADR-0239 (Cowork 27): reviewed support reports and confirmed delivery. */
function feedbackPaths() {
  const company = z.object({ companyId: Uuid });
  const report = z.object({ reportId: Uuid });
  const stale = problem('The report changed since it was read (current revision in the problem)');
  const draftOnly = problem(
    'Already sent and unsettled (`feedback_already_submitted`) or delivered/discarded (`feedback_report_closed`)',
  );
  const reportOk = (description: string) => ({ description, ...json(FeedbackReport) });
  return {
    '/v1/companies/{companyId}/feedback': {
      get: op({
        requestParams: { path: company, header: tenantHeader },
        responses: {
          '200': {
            description: 'Support destination, your reports and what you may do',
            ...json(FeedbackOverview),
          },
          ...errors,
        },
      }),
    },
    '/v1/companies/{companyId}/feedback/destination': {
      put: op({
        requestParams: { path: company, header: tenantHeader },
        requestBody: json(SupportDestinationConfigure),
        responses: {
          '200': { description: 'Saved as a new revision', ...json(FeedbackOverview) },
          ...errors,
          '412': problem('The destination changed since it was read'),
        },
      }),
    },
    '/v1/companies/{companyId}/feedback/reports': {
      post: op({
        requestParams: { path: company, header: tenantHeader.extend(idempotencyHeader.shape) },
        requestBody: json(FeedbackReportCreate),
        responses: { '201': reportOk('A private, redacted draft'), ...errors },
      }),
    },
    '/v1/feedback/reports/{reportId}': {
      get: op({
        requestParams: { path: report, header: tenantHeader },
        responses: { '200': reportOk('Your report and its delivery attempts'), ...errors },
      }),
      patch: op({
        requestParams: { path: report, header: tenantHeader },
        requestBody: json(FeedbackReportEdit),
        responses: {
          '200': reportOk('A new, redacted revision; the review is cleared'),
          ...errors,
          '409': draftOnly,
          '412': stale,
        },
      }),
    },
    '/v1/feedback/reports/{reportId}/screenshot': {
      get: op({
        requestParams: { path: report, header: tenantHeader },
        responses: {
          '200': {
            description: 'The exact image that would be sent, never cached',
            content: {
              'image/png': { schema: { type: 'string', format: 'binary' } },
              'image/jpeg': { schema: { type: 'string', format: 'binary' } },
              'image/webp': { schema: { type: 'string', format: 'binary' } },
            },
          },
          ...errors,
        },
      }),
      put: op({
        requestParams: { path: report, header: tenantHeader },
        requestBody: json(FeedbackScreenshotPut),
        responses: {
          '200': reportOk('Attached (any previous image is deleted); a new revision'),
          ...errors,
          '409': draftOnly,
          '412': stale,
        },
      }),
    },
    '/v1/feedback/reports/{reportId}/preview': {
      post: op({
        requestParams: { path: report, header: tenantHeader },
        requestBody: json(FeedbackRevision),
        responses: {
          '200': {
            description:
              'Exactly what would be sent and where; with a destination, the review submit requires',
            ...json(FeedbackPreview),
          },
          ...errors,
          '409': draftOnly,
          '412': stale,
        },
      }),
    },
    '/v1/feedback/reports/{reportId}/discard': {
      post: op({
        requestParams: { path: report, header: tenantHeader },
        requestBody: json(FeedbackRevision),
        responses: {
          '200': reportOk('Discarded; content and screenshot deleted'),
          ...errors,
          '409': draftOnly,
          '412': stale,
        },
      }),
    },
    '/v1/feedback/reports/{reportId}/submit': {
      post: op({
        requestParams: {
          path: report,
          header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
        },
        requestBody: json(FeedbackSubmit),
        responses: {
          '200': reportOk('This key already claimed an attempt; nothing was sent again'),
          '201': reportOk(
            "Sent once; `delivered` only with the intake's authenticated acceptance, otherwise pending, unknown, rejected or not sent",
          ),
          ...errors,
          '409': problem(
            'No destination (`support_destination_missing`), delivery unavailable (`support_destination_unavailable`), review stale (`feedback_review_stale`), already sent (`feedback_already_submitted`) or closed (`feedback_report_closed`)',
          ),
          '412': stale,
          '422': problem('Idempotency-Key reused with a different body'),
        },
      }),
    },
    '/v1/feedback/reports/{reportId}/reconcile': {
      post: op({
        requestParams: { path: report, header: tenantHeader },
        requestBody: json(FeedbackReconcile),
        responses: {
          '200': reportOk("Reconciled by the attempt's delivery key"),
          ...errors,
          '409': problem(
            'In progress (`feedback_delivery_in_progress`), already known (`feedback_nothing_to_reconcile`), destination changed (`support_destination_changed`) or unavailable (`support_destination_unavailable`)',
          ),
        },
      }),
    },
  };
}

function channelBindingPaths() {
  const company = z.object({ companyId: Uuid });
  const challenge = z.object({ challengeId: Uuid });
  const binding = z.object({ bindingId: Uuid });
  return {
    '/v1/companies/{companyId}/channels/telegram': {
      get: op({
        requestParams: { path: company, header: tenantHeader },
        responses: {
          '200': {
            description: 'Bot, open challenge and visible bindings',
            ...json(TelegramChannelSetup),
          },
          ...errors,
        },
      }),
      put: op({
        requestParams: { path: company, header: tenantHeader },
        requestBody: json(TelegramBotConfigure),
        responses: {
          '200': {
            description: 'Saved; verified only when the adapter read the bot identity',
            ...json(TelegramChannelSetup),
          },
          ...errors,
          '409': problem('Another bot while chats are bound (`channel_bot_in_use`)'),
          '412': problem('The bot changed since it was read'),
        },
      }),
    },
    '/v1/companies/{companyId}/channels/telegram/challenges': {
      post: op({
        requestParams: { path: company, header: tenantHeader },
        requestBody: json(ChannelChallengeCreate),
        responses: {
          '201': {
            description: 'Challenge with its one-time code',
            ...json(ChannelChallengeCreated),
          },
          ...errors,
          '409': problem(
            'No verified bot (`channel_bot_unverified`) or already bound (`channel_binding_exists`)',
          ),
        },
      }),
    },
    '/v1/companies/{companyId}/channels/telegram/deliveries/retry': {
      post: op({
        requestParams: { path: company, header: tenantHeader },
        responses: {
          '200': { description: 'One delivery pass', ...json(ChannelDeliveryPass) },
          ...errors,
        },
      }),
    },
    '/v1/companies/{companyId}/channels/handoffs': {
      post: op({
        requestParams: { path: company, header: tenantHeader },
        requestBody: json(ChannelHandoffCreate),
        responses: {
          '201': {
            description: 'A new handoff; the previous one is superseded',
            ...json(ChannelHandoff),
          },
          ...errors,
        },
      }),
    },
    '/v1/channel-challenges/{challengeId}': {
      get: op({
        requestParams: { path: challenge, header: tenantHeader },
        responses: {
          '200': {
            description: 'Your challenge (Telegram) or your pairing review (other providers)',
            ...json(ChannelChallengeView),
          },
          ...errors,
        },
      }),
    },
    '/v1/channel-challenges/{challengeId}/confirm': {
      post: op({
        requestParams: { path: challenge, header: tenantHeader },
        requestBody: json(ChannelBindingConfirm),
        responses: {
          '201': { description: 'Bound', ...json(AnyChannelBinding) },
          ...errors,
          '409': problem(
            'Not claimed, expired or used (`channel_challenge_closed`), another chat (`channel_identity_mismatch`) or already bound (`channel_binding_exists`)',
          ),
        },
      }),
    },
    '/v1/channel-bindings/{bindingId}/disconnect': {
      post: op({
        requestParams: { path: binding, header: tenantHeader },
        requestBody: json(ChannelBindingDisconnect),
        responses: {
          '200': {
            description: 'Disconnected; queued sends fenced',
            ...json(ChannelBindingDisconnected),
          },
          ...errors,
          '409': problem('Already disconnected (`channel_binding_disconnected`)'),
          '412': problem('The binding changed since it was read'),
        },
      }),
    },
    '/v1/channel-bindings/{bindingId}/deliveries': {
      get: op({
        requestParams: { path: binding, header: tenantHeader },
        responses: {
          '200': { description: 'Delivery attempts (no text)', ...json(ChannelDeliveryList) },
          ...errors,
        },
      }),
    },
    '/v1/channel-drafts/{draftId}': {
      get: op({
        requestParams: { path: z.object({ draftId: Uuid }), header: tenantHeader },
        responses: { '200': { description: 'Your chat draft', ...json(ChannelDraft) }, ...errors },
      }),
    },
    '/v1/channel-handoffs/redeem': {
      post: op({
        requestParams: { header: tenantHeader },
        requestBody: json(ChannelHandoffRedeem),
        responses: {
          '200': { description: 'Redeemed: where to continue', ...json(ChannelHandoffRedeemed) },
          ...errors,
          '409': problem('Expired, used or replaced (`channel_handoff_expired`)'),
        },
      }),
    },
    '/webhooks/telegram/{endpointId}': {
      post: {
        security: [],
        description:
          "Telegram Bot API webhook. X-Telegram-Bot-Api-Secret-Token must equal the bot's webhook secret; each update id is processed once per bot; messages older than five minutes are ignored. The live adapter is not yet qualified.",
        requestParams: {
          path: z.object({ endpointId: Uuid }),
          header: z.object({ 'x-telegram-bot-api-secret-token': z.string() }),
        },
        requestBody: json(z.object({ update_id: z.number().int() }).loose()),
        responses: {
          '200': { description: 'Processed, ignored or duplicate', ...json(TelegramWebhookAck) },
          '400': problem('Not a Telegram update'),
          '401': problem('Unknown endpoint, unverified bot or wrong secret'),
          '429': problem('Too many deliveries from this client IP'),
        },
      },
    },
  };
}

/** Cowork 21: Slack, Discord, WeCom, Lark, DingTalk and personal WeChat adapters. */
function channelAdapterPaths() {
  const path = z.object({ companyId: Uuid, provider: ChannelAdapterProvider });
  const notPermitted = 'Personal WeChat (`channel_provider_not_permitted`)';
  return {
    '/v1/companies/{companyId}/channels/{provider}': {
      get: op({
        requestParams: { path, header: tenantHeader },
        responses: {
          '200': {
            description: 'Account, one qualification record per operation, and open challenge',
            ...json(ChannelAdapterOverview),
          },
          ...errors,
        },
      }),
      put: op({
        requestParams: { path, header: tenantHeader },
        requestBody: json(ChannelAccountConfigure),
        responses: {
          '200': {
            description: 'Saved; unverified until a credential check passes',
            ...json(ChannelAdapterOverview),
          },
          ...errors,
          '409': problem(notPermitted),
          '412': problem('The account changed since it was read'),
        },
      }),
    },
    '/v1/companies/{companyId}/channels/{provider}/challenges': {
      post: op({
        requestParams: { path, header: tenantHeader },
        requestBody: json(ChannelAdapterChallengeCreate),
        responses: {
          '201': { description: 'One-use pairing code', ...json(ChannelAdapterChallengeCreated) },
          ...errors,
          '409': problem(
            `Unverified account (\`channel_account_unverified\`), already bound (\`channel_binding_exists\`) or ${notPermitted}`,
          ),
        },
      }),
    },
    '/v1/companies/{companyId}/channels/{provider}/tests': {
      post: op({
        requestParams: { path, header: tenantHeader },
        requestBody: json(ChannelAdapterTestRun),
        responses: {
          '200': {
            description: 'The observation; a stand-in observation never qualifies',
            ...json(ChannelAdapterTest),
          },
          ...errors,
          '409': problem(
            `No account (\`channel_account_unverified\`), another provider account while bound (\`channel_account_in_use\`), unsupported operation (\`channel_operation_unsupported\`) or ${notPermitted}`,
          ),
        },
      }),
    },
    '/v1/companies/{companyId}/channels/{provider}/deliveries/retry': {
      post: op({
        requestParams: { path, header: tenantHeader },
        responses: {
          '200': {
            description:
              'One delivery pass for the account (loopback stand-in only; nothing is qualified)',
            ...json(ChannelDeliveryPass),
          },
          ...errors,
        },
      }),
    },
    '/v1/channel-ingress/{provider}/{endpointId}': {
      post: {
        // Authenticated by the provider's own signature or token, not a bearer token.
        security: [],
        requestParams: {
          path: z.object({ provider: ChannelAdapterProvider, endpointId: Uuid }),
        },
        responses: {
          '200': { description: 'Handshake answer or acknowledgement', ...json(ChannelIngressAck) },
          '400': errors['400'],
          '401': errors['401'],
          '404': errors['404'],
          '409': problem(
            'Live ingress disabled (`channel_adapter_unavailable`), unreadable callback (`channel_operation_unsupported`) or personal WeChat (`channel_provider_not_permitted`)',
          ),
          '429': problem('Rate limited'),
        },
      },
      // Cowork 21b (ADR-0248): WeCom only. The signed, fresh `echostr` must decrypt with the
      // account's EncodingAESKey for its corporation; its plaintext is the answer.
      get: {
        security: [],
        requestParams: {
          path: z.object({ provider: ChannelAdapterProvider, endpointId: Uuid }),
          query: z.object({
            msg_signature: z.string(),
            timestamp: z.string(),
            nonce: z.string(),
            echostr: z.string(),
          }),
        },
        responses: {
          '200': {
            description: 'The decrypted echo, as plain text',
            content: { 'text/plain': { schema: z.string() } },
          },
          '400': errors['400'],
          '401': errors['401'],
          '404': errors['404'],
          '409': problem('Live ingress disabled (`channel_adapter_unavailable`)'),
          '429': problem('Rate limited'),
        },
      },
    },
  };
}

/** ADR-0232 addendum (Cowork 20b): pairing queue, provider tests and file return. */
function channelPairingPaths() {
  const company = z.object({ companyId: Uuid });
  const challenge = z.object({ challengeId: Uuid });
  const request = z.object({ requestId: Uuid });
  return {
    '/v1/companies/{companyId}/channels/pairing': {
      get: tenantGet({ companyId: Uuid }, ChannelPairingOverview),
    },
    '/v1/companies/{companyId}/channels/telegram/tests': {
      post: op({
        requestParams: { path: company, header: tenantHeader },
        requestBody: json(ChannelProviderTestRun),
        responses: {
          '201': { description: 'The recorded observation', ...json(ChannelProviderTest) },
          ...errors,
          '409': problem('No verified bot (`channel_bot_unverified`)'),
        },
      }),
    },
    '/v1/companies/{companyId}/channels/telegram/returns/retry': {
      post: op({
        requestParams: { path: company, header: tenantHeader },
        responses: {
          '200': { description: 'One file return pass', ...json(ChannelReturnPass) },
          ...errors,
        },
      }),
    },
    '/v1/channel-pairings/{challengeId}/approve': {
      post: op({
        requestParams: { path: challenge, header: tenantHeader },
        requestBody: json(ChannelPairingApprove),
        responses: {
          '200': {
            description: 'Already approved: the same binding',
            ...json(ChannelPairingApproved),
          },
          '201': { description: 'Approved and bound', ...json(ChannelPairingApproved) },
          ...errors,
          '409': problem(
            'Closed (`channel_challenge_closed`), another chat (`channel_identity_mismatch`) or already bound (`channel_binding_exists`)',
          ),
        },
      }),
    },
    '/v1/channel-pairings/{challengeId}/reject': {
      post: op({
        requestParams: { path: challenge, header: tenantHeader },
        requestBody: json(ChannelPairingReject),
        responses: {
          '200': { description: 'Rejected (or already rejected)', ...json(ChannelPairingRejected) },
          ...errors,
          '409': problem('Already approved or replaced (`channel_challenge_closed`)'),
        },
      }),
    },
    '/v1/channel-return-requests/{requestId}': {
      get: tenantGet({ requestId: Uuid }, ChannelReturnRequest),
    },
    '/v1/channel-return-requests/{requestId}/sources': {
      get: tenantGet({ requestId: Uuid }, ChannelReturnSourceList),
    },
    '/v1/channel-return-requests/{requestId}/preview': {
      get: tenantGet({ requestId: Uuid }, ChannelReturnPreview, z.object({ artifactId: Uuid })),
    },
    '/v1/channel-return-requests/{requestId}/confirm': {
      post: op({
        requestParams: { path: request, header: tenantHeader },
        requestBody: json(ChannelReturnConfirm),
        responses: {
          '200': {
            description: 'Already confirmed: the same selection',
            ...json(ChannelReturnDecided),
          },
          '201': {
            description: 'Selection pinned and delivery attempted',
            ...json(ChannelReturnDecided),
          },
          ...errors,
          '409': problem(
            'Closed (`channel_return_closed`), destination changed (`channel_return_destination_changed`), source not shareable (`channel_return_source_ineligible`) or no current credential test (`channel_provider_test_required`)',
          ),
          '412': problem('The request changed since it was read'),
        },
      }),
    },
    '/v1/channel-return-requests/{requestId}/reject': {
      post: op({
        requestParams: { path: request, header: tenantHeader },
        requestBody: json(ChannelReturnReject),
        responses: {
          '200': { description: 'Declined (or already declined)', ...json(ChannelReturnDecided) },
          ...errors,
          '409': problem('Already approved (`channel_return_closed`)'),
          '412': problem('The request changed since it was read'),
        },
      }),
    },
  };
}

/** ADR-0231: one-shot routines (preview, approve, read, cancel). */
function oneShotRoutinePaths() {
  const company = z.object({ companyId: Uuid });
  const routine = z.object({ routineId: Uuid });
  return {
    '/v1/companies/{companyId}/routines/preview': {
      post: op({
        requestParams: { path: company, header: tenantHeader },
        requestBody: json(OneShotRoutineTerms),
        responses: {
          '200': {
            description: 'What would run; nothing is written',
            ...json(OneShotRoutinePreview),
          },
          ...errors,
          '422': problem('The local time does not occur in the zone (`routine_time_nonexistent`)'),
        },
      }),
    },
    '/v1/companies/{companyId}/routines': {
      get: op({
        requestParams: { path: company, header: tenantHeader },
        responses: {
          '200': { description: 'Routines, newest first', ...json(OneShotRoutineList) },
          ...errors,
        },
      }),
      post: op({
        requestParams: { path: company, header: tenantHeader.merge(idempotencyHeader) },
        requestBody: json(OneShotRoutineApproval),
        responses: {
          '201': { description: 'Approved', headers: etag, ...json(OneShotRoutine) },
          ...errors,
          '403': problem(
            'Wrong role, or positive spend without an owner (`routine_owner_required`)',
          ),
          '409': problem(
            'The employee, policy or project no longer allows the run (`routine_terms_unavailable`)',
          ),
          '412': problem('The preview changed (`routine_preview_stale`)'),
          '422': problem(
            'DST fold unchosen (`routine_time_ambiguous`) or gap (`routine_time_nonexistent`)',
          ),
        },
      }),
    },
    '/v1/routines/{routineId}': {
      get: op({
        requestParams: { path: routine, header: tenantHeader },
        responses: {
          '200': { description: 'The routine record', headers: etag, ...json(OneShotRoutine) },
          ...errors,
        },
      }),
    },
    '/v1/routines/{routineId}/cancel': {
      post: op({
        requestParams: { path: routine, header: tenantHeader.extend({ 'if-match': z.string() }) },
        responses: {
          '200': {
            description: 'Cancelled before it fired',
            headers: etag,
            ...json(OneShotRoutine),
          },
          ...errors,
          '403': problem('Not the sponsor, an owner or an admin (`routine_cancel_forbidden`)'),
          '409': problem('Already fired, ended or cancelled (`routine_not_cancellable`)'),
          '412': problem('Stale version'),
          '428': problem('If-Match required'),
        },
      }),
    },
  };
}

/** ADR-0231 addendum 2 (19c): presets, conversation drafts, Run now and the ledger. */
function routinePresetPaths() {
  const session = z.object({ sessionId: Uuid });
  const routine = z.object({ routineId: Uuid });
  const required = tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) });
  return {
    '/v1/companies/{companyId}/routine-presets': {
      get: op({
        requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
        responses: {
          '200': { description: 'The schedule presets', ...json(RoutinePresetList) },
          ...errors,
        },
      }),
    },
    '/v1/cowork-sessions/{sessionId}/routine-drafts/preview': {
      post: op({
        requestParams: { path: session, header: tenantHeader },
        requestBody: json(RoutineDraftTerms),
        responses: {
          '200': {
            description: 'What would run; nothing is written',
            ...json(RoutineDraftPreview),
          },
          ...errors,
        },
      }),
    },
    '/v1/cowork-sessions/{sessionId}/routine-drafts': {
      post: op({
        requestParams: { path: session, header: required },
        requestBody: json(RoutineDraftApproval),
        responses: {
          '201': { description: 'Approved', headers: etag, ...json(RecurringRoutine) },
          ...errors,
          '403': problem('Positive caps without an owner (`routine_owner_required`)'),
          '409': problem(
            'The employee, policy or project no longer allows the run (`routine_terms_unavailable`)',
          ),
          '412': problem('The preview changed (`routine_preview_stale`)'),
          '422': problem('Idempotency-Key reused with another body (`idempotency_key_reuse`)'),
        },
      }),
    },
    '/v1/cowork-sessions/{sessionId}/routines': {
      get: op({
        requestParams: { path: session, header: tenantHeader },
        responses: {
          '200': {
            description: 'The routines of the conversation, newest first',
            ...json(ConversationRoutineList),
          },
          ...errors,
        },
      }),
    },
    '/v1/recurring-routines/{routineId}/occurrences': {
      get: op({
        requestParams: {
          path: routine,
          header: tenantHeader,
          query: z.object({
            before: Uuid.optional(),
            limit: z.coerce.number().int().min(1).max(50).optional(),
          }),
        },
        responses: {
          '200': { description: 'The ledger, newest first', ...json(RoutineOccurrencePage) },
          ...errors,
        },
      }),
    },
    '/v1/recurring-routines/{routineId}/run-now': {
      post: op({
        requestParams: { path: routine, header: required },
        requestBody: json(RoutineRunNow),
        responses: {
          '200': { description: 'The earlier request with this key', ...json(RoutineRunNowResult) },
          '201': {
            description: 'One manual occurrence, fired or denied with why',
            ...json(RoutineRunNowResult),
          },
          ...errors,
          '403': problem(
            'Not the sponsor, an owner or an admin (`routine_run_now_forbidden`); paid terms need an owner (`routine_owner_required`)',
          ),
          '409': problem('Not enabled, expired or fleet stopped (`routine_authority_conflict`)'),
          '412': problem('The terms revision changed (`routine_terms_changed`)'),
          '422': problem('Idempotency-Key reused with another body (`idempotency_key_reuse`)'),
        },
      }),
    },
  };
}

/** ADR-0231 addendum (19b): recurring routines. */
function recurringRoutinePaths() {
  const company = z.object({ companyId: Uuid });
  const routine = z.object({ routineId: Uuid });
  const ifMatch = tenantHeader.extend({ 'if-match': z.string() });
  const changed = (description: string, body?: z.ZodTypeAny) =>
    op({
      requestParams: { path: routine, header: ifMatch },
      ...(body ? { requestBody: json(body) } : {}),
      responses: {
        '200': { description, headers: etag, ...json(RecurringRoutine) },
        ...errors,
        '403': problem('Not the sponsor, an owner or an admin; paid caps need an owner'),
        '409': problem('The authority does not allow this now (`routine_authority_conflict`)'),
        '412': problem('Stale version or preview (`routine_preview_stale`)'),
        '428': problem('If-Match required'),
      },
    });
  return {
    '/v1/companies/{companyId}/recurring-routines/preview': {
      post: op({
        requestParams: { path: company, header: tenantHeader },
        requestBody: json(RecurringRoutineTerms),
        responses: {
          '200': {
            description: 'What would run; nothing is written',
            ...json(RecurringRoutinePreview),
          },
          ...errors,
          '422': problem(
            'The interval anchor does not occur in the zone (`routine_time_nonexistent`)',
          ),
        },
      }),
    },
    '/v1/companies/{companyId}/recurring-routines': {
      get: op({
        requestParams: { path: company, header: tenantHeader },
        responses: {
          '200': {
            description: 'Recurring schedules, newest first',
            ...json(RecurringRoutineList),
          },
          ...errors,
        },
      }),
      post: op({
        requestParams: { path: company, header: tenantHeader.merge(idempotencyHeader) },
        requestBody: json(RecurringRoutineApproval),
        responses: {
          '201': { description: 'Approved', headers: etag, ...json(RecurringRoutine) },
          ...errors,
          '403': problem('Positive caps without an owner (`routine_owner_required`)'),
          '409': problem(
            'The employee, policy or project no longer allows the run (`routine_terms_unavailable`)',
          ),
          '412': problem('The preview changed (`routine_preview_stale`)'),
        },
      }),
    },
    '/v1/recurring-routines/{routineId}': {
      get: op({
        requestParams: { path: routine, header: tenantHeader },
        responses: {
          '200': { description: 'The schedule record', headers: etag, ...json(RecurringRoutine) },
          ...errors,
        },
      }),
    },
    '/v1/recurring-routines/{routineId}/revisions': {
      post: changed('Revised', RecurringRoutineApproval),
    },
    '/v1/recurring-routines/{routineId}/approval': {
      post: changed('The draft is enabled', RecurringDraftApproval),
    },
    '/v1/recurring-routines/{routineId}/pause': { post: changed('Paused') },
    '/v1/recurring-routines/{routineId}/resume-preview': {
      get: op({
        requestParams: { path: routine, header: tenantHeader },
        responses: {
          '200': { description: 'What resuming now would do', ...json(RecurringResumePreview) },
          ...errors,
          '409': problem('Not paused (`routine_authority_conflict`)'),
        },
      }),
    },
    '/v1/recurring-routines/{routineId}/resume': {
      post: changed('Resumed', RecurringRoutineResume),
    },
    '/v1/recurring-routines/{routineId}/cancel': { post: changed('Cancelled') },
    '/v1/agent-runs/{runId}/routine-proposals': {
      post: op({
        requestParams: {
          path: z.object({ runId: Uuid }),
          header: z.object({ authorization: z.string() }).merge(idempotencyHeader),
        },
        requestBody: json(RecurringRoutineProposal),
        responses: {
          '201': {
            description: 'A draft awaiting a person',
            headers: etag,
            ...json(RecurringRoutine),
          },
          ...errors,
          '401': problem('Missing or invalid run envelope'),
          '409': problem('The run ended (`run_effect_refused`)'),
        },
      }),
    },
  };
}

/** ADR-0230: team mail between assignments of an applied plan. */
function teamMailPaths() {
  const message = z.object({ messageId: Uuid });
  const attachment = z.object({ messageId: Uuid, position: z.coerce.number().int().min(0).max(4) });
  const recipientOnly = problem(
    'Not a steward of the addressed assignment (`team_mail_recipient_required`)',
  );
  return {
    '/v1/objectives/{objectiveId}/team-mail': {
      get: op({
        requestParams: {
          path: z.object({ objectiveId: Uuid }),
          header: tenantHeader,
          query: TeamMailMailboxQuery,
        },
        responses: {
          '200': {
            description: 'Assignments and, if asked, one mailbox page',
            ...json(TeamMailMailbox),
          },
          ...errors,
          '403': recipientOnly,
        },
      }),
      post: op({
        requestParams: { path: z.object({ objectiveId: Uuid }), header: tenantHeader },
        requestBody: json(TeamMailSend),
        responses: {
          '200': { description: 'Replay of the same message', ...json(TeamMailMessage) },
          '201': { description: 'Sent (delivered or undelivered)', ...json(TeamMailMessage) },
          ...errors,
          '403': problem(
            'Wrong role, or not a steward of the sender assignment (`team_mail_sender_unauthorized`)',
          ),
          '409': problem(
            'Client message id reused (`team_mail_key_reused`) or a reference not produced by the sender assignment (`team_mail_reference_ineligible`)',
          ),
        },
      }),
    },
    '/v1/team-mail/{messageId}': {
      get: op({
        requestParams: { path: message, header: tenantHeader },
        responses: { '200': { description: 'The message', ...json(TeamMailMessage) }, ...errors },
      }),
    },
    '/v1/team-mail/{messageId}/acknowledgement': {
      post: op({
        requestParams: { path: message, header: tenantHeader },
        responses: {
          '200': { description: 'Already acknowledged', ...json(TeamMailMessage) },
          '201': { description: 'Receipt confirmed', ...json(TeamMailMessage) },
          ...errors,
          '403': recipientOnly,
          '409': problem('Not delivered (`team_mail_undelivered`)'),
        },
      }),
    },
    '/v1/team-mail/{messageId}/attachments/{position}': {
      get: op({
        requestParams: { path: attachment, header: tenantHeader },
        responses: {
          '200': {
            description: 'The referenced bytes (image/png or text/plain), never cached',
            content: {
              'image/png': { schema: { type: 'string', format: 'binary' } },
              'text/plain': { schema: { type: 'string' } },
            },
          },
          ...errors,
          '403': recipientOnly,
          '409': problem(
            'Undelivered, revoked (`team_mail_attachment_revoked`), sender authority ended (`team_mail_authority_expired`) or bytes changed (`team_mail_attachment_inaccessible`)',
          ),
        },
      }),
    },
    '/v1/team-mail/{messageId}/attachments/{position}/revocation': {
      post: op({
        requestParams: { path: attachment, header: tenantHeader },
        requestBody: json(TeamMailRevoke),
        responses: {
          '200': { description: 'Already revoked', ...json(TeamMailMessage) },
          '201': { description: 'Revoked', ...json(TeamMailMessage) },
          ...errors,
          '403': problem('Not the sender (`team_mail_sender_unauthorized`)'),
        },
      }),
    },
  };
}

/** ADR-0230 addendum (Cowork 17b): delegations, staged results and the aggregate review. */
function teamAssignmentPaths() {
  const objective = z.object({ objectiveId: Uuid });
  const assignment = z.object({ assignmentId: Uuid });
  const runParams = z.object({ runId: Uuid });
  const decision = (body: z.ZodType, what: string, conflicts: string) =>
    op({
      requestParams: { path: assignment, header: tenantHeader.extend({ 'if-match': z.string() }) },
      requestBody: json(body),
      responses: {
        '200': { description: what, ...json(TeamAssignment) },
        ...errors,
        '403': problem(
          'Not the parent sponsor, an owner or admin (`team_assignment_authority_required`) or a child steward (`team_assignment_child_steward_required`)',
        ),
        '409': problem(conflicts),
        '412': problem('Stale generation'),
        '428': problem('If-Match required'),
      },
    });
  const created = (body: z.ZodType, schema: z.ZodType, what: string, conflicts: string) =>
    op({
      requestParams: { path: objective, header: tenantHeader },
      requestBody: json(body),
      responses: {
        '200': { description: 'Replay', ...json(schema) },
        '201': { description: what, ...json(schema) },
        ...errors,
        '403': problem(
          'Not the parent sponsor or an owner or admin (`team_assignment_authority_required`), or not an independent reviewer (`team_assignment_review_ineligible`)',
        ),
        '409': problem(conflicts),
      },
    });
  const runOp = (body: z.ZodType, schema: z.ZodType, what: string, forbidden: string) => ({
    post: {
      // The hosted worker's signed run envelope: the sender or leader comes from the run.
      security: [{ bearer: [] }],
      requestParams: { path: runParams },
      requestBody: json(body),
      responses: {
        '200': { description: 'Replay', ...json(schema) },
        '201': { description: what, ...json(schema) },
        '400': problem('Validation failed, or a caller-supplied sender, plan or parent'),
        '401': problem('No valid run envelope for this run'),
        '403': problem(forbidden),
        '404': errors['404'],
        '409': problem(
          'Refused: `team_assignment_inactive`, `run_effect_refused` or a state conflict',
        ),
      },
    },
  });
  return {
    '/v1/agent-runs/{runId}/team-mail': runOp(
      TeamMailRunSend,
      TeamMailMessage,
      'Sent by the run (delivered or undelivered)',
      "The run is not its assignment's current mandated run (`team_mail_sender_unauthorized`)",
    ),
    '/v1/agent-runs/{runId}/team-assignments': runOp(
      TeamAssignmentRunPropose,
      TeamAssignment,
      'Proposed by the leader run',
      "The run is not the leader's current mandated run (`team_assignment_leader_required`)",
    ),
    '/v1/objectives/{objectiveId}/team-assignments': {
      get: op({
        requestParams: { path: objective, header: tenantHeader, query: TeamAssignmentQuery },
        responses: {
          '200': { description: 'Leaders, delegations and results', ...json(TeamAssignmentBoard) },
          ...errors,
        },
      }),
      post: created(
        TeamAssignmentPropose,
        TeamAssignment,
        'Proposed',
        'Key reused, parent inactive, scope exceeded or child unavailable (`team_assignment_*`)',
      ),
    },
    '/v1/team-assignments/{assignmentId}': {
      get: op({
        requestParams: { path: assignment, header: tenantHeader },
        responses: { '200': { description: 'The delegation', ...json(TeamAssignment) }, ...errors },
      }),
    },
    '/v1/team-assignments/{assignmentId}/review': {
      post: decision(
        TeamAssignmentReview,
        'Approved or rejected',
        'Not proposed (`team_assignment_state_conflict`)',
      ),
    },
    '/v1/team-assignments/{assignmentId}/admission': {
      post: decision(
        TeamAssignmentAdmit,
        'Admitted (cap reserved) or already admitted',
        'Not approved, parent inactive, child unavailable or headroom exhausted (`team_assignment_headroom_exhausted`)',
      ),
    },
    '/v1/team-assignments/{assignmentId}/removal': {
      post: decision(
        TeamAssignmentRemove,
        'Removed; new effects fenced',
        'Already ended (`team_assignment_state_conflict`)',
      ),
    },
    '/v1/team-assignments/{assignmentId}/child-run': {
      post: decision(
        TeamAssignmentBindRun,
        'The child run is bound',
        'Not awaiting a run (`team_assignment_state_conflict`) or ineligible run (`team_assignment_run_ineligible`)',
      ),
    },
    '/v1/team-assignments/{assignmentId}/results': {
      post: op({
        requestParams: { path: assignment, header: tenantHeader },
        requestBody: json(TeamAssignmentResultStage),
        responses: {
          '200': { description: 'Replay', ...json(TeamAssignmentResult) },
          '201': { description: 'Staged against its base', ...json(TeamAssignmentResult) },
          ...errors,
          '403': problem('Not a child steward (`team_assignment_child_steward_required`)'),
          '409': problem(
            "Not running (`team_assignment_state_conflict`) or not the bound run's verified bytes in scope (`team_assignment_result_ineligible`)",
          ),
        },
      }),
    },
    '/v1/team-assignment-results/{resultId}/content': {
      get: op({
        requestParams: { path: z.object({ resultId: Uuid }), header: tenantHeader },
        responses: {
          '200': {
            description: 'The pinned bytes, never cached; opening is recorded for the viewer',
            content: {
              'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
            },
          },
          ...errors,
          '409': problem('Bytes changed (`team_assignment_result_inaccessible`)'),
        },
      }),
    },
    '/v1/objectives/{objectiveId}/team-assignments/reconciliation': {
      post: op({
        requestParams: { path: objective, header: tenantHeader },
        requestBody: json(TeamAssignmentReconcile),
        responses: {
          '200': {
            description: 'Descendants closed and charges settled',
            ...json(TeamAssignmentReconciliation),
          },
          ...errors,
          '403': problem(
            'Not the parent sponsor, an owner or admin (`team_assignment_authority_required`)',
          ),
        },
      }),
    },
    '/v1/objectives/{objectiveId}/team-assignments/resolutions': {
      post: created(
        TeamAssignmentResolve,
        TeamAssignmentResolution,
        'Conflict resolved',
        'No conflict there, or already resolved differently (`team_assignment_state_conflict`)',
      ),
    },
    '/v1/objectives/{objectiveId}/team-assignments/reviews': {
      post: created(
        TeamAssignmentAggregateReview,
        TeamAssignmentAggregate,
        'Aggregate decision recorded',
        'Unresolved conflict (`team_assignment_conflict_unresolved`), unopened (`team_assignment_result_unopened`) or ineligible result',
      ),
    },
  };
}

/** ADR-0230 addendum (Cowork 17c): teams, seats, roster edits and per-seat controls. */
function teamSeatPaths() {
  const objective = z.object({ objectiveId: Uuid });
  const team = z.object({ teamId: Uuid });
  const seat = z.object({ teamId: Uuid, seatId: Uuid });
  const ifMatch = tenantHeader.extend({ 'if-match': z.string() });
  const roster = (path: z.ZodObject, body: z.ZodType, ok: string, created: boolean) =>
    op({
      requestParams: { path, header: ifMatch },
      requestBody: json(body),
      responses: {
        [created ? '201' : '200']: { description: ok, ...json(Team) },
        ...errors,
        '403': problem(
          'Not an owner, admin or steward of the leader (`team_roster_authority_required`)',
        ),
        '409': problem('Invalid seat (`team_seat_invalid`) or closed team (`team_closed`)'),
        '412': problem('Stale roster revision'),
        '428': problem('If-Match required'),
      },
    });
  return {
    '/v1/objectives/{objectiveId}/teams': {
      get: op({
        requestParams: { path: objective, header: tenantHeader, query: TeamQuery },
        responses: {
          '200': { description: "The applied plan's teams and seats", ...json(TeamList) },
          ...errors,
        },
      }),
      post: op({
        requestParams: { path: objective, header: tenantHeader },
        requestBody: json(TeamCreate),
        responses: {
          '200': { description: 'Replay', ...json(Team) },
          '201': { description: 'Team set up', ...json(Team) },
          ...errors,
          '403': problem(
            'Not an owner, admin or steward of the leader (`team_roster_authority_required`)',
          ),
          '409': problem(
            'Key reused (`team_key_reused`), plan taken (`team_plan_taken`) or invalid seat (`team_seat_invalid`)',
          ),
        },
      }),
    },
    '/v1/teams/{teamId}': {
      get: op({
        requestParams: { path: team, header: tenantHeader },
        responses: { '200': { description: 'The team', ...json(Team) }, ...errors },
      }),
      patch: roster(team, TeamUpdate, 'Renamed or closed', false),
    },
    '/v1/teams/{teamId}/seats': {
      post: roster(team, TeamSeatAdd, 'Seat added', true),
    },
    '/v1/teams/{teamId}/seats/{seatId}': {
      patch: roster(seat, TeamSeatUpdate, 'Seat re-assigned, promoted or removed', false),
    },
    '/v1/teams/{teamId}/seats/{seatId}/controls': {
      post: op({
        requestParams: { path: seat, header: ifMatch },
        requestBody: json(TeamSeatControl),
        responses: {
          '200': { description: 'Replay', ...json(TeamSeatControlReceipt) },
          '201': { description: 'Control applied', ...json(TeamSeatControlReceipt) },
          ...errors,
          '403': problem(
            'Not acting for the seat (`team_seat_control_forbidden`), or the run start path refused',
          ),
          '409': problem(
            'Not offered in the seat state (`team_seat_control_unavailable`), key reused (`team_key_reused`) or the start path refused',
          ),
          '412': problem('Stale seat version'),
          '428': problem('If-Match required'),
        },
      }),
    },
  };
}

/** ADR-0246 (Cowork 18): comparison groups, single-result selection and stop. */
function comparisonGroupPaths() {
  const task = z.object({ taskId: Uuid });
  const group = z.object({ groupId: Uuid });
  const attempt = z.object({ groupId: Uuid, attemptId: Uuid });
  const ifMatch = tenantHeader.extend({ 'if-match': z.string() });
  return {
    '/v1/tasks/{taskId}/comparison-groups': {
      get: op({
        requestParams: { path: task, header: tenantHeader },
        responses: {
          '200': { description: "The task's comparison groups", ...json(ComparisonGroupList) },
          ...errors,
        },
      }),
      post: op({
        requestParams: { path: task, header: tenantHeader },
        requestBody: json(ComparisonGroupCreate),
        responses: {
          '200': { description: 'Replay', ...json(ComparisonGroup) },
          '201': { description: 'Both attempts reserved and started', ...json(ComparisonGroup) },
          ...errors,
          '409': problem(
            'Insufficient joint headroom (`comparison_headroom_insufficient`), a running group (`comparison_group_running`), key reused (`comparison_key_reused`), not comparable (`comparison_unavailable`) or the start path refused',
          ),
          '412': problem('The brief changed since the preview'),
        },
      }),
    },
    '/v1/tasks/{taskId}/comparison-groups/preview': {
      post: op({
        requestParams: { path: task, header: tenantHeader },
        requestBody: json(ComparisonGroupPreviewRequest),
        responses: {
          '200': {
            description: 'Pinned brief, reservations and headroom',
            ...json(ComparisonGroupPreview),
          },
          ...errors,
        },
      }),
    },
    '/v1/comparison-groups/{groupId}': {
      get: op({
        requestParams: { path: group, header: tenantHeader },
        responses: {
          '200': { description: 'Both attempts side by side', ...json(ComparisonGroup) },
          ...errors,
        },
      }),
    },
    '/v1/comparison-groups/{groupId}/attempts/{attemptId}/evidence': {
      get: op({
        requestParams: { path: attempt, header: tenantHeader },
        responses: {
          '200': {
            description: "The attempt's final files (the open is recorded)",
            ...json(ComparisonAttemptEvidence),
          },
          ...errors,
        },
      }),
    },
    '/v1/comparison-groups/{groupId}/selection': {
      post: op({
        requestParams: { path: group, header: ifMatch },
        requestBody: json(ComparisonSelect),
        responses: {
          '200': { description: 'Replay', ...json(ComparisonGroup) },
          '201': { description: 'Result selected', ...json(ComparisonGroup) },
          ...errors,
          '403': problem(
            'Not an owner, admin or the task reviewer (`comparison_selector_required`)',
          ),
          '409': problem(
            'Already selected (`comparison_already_selected`), stopped (`comparison_group_stopped`), unopened evidence (`comparison_evidence_unopened`), not selectable (`comparison_output_ineligible`) or key reused (`comparison_key_reused`)',
          ),
          '412': problem('Stale group revision or output digest'),
          '428': problem('If-Match required'),
        },
      }),
    },
    '/v1/comparison-groups/{groupId}/stop': {
      post: op({
        requestParams: { path: group, header: ifMatch },
        requestBody: json(ComparisonStop),
        responses: {
          '200': { description: 'Group stopped', ...json(ComparisonGroup) },
          ...errors,
          '403': problem('Not allowed to stop this group (`comparison_stop_forbidden`)'),
          '409': problem('Already stopped (`comparison_group_stopped`)'),
          '412': problem('Stale group revision'),
          '428': problem('If-Match required'),
        },
      }),
    },
  };
}

/** Cowork 10b: duplicate scans, cleanup review and confirmation, and the scan transport. */
function gitChangePaths() {
  const base = '/v1/worker-pools/installations/{installationId}/git-index-jobs';
  const attempt = z.object({ installationId: Uuid, attemptId: Uuid });
  const transport = (params: z.ZodObject, body: z.ZodType, ok: Record<string, unknown>) => ({
    post: {
      security: [{ bearer: [] }],
      requestParams: { path: params },
      requestBody: json(body),
      responses: {
        ...ok,
        '400': errors['400'],
        '401': errors['401'],
        '403': problem(
          'The shared pool token cannot answer Git attempts (`installation_required`)',
        ),
        '404': errors['404'],
        '409': problem(
          'Ended, lease lost, the grant changed (`folder_grant_changed`) or another installation (`installation_mismatch`)',
        ),
        '429': problem('Rate limited'),
      },
    },
  });
  const changeConflicts = problem(
    'Not a completed inspection (`git_inspection_not_ready`), no capability (`git_inspection_unsupported`), no exact diff or no such change (`git_change_unsupported`), review changed (`git_change_review_changed`), untracked removal unconfirmed (`git_change_confirmation_required`), folder changed (`folder_grant_changed`) or write-back unavailable (`folder_write_unavailable`)',
  );
  const grants = problem('Wrong role, or no publish grant (`folder_write_grant_required`)');
  const attemptPath = z.object({ attemptId: Uuid });
  return {
    [`${base}/lease`]: transport(z.object({ installationId: Uuid }), FileBatchLeaseRequest, {
      '200': { description: 'An attempt leased for 60 seconds', ...json(GitIndexLease) },
      '204': { description: 'No attempt for this installation within the wait' },
    }),
    [`${base}/{attemptId}/renew`]: transport(attempt, GitIndexRenew, {
      '200': { description: 'Renewed', ...json(GitIndexRenewed) },
    }),
    [`${base}/{attemptId}/result`]: transport(attempt, GitIndexResult, {
      '204': { description: 'Inspection or receipts recorded' },
    }),
    [`${base}/{attemptId}/fail`]: transport(attempt, GitIndexFailure, {
      '204': { description: 'Failure recorded (a failed change needs reconciliation)' },
    }),
    '/v1/projects/{projectId}/folder-grants/{rootHandle}/git-inspections': {
      post: op({
        requestParams: {
          path: z.object({ projectId: Uuid, rootHandle: Uuid }),
          header: tenantHeader,
        },
        requestBody: json(GitInspectionCreate),
        responses: {
          '202': { description: "Queued on the folder's installation", ...json(GitIndexAttempt) },
          ...errors,
          '409': problem('The installation cannot inspect Git (`git_inspection_unsupported`)'),
        },
      }),
    },
    '/v1/git-index-attempts/{attemptId}': {
      get: tenantGet({ attemptId: Uuid }, GitIndexAttempt),
    },
    '/v1/git-index-attempts/{attemptId}/mutation-preview': {
      post: op({
        requestParams: { path: attemptPath, header: tenantHeader },
        requestBody: json(GitChangeRequest),
        responses: {
          '200': { description: 'The reviewed change', ...json(GitChangePreview) },
          ...errors,
          '403': grants,
          '409': changeConflicts,
        },
      }),
    },
    '/v1/git-index-attempts/{attemptId}/mutations': {
      post: op({
        requestParams: {
          path: attemptPath,
          header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
        },
        requestBody: json(GitChangeConfirm),
        responses: {
          '200': { description: 'Replay of the same confirmation', ...json(GitIndexAttempt) },
          '202': { description: "Queued on the folder's installation", ...json(GitIndexAttempt) },
          ...errors,
          '403': grants,
          '409': changeConflicts,
          '422': problem('Idempotency key reused with a different change'),
        },
      }),
    },
  };
}

function fileDuplicatePaths() {
  const base = '/v1/worker-pools/installations/{installationId}/file-duplicate-jobs';
  const scan = z.object({ installationId: Uuid, scanId: Uuid });
  const transport = (params: z.ZodObject, body: z.ZodType, ok: Record<string, unknown>) => ({
    post: {
      security: [{ bearer: [] }],
      requestParams: { path: params },
      requestBody: json(body),
      responses: {
        ...ok,
        '400': errors['400'],
        '401': errors['401'],
        '403': problem('The shared pool token cannot answer scans (`installation_required`)'),
        '404': errors['404'],
        '409': problem(
          'Ended, expired, lease lost, the grant changed (`folder_grant_changed`) or another installation (`installation_mismatch`)',
        ),
        '429': problem('Rate limited'),
      },
    },
  });
  const cleanupConflicts = problem(
    'Not identical, an alias or another installation (`file_duplicate_selection_invalid`), review changed (`file_duplicate_review_changed`), guard unavailable (`file_duplicate_guard_unavailable`), unconfirmed (`file_batch_confirmation_required`), folder changed (`folder_grant_changed`) or write-back unavailable (`folder_write_unavailable`)',
  );
  const grants = problem(
    'Wrong role, or no stage and publish grant (`folder_write_grant_required`)',
  );
  return {
    [`${base}/lease`]: transport(z.object({ installationId: Uuid }), FileBatchLeaseRequest, {
      '200': { description: 'A scan leased for 60 seconds', ...json(FileDuplicateScanLease) },
      '204': { description: 'No scan for this installation within the wait' },
    }),
    [`${base}/{scanId}/renew`]: transport(scan, FileDuplicateScanRenew, {
      '200': { description: 'Renewed', ...json(FileDuplicateScanRenewed) },
    }),
    [`${base}/{scanId}/result`]: transport(scan, FileDuplicateScanResult, {
      '204': { description: 'Scan recorded' },
    }),
    [`${base}/{scanId}/fail`]: transport(scan, FileDuplicateScanFailure, {
      '204': { description: 'Refusal recorded; nothing was read' },
    }),
    '/v1/projects/{projectId}/file-duplicate-scans': {
      post: op({
        requestParams: { path: z.object({ projectId: Uuid }), header: tenantHeader },
        requestBody: json(FileDuplicateScanCreate),
        responses: {
          '202': { description: 'Queued on each installation', ...json(FileDuplicateScan) },
          ...errors,
          '409': problem('An installation cannot scan (`file_duplicate_scan_unsupported`)'),
        },
      }),
    },
    '/v1/file-duplicate-scans/{scanId}': {
      get: tenantGet({ scanId: Uuid }, FileDuplicateScan),
    },
    '/v1/file-duplicate-scans/{scanId}/cleanup-preview': {
      post: op({
        requestParams: { path: z.object({ scanId: Uuid }), header: tenantHeader },
        requestBody: json(FileDuplicateCleanupRequest),
        responses: {
          '200': {
            description: 'The reviewed removals per folder',
            ...json(FileDuplicateCleanupPreview),
          },
          ...errors,
          '403': grants,
          '409': cleanupConflicts,
        },
      }),
    },
    '/v1/file-duplicate-scans/{scanId}/cleanups': {
      post: op({
        requestParams: {
          path: z.object({ scanId: Uuid }),
          header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
        },
        requestBody: json(FileDuplicateCleanupConfirm),
        responses: {
          '200': { description: 'Replay of the same confirmation', ...json(FileDuplicateCleanup) },
          '202': {
            description: 'One guarded batch staging per folder',
            ...json(FileDuplicateCleanup),
          },
          ...errors,
          '403': grants,
          '409': cleanupConflicts,
          '422': problem('Idempotency key reused with a different cleanup'),
        },
      }),
    },
  };
}

function fileBatchPaths() {
  const base = '/v1/worker-pools/installations/{installationId}/file-batch-jobs';
  const attempt = z.object({ installationId: Uuid, attemptId: Uuid });
  const transport = (params: z.ZodObject, body: z.ZodType, ok: Record<string, unknown>) => ({
    post: {
      security: [{ bearer: [] }],
      requestParams: { path: params },
      requestBody: json(body),
      responses: {
        ...ok,
        '400': errors['400'],
        '401': errors['401'],
        '403': problem(
          'The shared pool token cannot answer file batches (`installation_required`)',
        ),
        '404': errors['404'],
        '409': problem(
          'Ended, expired, lease lost, the grant changed (`folder_grant_changed`) or another installation (`installation_mismatch`)',
        ),
        '429': problem('Rate limited'),
      },
    },
  });
  const ifMatch = tenantHeader.extend({ 'if-match': z.string() });
  const batchChange = (body: z.ZodType, ok: Record<string, unknown>, header = ifMatch) =>
    op({
      requestParams: { path: z.object({ batchId: Uuid }), header },
      requestBody: json(body),
      responses: {
        ...ok,
        ...errors,
        '403': problem('Wrong role, or no current publish grant (`folder_write_grant_required`)'),
        '409': problem(
          'Not publishable (`file_batch_not_publishable`), manifest changed (`file_batch_manifest_changed`), blocked operation (`file_batch_operation_blocked`), missing confirmation (`file_batch_confirmation_required`), folder changed (`folder_grant_changed`), not dedicated (`folder_write_not_dedicated`) or write-back unavailable (`folder_write_unavailable`)',
        ),
        '412': problem('The batch changed since it was reviewed'),
        '428': problem('If-Match required'),
      },
    });
  const writeGrant = z.object({
    projectId: Uuid,
    rootHandle: Uuid,
    capability: z.enum(['stage', 'publish']),
  });
  return {
    [`${base}/lease`]: transport(z.object({ installationId: Uuid }), FileBatchLeaseRequest, {
      '200': { description: 'An attempt leased for 60 seconds', ...json(FileBatchLease) },
      '204': { description: 'No attempt for this installation within the wait' },
    }),
    [`${base}/{attemptId}/renew`]: transport(attempt, FileBatchRenew, {
      '200': { description: 'Renewed; `proceed` false means stop', ...json(FileBatchRenewed) },
    }),
    [`${base}/{attemptId}/receipts`]: transport(attempt, FileBatchReceiptReport, {
      '200': { description: 'Receipt recorded', ...json(FileBatchReceiptAck) },
    }),
    [`${base}/{attemptId}/result`]: transport(attempt, FileBatchAnswer, {
      '204': { description: 'Answer recorded' },
    }),
    [`${base}/{attemptId}/fail`]: transport(attempt, FileBatchFailure, {
      '204': { description: 'Refusal recorded; nothing was changed' },
    }),
    '/v1/companies/{companyId}/folder-write': {
      get: tenantGet({ companyId: Uuid }, FolderWriteSettings),
    },
    '/v1/companies/{companyId}/folder-write/installations/{installationId}': {
      put: op({
        requestParams: {
          path: z.object({ companyId: Uuid, installationId: Uuid }),
          header: tenantHeader.extend({
            'if-match': z.string().meta({ description: 'Opt-in version; "0" before the first' }),
          }),
        },
        requestBody: json(FolderWriteOptIn),
        responses: {
          '200': { description: 'Saved', headers: etag, ...json(FolderWriteOptInResult) },
          ...errors,
          '409': problem('The installation is revoked (`folder_root_inactive`)'),
          '412': problem('Someone changed the setting since it was read'),
          '428': problem('If-Match required'),
        },
      }),
    },
    '/v1/projects/{projectId}/folder-grants/{rootHandle}/write/{capability}': {
      put: op({
        requestParams: {
          path: writeGrant,
          header: tenantHeader.extend({
            'if-match': z.string().meta({ description: 'Grant version; "0" before the first' }),
          }),
        },
        requestBody: json(FolderWriteGrantUpdate),
        responses: {
          '200': { description: 'Granted', headers: etag, ...json(FolderWriteGrant) },
          ...errors,
          '409': problem(
            'Not dedicated (`folder_write_not_dedicated`), no read grant (`folder_grant_revoked`), revoked installation (`folder_root_inactive`) or another installation (`installation_mismatch`)',
          ),
          '412': problem('Someone changed the grant since it was read'),
          '428': problem('If-Match required'),
        },
      }),
      delete: op({
        requestParams: { path: writeGrant, header: ifMatch },
        responses: {
          '200': { description: 'Revoked', headers: etag, ...json(FolderWriteGrant) },
          ...errors,
          '409': problem('Already revoked (`folder_grant_revoked`)'),
          '412': problem('Someone changed the grant since it was read'),
          '428': problem('If-Match required'),
        },
      }),
    },
    '/v1/projects/{projectId}/folder-grants/{rootHandle}/file-batches': {
      post: op({
        requestParams: {
          path: z.object({ projectId: Uuid, rootHandle: Uuid }),
          header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
        },
        requestBody: json(FileBatchCreate),
        responses: {
          '200': { description: 'Replay of the same proposal', headers: etag, ...json(FileBatch) },
          '202': {
            description: 'Proposed; the installation stages it',
            headers: etag,
            ...json(FileBatch),
          },
          ...errors,
          '403': problem('Wrong role, or no current stage grant (`folder_write_grant_required`)'),
          '409': problem(
            'Not dedicated (`folder_write_not_dedicated`), revoked installation (`folder_root_inactive`) or write-back unavailable (`folder_write_unavailable`)',
          ),
          '422': problem('Idempotency key reused with a different proposal'),
        },
      }),
    },
    '/v1/companies/{companyId}/file-batches': {
      get: tenantGet({ companyId: Uuid }, FileBatchList),
    },
    '/v1/file-batches/{batchId}': {
      get: op({
        requestParams: { path: z.object({ batchId: Uuid }), header: tenantHeader },
        responses: {
          '200': { description: 'The batch', headers: etag, ...json(FileBatch) },
          ...errors,
        },
      }),
    },
    '/v1/file-batches/{batchId}/publish': {
      post: batchChange(
        FileBatchPublish,
        {
          '200': {
            description: 'Replay of the same publication',
            headers: etag,
            ...json(FileBatch),
          },
          '202': { description: 'Publication queued', headers: etag, ...json(FileBatch) },
          '422': problem('Idempotency key reused with a different selection'),
        },
        ifMatch.extend({ 'idempotency-key': z.string().min(8).max(128) }),
      ),
    },
    '/v1/file-batches/{batchId}/reconcile': {
      post: batchChange(FileBatchEmpty, {
        '202': { description: 'Reconciliation queued', headers: etag, ...json(FileBatch) },
      }),
    },
    '/v1/file-batches/{batchId}/discard': {
      post: batchChange(FileBatchEmpty, {
        '200': { description: 'Discarded', headers: etag, ...json(FileBatch) },
      }),
    },
  };
}

/** ADR-0219 addendum (09b): file intake, the multi-root explorer, save and copy. */
function folderIntakePaths() {
  const base = '/v1/worker-pools/installations/{installationId}/folder-intake-jobs';
  const transfer = z.object({ installationId: Uuid, transferId: Uuid });
  const leaseQuery = z.object({ leaseId: Uuid });
  const machine = {
    '400': errors['400'],
    '401': errors['401'],
    '403': problem('The shared pool token cannot move intake bytes (`installation_required`)'),
    '404': errors['404'],
    '409': problem(
      'Ended, expired, lease lost, the grant changed (`folder_grant_changed`) or another installation (`installation_mismatch`)',
    ),
    '429': problem('Rate limited'),
  };
  const transport = (params: z.ZodObject, body: z.ZodType, ok: Record<string, unknown>) => ({
    post: {
      security: [{ bearer: [] }],
      requestParams: { path: params },
      requestBody: json(body),
      responses: { ...ok, ...machine },
    },
  });
  const bytes = {
    content: {
      'application/octet-stream': { schema: { type: 'string' as const, format: 'binary' } },
    },
  };
  const keyed = tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) });
  const intakeConflicts = problem(
    'No private path (`folder_intake_unavailable`), unsupported worker (`folder_worker_unsupported`), revoked installation (`folder_root_inactive`), grant changed (`folder_grant_changed`), expired (`folder_intake_expired`), item state (`folder_intake_item_state`), busy (`folder_intake_item_busy`) or relay full (`folder_intake_capacity`)',
  );
  const batchConflicts = problem(
    'Write-back unavailable (`folder_write_unavailable`), unsupported worker (`folder_worker_unsupported`), grant changed (`folder_grant_changed`), already saved (`folder_intake_saved`), destination changed (`folder_intake_destination_changed`), different installations (`folder_transfer_boundary`) or nothing pinned (`folder_intake_item_state`)',
  );
  return {
    '/v1/worker-pools/installations/{installationId}/folder-capabilities': {
      put: {
        security: [{ bearer: [] }],
        requestParams: { path: z.object({ installationId: Uuid }) },
        requestBody: json(FolderCapabilitiesReport),
        responses: {
          '200': { description: 'Recorded', ...json(FolderCapabilitiesRecorded) },
          ...machine,
        },
      },
    },
    [`${base}/lease`]: transport(z.object({ installationId: Uuid }), FolderIntakeLeaseRequest, {
      '200': { description: 'A transfer leased for 60 seconds', ...json(FolderIntakeLease) },
      '204': { description: 'No transfer for this installation within the wait' },
    }),
    [`${base}/{transferId}/renew`]: transport(transfer, FolderIntakeRenew, {
      '200': { description: 'Renewed', ...json(FolderIntakeRenewed) },
    }),
    [`${base}/{transferId}/result`]: transport(transfer, FolderIntakeAnswer, {
      '204': { description: 'Recorded: pinned, delivered or refused as not the declared bytes' },
      '410': problem('A download whose bytes are no longer relayed (`folder_intake_bytes_gone`)'),
    }),
    [`${base}/{transferId}/fail`]: transport(transfer, FolderIntakeFailure, {
      '204': { description: 'Refusal recorded' },
    }),
    [`${base}/{transferId}/content`]: {
      get: {
        security: [{ bearer: [] }],
        requestParams: { path: transfer, query: leaseQuery },
        responses: {
          '200': { description: 'The bytes a person sent (upload)', ...bytes },
          '410': problem('The relay no longer holds them (`folder_intake_bytes_gone`)'),
          ...machine,
        },
      },
      put: {
        security: [{ bearer: [] }],
        requestParams: { path: transfer, query: leaseQuery },
        requestBody: bytes,
        responses: {
          '204': { description: 'The pinned bytes wait in the relay for the asker (download)' },
          '413': problem('Larger than the pinned file'),
          '422': problem('Not the pinned size and digest (`folder_intake_digest_mismatch`)'),
          ...machine,
        },
      },
    },
    '/v1/projects/{projectId}/folder-intakes/preview': {
      post: op({
        requestParams: { path: z.object({ projectId: Uuid }), header: tenantHeader },
        requestBody: json(FolderIntakePreviewRequest),
        responses: {
          '200': { description: 'Per-file checks', ...json(FolderIntakePreview) },
          ...errors,
        },
      }),
    },
    '/v1/projects/{projectId}/folder-intakes': {
      post: op({
        requestParams: { path: z.object({ projectId: Uuid }), header: keyed },
        requestBody: json(FolderIntakeCreate),
        responses: {
          '200': { description: 'Replay of the same declaration', ...json(FolderIntake) },
          '201': { description: 'Declared; send each file next', ...json(FolderIntake) },
          ...errors,
          '409': intakeConflicts,
          '422': problem('Idempotency key reused with a different declaration'),
        },
      }),
    },
    '/v1/projects/{projectId}/folder-explorer': {
      get: op({
        requestParams: {
          path: z.object({ projectId: Uuid }),
          header: tenantHeader,
          query: FolderExplorerQuery,
        },
        responses: {
          '200': { description: 'Granted roots and matches', ...json(FolderExplorer) },
          ...errors,
          '409': problem('The visible roots changed since the cursor (`folder_cursor_stale`)'),
        },
      }),
    },
    '/v1/projects/{projectId}/folder-transfers': {
      post: op({
        requestParams: { path: z.object({ projectId: Uuid }), header: keyed },
        requestBody: json(FolderTransferCreate),
        responses: {
          '200': { description: 'Replay', ...json(FolderBatchStaged) },
          '202': {
            description: 'Copy proposed; the installation stages it',
            ...json(FolderBatchStaged),
          },
          ...errors,
          '403': problem('Wrong role, or no current stage grant (`folder_write_grant_required`)'),
          '409': batchConflicts,
          '422': problem('Idempotency key reused with a different copy'),
        },
      }),
    },
    '/v1/folder-intakes/{intakeId}': {
      get: tenantGet({ intakeId: Uuid }, FolderIntake),
    },
    '/v1/folder-intakes/{intakeId}/items/{itemId}/content': {
      put: op({
        requestParams: { path: z.object({ intakeId: Uuid, itemId: Uuid }), header: tenantHeader },
        requestBody: bytes,
        responses: {
          '200': { description: 'Already pinned; nothing sent again', ...json(FolderIntake) },
          '202': { description: 'Sent; the installation pins it', ...json(FolderIntake) },
          ...errors,
          '409': intakeConflicts,
          '413': problem('Larger than declared'),
          '422': problem('Not the declared size and digest (`folder_intake_digest_mismatch`)'),
        },
      }),
    },
    '/v1/folder-intakes/{intakeId}/items/{itemId}/downloads': {
      post: op({
        requestParams: { path: z.object({ intakeId: Uuid, itemId: Uuid }), header: tenantHeader },
        requestBody: json(FolderIntakeEmpty),
        responses: {
          '202': {
            description: 'The installation sends the pinned bytes',
            ...json(FolderIntakeTransfer),
          },
          ...errors,
          '409': intakeConflicts,
        },
      }),
    },
    '/v1/folder-intakes/{intakeId}/save': {
      post: op({
        requestParams: { path: z.object({ intakeId: Uuid }), header: keyed },
        requestBody: json(FolderIntakeSave),
        responses: {
          '200': { description: 'Replay', ...json(FolderBatchStaged) },
          '202': { description: 'Import batch proposed; review it', ...json(FolderBatchStaged) },
          ...errors,
          '403': problem('Wrong role, or no current stage grant (`folder_write_grant_required`)'),
          '409': batchConflicts,
          '422': problem('Idempotency key reused'),
        },
      }),
    },
    '/v1/folder-intake-transfers/{transferId}': {
      get: tenantGet({ transferId: Uuid }, FolderIntakeTransfer),
    },
    '/v1/folder-intake-transfers/{transferId}/content': {
      get: op({
        requestParams: { path: z.object({ transferId: Uuid }), header: tenantHeader },
        responses: {
          '200': { description: 'The pinned file (for the asker, 5 minutes)', ...bytes },
          ...errors,
          '409': problem('The link is stale (`folder_intake_download_expired`)'),
        },
      }),
    },
  };
}

export function buildOpenApi(): OpenApiDocument {
  return createDocument({
    openapi: '3.1.0',
    info: { title: 'AI Company OS Control Plane', version: '1.0.0' },
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    },
    paths: {
      '/v1/me': {
        get: op({
          responses: { '200': { description: 'Caller', ...json(Me) }, '401': errors['401'] },
        }),
      },
      '/v1/me/push-subscriptions': {
        get: op({
          requestParams: { header: tenantHeader },
          responses: {
            '200': {
              description: "The caller's browser push subscriptions in the tenant (ADR-0058)",
              ...json(PushSubscriptionList),
            },
            ...errors,
          },
        }),
        post: op({
          requestParams: { header: tenantHeader },
          requestBody: json(PushSubscriptionCreate),
          responses: {
            '200': {
              description: "This browser's subscription updated",
              ...json(PushSubscription),
            },
            '201': { description: 'Subscribed', ...json(PushSubscription) },
            '409': problem('Too many subscribed browsers'),
            '503': problem('Browser push is not configured (push_not_configured)'),
            ...errors,
          },
        }),
      },
      '/v1/me/push-subscriptions/{subscriptionId}': {
        patch: op({
          requestParams: { header: tenantHeader, path: z.object({ subscriptionId: Uuid }) },
          requestBody: json(PushSubscriptionUpdate),
          responses: {
            '200': { description: 'Renamed (ADR-0141)', ...json(PushSubscription) },
            ...errors,
          },
        }),
        delete: op({
          requestParams: { header: tenantHeader, path: z.object({ subscriptionId: Uuid }) },
          responses: { '204': { description: 'Unsubscribed' }, ...errors },
        }),
      },
      '/v1/me/push-subscriptions/{subscriptionId}/deliveries': {
        get: op({
          requestParams: {
            header: tenantHeader,
            path: z.object({ subscriptionId: Uuid }),
            query: ListQuery,
          },
          responses: {
            '200': { description: 'Recent deliveries (ADR-0150)', ...json(PushDeliveryPage) },
            ...errors,
          },
        }),
      },
      // ADR-0153: whether one delivery still stands for work the caller can do, resolved now.
      '/v1/me/push-subscriptions/{subscriptionId}/deliveries/{deliveryId}/action': {
        get: tenantGet({ subscriptionId: Uuid, deliveryId: Uuid }, PushDeliveryAction),
      },
      // ADR-0193: one absolute pause end on one of the caller's own browsers; kinds unchanged.
      '/v1/me/push-subscriptions/{subscriptionId}/pause': {
        put: op({
          requestParams: { header: tenantHeader, path: z.object({ subscriptionId: Uuid }) },
          requestBody: json(PushSubscriptionPause),
          responses: {
            '200': { description: 'Paused until the given time', ...json(PushSubscription) },
            ...errors,
          },
        }),
        delete: op({
          requestParams: { header: tenantHeader, path: z.object({ subscriptionId: Uuid }) },
          responses: {
            '200': { description: 'Resumed now', ...json(PushSubscription) },
            ...errors,
          },
        }),
      },
      // ADR-0247: four Cowork classes per browser, at an expected revision; one test a minute.
      '/v1/me/push-subscriptions/{subscriptionId}/cowork-preferences': {
        get: tenantGet({ subscriptionId: Uuid }, CoworkNotificationPreferences),
        put: op({
          requestParams: { header: tenantHeader, path: z.object({ subscriptionId: Uuid }) },
          requestBody: json(CoworkNotificationPreferencesUpdate),
          responses: {
            '200': { description: 'Saved (or unchanged)', ...json(CoworkNotificationPreferences) },
            ...errors,
            '412': problem('The choices changed since they were read (precondition_failed)'),
          },
        }),
      },
      '/v1/me/push-subscriptions/{subscriptionId}/cowork-preferences/test': {
        post: op({
          requestParams: { header: tenantHeader, path: z.object({ subscriptionId: Uuid }) },
          requestBody: json(DeviceTestRequest),
          responses: {
            '200': { description: 'The test outcome', ...json(DeviceTestResult) },
            ...errors,
            '429': problem('A test was sent to this browser less than a minute ago (rate_limited)'),
          },
        }),
      },
      '/v1/tenants': {
        post: op({
          requestParams: { header: idempotencyHeader },
          requestBody: json(TenantCreate),
          responses: {
            '201': { description: 'Created', ...json(Tenant) },
            ...errors,
            '409': problem('Slug already used'),
            '422': problem('Idempotency key reused with different body'),
            '429': problem('Rate limited'),
          },
        }),
      },
      '/v1/tenants/{tenantId}': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }) },
          responses: { '200': { description: 'Tenant', ...json(Tenant) }, ...errors },
        }),
      },
      '/v1/tenants/{tenantId}/companies': {
        post: op({
          requestParams: { path: z.object({ tenantId: Uuid }), header: idempotencyHeader },
          requestBody: json(CompanyCreate),
          responses: {
            '201': { description: 'Created', headers: etag, ...json(Company) },
            ...errors,
            '409': problem('Slug already used in tenant'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }), query: ListQuery },
          responses: { '200': { description: 'Page', ...json(CompanyPage) }, ...errors },
        }),
      },
      '/v1/companies/{companyId}': {
        get: op({
          requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'Company', headers: etag, ...json(Company) },
            ...errors,
          },
        }),
        patch: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(CompanyUpdate),
          responses: {
            '200': { description: 'Updated', headers: etag, ...json(Company) },
            ...errors,
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/companies/{companyId}/projects': {
        post: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(ProjectCreate),
          responses: {
            '201': { description: 'Created', headers: etag, ...json(Project) },
            ...errors,
            '409': problem(
              'Slug already used in company, or `onlyIfFirst` and the company has a project (`first_project_exists`, ADR-0171)',
            ),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
        get: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader,
            query: ListQuery,
          },
          responses: { '200': { description: 'Page', ...json(ProjectPage) }, ...errors },
        }),
      },
      '/v1/projects/{projectId}': {
        get: op({
          requestParams: { path: z.object({ projectId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'Project', headers: etag, ...json(Project) },
            ...errors,
          },
        }),
        patch: tenantPatch({ projectId: Uuid }, ProjectUpdate, Project),
      },
      '/v1/companies/{companyId}/objectives': {
        post: tenantCreate({ companyId: Uuid }, ObjectiveCreate, Objective),
        get: tenantGet({ companyId: Uuid }, ObjectiveList),
      },
      '/v1/objectives/{objectiveId}': {
        get: tenantGet({ objectiveId: Uuid }, ObjectiveDetail),
        patch: tenantPatch({ objectiveId: Uuid }, ObjectiveUpdate, Objective),
      },
      '/v1/objectives/{objectiveId}/plan-drafts': {
        post: tenantCreate({ objectiveId: Uuid }, PlanDraftCreate, PlanDraft),
        get: tenantGet({ objectiveId: Uuid }, PlanDraftList),
      },
      '/v1/plan-drafts/{draftId}': {
        get: op({
          requestParams: { path: z.object({ draftId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'Plan draft', headers: etag, ...json(PlanDraft) },
            ...errors,
          },
        }),
        patch: tenantPatch({ draftId: Uuid }, PlanDraftUpdate, PlanDraft),
      },
      '/v1/plan-drafts/{draftId}/cancel': {
        post: tenantIfMatch({ draftId: Uuid }, PlanDraftCancel, PlanDraft),
      },
      // ADR-0114: remap chosen tasks from a superseded requirement to its agreed successor.
      '/v1/plan-drafts/{draftId}/successor-remaps': {
        post: tenantIfMatch({ draftId: Uuid }, PlanDraftSuccessorRemap, PlanDraft),
      },
      '/v1/plan-drafts/{draftId}/queue-dismissal': {
        post: tenantIfMatch({ draftId: Uuid }, PlanDraftQueueDismiss, PlanDraftQueueDismissal),
      },
      // ADR-0139: who a ready plan waits for, and handing its review to a teammate.
      '/v1/plan-drafts/{draftId}/review': {
        get: tenantGet({ draftId: Uuid }, PlanReview),
      },
      '/v1/plan-drafts/{draftId}/review-handoffs': {
        post: tenantIfMatch({ draftId: Uuid }, PlanReviewHandoff, PlanReview),
      },
      // ADR-0153: answer a handoff's question and return the plan, in one transaction.
      '/v1/plan-drafts/{draftId}/review-answers': {
        post: tenantIfMatch({ draftId: Uuid }, PlanReviewAnswer, PlanReview),
      },
      // ADR-0148: whether the selected planner can draft a plan now (read-only).
      '/v1/objectives/{objectiveId}/plan-draft-preview': {
        get: tenantGet({ objectiveId: Uuid }, PlanDraftPreview, PlanDraftPreviewQuery),
      },
      // Cowork 16: an applied plan of the objective as a team board.
      '/v1/objectives/{objectiveId}/team-board': {
        get: tenantGet({ objectiveId: Uuid }, TeamBoard, TeamBoardQuery),
      },
      // ADR-0148: confirm that a ready plan serves the changed objective.
      '/v1/plan-drafts/{draftId}/objective-confirmations': {
        post: tenantIfMatch({ draftId: Uuid }, PlanDraftObjectiveConfirm, PlanDraft),
      },
      // ADR-0139: one launch row previewed for the selected employee and repository.
      '/v1/plan-drafts/{draftId}/launch-preview': {
        get: tenantGet({ draftId: Uuid }, PlanLaunchPreview, PlanLaunchPreviewQuery),
      },
      // ADR-0103: generate a failed draft again (a new draft; 200 when it was already replaced).
      '/v1/plan-drafts/{draftId}/retry': {
        post: op({
          requestParams: {
            path: z.object({ draftId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape).extend({ 'if-match': z.string() }),
          },
          requestBody: json(PlanDraftRetry),
          responses: {
            '201': { description: 'The new draft', ...json(PlanDraft) },
            '200': { description: 'The draft that already replaced it', ...json(PlanDraft) },
            ...errors,
            '409': problem('Not a failed draft, or not eligible to plan now'),
            '412': problem('Stale version'),
            '422': problem('Idempotency key reused with different body'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/plan-drafts/{draftId}/apply': {
        post: tenantIfMatch({ draftId: Uuid }, null, PlanDraft),
      },
      '/v1/plan-drafts/{draftId}/launch': {
        get: tenantGet({ draftId: Uuid }, PlanDraftLaunchView),
        post: op({
          requestParams: {
            path: z.object({ draftId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(PlanDraftLaunch),
          responses: {
            '200': { description: 'What happened to each task', ...json(PlanDraftLaunchResult) },
            ...errors,
            '409': problem('The draft is not applied'),
            '412': problem('A task changed since it was reviewed'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      '/v1/projects/{projectId}/dashboard': {
        get: tenantGet({ projectId: Uuid }, ProjectDashboard),
      },
      '/v1/projects/{projectId}/coding-setup': {
        get: tenantGet({ projectId: Uuid }, CodingSetup, CodingSetupQuery),
      },
      '/v1/projects/{projectId}/runnable-work': {
        get: tenantGet({ projectId: Uuid }, RunnableWork, RunnableWorkQuery),
      },
      // ADR-0182: the project's Next task, its readiness, and choosing or clearing it.
      '/v1/projects/{projectId}/next-task': {
        get: tenantGet({ projectId: Uuid }, ProjectNextTask, ProjectNextTaskQuery),
        put: op({
          requestParams: {
            path: z.object({ projectId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(ProjectNextTaskUpdate),
          responses: {
            '200': { description: 'Saved', headers: etag, ...json(ProjectNextTask) },
            ...errors,
            '409': problem('The task was accepted or cancelled (`next_task_unavailable`)'),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/tenants/{tenantId}/reviewer-candidates': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }) },
          responses: {
            '200': { description: 'Who a review may be assigned to', ...json(ReviewerCandidates) },
            ...errors,
          },
        }),
      },
      '/v1/tasks/{taskId}/reviewer-assignment': {
        get: tenantGet({ taskId: Uuid }, ReviewerAssignment),
      },
      // ADR-0202: stop report per company and for the fleet.
      '/v1/tenants/{tenantId}/stop-report': { get: tenantGet({ tenantId: Uuid }, StopReport) },
      // ADR-0194: pause or resume admission of new task runs for one company.
      '/v1/companies/{companyId}/admission': {
        get: op({
          requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'OK', headers: etag, ...json(CompanyAdmission) },
            ...errors,
          },
        }),
        put: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(CompanyAdmissionUpdate),
          responses: {
            '200': { description: 'Recorded', headers: etag, ...json(CompanyAdmission) },
            ...errors,
            '409': problem('The company is already in the requested state (`admission_unchanged`)'),
            '412': problem(
              'Someone changed the admission decision since it was read ("0" before any)',
            ),
            '428': problem('If-Match required'),
          },
        }),
      },
      // ADR-0221: unattended paid limits (owner only) and this company's admission requests.
      '/v1/companies/{companyId}/admission-limits': {
        get: op({
          requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'OK', headers: etag, ...json(CompanyAdmissionLimits) },
            ...errors,
          },
        }),
        put: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(CompanyAdmissionLimitsUpdate),
          responses: {
            '200': { description: 'Recorded', headers: etag, ...json(CompanyAdmissionLimits) },
            ...errors,
            '412': problem('Someone changed the limits since they were read ("0" before any)'),
            '428': problem('If-Match required'),
          },
        }),
      },
      // Cowork 15b: one admission request's read-only status, by request or by run.
      '/v1/companies/{companyId}/admission-requests/{requestId}': {
        get: tenantGet({ companyId: Uuid, requestId: Uuid }, AdmissionRequestStatus),
      },
      '/v1/agent-runs/{runId}/admission': { get: tenantGet({ runId: Uuid }, RunAdmission) },
      // ADR-0203: the rules monitor; observation mode by default.
      '/v1/companies/{companyId}/monitor': {
        get: tenantGet({ companyId: Uuid }, CompanyMonitor),
      },
      '/v1/companies/{companyId}/monitor-rules/{rule}': {
        put: op({
          requestParams: {
            path: z.object({ companyId: Uuid, rule: MonitorRuleName }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(MonitorRuleUpdate),
          responses: {
            '200': { description: 'Recorded', headers: etag, ...json(CompanyMonitor) },
            ...errors,
            '409': problem(
              'Only the deterministic rule revoked_mandate_use may act (`monitor_rule_not_actable`)',
            ),
            '412': problem('Someone changed the rule\'s mode since it was read ("0" before any)'),
            '428': problem('If-Match required'),
          },
        }),
      },
      // ADR-0192: who agreed to move the task forward; take responsibility or hand off.
      '/v1/tasks/{taskId}/coordinator': {
        get: tenantGet({ taskId: Uuid }, TaskCoordinator),
        put: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(TaskCoordinatorUpdate),
          responses: {
            '200': { description: 'Saved', headers: etag, ...json(TaskCoordinator) },
            ...errors,
            '409': problem('The task was accepted or cancelled (`task_coordination_closed`)'),
            '412': problem(
              'Someone changed the coordinator since it was read (`task_coordinator_changed`)',
            ),
            '422': problem(
              'The recipient is not an active member who may change tasks (`coordinator_not_eligible`)',
            ),
            '428': problem('If-Match required'),
          },
        }),
      },
      // ADR-0163: a reviewer's question to a teammate about one cited record, and its answer.
      '/v1/tasks/{taskId}/review-questions': {
        get: tenantGet({ taskId: Uuid }, ReviewQuestionList),
        post: tenantPost({ taskId: Uuid }, ReviewQuestionCreate, ReviewQuestion, '201'),
      },
      '/v1/review-questions/{questionId}/answer': {
        post: tenantPost({ questionId: Uuid }, ReviewQuestionAnswer, ReviewQuestion),
      },
      '/v1/review-questions/{questionId}/withdrawal': {
        post: tenantPost({ questionId: Uuid }, ReviewQuestionWithdraw, ReviewQuestion),
      },
      // ADR-0172: ask a stranded question of another teammate; mark an answer seen (own only).
      '/v1/review-questions/{questionId}/redirection': {
        post: tenantPost({ questionId: Uuid }, ReviewQuestionRedirect, ReviewQuestion, '201'),
      },
      '/v1/review-questions/{questionId}/answer-seen': {
        post: tenantPost({ questionId: Uuid }, ReviewAnswerSeen, ReviewAnswerRead),
      },
      // ADR-0178: the teammate asked returns the question to its reviewer, with a reason.
      '/v1/review-questions/{questionId}/return': {
        post: tenantPost({ questionId: Uuid }, ReviewQuestionReturn, ReviewQuestion),
      },
      '/v1/companies/{companyId}/blocker-impact': {
        get: tenantGet({ companyId: Uuid }, BlockerImpact),
      },
      // ADR-0165: the runnable task that would clear the most blockers; starts nothing.
      '/v1/companies/{companyId}/runnable-blockers': {
        get: tenantGet({ companyId: Uuid }, RunnableBlockers, RunnableBlockersQuery),
      },
      '/v1/projects/{projectId}/timeline': {
        get: tenantGet({ projectId: Uuid }, TimelinePage, ListQuery),
      },
      '/v1/companies/{companyId}/changes': {
        get: tenantGet({ companyId: Uuid }, ChangesPage, ChangesQuery),
      },
      '/v1/companies/{companyId}/cowork/work': {
        get: tenantGet({ companyId: Uuid }, CoworkWorkPage, CoworkWorkQuery),
      },
      // Cowork 14 (ADR-0228): project-scoped, person-owned sessions.
      '/v1/projects/{projectId}/cowork-sessions': {
        post: op({
          requestParams: { path: z.object({ projectId: Uuid }), header: tenantHeader },
          requestBody: json(CoworkSessionCreate),
          responses: {
            '201': { description: 'Created', ...json(CoworkSessionCreated) },
            '200': {
              description: 'The session this client ID created',
              ...json(CoworkSessionCreated),
            },
            ...errors,
            '422': problem('The client session ID was used with another title or project'),
          },
        }),
        get: tenantGet({ projectId: Uuid }, SessionRecent, SessionRecentQuery),
      },
      '/v1/companies/{companyId}/cowork-sessions': {
        get: tenantGet({ companyId: Uuid }, SessionRecent, SessionRecentQuery),
      },
      '/v1/cowork-sessions/{sessionId}': {
        get: tenantGet({ sessionId: Uuid }, CoworkSessionDetail),
        delete: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          responses: { '204': { description: 'Hidden now; purged by retention' }, ...errors },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/messages': {
        get: tenantGet({ sessionId: Uuid }, SessionMessagePage, SessionMessagesQuery),
        post: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(SessionAppend),
          responses: {
            '201': { description: 'Appended', headers: etag, ...json(SessionAppended) },
            '200': { description: 'Exact replay: the original message', ...json(SessionAppended) },
            ...errors,
            '412': problem('The session has newer messages; nothing was sent'),
            '422': problem('The client message ID was used with different content'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/draft': {
        put: op({
          requestParams: {
            path: z.object({ sessionId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(SessionDraftSave),
          responses: {
            '200': { description: 'Saved', headers: etag, ...json(SessionDraft) },
            ...errors,
            '412': problem('The draft was saved from another tab'),
            '428': problem('If-Match required'),
          },
        }),
        delete: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          responses: { '204': { description: 'Discarded' }, ...errors },
        }),
      },
      // Cowork 14b (ADR-0228 addendum): history search, organization and shared lifecycle.
      '/v1/companies/{companyId}/cowork-session-search': {
        get: tenantGet({ companyId: Uuid }, SessionSearchPage, SessionSearchQuery),
      },
      '/v1/cowork-sessions/{sessionId}/message-window': {
        get: tenantGet({ sessionId: Uuid }, SessionMessageWindow, SessionWindowQuery),
      },
      '/v1/companies/{companyId}/cowork-session-history': {
        get: tenantGet({ companyId: Uuid }, SessionHistory, SessionHistoryQuery),
      },
      '/v1/companies/{companyId}/cowork-session-pins': {
        put: op({
          requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
          requestBody: json(SessionPinsUpdate),
          responses: {
            '200': { description: 'Pinned, in order', ...json(SessionPins) },
            ...errors,
            '412': problem('The pinned order changed in another tab; nothing changed'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/read-position': {
        put: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(SessionReadPositionUpdate),
          responses: { '200': { description: 'Set', ...json(SessionReadPosition) }, ...errors },
        }),
      },
      '/v1/companies/{companyId}/cowork-session-groups': {
        post: op({
          requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
          requestBody: json(SessionGroupCreate),
          responses: {
            '201': { description: 'Created', headers: etag, ...json(SessionGroupCreated) },
            '200': {
              description: 'The group this client ID created',
              ...json(SessionGroupCreated),
            },
            ...errors,
            '422': problem('The client group ID was used with another name'),
          },
        }),
      },
      '/v1/cowork-session-groups/{groupId}': {
        patch: op({
          requestParams: {
            path: z.object({ groupId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(SessionGroupUpdate),
          responses: {
            '200': { description: 'Updated', headers: etag, ...json(SessionGroup) },
            ...errors,
            '412': problem('The group changed in another tab'),
            '428': problem('If-Match required'),
          },
        }),
        delete: op({
          requestParams: {
            path: z.object({ groupId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          responses: {
            '204': { description: 'The group is gone; its sessions are unchanged' },
            ...errors,
            '412': problem('The group changed in another tab'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/sharing': {
        get: tenantGet({ sessionId: Uuid }, SessionSharing),
        patch: op({
          requestParams: {
            path: z.object({ sessionId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(SessionRename),
          responses: {
            '200': { description: 'Renamed', headers: etag, ...json(SessionSharing) },
            ...errors,
            '412': problem('The shared details changed'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/participants/{userId}': {
        put: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, userId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(SessionParticipantPut),
          responses: {
            '200': { description: 'Added or changed', headers: etag, ...json(SessionSharing) },
            ...errors,
            '412': problem('The shared details changed'),
            '428': problem('If-Match required'),
          },
        }),
        delete: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, userId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          responses: {
            '204': { description: 'Removed; every read of the session is gone for them' },
            ...errors,
            '412': problem('The shared details changed'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/companies/{companyId}/cowork-session-lifecycle/preview': {
        post: op({
          requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
          requestBody: json(SessionLifecyclePreviewRequest),
          responses: {
            '200': {
              description: 'What would change; nothing changed',
              ...json(SessionLifecyclePreview),
            },
            ...errors,
          },
        }),
      },
      '/v1/companies/{companyId}/cowork-session-lifecycle': {
        post: op({
          requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
          requestBody: json(SessionLifecycleRequest),
          responses: {
            '200': {
              description: 'Applied (or the original result of this request)',
              ...json(SessionLifecycleResult),
            },
            ...errors,
            '412': problem('The reviewed set or a revision changed; nothing changed'),
            '422': problem('The client request ID was used with another request'),
          },
        }),
      },
      // Cowork 14c (ADR-0237): governed live turns and their resumable events.
      '/v1/cowork-sessions/{sessionId}/turn-actions': {
        get: tenantGet({ sessionId: Uuid }, TurnActions),
      },
      '/v1/cowork-sessions/{sessionId}/turns/preview': {
        post: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(TurnPreviewRequest),
          responses: {
            '200': {
              description: 'The effect as it stands now; nothing ran',
              ...json(TurnPreview),
            },
            ...errors,
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/turns': {
        get: tenantGet({ sessionId: Uuid }, SessionTurnList),
        post: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(TurnCreate),
          responses: {
            '201': { description: 'Recorded and dispatched', headers: etag, ...json(TurnCreated) },
            '200': { description: 'The turn this client send ID created', ...json(TurnCreated) },
            ...errors,
            '409': problem('The start was refused or a pinned file is unavailable; nothing ran'),
            '412': problem('New messages arrived or the reviewed effect changed; nothing ran'),
            '422': problem('The client send ID was used for another request'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/turns/{turnId}': {
        get: tenantGet({ sessionId: Uuid, turnId: Uuid }, TurnDetail),
      },
      '/v1/cowork-sessions/{sessionId}/turns/{turnId}/events': {
        get: tenantGet({ sessionId: Uuid, turnId: Uuid }, TurnEventPage, TurnEventsQuery),
      },
      // Cowork 08c: observed context and cost of the turn's actual run.
      '/v1/cowork-sessions/{sessionId}/turns/{turnId}/usage': {
        get: tenantGet({ sessionId: Uuid, turnId: Uuid }, TurnUsage),
      },
      // Cowork 14e (ADR-0243): questions, invocation decisions and command stops of one turn.
      '/v1/cowork-sessions/{sessionId}/turns/{turnId}/decisions': {
        get: tenantGet({ sessionId: Uuid, turnId: Uuid }, TurnDecisions),
      },
      ...Object.fromEntries(
        (
          [
            ['questions/{requestId}/answer', 'requestId', QuestionAnswer],
            ['questions/{requestId}/decline', 'requestId', QuestionDecline],
            ['invocations/{requestId}/decision', 'requestId', InvocationDecision],
            ['commands/{commandId}/stop', 'commandId', CommandStopRequest],
          ] as const
        ).map(([tail, key, body]) => [
          `/v1/cowork-sessions/{sessionId}/turns/{turnId}/${tail}`,
          {
            post: op({
              requestParams: {
                path: z.object({ sessionId: Uuid, turnId: Uuid, [key]: Uuid }),
                header: tenantHeader,
              },
              requestBody: json(body),
              responses: {
                '201': { description: 'Recorded', ...json(DecisionOutcome) },
                '200': {
                  description: 'The decision this client ID recorded',
                  ...json(DecisionOutcome),
                },
                ...errors,
                '403': problem('No decision authority (`session_decision_authority_required`)'),
                '409': problem(
                  'Already decided, expired, unsupported or ended: `session_decision_resolved`, `session_decision_expired`, `session_command_stop_unsupported`, `session_command_terminal`, `session_command_stop_requested`',
                ),
                '412': problem(
                  'Reviewed something else: `session_decision_stale`, `session_command_generation_changed`',
                ),
                '422': problem('The client decision ID was used for another decision'),
              },
            }),
          },
        ]),
      ),
      // Cowork 14g (ADR-0245): consented session media, transcription attempts and disposal.
      '/v1/cowork-sessions/{sessionId}/media': {
        get: tenantGet({ sessionId: Uuid }, SessionMediaList),
        post: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(SessionMediaIntake),
          responses: {
            '201': {
              description: 'Staged (personal; disposed of after 24 hours)',
              ...json(SessionMedia),
            },
            '200': { description: 'The item this upload ID staged', ...json(SessionMedia) },
            ...errors,
            '413': problem(
              'Over the size, dimension or duration bound (`session_media_too_large`)',
            ),
            '422': problem(
              'Unsupported bytes, a type mismatch or a reused upload ID: `session_media_unsupported`, `session_media_type_mismatch`, `idempotency_key_reuse`',
            ),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/media/{mediaId}': {
        delete: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, mediaId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          responses: {
            '200': {
              description: 'Discarded (staged) or revoked (sent); bytes removed, receipt recorded',
              headers: etag,
              ...json(SessionMediaDisposed),
            },
            ...errors,
            '410': problem('Already discarded or expired (`session_media_disposed`)'),
            '412': problem('The media changed since it was shown'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/media/{mediaId}/content': {
        get: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, mediaId: Uuid }),
            header: tenantHeader,
          },
          responses: {
            '200': {
              description: 'The exact bytes, never cached',
              content: Object.fromEntries(
                [
                  'image/png',
                  'image/jpeg',
                  'image/webp',
                  'image/gif',
                  'audio/wav',
                  'audio/ogg',
                  'audio/webm',
                  'audio/mpeg',
                  'audio/mp4',
                ].map((t) => [t, { schema: { type: 'string', format: 'binary' } }]),
              ),
            },
            ...errors,
            '410': problem('The bytes were removed (`session_media_disposed`)'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/media/{mediaId}/preview': {
        post: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, mediaId: Uuid }),
            header: tenantHeader,
          },
          requestBody: json(SessionMediaPreviewRequest),
          responses: {
            '200': {
              description: 'Recorded as the next consent revision',
              ...json(SessionMediaPreview),
            },
            ...errors,
            '409': problem('Already sent (`session_media_already_sent`)'),
            '410': problem('Discarded or expired (`session_media_disposed`)'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/media/{mediaId}/send': {
        post: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, mediaId: Uuid }),
            header: tenantHeader,
          },
          requestBody: json(SessionMediaSend),
          responses: {
            '201': {
              description: 'Sent with this media pinned',
              headers: etag,
              ...json(SessionMediaSent),
            },
            '200': { description: 'The message this client ID sent', ...json(SessionMediaSent) },
            ...errors,
            '409': problem('Already sent (`session_media_already_sent`)'),
            '410': problem('Discarded or expired (`session_media_disposed`)'),
            '412': problem(
              'The session has newer messages, or the reviewed consent changed (`session_media_consent_stale`)',
            ),
            '422': problem('The client message ID was used for another message'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/media/{mediaId}/transcriptions': {
        post: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, mediaId: Uuid }),
            header: tenantHeader,
          },
          requestBody: json(SessionMediaTranscriptionRequest),
          responses: {
            '201': {
              description: 'The attempt (`unavailable` when no qualified backend exists)',
              ...json(SessionMediaTranscription),
            },
            '200': {
              description: 'The attempt this client ID recorded',
              ...json(SessionMediaTranscription),
            },
            ...errors,
            '409': problem('Already sent (`session_media_already_sent`)'),
            '410': problem('Discarded or expired (`session_media_disposed`)'),
            '412': problem('The reviewed consent changed (`session_media_consent_stale`)'),
            '422': problem('The client attempt ID was used for another review'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/media/{mediaId}/transcriptions/{attemptId}': {
        get: tenantGet(
          { sessionId: Uuid, mediaId: Uuid, attemptId: Uuid },
          SessionMediaTranscription,
        ),
      },
      // Cowork 14e: the run's side, authenticated by its signed run envelope only.
      '/v1/agent-runs/{runId}/session-decisions': {
        post: runEnvelopeOp(
          { runId: Uuid },
          SessionDecisionAsk,
          SessionDecisionRequestState,
          '201',
        ),
      },
      '/v1/agent-runs/{runId}/session-decisions/{requestId}': {
        get: runEnvelopeOp({ runId: Uuid, requestId: Uuid }, null, SessionDecisionRequestState),
      },
      '/v1/agent-runs/{runId}/session-decisions/{requestId}/use': {
        post: runEnvelopeOp(
          { runId: Uuid, requestId: Uuid },
          SessionInvocationUse,
          SessionInvocationUsed,
        ),
      },
      '/v1/agent-runs/{runId}/session-commands': {
        post: runEnvelopeOp({ runId: Uuid }, SessionCommandRegister, SessionCommandRecord, '201'),
      },
      '/v1/agent-runs/{runId}/session-command-stops': {
        get: runEnvelopeOp({ runId: Uuid }, null, SessionCommandStops),
      },
      '/v1/agent-runs/{runId}/session-commands/{commandId}/receipts': {
        post: runEnvelopeOp(
          { runId: Uuid, commandId: Uuid },
          SessionCommandReceipt,
          SessionCommandRecord,
          '201',
        ),
      },
      // Cowork 07d (ADR-0224 addendum): narrow MCP tools for one session; end its configuration.
      '/v1/cowork-sessions/{sessionId}/mcp-selection/{agentId}': {
        get: tenantGet({ sessionId: Uuid, agentId: Uuid }, SessionMcpSelectionView),
        put: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, agentId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(SessionMcpSelectionUpdate),
          responses: {
            '200': {
              description: 'The selection now',
              headers: etag,
              ...json(SessionMcpSelectionView),
            },
            ...errors,
            '409': problem('The session ended or the employee is not active; nothing changed'),
            '412': problem('The selection, grant, policy or discovery changed; nothing changed'),
            '400': problem('Invalid body, or a tool the employee is not granted'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/mcp-cleanup': {
        get: tenantGet({ sessionId: Uuid }, SessionMcpCleanupReceipt),
        post: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(SessionMcpCleanupRequest),
          responses: {
            '201': {
              description: 'Ended; new effects are denied',
              ...json(SessionMcpCleanupReceipt),
            },
            '200': {
              description: 'Already ended (the first end)',
              ...json(SessionMcpCleanupReceipt),
            },
            ...errors,
          },
        }),
      },
      // Cowork 14d (ADR-0242): personal draft queue, queued sends and targeted interjection.
      '/v1/cowork-sessions/{sessionId}/draft-queue': {
        get: tenantGet({ sessionId: Uuid }, DraftQueue),
        post: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(DraftQueueCreate),
          responses: {
            '201': { description: 'Queued', headers: etag, ...json(QueuedDraftResult) },
            '200': {
              description: 'The draft this client send ID created',
              ...json(QueuedDraftResult),
            },
            ...errors,
            '409': problem(
              'The queue is full, or the named turn ended or takes no interjections; nothing was added',
            ),
            '412': problem('The queue or the named turn changed; nothing was added'),
            '422': problem('The client send ID was used for another draft'),
          },
        }),
        delete: op({
          requestParams: {
            path: z.object({ sessionId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          responses: {
            '200': { description: 'Unsent drafts removed', headers: etag, ...json(DraftQueue) },
            ...errors,
            '412': problem('The queue changed; nothing was removed'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/draft-queue/order': {
        put: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(DraftQueueOrder),
          responses: {
            '200': { description: 'Reordered', headers: etag, ...json(DraftQueue) },
            ...errors,
            '412': problem('The queue changed in another tab; its order did not change'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/draft-queue/{draftId}': {
        patch: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, draftId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(DraftQueueUpdate),
          responses: {
            '200': { description: 'Edited and queued', headers: etag, ...json(QueuedDraftResult) },
            ...errors,
            '409': problem('Already sent or not settled (`session_draft_not_editable`)'),
            '412': problem('The draft or the named turn changed'),
            '428': problem('If-Match required'),
          },
        }),
        delete: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, draftId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          responses: {
            '204': { description: 'Removed' },
            ...errors,
            '409': problem('In flight or not settled (`session_draft_not_editable`)'),
            '412': problem('The draft changed'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/draft-queue/{draftId}/submit': {
        post: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, draftId: Uuid }),
            header: tenantHeader,
          },
          requestBody: json(DraftQueueSubmit),
          responses: {
            '201': { description: 'Claimed; its receipt committed', ...json(QueuedDraftResult) },
            '200': {
              description: 'Already claimed (the same receipt)',
              ...json(QueuedDraftResult),
            },
            ...errors,
            '409': problem('The start was refused, or the turn ended or takes no interjections'),
            '412': problem(
              'The draft, the session or the reviewed effect changed; nothing was sent',
            ),
            '422': problem('The send ID was used for another message or request'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/turns/{turnId}/interjections': {
        post: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, turnId: Uuid }),
            header: tenantHeader,
          },
          requestBody: json(InterjectionCreate),
          responses: {
            '201': { description: 'Submitted to this turn', ...json(QueuedDraftResult) },
            '200': {
              description: 'The interjection this send ID created',
              ...json(QueuedDraftResult),
            },
            ...errors,
            '409': problem('The turn ended or takes no interjections; nothing was sent'),
            '412': problem("The turn is not this session's turn as you saw it"),
            '422': problem('The client send ID was used for another draft'),
          },
        }),
      },
      '/v1/agent-runs/{runId}/interjections': {
        get: {
          // The turn's backend: the run's signed envelope.
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ runId: Uuid }) },
          responses: {
            '200': { description: "Submitted to this run's turn", ...json(RunInterjectionList) },
            '401': problem('No valid run envelope for this run'),
          },
        },
      },
      '/v1/agent-runs/{runId}/interjections/{interjectionId}/acknowledgement': {
        post: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ runId: Uuid, interjectionId: Uuid }) },
          requestBody: json(RunInterjectionAcknowledge),
          responses: {
            '200': { description: 'Settled', ...json(RunInterjectionAcknowledgement) },
            '400': problem('Validation failed'),
            '401': problem('No valid run envelope for this run'),
            '404': errors['404'],
            '409': problem('Another digest, never fetched, or already settled otherwise'),
          },
        },
      },
      // Cowork 14f (ADR-0244): fork at a message, reviewed @@ disclosure, agent-created chats.
      '/v1/cowork-sessions/{sessionId}/forks/preview': {
        post: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(ForkPreviewRequest),
          responses: {
            '200': { description: 'What a fork at this message copies', ...json(ForkPreview) },
            ...errors,
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/forks': {
        post: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(ForkCreate),
          responses: {
            '201': { description: 'Forked into a new private conversation', ...json(ForkCreated) },
            '200': { description: 'The fork this request ID created', ...json(ForkCreated) },
            ...errors,
            '412': problem('The copied history, references or pins changed since the review'),
            '422': problem('The request ID was used for another fork'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/lineage': {
        get: tenantGet({ sessionId: Uuid }, SessionLineage),
      },
      '/v1/cowork-sessions/{sessionId}/disclosures/preview': {
        post: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(DisclosurePreviewRequest),
          responses: {
            '200': {
              description: 'Exactly what would be shared, and with whom',
              ...json(DisclosurePreview),
            },
            ...errors,
            '409': problem('The destination is unavailable, or the message was itself shared'),
            '422': problem('The excerpt is not in the message'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/disclosures': {
        post: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(DisclosureCreate),
          responses: {
            '201': { description: 'Delivered once', ...json(DisclosureCreated) },
            '200': {
              description: 'The disclosure this request ID created',
              ...json(DisclosureCreated),
            },
            ...errors,
            '409': problem('The destination is unavailable, or the message was itself shared'),
            '412': problem(
              'The review expired, or the excerpt or recipients changed; nothing was shared',
            ),
            '422': problem('The excerpt is not in the message, or the request ID was reused'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/disclosures/{disclosureId}': {
        get: tenantGet({ sessionId: Uuid, disclosureId: Uuid }, Disclosure),
      },
      '/v1/cowork-sessions/{sessionId}/turns/{turnId}/session-allowance': {
        get: tenantGet({ sessionId: Uuid, turnId: Uuid }, SessionAllowanceView),
        post: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, turnId: Uuid }),
            header: tenantHeader,
          },
          requestBody: json(SessionAllowanceCreate),
          responses: {
            '201': { description: "Granted to this turn's run", ...json(SessionAllowanceView) },
            '200': { description: 'Already granted on these terms', ...json(SessionAllowanceView) },
            ...errors,
            '409': problem('Granted on other terms, or the turn ended'),
          },
        }),
        delete: op({
          requestParams: {
            path: z.object({ sessionId: Uuid, turnId: Uuid }),
            header: tenantHeader,
          },
          responses: {
            '200': {
              description: 'Revoked; created conversations stay',
              ...json(SessionAllowanceView),
            },
            ...errors,
          },
        }),
      },
      '/v1/agent-runs/{runId}/cowork-sessions': {
        post: {
          // The run's signed envelope; the sponsor and project come from the allowance.
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ runId: Uuid }) },
          requestBody: json(AgentSessionCreate),
          responses: {
            '201': {
              description: 'Created for the sponsor; no run started',
              ...json(AgentSessionCreated),
            },
            '200': {
              description: 'The conversation this request ID created',
              ...json(AgentSessionCreated),
            },
            '400': problem('Validation failed'),
            '401': problem('No valid run envelope for this run'),
            '403': problem('No active allowance or sponsor (`session_creation_not_allowed`)'),
            '409': problem('The allowance is used up or expired, or the run cannot act'),
            '422': problem('The request ID was used for another conversation'),
          },
        },
      },
      '/v1/companies/{companyId}/runtime-exposure': {
        get: tenantGet({ companyId: Uuid }, RuntimeExposure, RuntimeExposureQuery),
      },
      '/v1/companies/{companyId}/changes/reviews': {
        post: tenantPost({ companyId: Uuid }, ChangeReviewCreate, ChangeReviewResult),
      },
      '/v1/projects/{projectId}/requirements': {
        post: tenantCreate({ projectId: Uuid }, RequirementCreate, Requirement),
        get: tenantGet({ projectId: Uuid }, RequirementList),
      },
      '/v1/requirements/{requirementId}': {
        patch: tenantPatch({ requirementId: Uuid }, RequirementUpdate, Requirement),
      },
      '/v1/requirements/{requirementId}/supersede': {
        post: op({
          requestParams: {
            path: z.object({ requirementId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape).extend({ 'if-match': z.string() }),
          },
          requestBody: json(RequirementSupersede),
          responses: {
            '200': {
              description: 'Superseded; the successor when replaced',
              ...json(RequirementSupersedeResult),
            },
            ...errors,
            '409': problem('Already superseded, or already has a successor'),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/requirements/{requirementId}/links': {
        post: tenantCreate({ requirementId: Uuid }, RequirementLinkCreate, RequirementLink),
      },
      '/v1/requirements/{requirementId}/links/{linkId}': {
        delete: op({
          requestParams: {
            path: z.object({ requirementId: Uuid, linkId: Uuid }),
            header: tenantHeader,
          },
          responses: { '204': { description: 'Removed' }, ...errors },
        }),
      },
      '/v1/requirements/{requirementId}/trace': {
        get: tenantGet({ requirementId: Uuid }, RequirementTrace),
      },
      '/v1/requirements/{requirementId}/carry-forward': {
        get: tenantGet({ requirementId: Uuid }, RequirementCarryForward),
        post: op({
          requestParams: {
            path: z.object({ requirementId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape).extend({ 'if-match': z.string() }),
          },
          requestBody: json(RequirementCarryForwardCreate),
          responses: {
            '200': {
              description: 'Linked to the successor too; the refreshed view',
              ...json(RequirementCarryForward),
            },
            ...errors,
            '409': problem('Successor not agreed, or a chosen task is not eligible'),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/requirements/{requirementId}/follow-ups': {
        post: op({
          requestParams: {
            path: z.object({ requirementId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape).extend({ 'if-match': z.string() }),
          },
          requestBody: json(TaskFollowUpCreate),
          responses: {
            '201': {
              description: 'A new backlog task, linked to the successor, following the task',
              ...json(TaskFollowUp),
            },
            ...errors,
            '409': problem('Successor not agreed, or the task cannot be followed up here'),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/requirements/{requirementId}/link-candidates': {
        get: tenantGet(
          { requirementId: Uuid },
          RequirementLinkCandidatePage,
          RequirementLinkCandidateQuery,
        ),
      },
      '/v1/companies/{companyId}/knowledge': {
        post: tenantCreate({ companyId: Uuid }, KnowledgeCreate, KnowledgeItem),
      },
      '/v1/companies/{companyId}/knowledge/search': {
        get: tenantGet({ companyId: Uuid }, KnowledgeSearchResult, KnowledgeSearchQuery),
      },
      '/v1/knowledge/{knowledgeId}': {
        get: op({
          requestParams: { path: z.object({ knowledgeId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'Knowledge item', headers: etag, ...json(KnowledgeItem) },
            ...errors,
          },
        }),
        patch: tenantPatch({ knowledgeId: Uuid }, KnowledgeUpdate, KnowledgeItem),
      },
      '/v1/knowledge/{knowledgeId}/receipts': {
        get: tenantGet({ knowledgeId: Uuid }, KnowledgeVersionReceipts, KnowledgeReceiptsQuery),
      },
      '/v1/knowledge/{knowledgeId}/accepted-work': {
        get: tenantGet({ knowledgeId: Uuid }, KnowledgeAcceptedWork, KnowledgeAcceptedWorkQuery),
      },
      '/v1/tasks/{taskId}/knowledge-origin': {
        get: tenantGet({ taskId: Uuid }, TaskKnowledgeOrigin),
      },
      '/v1/knowledge/{knowledgeId}/accepted-work/reviews': {
        post: op({
          requestParams: { path: z.object({ knowledgeId: Uuid }), header: tenantHeader },
          requestBody: json(KnowledgeAcceptedWorkReviewCreate),
          responses: {
            '201': { description: 'Decision recorded', ...json(KnowledgeAcceptedWorkReviewResult) },
            '200': {
              description: 'Another teammate decided first: the winning decision',
              ...json(KnowledgeAcceptedWorkReviewResult),
            },
            ...errors,
            '409': problem('The correction shown changed (knowledge_correction_changed)'),
          },
        }),
      },
      '/v1/knowledge/{knowledgeId}/invalidate': {
        post: op({
          requestParams: {
            path: z.object({ knowledgeId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(KnowledgeInvalidate),
          responses: {
            '200': { description: 'Invalidated', headers: etag, ...json(KnowledgeItem) },
            ...errors,
            '409': problem('Already invalidated or superseded'),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      // ADR-0199: quarantine one version and everything derived from it; see what it touched.
      '/v1/knowledge/{knowledgeId}/quarantine': {
        get: op({
          requestParams: { path: z.object({ knowledgeId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'OK', headers: etag, ...json(KnowledgeQuarantineView) },
            ...errors,
          },
        }),
        post: op({
          requestParams: {
            path: z.object({ knowledgeId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(KnowledgeQuarantineCreate),
          responses: {
            '200': { description: 'Quarantined', headers: etag, ...json(KnowledgeQuarantineView) },
            ...errors,
            '409': problem('Already quarantined (`knowledge_quarantined`)'),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/companies/{companyId}/knowledge-quarantines': {
        get: tenantGet({ companyId: Uuid }, KnowledgeQuarantineList),
      },
      '/v1/agent-runs/{runId}/reflection-proposals': {
        post: op({
          requestParams: {
            path: z.object({ runId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(ReflectionProposalCreate),
          responses: {
            '201': { description: 'Proposed', headers: etag, ...json(ReflectionProposal) },
            ...errors,
            '409': problem('The run has not finished (`reflection_unavailable`)'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      '/v1/companies/{companyId}/reflection-proposals': {
        get: tenantGet(
          { companyId: Uuid },
          ReflectionProposalList,
          z.object({ state: z.enum(['proposed', 'promoted', 'rejected']).optional() }),
        ),
      },
      '/v1/reflection-proposals/{proposalId}/decision': {
        post: op({
          requestParams: {
            path: z.object({ proposalId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(ReflectionProposalDecision),
          responses: {
            '200': { description: 'Decided', headers: etag, ...json(ReflectionProposal) },
            ...errors,
            '409': problem(
              'Already decided (`reflection_decided`) or a cited version is quarantined (`knowledge_quarantined`)',
            ),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/companies/{companyId}/knowledge/ingest-failures': {
        get: tenantGet(
          { companyId: Uuid },
          KnowledgeIngestFailureList,
          KnowledgeIngestFailureQuery,
        ),
      },
      '/v1/knowledge/ingest-failures/{failureId}/rebuild': {
        post: tenantPost({ failureId: Uuid }, null, KnowledgeSummaryRebuildResult),
      },
      '/v1/companies/{companyId}/asset-relations': {
        post: tenantCreate({ companyId: Uuid }, AssetRelationCreate, AssetRelation),
      },
      '/v1/assets/{assetType}/{assetId}/graph': {
        get: tenantGet({ assetType: AssetType, assetId: Uuid }, AssetGraph, AssetGraphQuery),
      },
      '/v1/departments/{departmentId}': {
        patch: tenantPatch({ departmentId: Uuid }, DepartmentUpdate, Department),
      },
      '/v1/companies/{companyId}/departments': {
        post: tenantCreate({ companyId: Uuid }, DepartmentCreate, Department),
        get: tenantGet({ companyId: Uuid }, DepartmentList),
      },
      '/v1/companies/{companyId}/products': {
        post: tenantCreate({ companyId: Uuid }, ProductCreate, Product),
        get: tenantGet({ companyId: Uuid }, ProductPage, ListQuery),
      },
      '/v1/products/{productId}': { get: tenantGet({ productId: Uuid }, Product) },
      '/v1/companies/{companyId}/applications': {
        post: tenantCreate({ companyId: Uuid }, ApplicationCreate, Application),
        get: tenantGet({ companyId: Uuid }, ApplicationPage, ApplicationListQuery),
      },
      '/v1/applications/{applicationId}': {
        get: tenantGet({ applicationId: Uuid }, ApplicationDetail),
        patch: tenantPatch({ applicationId: Uuid }, ApplicationUpdate, Application),
      },
      '/v1/applications/{applicationId}/repositories': {
        post: tenantCreate({ applicationId: Uuid }, RepositoryRegister, Repository),
      },
      '/v1/applications/{applicationId}/interfaces': {
        post: tenantCreate({ applicationId: Uuid }, InterfaceCreate, Interface),
      },
      '/v1/applications/{applicationId}/data-assets': {
        post: tenantCreate({ applicationId: Uuid }, DataAssetCreate, DataAsset),
      },
      '/v1/applications/{applicationId}/dependencies': {
        post: tenantCreate({ applicationId: Uuid }, DependencyDeclare, DependencyEdge),
      },
      '/v1/interfaces/{interfaceId}': {
        get: tenantGet({ interfaceId: Uuid }, InterfaceDetail),
        // Interfaces are not versioned rows: no If-Match. Only the source location changes.
        patch: op({
          requestParams: { path: z.object({ interfaceId: Uuid }), header: tenantHeader },
          requestBody: json(InterfaceSourceUpdate),
          responses: { '200': { description: 'Updated', ...json(Interface) }, ...errors },
        }),
      },
      '/v1/interfaces/{interfaceId}/versions': {
        post: tenantCreate({ interfaceId: Uuid }, InterfaceVersionPublish, InterfaceVersion),
      },
      '/v1/interface-versions/{versionId}': {
        get: tenantGet({ versionId: Uuid }, InterfaceVersionDetail),
      },
      '/v1/companies/{companyId}/catalog/search': {
        get: tenantGet(
          { companyId: Uuid },
          CatalogSearchResult,
          z.object({ q: z.string().min(2).max(100) }),
        ),
      },
      '/v1/companies/{companyId}/agents': {
        post: tenantCreate({ companyId: Uuid }, AgentCreate, Agent),
        get: tenantGet({ companyId: Uuid }, AgentList),
      },
      '/v1/agents/{agentId}': {
        get: tenantGet({ agentId: Uuid }, Agent),
        patch: tenantPatch({ agentId: Uuid }, AgentUpdate, Agent),
      },
      '/v1/agents/{agentId}/runs': {
        get: tenantGet({ agentId: Uuid }, AgentRunHistory, ListQuery),
      },
      '/v1/companies/{companyId}/cowork/roster': {
        get: tenantGet({ companyId: Uuid }, CoworkRosterPage, CoworkRosterQuery),
      },
      '/v1/agents/{agentId}/mcp-grants/{connectionId}': {
        get: tenantGet({ agentId: Uuid, connectionId: Uuid }, EmployeeMcpGrantView),
        put: tenantIfMatch(
          { agentId: Uuid, connectionId: Uuid },
          EmployeeMcpGrantUpdate,
          EmployeeMcpGrantView,
        ),
      },
      // Cowork 05b (ADR-0222): installed assistant settings, order, duplicates and picker defaults.
      '/v1/agents/{agentId}/assistant-settings': {
        get: tenantGet({ agentId: Uuid }, AssistantSettings),
        patch: tenantPatch({ agentId: Uuid }, AssistantSettingsUpdate, AssistantSettings),
      },
      '/v1/companies/{companyId}/assistant-settings': {
        get: tenantGet({ companyId: Uuid }, AssistantSettingsList),
      },
      // Cowork 05c (ADR-0240): contextual proposals, applied only by each editor's writer.
      '/v1/companies/{companyId}/assistant-proposals': {
        post: tenantCreate({ companyId: Uuid }, AssistantProposalCreate, AssistantProposal),
      },
      '/v1/companies/{companyId}/assistant-proposals/{proposalId}': {
        get: tenantGet({ companyId: Uuid, proposalId: Uuid }, AssistantProposal),
      },
      '/v1/companies/{companyId}/assistant-proposals/{proposalId}/reject': {
        post: tenantPost(
          { companyId: Uuid, proposalId: Uuid },
          AssistantProposalReject,
          AssistantProposal,
        ),
      },
      '/v1/companies/{companyId}/assistant-proposals/{proposalId}/refresh': {
        post: tenantPost(
          { companyId: Uuid, proposalId: Uuid },
          AssistantProposalRefresh,
          AssistantProposal,
          '201',
        ),
      },
      '/v1/companies/{companyId}/roleplay-card-previews': {
        post: tenantCreate({ companyId: Uuid }, RoleplayCardPreviewCreate, RoleplayCardPreview),
      },
      '/v1/companies/{companyId}/assistant-order': {
        put: op({
          requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
          requestBody: json(AssistantOrderUpdate),
          responses: {
            '200': { description: 'Saved order', ...json(AssistantSettingsList) },
            ...errors,
            '412': problem('The order or the set of employees changed; nothing moved'),
          },
        }),
      },
      '/v1/agents/{agentId}/duplicates': {
        post: op({
          requestParams: {
            path: z.object({ agentId: Uuid }),
            header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
          },
          requestBody: json(AssistantDuplicate),
          responses: {
            '201': {
              description: 'One paused employee with no grants, and its lineage edge',
              ...json(AssistantDuplicateReceipt),
            },
            ...errors,
            '409': problem('The slug is taken or the source is retired; nothing duplicated'),
            '412': problem('The source changed since it was reviewed; nothing duplicated'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      '/v1/companies/{companyId}/assistant-defaults': {
        get: tenantGet({ companyId: Uuid }, ResolvedPickerDefaults, PickerDefaultsQuery),
        put: op({
          requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
          requestBody: json(PickerDefaultsUpdate),
          responses: {
            '200': { description: 'Saved and resolved', ...json(ResolvedPickerDefaults) },
            ...errors,
            '409': problem('The employee is retired'),
            '412': problem('Your defaults changed in another tab; nothing saved'),
          },
        }),
      },
      // Cowork 06 (ADR-0223): versioned skills, their installation, assignment, exclusion and receipts.
      '/v1/companies/{companyId}/skills': {
        get: tenantGet({ companyId: Uuid }, SkillCatalog, SkillCatalogQuery),
      },
      '/v1/companies/{companyId}/skills/{key}': {
        get: tenantGet({ companyId: Uuid, key: SkillKey }, SkillDetail),
      },
      '/v1/companies/{companyId}/skill-previews': {
        post: op({
          requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
          requestBody: json(SkillImport),
          responses: {
            '200': {
              description: 'What installing would change; nothing written',
              ...json(SkillPreview),
            },
            ...errors,
            '409': problem('The bytes do not match the manifest digests (skill_digest_mismatch)'),
            '413': problem('A file or the package is over its size limit'),
          },
        }),
      },
      '/v1/companies/{companyId}/skill-installations': {
        post: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
          },
          requestBody: json(SkillInstall),
          responses: {
            '201': {
              description: 'Installed (owner/admin) or recorded as a private draft',
              ...json(SkillInstallReceipt),
            },
            ...errors,
            '409': problem(
              'Bytes changed since review, version taken by other bytes, revoked or already installed',
            ),
            '412': problem('The installation changed since it was reviewed; nothing written'),
            '413': problem('A file or the package is over its size limit'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      '/v1/companies/{companyId}/skills/{key}/approvals': {
        post: op({
          requestParams: {
            path: z.object({ companyId: Uuid, key: SkillKey }),
            header: tenantHeader,
          },
          requestBody: json(SkillReview),
          responses: {
            '200': {
              description: 'Pinned as the next installation revision',
              ...json(SkillInstallReceipt),
            },
            ...errors,
            '409': problem('Digest differs from the reviewed one, revoked or already installed'),
            '412': problem('The installation changed since it was reviewed; nothing written'),
          },
        }),
      },
      '/v1/companies/{companyId}/skills/{key}/revocations': {
        post: op({
          requestParams: {
            path: z.object({ companyId: Uuid, key: SkillKey }),
            header: tenantHeader,
          },
          requestBody: json(SkillRevocationCreate),
          responses: {
            '200': {
              description: 'Revoked; running runs given it are fenced',
              ...json(SkillRevocationReceipt),
            },
            ...errors,
            '409': problem('Not the installed, active version'),
            '412': problem('The installation changed since it was reviewed; nothing written'),
          },
        }),
      },
      '/v1/agents/{agentId}/skills/{key}': {
        put: tenantIfMatch(
          { agentId: Uuid, key: SkillKey },
          SkillAssignmentUpdate,
          SkillAssignment,
        ),
      },
      '/v1/agents/{agentId}/skill-activation': {
        get: tenantGet({ agentId: Uuid }, SkillActivation, SkillActivationQuery),
      },
      '/v1/tasks/{taskId}/skill-exclusions/{key}': {
        put: tenantGet({ taskId: Uuid, key: SkillKey }, SkillTaskExclusions),
        delete: tenantGet({ taskId: Uuid, key: SkillKey }, SkillTaskExclusions),
      },
      '/v1/runs/{runId}/skills': {
        get: tenantGet({ runId: Uuid }, RunSkillReceipt),
      },
      // Cowork 06b (ADR-0223 addendum): package intake, used-by, exact files and batch revocation.
      '/v1/companies/{companyId}/skill-intakes': {
        post: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
          },
          requestBody: json(SkillIntakeCreate),
          responses: {
            '201': {
              description: 'One result per candidate; nothing installed',
              ...json(SkillIntake),
            },
            ...errors,
            '413': problem('The upload exceeds an intake ceiling; nothing stored'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      '/v1/companies/{companyId}/skill-intakes/{intakeId}': {
        get: tenantGet({ companyId: Uuid, intakeId: Uuid }, SkillIntake),
      },
      '/v1/companies/{companyId}/skill-intakes/{intakeId}/items/{itemId}': {
        get: tenantGet({ companyId: Uuid, intakeId: Uuid, itemId: Uuid }, SkillIntakeItemDetail),
      },
      '/v1/companies/{companyId}/skill-intakes/{intakeId}/installations': {
        post: op({
          requestParams: {
            path: z.object({ companyId: Uuid, intakeId: Uuid }),
            header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
          },
          requestBody: json(SkillIntakeSelection),
          responses: {
            '201': {
              description: 'Installed (owner/admin) or recorded as private drafts',
              ...json(SkillIntakeInstallReceipt),
            },
            ...errors,
            '409': problem('Not the reviewed digest, rejected, disposed of, taken or revoked'),
            '412': problem('The installation changed since it was reviewed; nothing written'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      '/v1/companies/{companyId}/skills/{key}/used-by': {
        get: tenantGet({ companyId: Uuid, key: SkillKey }, SkillUsedBy),
      },
      '/v1/companies/{companyId}/skill-versions/{versionId}/files': {
        get: tenantGet(
          { companyId: Uuid, versionId: Uuid },
          SkillVersionFile,
          SkillVersionFileQuery,
        ),
      },
      '/v1/companies/{companyId}/skill-revocation-previews': {
        post: op({
          requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
          requestBody: json(SkillRevocationSet),
          responses: {
            '200': {
              description: 'What revoking would affect; nothing written',
              ...json(SkillRevocationImpact),
            },
            ...errors,
            '409': problem('A selected version is not installed and active'),
          },
        }),
      },
      '/v1/companies/{companyId}/skill-revocation-batches': {
        post: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
          },
          requestBody: json(SkillRevocationBatchCreate),
          responses: {
            '201': { description: 'Every selected version revoked', ...json(SkillRevocationBatch) },
            ...errors,
            '409': problem('A selected version is not installed and active'),
            '412': problem('The impact changed since it was reviewed; nothing revoked'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      '/v1/plan-drafts/{draftId}/skills': {
        get: tenantGet({ draftId: Uuid }, PlanDraftSkillReceipt),
      },
      // Cowork 06c (ADR-0223): draft or revise a skill from selected conversation history.
      '/v1/cowork-sessions/{sessionId}/skill-drafts/preview': {
        post: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(SkillChatDraftSelection),
          responses: {
            '200': {
              description: 'Each passage before and after redaction and the seeded files',
              ...json(SkillChatDraftPreview),
            },
            ...errors,
            '413': problem('The seeded files would exceed a package ceiling'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/skill-drafts': {
        post: op({
          requestParams: {
            path: z.object({ sessionId: Uuid }),
            header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
          },
          requestBody: json(SkillChatDraftCreate),
          responses: {
            '201': { description: 'The private draft', ...json(SkillChatDraft) },
            ...errors,
            '412': problem('The selection changed since it was previewed; nothing saved'),
            '413': problem('The seeded files would exceed a package ceiling'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      '/v1/companies/{companyId}/skill-drafts': {
        get: tenantGet({ companyId: Uuid }, SkillChatDraftList),
      },
      '/v1/companies/{companyId}/skill-drafts/{draftId}': {
        get: tenantGet({ companyId: Uuid, draftId: Uuid }, SkillChatDraft),
        patch: op({
          requestParams: {
            path: z.object({ companyId: Uuid, draftId: Uuid }),
            header: tenantHeader,
          },
          requestBody: json(SkillChatDraftEdit),
          responses: {
            '200': { description: 'The edited draft', ...json(SkillChatDraft) },
            ...errors,
            '409': problem('The draft was submitted; its package is frozen'),
            '412': problem('The draft changed since it was opened; nothing saved'),
            '413': problem('The files exceed a package ceiling'),
          },
        }),
      },
      '/v1/companies/{companyId}/skill-drafts/{draftId}/submit': {
        post: op({
          requestParams: {
            path: z.object({ companyId: Uuid, draftId: Uuid }),
            header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
          },
          requestBody: json(SkillChatDraftSubmit),
          responses: {
            '201': {
              description: 'An unapproved company skill version; approval is a separate action',
              ...json(SkillChatDraftSubmission),
            },
            ...errors,
            '409': problem(
              'Already submitted, not the reviewed digest, a source unavailable, taken',
            ),
            '412': problem('The draft or the installed version changed; nothing submitted'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      // Cowork 25 (ADR-0234): read-only public skill registry search, versions and import.
      '/v1/companies/{companyId}/skill-registry/search': {
        get: tenantGet({ companyId: Uuid }, SkillRegistrySearch, SkillRegistrySearchQuery),
      },
      '/v1/companies/{companyId}/skill-registry/versions': {
        get: tenantGet({ companyId: Uuid }, SkillRegistryPackage, SkillRegistryVersionsQuery),
      },
      '/v1/companies/{companyId}/skill-registry/intakes': {
        post: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
          },
          requestBody: json(SkillRegistryIntakeCreate),
          responses: {
            '200': {
              description: 'The same reviewed bytes are already staged; that intake',
              ...json(SkillRegistryIntake),
            },
            '201': {
              description: 'Downloaded, verified and staged for review; nothing installed',
              ...json(SkillRegistryIntake),
            },
            ...errors,
            '409': problem(
              'The version is unlisted or withdrawn, or the registry lists other bytes',
            ),
            '413': problem('The version exceeds an intake ceiling; nothing stored'),
            '422': problem('The archive is unreadable or not one package, or key reuse'),
            '502': problem('Redirect away from the registry, bad answer or digest mismatch'),
            '503': problem('No qualified registry is available'),
          },
        }),
      },
      '/v1/companies/{companyId}/skill-registry/intakes/{intakeId}': {
        get: tenantGet({ companyId: Uuid, intakeId: Uuid }, SkillRegistryIntake),
      },
      '/v1/companies/{companyId}/model-endpoints': {
        post: tenantCreate({ companyId: Uuid }, ModelEndpointCreate, ModelEndpoint),
        get: tenantGet({ companyId: Uuid }, ModelEndpointList),
      },
      '/v1/model-endpoints/{endpointId}': {
        get: tenantGet({ endpointId: Uuid }, ModelEndpoint),
        patch: tenantPatch({ endpointId: Uuid }, ModelEndpointUpdate, ModelEndpoint),
      },
      '/v1/companies/{companyId}/model-route-verifications': {
        post: tenantPost(
          { companyId: Uuid },
          ModelRouteVerificationRequest,
          ModelRouteVerificationResult,
        ),
        get: tenantGet({ companyId: Uuid }, ModelRouteVerificationList),
      },
      '/v1/companies/{companyId}/model-capabilities': {
        get: tenantGet({ companyId: Uuid }, ModelCapabilityList),
        post: tenantPost(
          { companyId: Uuid },
          ModelCapabilityDeclarationInput,
          ModelCapabilityDeclaration,
          '201',
        ),
      },
      '/v1/companies/{companyId}/model-qualifications': {
        post: tenantCreate(
          { companyId: Uuid },
          ModelQualificationRequest,
          ModelQualificationResult,
        ),
      },
      // Cowork 08b (ADR-0225 addendum): key groups hold references only, never values.
      '/v1/companies/{companyId}/model-key-groups': {
        get: tenantGet({ companyId: Uuid }, ModelKeyGroupList),
      },
      '/v1/companies/{companyId}/model-key-groups/{endpointId}': {
        put: tenantPost({ companyId: Uuid, endpointId: Uuid }, ModelKeyGroupInput, ModelKeyGroup),
      },
      // A replay of a key whose answer was never stored returns the recorded batch (200).
      '/v1/companies/{companyId}/model-key-groups/{endpointId}/batches': {
        post: tenantCreate(
          { companyId: Uuid, endpointId: Uuid },
          ModelKeyBatchRequest,
          ModelKeyBatch,
        ),
      },
      '/v1/companies/{companyId}/model-key-batches/{batchId}': {
        get: tenantGet({ companyId: Uuid, batchId: Uuid }, ModelKeyBatch),
      },
      '/v1/companies/{companyId}/model-key-attempts/{attemptId}': {
        get: tenantGet({ companyId: Uuid, attemptId: Uuid }, ModelKeyAttempt),
      },
      '/v1/companies/{companyId}/worker-pools': {
        post: tenantCreate({ companyId: Uuid }, WorkerPoolCreate, WorkerPoolIssued),
        get: tenantGet({ companyId: Uuid }, WorkerPoolList),
      },
      '/v1/worker-pools/{poolId}': { get: tenantGet({ poolId: Uuid }, WorkerPool) },
      '/v1/worker-pools/{poolId}/revoke': {
        post: tenantPost({ poolId: Uuid }, null, WorkerPool),
      },
      // ADR-0195: installations, their revocation and the shared token's job access.
      '/v1/worker-pools/{poolId}/installations': {
        get: tenantGet({ poolId: Uuid }, WorkerInstallationList),
      },
      '/v1/worker-pools/{poolId}/installations/{installationId}/revoke': {
        post: op({
          requestParams: {
            path: z.object({ poolId: Uuid, installationId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          responses: {
            '200': { description: 'Revoked', headers: etag, ...json(WorkerInstallation) },
            ...errors,
            '409': problem('The installation is already revoked'),
            '412': problem('Someone changed the installation since it was read'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/worker-pools/{poolId}/access': {
        put: op({
          requestParams: {
            path: z.object({ poolId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(WorkerPoolAccessUpdate),
          responses: {
            '200': { description: 'Saved', headers: etag, ...json(WorkerPool) },
            ...errors,
            '409': problem('The pool is revoked'),
            '412': problem("Someone changed the pool's access since it was read"),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/worker-pools/installations': {
        post: {
          // Bootstrap: the pool token (Authorization: Bearer <pool token>) and the new key.
          security: [{ bearer: [] }],
          requestBody: json(WorkerInstallationEnroll),
          responses: {
            '200': { description: 'Enrolled', ...json(WorkerInstallationEnrolled) },
            '400': errors['400'],
            '401': errors['401'],
            '409': problem(
              'Enrollment closed (`installation_enrollment_closed`) or the key was already enrolled elsewhere or revoked (`installation_key_retired`)',
            ),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/installations/{installationId}/challenge': {
        post: {
          // No bearer token: a nonce that only the installation's enrolled key can answer.
          security: [],
          requestParams: { path: z.object({ installationId: Uuid }) },
          responses: {
            '200': { description: 'Challenge issued', ...json(WorkerInstallationChallenge) },
            '400': errors['400'],
            '401': errors['401'],
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/installations/{installationId}/credentials': {
        post: {
          // Proof of possession of the enrolled key (the signed challenge); no bearer token.
          security: [],
          requestParams: { path: z.object({ installationId: Uuid }) },
          requestBody: json(WorkerInstallationCredentialRequest),
          responses: {
            '200': { description: 'Credential issued', ...json(WorkerInstallationCredential) },
            '400': errors['400'],
            '401': errors['401'],
            '429': problem('Rate limited'),
          },
        },
      },
      // ADR-0220: the CLI agents an installation detected, reported with its own credential.
      '/v1/worker-pools/installations/{installationId}/cli-inventory': {
        post: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ installationId: Uuid }) },
          requestBody: json(CliInventoryReport),
          responses: {
            '200': { description: 'Recorded or replayed', ...json(CliInventoryReceipt) },
            '400': errors['400'],
            '401': errors['401'],
            '409': problem(
              'Another installation or the shared token (`installation_mismatch`), a reused report ID (`cli_inventory_report_conflict`) or an older sequence (`cli_inventory_out_of_order`)',
            ),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/{poolId}/installations/{installationId}/cli-inventory': {
        get: tenantGet({ poolId: Uuid, installationId: Uuid }, InstallationCliInventory),
      },
      // ADR-0229: mediated harness certification of one installation.
      '/v1/worker-pools/{poolId}/installations/{installationId}/harness-certification': {
        get: tenantGet({ poolId: Uuid, installationId: Uuid }, InstallationHarnessCertification),
      },
      '/v1/worker-pools/{poolId}/installations/{installationId}/harness-certification/attempts': {
        post: op({
          requestParams: {
            path: z.object({ poolId: Uuid, installationId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(HarnessAttemptRequest),
          responses: {
            '201': {
              description: 'Recorded (refused while live execution is disabled)',
              ...json(HarnessAttempt),
            },
            ...errors,
            '412': problem('The installation no longer detects the reviewed binary'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      '/v1/harness-tuples/{tupleId}/revocation': {
        post: tenantPost({ tupleId: Uuid }, HarnessTupleRevocationRequest, HarnessTupleRevocation),
      },
      // ADR-0236 (12b): custom ACP agent registration and per-mode certification.
      '/v1/worker-pools/{poolId}/installations/{installationId}/acp-registrations': {
        get: tenantGet({ poolId: Uuid, installationId: Uuid }, InstallationAcpRegistrations),
        post: tenantCreate(
          { poolId: Uuid, installationId: Uuid },
          AcpRegistrationCreate,
          AcpRegistration,
        ),
      },
      '/v1/worker-pools/{poolId}/installations/{installationId}/acp-registrations/preview': {
        post: tenantPost(
          { poolId: Uuid, installationId: Uuid },
          AcpRegistrationPreviewRequest,
          AcpRegistrationPreview,
        ),
      },
      '/v1/acp-registrations/{registrationId}/revisions': {
        post: op({
          requestParams: { path: z.object({ registrationId: Uuid }), header: tenantHeader },
          requestBody: json(AcpRegistrationRepair),
          responses: {
            '201': { description: 'Repaired: a new revision', ...json(AcpRegistration) },
            ...errors,
            '409': problem('The registration is revoked (`acp_registration_revoked`)'),
            '412': problem('Another revision is current'),
          },
        }),
      },
      '/v1/acp-registrations/{registrationId}/handshake-attempts': {
        post: op({
          requestParams: {
            path: z.object({ registrationId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(AcpHandshakeAttemptRequest),
          responses: {
            '201': {
              description: 'Recorded (refused while live execution is disabled)',
              ...json(AcpHandshakeAttempt),
            },
            ...errors,
            '409': problem('The registration is revoked (`acp_registration_revoked`)'),
            '412': problem('Another revision or executable resolution is current'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      '/v1/acp-registrations/{registrationId}/revocation': {
        post: tenantPost(
          { registrationId: Uuid },
          AcpRegistrationRevocationRequest,
          AcpRegistrationRevocation,
        ),
      },
      '/v1/worker-pools/installations/{installationId}/acp-registrations': {
        get: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ installationId: Uuid }) },
          responses: {
            '200': { description: 'Registrations to resolve', ...json(AcpWorkerRegistrations) },
            '401': errors['401'],
            '409': problem('Another installation or the shared token (`installation_mismatch`)'),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/installations/{installationId}/acp-resolutions': {
        post: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ installationId: Uuid }) },
          requestBody: json(AcpResolutionReport),
          responses: {
            '200': { description: 'Recorded', ...json(AcpResolutionRecorded) },
            '400': errors['400'],
            '401': errors['401'],
            '409': problem(
              'Another installation or the shared token (`installation_mismatch`), an unknown or revoked registration or a stale revision (`acp_resolution_stale`)',
            ),
            '429': problem('Rate limited'),
          },
        },
      },
      // ADR-0241 (12c): OpenClaw gateway pairing on a private installation.
      '/v1/worker-pools/{poolId}/installations/{installationId}/gateways': {
        get: tenantGet({ poolId: Uuid, installationId: Uuid }, InstallationGateways),
        post: op({
          requestParams: {
            path: z.object({ poolId: Uuid, installationId: Uuid }),
            header: tenantHeader,
          },
          requestBody: json(GatewayPairingRequest),
          responses: {
            '201': {
              description: 'Challenge issued (pairing text shown once)',
              ...json(GatewayPairingIssued),
            },
            ...errors,
            '409': problem(
              'The installation or its pool is revoked (`gateway_installation_inactive`)',
            ),
          },
        }),
      },
      '/v1/worker-pools/{poolId}/installations/{installationId}/gateways/{peerId}': {
        get: tenantGet({ poolId: Uuid, installationId: Uuid, peerId: Uuid }, GatewayPeer),
      },
      '/v1/worker-pools/{poolId}/installations/{installationId}/gateways/{peerId}/tests': {
        post: op({
          requestParams: {
            path: z.object({ poolId: Uuid, installationId: Uuid, peerId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(GatewayModeTestRequest),
          responses: {
            '201': {
              description: 'Recorded (refused while live remote use is not qualified)',
              ...json(GatewayModeTest),
            },
            ...errors,
            '409': problem(
              'Revoked (`gateway_route_revoked`), not paired (`gateway_route_unpaired`) or fenced (`gateway_route_fenced`)',
            ),
            '412': problem('Another revision or generation is current'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      '/v1/worker-pools/{poolId}/installations/{installationId}/gateways/{peerId}/revocation': {
        post: op({
          requestParams: {
            path: z.object({ poolId: Uuid, installationId: Uuid, peerId: Uuid }),
            header: tenantHeader,
          },
          requestBody: json(GatewayRevocationRequest),
          responses: {
            '200': {
              description: 'Recorded, or the original revocation',
              ...json(GatewayRevocation),
            },
            ...errors,
            '409': problem(
              'Revoked (`gateway_route_revoked`) or already disconnected (`gateway_route_disconnected`)',
            ),
            '412': problem('Another generation is current'),
          },
        }),
      },
      '/v1/worker-pools/installations/{installationId}/gateway-claims': {
        post: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ installationId: Uuid }) },
          requestBody: json(GatewayClaim),
          responses: {
            '200': { description: 'Claimed: the route is paired', ...json(GatewayClaimed) },
            '400': errors['400'],
            '401': errors['401'],
            '409': problem(
              'Another installation (`installation_mismatch`); an unknown, replayed, closed or expired challenge; an unapproved endpoint or redirect; a stale generation',
            ),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/installations/{installationId}/gateways': {
        get: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ installationId: Uuid }) },
          responses: {
            '200': { description: 'Paired routes', ...json(GatewayWorkerRoutes) },
            '401': errors['401'],
            '409': problem('Another installation or the shared token (`installation_mismatch`)'),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/installations/{installationId}/gateway-connections': {
        post: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ installationId: Uuid }) },
          requestBody: json(GatewayConnectionObservation),
          responses: {
            '200': { description: 'Recorded or fenced', ...json(GatewayConnectionRecorded) },
            '400': errors['400'],
            '401': errors['401'],
            '409': problem(
              'Another installation (`installation_mismatch`) or an unknown route (`gateway_route_unknown`)',
            ),
            '429': problem('Rate limited'),
          },
        },
      },
      // Cowork 07c (ADR-0224): MCP intake, connection-bound OAuth and revocation.
      '/v1/companies/{companyId}/mcp-intake/preview': {
        post: tenantPost({ companyId: Uuid }, McpIntakePreviewRequest, McpIntakeReview, '201'),
      },
      '/v1/companies/{companyId}/mcp-intake/sources': {
        get: tenantGet({ companyId: Uuid }, McpIntakeSources),
      },
      '/v1/companies/{companyId}/mcp-intake/{reviewId}': {
        get: tenantGet({ companyId: Uuid, reviewId: Uuid }, McpIntakeReview),
      },
      '/v1/companies/{companyId}/mcp-intake/{reviewId}/apply': {
        post: tenantPost(
          { companyId: Uuid, reviewId: Uuid },
          McpIntakeApply,
          McpIntakeApplyReceipt,
          '201',
        ),
      },
      '/v1/connections/{connectionId}/oauth': {
        get: tenantGet({ connectionId: Uuid }, McpConnectionOAuth),
      },
      '/v1/connections/{connectionId}/oauth/start': {
        post: tenantPost({ connectionId: Uuid }, McpOAuthStart, McpOAuthState, '201'),
      },
      '/v1/connections/{connectionId}/oauth/callback': {
        post: tenantPost({ connectionId: Uuid }, McpOAuthCallback, McpOAuthGranted),
      },
      '/v1/connections/{connectionId}/oauth/revoke': {
        post: tenantPost({ connectionId: Uuid }, null, McpRevocationResult),
      },
      '/v1/worker-pools/{poolId}/installations/{installationId}/mcp-config-intake': {
        put: tenantPost(
          { poolId: Uuid, installationId: Uuid },
          McpConfigIntakeOptIn,
          McpConfigIntakeOptInResult,
        ),
      },
      '/v1/worker-pools/installations/{installationId}/mcp-config': {
        post: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ installationId: Uuid }) },
          requestBody: json(McpConfigReport),
          responses: {
            '200': { description: 'Recorded or replayed', ...json(McpConfigReceipt) },
            '400': errors['400'],
            '401': errors['401'],
            '409': problem(
              'Another installation or the shared token (`installation_mismatch`), not opted in (`mcp_intake_not_opted_in`), a reused report ID (`mcp_config_report_conflict`) or an older sequence (`mcp_config_out_of_order`)',
            ),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/heartbeat': {
        post: {
          // Authenticated only by the pool token (Authorization: Bearer <pool token>).
          security: [{ bearer: [] }],
          requestBody: json(WorkerPoolHeartbeat),
          responses: {
            '200': { description: 'Recorded', ...json(WorkerPoolHeartbeatResult) },
            '400': errors['400'],
            '401': errors['401'],
          },
        },
      },
      '/v1/worker-pools/jobs/lease': {
        post: {
          // Pool token only. Long-polls up to waitSeconds (default 20) for the pool's next job.
          security: [{ bearer: [] }],
          requestBody: json(WorkerPoolLease),
          responses: {
            '200': {
              description: 'A job leased for 60 seconds (renewable)',
              ...json(WorkerPoolJob),
            },
            '204': { description: 'No job for this pool within the wait' },
            '400': errors['400'],
            '401': errors['401'],
            '409': problem('Worker pools are disabled on this deployment'),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/jobs/{jobId}/renew': {
        post: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ jobId: Uuid }) },
          requestBody: json(WorkerPoolJobRenew),
          responses: {
            '200': { description: 'Lease extended', ...json(WorkerPoolJobRenewed) },
            '400': errors['400'],
            '401': errors['401'],
            '404': errors['404'],
            '409': problem('Cancelled, already answered, or the lease was lost or expired'),
            '413': problem('Result larger than 1 MB'),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/jobs/{jobId}/result': {
        post: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ jobId: Uuid }) },
          requestBody: json(WorkerPoolJobResult),
          responses: {
            '204': { description: 'Result accepted (re-validated by the platform)' },
            '400': errors['400'],
            '401': errors['401'],
            '404': errors['404'],
            '409': problem('Cancelled, already answered, or the lease was lost or expired'),
            '413': problem('Result larger than 1 MB'),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/jobs/{jobId}/stopped': {
        post: {
          // Pool token only. Recorded at most once per attempt, also after the lease ended.
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ jobId: Uuid }) },
          requestBody: json(WorkerPoolJobStopped),
          responses: {
            '200': {
              description: 'Stop report recorded, or one already stood for the attempt',
              ...json(WorkerPoolJobStopRecorded),
            },
            '400': errors['400'],
            '401': errors['401'],
            '404': errors['404'],
            '409': problem('Worker pools are disabled on this deployment'),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/jobs/{jobId}/fail': {
        post: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ jobId: Uuid }) },
          requestBody: json(WorkerPoolJobFailure),
          responses: {
            '204': { description: 'Failure recorded' },
            '400': errors['400'],
            '401': errors['401'],
            '404': errors['404'],
            '409': problem('Cancelled, already answered, or the lease was lost or expired'),
            '413': problem('Result larger than 1 MB'),
            '429': problem('Rate limited'),
          },
        },
      },
      // ADR-0219: an installation's own credential registers roots and answers its reads.
      '/v1/worker-pools/installations/{installationId}/folder-roots/{rootHandle}': {
        put: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ installationId: Uuid, rootHandle: Uuid }) },
          requestBody: json(FolderRootRegistration),
          responses: {
            '200': { description: 'Updated or unchanged', ...json(FolderRootRegistered) },
            '201': { description: 'Registered', ...json(FolderRootRegistered) },
            '400': errors['400'],
            '401': errors['401'],
            '403': problem(
              'The shared pool token cannot register folders (`installation_required`)',
            ),
            '409': problem(
              'Another installation holds the handle (`folder_root_handle_taken`), a later generation is registered (`folder_root_stale_generation`) or the path names another installation (`installation_mismatch`)',
            ),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/installations/{installationId}/folder-reads/lease': {
        post: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ installationId: Uuid }) },
          requestBody: json(FolderReadLeaseRequest),
          responses: {
            '200': { description: 'A read leased for 60 seconds', ...json(FolderReadLease) },
            '204': { description: 'No read for this installation within the wait' },
            '400': errors['400'],
            '401': errors['401'],
            '403': problem(
              'The shared pool token cannot answer folder reads (`installation_required`)',
            ),
            '404': errors['404'],
            '409': problem(
              'Answered, expired, lease lost, the grant changed, or another installation',
            ),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/installations/{installationId}/folder-reads/{readId}/renew': {
        post: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ installationId: Uuid, readId: Uuid }) },
          requestBody: json(FolderReadRenew),
          responses: {
            '200': {
              description: 'Lease extended',
              ...json(z.object({ leaseExpiresAt: z.string() }).strict()),
            },
            '400': errors['400'],
            '401': errors['401'],
            '403': problem(
              'The shared pool token cannot answer folder reads (`installation_required`)',
            ),
            '404': errors['404'],
            '409': problem(
              'Answered, expired, lease lost, the grant changed, or another installation',
            ),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/installations/{installationId}/folder-reads/{readId}/result': {
        post: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ installationId: Uuid, readId: Uuid }) },
          requestBody: json(FolderReadAnswer),
          responses: {
            '204': { description: 'Answer accepted (re-validated by the platform)' },
            '400': errors['400'],
            '401': errors['401'],
            '403': problem(
              'The shared pool token cannot answer folder reads (`installation_required`)',
            ),
            '404': errors['404'],
            '409': problem(
              'Answered, expired, lease lost, the grant changed, or another installation',
            ),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/worker-pools/installations/{installationId}/folder-reads/{readId}/fail': {
        post: {
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ installationId: Uuid, readId: Uuid }) },
          requestBody: json(FolderReadFailure),
          responses: {
            '204': { description: 'Failure recorded' },
            '400': errors['400'],
            '401': errors['401'],
            '403': problem(
              'The shared pool token cannot answer folder reads (`installation_required`)',
            ),
            '404': errors['404'],
            '409': problem(
              'Answered, expired, lease lost, the grant changed, or another installation',
            ),
            '429': problem('Rate limited'),
          },
        },
      },
      '/v1/companies/{companyId}/folder-roots': {
        get: tenantGet({ companyId: Uuid }, FolderRootList),
      },
      '/v1/projects/{projectId}/folder-grants': {
        get: tenantGet({ projectId: Uuid }, ProjectFolderGrantList),
      },
      '/v1/projects/{projectId}/folder-grants/{rootHandle}': {
        put: op({
          requestParams: {
            path: z.object({ projectId: Uuid, rootHandle: Uuid }),
            header: tenantHeader.extend({
              'if-match': z.string().meta({ description: 'Grant version; "0" before the first' }),
            }),
          },
          requestBody: json(ProjectFolderGrantUpdate),
          responses: {
            '200': { description: 'Granted', headers: etag, ...json(ProjectFolderGrant) },
            ...errors,
            '409': problem("The root's installation is revoked (`folder_root_inactive`)"),
            '412': problem('Someone changed the grant since it was read'),
            '428': problem('If-Match required'),
          },
        }),
        delete: op({
          requestParams: {
            path: z.object({ projectId: Uuid, rootHandle: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          responses: {
            '200': { description: 'Revoked', headers: etag, ...json(ProjectFolderGrant) },
            ...errors,
            '409': problem('Already revoked (`folder_grant_revoked`)'),
            '412': problem('Someone changed the grant since it was read'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/projects/{projectId}/folder-grants/{rootHandle}/reads': {
        post: op({
          requestParams: {
            path: z.object({ projectId: Uuid, rootHandle: Uuid }),
            header: tenantHeader,
          },
          requestBody: json(FolderReadRequest),
          responses: {
            '202': { description: 'Requested from the installation', ...json(FolderReadResult) },
            ...errors,
            '409': problem(
              'No approved private path for previews (`preview_unavailable`), stale listing (`folder_manifest_stale`) or revoked installation (`folder_root_inactive`)',
            ),
          },
        }),
      },
      '/v1/folder-reads/{readId}': {
        get: tenantGet({ readId: Uuid }, FolderReadResult),
      },
      '/v1/tasks/{taskId}/folder-pins': {
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
          },
          requestBody: json(TaskFolderPinCreate),
          responses: {
            '200': { description: 'Replay of the same pin', ...json(TaskFolderPin) },
            '201': { description: 'Pinned', ...json(TaskFolderPin) },
            ...errors,
            '409': problem(
              'Preview not ready (`folder_read_not_ready`), mismatch (`folder_pin_mismatch`), source changed (`folder_grant_changed`) or already pinned (`folder_pin_exists`)',
            ),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
        get: tenantGet({ taskId: Uuid }, TaskFolderPinList),
      },
      ...fileBatchPaths(),
      ...fileDuplicatePaths(),
      ...gitChangePaths(),
      ...teamMailPaths(),
      ...teamAssignmentPaths(),
      ...teamSeatPaths(),
      ...comparisonGroupPaths(),
      ...folderIntakePaths(),
      ...oneShotRoutinePaths(),
      ...recurringRoutinePaths(),
      ...routinePresetPaths(),
      ...channelBindingPaths(),
      ...channelPairingPaths(),
      ...channelAdapterPaths(),
      ...feedbackPaths(),
      ...browserSessionPaths(),
      '/v1/companies/{companyId}/execution-policy': {
        get: tenantGet({ companyId: Uuid }, ExecutionPolicy),
        put: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(ExecutionPolicyUpdate),
          responses: {
            '200': { description: 'Saved', ...json(ExecutionPolicy) },
            ...errors,
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/projects/{projectId}/tasks': {
        post: tenantCreate({ projectId: Uuid }, TaskCreate, Task),
        get: tenantGet({ projectId: Uuid }, TaskPage, TaskListQuery),
      },
      '/v1/tasks/{taskId}': {
        get: tenantGet({ taskId: Uuid }, TaskDetail),
        patch: tenantPatch({ taskId: Uuid }, TaskUpdate, Task),
      },
      '/v1/tasks/{taskId}/run-preview': {
        get: tenantGet({ taskId: Uuid }, RunPreview, RunPreviewQuery),
      },
      // ADR-0056: one advance authorization per task; If-Match is the task version it is for.
      '/v1/tasks/{taskId}/run-intent': {
        put: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(RunIntentPut),
          responses: {
            '200': { description: 'Run intent recorded', ...json(RunIntent) },
            ...errors,
            '409': problem('No open dependency, task closed or the employee cannot run it'),
            '412': problem('Stale task version'),
            '428': problem('If-Match required'),
          },
        }),
        delete: op({
          requestParams: { path: z.object({ taskId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'Run intent cancelled', ...json(RunIntent) },
            ...errors,
          },
        }),
      },
      // ADR-0190: renew the pending authorization with its stored terms; only the expiry changes.
      '/v1/tasks/{taskId}/run-intent/renew': {
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(RunIntentRenew),
          responses: {
            '200': { description: 'Run intent renewed', ...json(RunIntent) },
            ...errors,
            '409': problem(
              'No open dependency, task closed, or a stored term or source no longer holds (change it instead)',
            ),
            '412': problem(
              'Stale task version, or the authorization was replaced, cancelled or used',
            ),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/tasks/{taskId}/dependencies': {
        post: tenantCreate({ taskId: Uuid }, TaskDependencyCreate, TaskDependency),
      },
      '/v1/tasks/{taskId}/dependency-candidates': {
        get: tenantGet({ taskId: Uuid }, TaskDependencyCandidatePage, TaskDependencyCandidateQuery),
      },
      '/v1/tasks/{taskId}/dependencies/{dependsOnTaskId}': {
        delete: op({
          requestParams: {
            path: z.object({ taskId: Uuid, dependsOnTaskId: Uuid }),
            header: tenantHeader,
          },
          responses: { '204': { description: 'Removed' }, ...errors },
        }),
      },
      '/v1/tasks/{taskId}/transitions': {
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(TaskTransitionRequest),
          responses: {
            '200': { description: 'Transitioned', ...json(TaskTransitionResult) },
            ...errors,
            '409': problem(
              'Transition not allowed or blocked by an unaccepted dependency; review_observation_stale: the reviewed pull request head or CI read changed (ADR-0080); review_knowledge_changed: the corrected knowledge of the reviewed run changed (ADR-0186)',
            ),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/tasks/{taskId}/runs': {
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(RunStart),
          responses: {
            '202': { description: 'Run queued and dispatched', ...json(AgentRun) },
            ...errors,
            '409': problem('Task not ready, run in progress, agent inactive or route not allowed'),
            '503': problem('Execution service unavailable; run not started'),
          },
        }),
      },
      '/v1/agent-runs/{runId}': { get: tenantGet({ runId: Uuid }, AgentRun) },
      // ADR-0201: approve a mandate (preview the exact terms first), read it, revoke it.
      '/v1/tasks/{taskId}/mandates/preview': {
        post: op({
          requestParams: { path: z.object({ taskId: Uuid }), header: tenantHeader },
          requestBody: json(RunMandateTerms),
          responses: {
            '200': { description: 'Terms as they would be approved', ...json(RunMandatePreview) },
            ...errors,
          },
        }),
      },
      '/v1/tasks/{taskId}/mandates': {
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(RunMandateTerms),
          responses: {
            '201': { description: 'Approved', headers: etag, ...json(RunMandate) },
            ...errors,
            '409': problem(
              'An employee is inactive or the company is paused (`mandate_unavailable`, `company_paused`)',
            ),
          },
        }),
      },
      '/v1/mandates/{mandateId}': { get: tenantGet({ mandateId: Uuid }, RunMandate) },
      '/v1/mandates/{mandateId}/renew': {
        post: op({
          requestParams: {
            path: z.object({ mandateId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(RunMandateRenew),
          responses: {
            '200': { description: 'Renewed', headers: etag, ...json(RunMandate) },
            ...errors,
            '409': problem(
              'A broader term needs a new mandate (`mandate_change_requires_consent`), or it is revoked (`mandate_unavailable`)',
            ),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/mandates/{mandateId}/revoke': {
        post: op({
          requestParams: {
            path: z.object({ mandateId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(RunMandateRevoke),
          responses: {
            '200': { description: 'Revoked', headers: etag, ...json(RunMandate) },
            ...errors,
            '409': problem('Already revoked (`mandate_unavailable`)'),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      // ADR-0197: an independent, read-only review of a finished run's published change.
      '/v1/agent-runs/{runId}/reviews': {
        get: tenantGet({ runId: Uuid }, RunReviewList),
        post: op({
          requestParams: {
            path: z.object({ runId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(RunReviewCreate),
          responses: {
            '202': { description: 'Review run queued and dispatched', ...json(AgentRun) },
            ...errors,
            '409': problem(
              'No published change, same AI employee (`reviewer_not_independent`), review in progress (`review_in_progress`), company paused or reviewer cannot run (`review_unavailable`)',
            ),
          },
        }),
      },
      '/v1/agent-runs/{runId}/events': {
        get: tenantGet(
          { runId: Uuid },
          RunEventList,
          z.object({
            after: z.number().int().optional(),
            limit: z.number().int().min(1).max(500).optional(),
          }),
        ),
      },
      '/v1/agent-runs/{runId}/evidence': { get: tenantGet({ runId: Uuid }, RunEvidence) },
      '/v1/agent-runs/{runId}/lease-attempts': {
        get: tenantGet({ runId: Uuid }, RunLeaseAttempts),
      },
      '/v1/agent-runs/{runId}/pool-timeline': {
        get: tenantGet({ runId: Uuid }, RunPoolTimeline),
      },
      '/v1/agent-runs/{runId}/trace': {
        get: tenantGet({ runId: Uuid }, RunTrace),
      },
      '/v1/agent-runs/{runId}/web-retrievals': {
        get: tenantGet({ runId: Uuid }, RunWebRetrievals),
      },
      '/v1/agent-runs/{runId}/web-retrievals/{toolSeq}': {
        get: tenantGet(
          { runId: Uuid, toolSeq: z.string().regex(/^[1-9][0-9]{0,9}$/) },
          RunWebRetrievalDetail,
        ),
      },
      '/v1/agent-runs/{runId}/publication-checks': {
        get: tenantGet({ runId: Uuid }, RunPublicationChecks),
        post: tenantPost({ runId: Uuid }, null, RunPublicationCheck, '201'),
      },
      '/v1/agent-runs/{runId}/publication-checks/{checkId}/task-evidence': {
        post: tenantPost(
          { runId: Uuid, checkId: Uuid },
          PublicationEvidenceAttach,
          TaskPublicationEvidence,
          '201',
        ),
      },
      '/v1/agent-runs/{runId}/files': {
        get: tenantGet({ runId: Uuid }, RunFilesWritten, RunFilesQuery),
      },
      '/v1/agent-runs/{runId}/files/compare': {
        get: tenantGet({ runId: Uuid }, RunFileComparison, RunFileCompareQuery),
      },
      '/v1/agent-runs/{runId}/file-start': {
        get: tenantGet({ runId: Uuid }, RunFileStart),
      },
      '/v1/agent-runs/{runId}/knowledge-received': {
        get: tenantGet({ runId: Uuid }, RunKnowledgeReceived, KnowledgeReceiptsQuery),
      },
      '/v1/agent-runs/{runId}/knowledge-changes': {
        get: tenantGet({ runId: Uuid }, RunKnowledgeChanges),
      },
      '/v1/tasks/{taskId}/file-start-attempts': {
        get: tenantGet({ taskId: Uuid }, FileStartAttempts, FileStartAttemptsQuery),
      },
      '/v1/agent-runs/{runId}/review-feedback': {
        get: tenantGet({ runId: Uuid }, RunReviewFeedback),
      },
      '/v1/agent-runs/{runId}/brief': {
        get: tenantGet({ runId: Uuid }, RunBrief),
      },
      '/v1/agent-runs/{runId}/cancel': {
        post: op({
          requestParams: { path: z.object({ runId: Uuid }), header: tenantHeader },
          responses: {
            '202': { description: 'Cancellation requested', ...json(AgentRun) },
            ...errors,
            '409': problem('Run already ended'),
          },
        }),
      },
      '/v1/companies/{companyId}/connections': {
        post: tenantCreate({ companyId: Uuid }, ConnectionCreate, Connection),
        get: tenantGet({ companyId: Uuid }, ConnectionList),
      },
      '/v1/connections/{connectionId}/verify': {
        post: tenantPost({ connectionId: Uuid }, null, Connection),
      },
      '/v1/companies/{companyId}/secrets': {
        get: tenantGet({ companyId: Uuid }, TenantSecretList),
      },
      '/v1/companies/{companyId}/secrets/{name}': {
        // Write-only (ADR-0047): sets or replaces the value; no response carries it. Creating
        // takes no If-Match; replacing (or setting a revoked name again) requires it.
        put: op({
          requestParams: {
            path: z.object({ companyId: Uuid, name: TenantSecretName }),
            header: tenantHeader.extend({ 'if-match': z.string().optional() }),
          },
          requestBody: json(TenantSecretPut),
          responses: {
            '200': { description: 'Replaced', headers: etag, ...json(TenantSecret) },
            '201': { description: 'Created', headers: etag, ...json(TenantSecret) },
            ...errors,
            '409': problem('Conflict (created concurrently)'),
            '412': problem('Stale version'),
            '428': problem('If-Match required to replace an existing secret'),
            '503': problem('The secret store is not configured on this deployment'),
          },
        }),
        // Revokes: the value is destroyed, the name stays as a tombstone and references fail.
        delete: tenantIfMatch({ companyId: Uuid, name: TenantSecretName }, null, TenantSecret),
      },
      '/v1/connections/{connectionId}/revoke': {
        post: tenantIfMatch({ connectionId: Uuid }, null, Connection),
      },
      '/v1/connections/{connectionId}/tool-policy': {
        put: tenantIfMatch({ connectionId: Uuid }, ConnectionToolPolicy, Connection),
      },
      // ADR-0207: the credential broker (run envelope as bearer), its receipts and coverage.
      '/v1/agent-runs/{runId}/brokered-calls': {
        post: {
          // The hosted worker's signed run envelope only; the credential never reaches the caller.
          security: [{ bearer: [] }],
          requestParams: { path: z.object({ runId: Uuid }) },
          requestBody: json(BrokeredCallRequest),
          responses: {
            '200': {
              description: 'Performed; the receipt is recorded',
              ...json(BrokeredCallResult),
            },
            '400': errors['400'],
            '401': problem('No valid run envelope for this run'),
            '403': problem(
              'Destination or method not allowed (`broker_destination_denied`), or no authorized tool call (`broker_call_unauthorized`)',
            ),
            '404': errors['404'],
            '409': problem(
              'Denied and recorded: `integration_grant_inactive`, `delegation_required`, `sponsor_inactive`, `service_owner_inactive`, `agent_inactive`, `credential_unavailable`, `company_paused`, `fleet_stopped`, `mandate_inactive`, `knowledge_quarantined`, `run_effect_refused`',
            ),
            '502': problem('The service could not be reached (`broker_upstream_failed`)'),
          },
        },
      },
      '/v1/companies/{companyId}/brokered-calls': {
        get: tenantGet(
          { companyId: Uuid },
          BrokerReceiptList,
          z.object({ runId: Uuid.optional() }),
        ),
      },
      '/v1/companies/{companyId}/credential-coverage': {
        get: tenantGet({ companyId: Uuid }, CredentialCoverage),
      },
      '/v1/connections/{connectionId}/delegation-policy': {
        put: tenantIfMatch(
          { connectionId: Uuid },
          ConnectionDelegationPolicyUpdate,
          ConnectionDelegationPolicy,
        ),
      },
      '/v1/connections/{connectionId}/delegations': {
        get: tenantGet({ connectionId: Uuid }, ConnectionDelegationList),
        post: op({
          requestParams: { path: z.object({ connectionId: Uuid }), header: tenantHeader },
          requestBody: json(ConnectionDelegationCreate),
          responses: {
            '201': { description: 'Attached', headers: etag, ...json(ConnectionDelegation) },
            ...errors,
            '409': problem(
              'Already delegated (`delegation_exists`), a shared or taken reference (`delegation_credential_conflict`), or not a REST connection',
            ),
          },
        }),
      },
      '/v1/connection-delegations/{delegationId}/revoke': {
        post: op({
          requestParams: {
            path: z.object({ delegationId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          responses: {
            '200': { description: 'Revoked', headers: etag, ...json(ConnectionDelegation) },
            ...errors,
            '409': problem('Already revoked (`delegation_unavailable`)'),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/agents/{agentId}/service-owner': {
        get: tenantGet({ agentId: Uuid }, AgentServiceOwner),
        put: tenantIfMatch({ agentId: Uuid }, AgentServiceOwnerUpdate, AgentServiceOwner),
      },
      '/v1/connections/{connectionId}/query': {
        post: tenantPost({ connectionId: Uuid }, ConnectionQuery, ConnectionQueryResult),
      },
      '/v1/connections/{connectionId}/exports': {
        post: tenantCreate({ connectionId: Uuid }, DataExportRequest, ApprovalRequest),
      },
      '/v1/companies/{companyId}/event-subscriptions': {
        post: tenantCreate({ companyId: Uuid }, EventSubscriptionCreate, EventSubscription),
        get: tenantGet({ companyId: Uuid }, EventSubscriptionList),
      },
      '/v1/event-subscriptions/{subscriptionId}/revoke': {
        post: tenantIfMatch({ subscriptionId: Uuid }, null, EventSubscription),
      },
      '/v1/event-subscriptions/{subscriptionId}/deliveries': {
        get: tenantGet({ subscriptionId: Uuid }, EventDeliveryList),
      },
      '/v1/event-subscriptions/{subscriptionId}/redeliveries': {
        // Owner/admin. 409 unless the event's latest round to this subscription dead-lettered.
        post: tenantCreate({ subscriptionId: Uuid }, EventRedeliveryCreate, EventRedelivery),
      },
      '/v1/repositories/{repositoryId}/verify': {
        post: tenantPost({ repositoryId: Uuid }, RepositoryVerify, Repository),
      },
      '/v1/pull-requests/{pullRequestId}/refresh': {
        post: tenantPost({ pullRequestId: Uuid }, null, PullRequest),
      },
      // ADR-0071: the pull request as last read, with the head and coverage of its checks.
      '/v1/pull-requests/{pullRequestId}': {
        get: tenantGet({ pullRequestId: Uuid }, PullRequest),
      },
      '/v1/pull-requests/{pullRequestId}/impact-checks': {
        // task.write. 412 when the pull request head is no longer expectedHeadSha.
        post: tenantPost(
          { pullRequestId: Uuid },
          PullRequestImpactCheckCreate,
          PullRequestImpactCheck,
          '201',
        ),
      },
      '/v1/pull-requests/{pullRequestId}/impact-checks/latest': {
        get: tenantGet({ pullRequestId: Uuid }, PullRequestImpactCheckLatest),
      },
      // ADR-0063: contract evidence before a protected merge.
      '/v1/repositories/{repositoryId}/merge-policy': {
        get: tenantGet({ repositoryId: Uuid }, RepositoryMergePolicy),
        // policy.manage. If-Match "0" while no policy is stored.
        put: op({
          requestParams: {
            path: z.object({ repositoryId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(RepositoryMergePolicyUpdate),
          responses: {
            '200': { description: 'Stored policy', headers: etag, ...json(RepositoryMergePolicy) },
            ...errors,
            '409': problem('No registered contracts in this repository'),
            '412': problem('Stale version ("0" while no policy is stored)'),
            '428': problem('If-Match required'),
          },
        }),
      },
      // ADR-0074: the repository's test runner, snapshotted on each run.
      '/v1/repositories/{repositoryId}/test-profile': {
        get: tenantGet({ repositoryId: Uuid }, RepositoryTestProfile),
        // policy.manage. If-Match "0" while no profile is stored (the platform default).
        put: op({
          requestParams: {
            path: z.object({ repositoryId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(RepositoryTestProfileUpdate),
          responses: {
            '200': { description: 'Stored profile', headers: etag, ...json(RepositoryTestProfile) },
            ...errors,
            '412': problem('Stale version ("0" while no profile is stored)'),
            '428': problem('If-Match required'),
          },
        }),
      },
      // ADR-0118: a baseline check of the selected pair's repository test profile.
      '/v1/tasks/{taskId}/baseline-check': {
        get: tenantGet({ taskId: Uuid }, BaselineCheckSelection, z.object({ agentId: Uuid })),
      },
      '/v1/tasks/{taskId}/baseline-checks': {
        // run.start. If-Match: the test profile version shown ("0" for the platform default).
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(BaselineCheckRequest),
          responses: {
            '202': { description: 'Check queued', ...json(BaselineCheck) },
            ...errors,
            '409': problem('A check is open, or the repository or pool cannot run one'),
            '412': problem('The test profile changed since it was shown'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/baseline-checks/{checkId}': {
        get: tenantGet({ checkId: Uuid }, BaselineCheck),
      },
      // ADR-0123: fails the exact open check past its deadline and queues a replacement.
      '/v1/tasks/{taskId}/baseline-checks/{checkId}/recover': {
        // run.start. If-Match: the test profile version shown ("0" for the platform default).
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid, checkId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(BaselineCheckRecover),
          responses: {
            '202': {
              description: 'Lost check failed, replacement queued',
              ...json(BaselineCheckRecovery),
            },
            ...errors,
            '409': problem(
              'The check is still within its deadline, already ended, or the selection cannot run one',
            ),
            '412': problem('The test profile changed since it was shown'),
            '428': problem('If-Match required'),
          },
        }),
      },
      // ADR-0074: the pull request a rework run continues from (404 when none).
      '/v1/agent-runs/{runId}/continuation': {
        get: tenantGet({ runId: Uuid }, RunContinuation),
      },
      // ADR-0093: what the outcome reconciler last saw (404 before the first check).
      '/v1/agent-runs/{runId}/outcome-check': {
        get: tenantGet({ runId: Uuid }, RunOutcomeCheck),
      },
      // ADR-0097: review and close a fenced run whose outcome is unknown (owners close).
      '/v1/agent-runs/{runId}/abandonment': {
        get: tenantGet({ runId: Uuid }, RunAbandonmentReview),
      },
      '/v1/agent-runs/{runId}/abandon': {
        post: op({
          requestParams: { path: z.object({ runId: Uuid }), header: tenantHeader },
          requestBody: json(RunAbandonRequest),
          responses: {
            '200': { description: 'The run was closed', ...json(RunAbandonment) },
            ...errors,
            '409': problem(
              'run_cancellation_required, run_outcome_not_unknown, or the run already ended',
            ),
            '412': problem('The run or its outcome check changed since it was reviewed'),
          },
        }),
      },
      '/v1/pull-requests/{pullRequestId}/contract-evidence': {
        get: tenantGet({ pullRequestId: Uuid }, ContractEvidence),
      },
      '/v1/pull-requests/{pullRequestId}/impact-checks/{checkId}/exception': {
        // policy.manage. 409 when the check is clean, stale or already excepted.
        post: tenantPost(
          { pullRequestId: Uuid, checkId: Uuid },
          ContractEvidenceExceptionCreate,
          ContractEvidenceException,
          '201',
        ),
      },
      '/v1/approval-requests/{requestId}/contract-evidence': {
        get: tenantGet({ requestId: Uuid }, ContractEvidence),
      },
      // ADR-0079: required named CI checks before merge.
      '/v1/repositories/{repositoryId}/required-checks': {
        get: tenantGet({ repositoryId: Uuid }, RepositoryCheckPolicy),
        // policy.manage. If-Match "0" while none is stored; each check must have been observed.
        put: op({
          requestParams: {
            path: z.object({ repositoryId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(RepositoryCheckPolicyUpdate),
          responses: {
            '200': { description: 'Stored policy', headers: etag, ...json(RepositoryCheckPolicy) },
            ...errors,
            '412': problem('Stale version ("0" while none is stored)'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/approval-requests/{requestId}/required-checks': {
        get: tenantGet({ requestId: Uuid }, RequiredChecksState),
      },
      // ADR-0082: destination-safe merge mode.
      '/v1/repositories/{repositoryId}/merge-mode': {
        get: tenantGet({ repositoryId: Uuid }, RepositoryMergeMode),
        // policy.manage. If-Match "0" while none is stored; revokes open merge requests.
        put: op({
          requestParams: {
            path: z.object({ repositoryId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(RepositoryMergeModeUpdate),
          responses: {
            '200': { description: 'Stored mode', headers: etag, ...json(RepositoryMergeMode) },
            ...errors,
            '412': problem('Stale version ("0" while none is stored)'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/approval-requests/{requestId}/merge-completion': {
        get: tenantGet({ requestId: Uuid }, MergeCompletion),
      },
      '/v1/tasks/{taskId}/evidence': { get: tenantGet({ taskId: Uuid }, TaskEvidence) },
      '/v1/tasks/{taskId}/criterion-evidence': {
        get: tenantGet({ taskId: Uuid }, CriterionEvidence, CriterionEvidenceQuery),
      },
      '/v1/tasks/{taskId}/criterion-evidence/png': {
        get: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader,
            query: CriterionEvidencePngQuery,
          },
          responses: {
            '200': {
              description: 'Verified PNG bytes of the evidence (no-store)',
              content: { 'image/png': { schema: { type: 'string', format: 'binary' } } },
            },
            ...errors,
          },
        }),
      },
      '/v1/tasks/{taskId}/artifact-derivatives': {
        get: tenantGet({ taskId: Uuid }, ArtifactDerivative, ArtifactDerivativeQuery),
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader,
            query: ArtifactDerivativeQuery,
          },
          responses: {
            '200': {
              description: 'The derivative, rendered now or found (no-store)',
              ...json(ArtifactDerivative),
            },
            ...errors,
          },
        }),
      },
      '/v1/tasks/{taskId}/artifact-derivatives/pages/{page}': {
        get: tenantGet(
          { taskId: Uuid, page: z.coerce.number().int().min(0).max(199) },
          ArtifactDerivativePage,
          ArtifactDerivativePageQuery,
        ),
      },
      '/v1/tasks/{taskId}/artifact-derivatives/pages/{page}/image': {
        get: op({
          requestParams: {
            path: z.object({ taskId: Uuid, page: z.coerce.number().int().min(0).max(199) }),
            header: tenantHeader,
            query: ArtifactDerivativePageQuery,
          },
          responses: {
            '200': {
              description: 'Validated PNG bytes of an image page (no-store)',
              content: { 'image/png': { schema: { type: 'string', format: 'binary' } } },
            },
            ...errors,
          },
        }),
      },
      '/v1/tasks/{taskId}/artifact-derivatives/profiles/{profile}': {
        get: tenantGet(
          { taskId: Uuid, profile: WorkbenchViewerProfile },
          WorkbenchViewerDerivative,
          ArtifactDerivativeQuery,
        ),
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid, profile: WorkbenchViewerProfile }),
            header: tenantHeader,
            query: ArtifactDerivativeQuery,
          },
          responses: {
            '200': {
              description: 'The viewer derivative, rendered now or found (no-store)',
              ...json(WorkbenchViewerDerivative),
            },
            ...errors,
          },
        }),
      },
      '/v1/tasks/{taskId}/artifact-derivatives/profiles/{profile}/pages/{page}': {
        get: tenantGet(
          {
            taskId: Uuid,
            profile: WorkbenchViewerProfile,
            page: z.coerce.number().int().min(0).max(199),
          },
          WorkbenchViewerPage,
          ArtifactDerivativePageQuery,
        ),
      },
      '/v1/tasks/{taskId}/html-excerpts/preview': {
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader,
            query: ArtifactDerivativeQuery,
          },
          requestBody: json(HtmlExcerptPreviewRequest),
          responses: {
            '200': {
              description: 'Exactly the text that would be attached, where and to whom',
              ...json(HtmlExcerptPreview),
            },
            ...errors,
            '409': problem('The source or the destination is unavailable'),
            '412': problem('The evidence is no longer the selected revision'),
            '422': problem('The source is not HTML, or the selection is empty or too long'),
          },
        }),
      },
      '/v1/cowork-sessions/{sessionId}/html-excerpts': {
        post: op({
          requestParams: { path: z.object({ sessionId: Uuid }), header: tenantHeader },
          requestBody: json(HtmlExcerptAttach),
          responses: {
            '201': { description: 'Attached once as your message', ...json(HtmlExcerptAttached) },
            '200': {
              description: 'The message this request ID attached',
              ...json(HtmlExcerptAttached),
            },
            ...errors,
            '409': problem('The source or the destination is unavailable'),
            '412': problem(
              'The review expired, or the source, text or recipients changed; nothing was attached',
            ),
            '422': problem('The selection is empty or too long, or the request ID was reused'),
          },
        }),
      },
      '/v1/tasks/{taskId}/artifact-edits': {
        get: tenantGet({ taskId: Uuid }, ArtifactEditDocument, ArtifactEditQuery),
      },
      '/v1/tasks/{taskId}/artifact-edits/revisions': {
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader.extend({
              'if-match': z.string(),
              'idempotency-key': z.string().min(8).max(128),
            }),
            query: ArtifactEditQuery,
          },
          requestBody: { content: { 'application/json': { schema: ArtifactEditSave } } },
          responses: {
            '201': {
              description: 'The successor revision, saved now or replayed (no-store)',
              headers: etag,
              ...json(ArtifactEditSaved),
            },
            ...errors,
            '409': problem('Not editable now, wrong destination or unchanged text'),
            '412': {
              description: 'The head changed since it was opened; nothing was saved',
              content: { 'application/problem+json': { schema: ArtifactEditHeadChanged } },
            },
            '413': problem('The text is too large'),
            '422': problem('Idempotency-Key reused with a different request'),
            '428': problem('If-Match is required'),
          },
        }),
      },
      '/v1/tasks/{taskId}/artifact-edits/revisions/{revision}': {
        get: tenantGet(
          { taskId: Uuid, revision: z.coerce.number().int().min(0).max(100_000) },
          ArtifactEditContent,
          ArtifactEditQuery,
        ),
      },
      '/v1/tasks/{taskId}/artifact-edits/compare': {
        get: tenantGet({ taskId: Uuid }, ArtifactEditComparison, ArtifactEditCompareQuery),
      },
      '/v1/projects/{projectId}/artifact-workbench': {
        get: op({
          requestParams: { path: z.object({ projectId: Uuid }), header: tenantHeader },
          responses: {
            '200': {
              description: 'The caller’s workbench, every tab re-resolved now (no-store)',
              headers: etag,
              ...json(ArtifactWorkbench),
            },
            ...errors,
          },
        }),
        put: op({
          requestParams: {
            path: z.object({ projectId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: { content: { 'application/json': { schema: ArtifactWorkbenchUpdate } } },
          responses: {
            '200': { description: 'The updated layout', headers: etag, ...json(ArtifactWorkbench) },
            ...errors,
            '409': problem('A closed tab holds a draft, or a tab is not available here'),
            '412': {
              description: 'The layout changed since it was loaded; nothing was changed',
              content: {
                'application/problem+json': { schema: ArtifactWorkbenchLayoutChanged },
              },
            },
            '428': problem('If-Match is required'),
          },
        }),
      },
      '/v1/projects/{projectId}/artifact-workbench/tabs/{tabId}/draft': {
        put: op({
          requestParams: {
            path: z.object({ projectId: Uuid, tabId: Uuid }),
            header: tenantHeader,
          },
          requestBody: {
            content: { 'application/json': { schema: ArtifactWorkbenchDraftWrite } },
          },
          responses: {
            '200': { description: 'The stored draft (no-store)', ...json(ArtifactWorkbenchDraft) },
            ...errors,
            '409': problem('The tab cannot be edited now'),
            '413': problem('The text is too large'),
          },
        }),
        delete: op({
          requestParams: {
            path: z.object({ projectId: Uuid, tabId: Uuid }),
            header: tenantHeader,
          },
          responses: { '204': { description: 'Draft discarded (or there was none)' }, ...errors },
        }),
      },
      '/v1/projects/{projectId}/artifact-workbench/snapshots': {
        get: tenantGet({ projectId: Uuid }, ArtifactWorkbenchSnapshotList),
        post: op({
          requestParams: { path: z.object({ projectId: Uuid }), header: tenantHeader },
          requestBody: {
            content: { 'application/json': { schema: ArtifactWorkbenchSnapshotCreate } },
          },
          responses: {
            '201': { description: 'The snapshot reference', ...json(ArtifactWorkbenchSnapshot) },
            ...errors,
            '409': problem('The tab cannot be read now'),
          },
        }),
      },
      '/v1/projects/{projectId}/artifact-workbench/snapshots/{snapshotId}': {
        get: tenantGet({ projectId: Uuid, snapshotId: Uuid }, ArtifactWorkbenchSnapshotContent),
      },
      '/v1/projects/{projectId}/artifact-workbench/snapshots/{snapshotId}/compare': {
        get: op({
          requestParams: {
            path: z.object({ projectId: Uuid, snapshotId: Uuid }),
            header: tenantHeader,
          },
          responses: {
            '200': {
              description: 'The snapshot compared with the current head (ETag: the head)',
              headers: etag,
              ...json(ArtifactWorkbenchSnapshotComparison),
            },
            ...errors,
          },
        }),
      },
      '/v1/projects/{projectId}/artifact-workbench/snapshots/{snapshotId}/restore': {
        post: op({
          requestParams: {
            path: z.object({ projectId: Uuid, snapshotId: Uuid }),
            header: tenantHeader.extend({
              'if-match': z.string(),
              'idempotency-key': z.string().min(8).max(128),
            }),
          },
          requestBody: { content: { 'application/json': { schema: ArtifactWorkbenchRestore } } },
          responses: {
            '200': {
              description: 'The head already held these bytes (or a replay of that)',
              ...json(ArtifactWorkbenchRestoreReceipt),
            },
            '201': {
              description: 'Restored as a new successor, now or replayed',
              ...json(ArtifactWorkbenchRestoreReceipt),
            },
            ...errors,
            '409': problem('Not editable now, or not this snapshot’s bytes'),
            '412': {
              description: 'The head changed since it was compared; nothing was written',
              content: { 'application/problem+json': { schema: ArtifactEditHeadChanged } },
            },
            '422': problem('Idempotency-Key reused with a different request'),
            '428': problem('If-Match is required'),
          },
        }),
      },
      '/v1/tasks/{taskId}/artifact-productions/preview': {
        post: tenantPost(
          { taskId: Uuid },
          z.union([
            ArtifactProductionRequest,
            ImageProductionRequest,
            WordProductionRequest,
            DeckProductionRequest,
            ConversionProductionRequest,
          ]),
          z.union([
            ArtifactProductionPreview,
            ImageProductionPreview,
            WordProductionPreview,
            DeckProductionPreview,
            ConversionProductionPreview,
          ]),
        ),
      },
      '/v1/tasks/{taskId}/artifact-productions/image-operations': {
        get: tenantGet({ taskId: Uuid }, ImageProductionOperations),
      },
      '/v1/tasks/{taskId}/artifact-productions': {
        get: tenantGet({ taskId: Uuid }, ProductionJobList),
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader.extend({ 'idempotency-key': z.string().min(8).max(128) }),
          },
          requestBody: {
            content: {
              'application/json': {
                schema: z.union([
                  ArtifactProductionConfirm,
                  ImageProductionConfirm,
                  WordProductionConfirm,
                  DeckProductionConfirm,
                  ConversionProductionConfirm,
                ]),
              },
            },
          },
          responses: {
            '200': { description: 'Replayed (no-store)', ...json(ProductionJob) },
            '201': {
              description: 'Confirmed; first attempt run (no-store)',
              ...json(ProductionJob),
            },
            ...errors,
            '409': problem('Unavailable, unqualified route or closed task'),
            '412': problem('The preview changed since it was reviewed; nothing ran'),
            '422': problem('Idempotency-Key reused with a different request'),
          },
        }),
      },
      '/v1/tasks/{taskId}/artifact-productions/{jobId}': {
        get: tenantGet({ taskId: Uuid, jobId: Uuid }, ProductionJob),
      },
      '/v1/tasks/{taskId}/artifact-productions/{jobId}/attempts': {
        post: tenantPost({ taskId: Uuid, jobId: Uuid }, null, ProductionJob),
      },
      '/v1/tasks/{taskId}/artifact-productions/{jobId}/outputs/{role}/{outputId}': {
        get: op({
          requestParams: {
            path: z.object({ taskId: Uuid, jobId: Uuid, role: z.enum(['image']), outputId: Uuid }),
            header: tenantHeader,
          },
          responses: {
            '200': {
              description:
                'One identified, digest-checked output of a batch, as an attachment (no-store)',
              content: {
                'image/png': { schema: { type: 'string', format: 'binary' } },
                'image/jpeg': { schema: { type: 'string', format: 'binary' } },
              },
            },
            ...errors,
          },
        }),
      },
      '/v1/tasks/{taskId}/artifact-productions/{jobId}/outputs/{role}': {
        get: op({
          requestParams: {
            path: z.object({
              taskId: Uuid,
              jobId: Uuid,
              role: z.enum(['workbook', 'csv', 'document', 'form', 'deck', 'pdf', 'markdown']),
            }),
            header: tenantHeader,
          },
          responses: {
            '200': {
              description: 'Digest-checked output bytes, as an attachment (no-store)',
              content: {
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
                  schema: { type: 'string', format: 'binary' },
                },
                'text/csv': { schema: { type: 'string' } },
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
                  schema: { type: 'string', format: 'binary' },
                },
                'application/vnd.openxmlformats-officedocument.presentationml.presentation': {
                  schema: { type: 'string', format: 'binary' },
                },
                'application/pdf': { schema: { type: 'string', format: 'binary' } },
                'text/markdown': { schema: { type: 'string' } },
              },
            },
            ...errors,
          },
        }),
      },
      '/v1/tasks/{taskId}/artifact-productions/{jobId}/reader-receipts': {
        post: tenantPost(
          { taskId: Uuid, jobId: Uuid },
          z.union([
            ArtifactProductionReaderReceiptCreate,
            ImageReaderReceiptCreate,
            WordReaderReceiptCreate,
            DeckReaderReceiptCreate,
            ConversionReaderReceiptCreate,
          ]),
          ProductionJob,
          '201',
        ),
      },
      '/v1/artifacts/{artifactId}': {
        get: op({
          requestParams: { path: z.object({ artifactId: Uuid }), header: tenantHeader },
          responses: {
            '200': {
              description: 'Artifact bytes (image/png or text/plain; HTML is served as text)',
              content: {
                'image/png': { schema: { type: 'string', format: 'binary' } },
                'text/plain': { schema: { type: 'string' } },
              },
            },
            ...errors,
          },
        }),
      },
      '/v1/projects/{projectId}/design-briefs': {
        post: tenantCreate({ projectId: Uuid }, DesignBriefCreate, DesignBrief),
        get: tenantGet({ projectId: Uuid }, DesignBriefList),
      },
      '/v1/design-briefs/{briefId}': { get: tenantGet({ briefId: Uuid }, DesignBriefDetail) },
      '/v1/design-briefs/{briefId}/concepts': {
        post: tenantPost({ briefId: Uuid }, DesignConceptSubmit, DesignConcept, '201'),
      },
      '/v1/design-concepts/{conceptId}/render': {
        post: tenantPost({ conceptId: Uuid }, null, DesignConcept),
      },
      '/v1/design-briefs/{briefId}/reviews': {
        post: op({
          requestParams: {
            path: z.object({ briefId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(DesignReviewCreate),
          responses: {
            '201': { description: 'Review recorded', ...json(DesignReview) },
            ...errors,
            '409': problem('Approval rules not met (DES-004/007)'),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/companies/{companyId}/design-systems': {
        post: tenantCreate({ companyId: Uuid }, DesignSystemCreate, DesignSystem),
        get: tenantGet({ companyId: Uuid }, DesignSystemList),
      },
      '/v1/design-systems/{designSystemId}': {
        get: tenantGet({ designSystemId: Uuid }, DesignSystemDetail),
      },
      '/v1/design-systems/{designSystemId}/versions': {
        post: tenantCreate(
          { designSystemId: Uuid },
          DesignSystemVersionCreate,
          DesignSystemVersion,
        ),
      },
      '/v1/projects/{projectId}/design-system': {
        get: tenantGet({ projectId: Uuid }, ProjectDesignSystem),
        put: op({
          requestParams: {
            path: z.object({ projectId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(ProjectDesignSystemUpdate),
          responses: {
            '200': { description: 'Adopted version', headers: etag, ...json(ProjectDesignSystem) },
            ...errors,
            '412': problem('Stale version ("0" while no design system is adopted)'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/design-briefs/{briefId}/implementation-reviews': {
        post: tenantCreate({ briefId: Uuid }, DesignImplReviewCreate, DesignImplReview),
      },
      '/v1/design-implementation-reviews/{reviewId}': {
        get: tenantGet({ reviewId: Uuid }, DesignImplReview),
      },
      '/v1/design-implementation-reviews/{reviewId}/decision': {
        post: tenantIfMatch({ reviewId: Uuid }, DesignImplReviewDecision, DesignImplReview),
      },
      '/v1/tenants/{tenantId}/members/{userId}/design-roles': {
        put: op({
          requestParams: { path: z.object({ tenantId: Uuid, userId: Uuid }) },
          requestBody: json(MemberDesignRolesUpdate),
          responses: {
            '200': { description: 'The member with their design roles', ...json(Member) },
            ...errors,
          },
        }),
      },
      '/webhooks/github/{connectionId}': {
        post: {
          security: [],
          description:
            'GitHub webhook intake. Authenticated by X-Hub-Signature-256 over the raw body.',
          requestParams: {
            path: z.object({ connectionId: Uuid }),
            header: z.object({
              'x-hub-signature-256': z.string(),
              'x-github-delivery': z.string(),
              'x-github-event': z.string(),
            }),
          },
          responses: {
            '202': {
              description: 'Recorded or duplicate',
              ...json(z.object({ status: z.enum(['recorded', 'duplicate']) })),
            },
            '401': problem('Invalid signature or unknown connection'),
          },
        },
      },
      '/v1/tenants/{tenantId}/members': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }) },
          responses: { '200': { description: 'Members', ...json(MemberList) }, ...errors },
        }),
      },
      '/v1/tenants/{tenantId}/members/{userId}/suspension': {
        get: op({
          description:
            'Owners only (ADR-0096): what suspending this member leaves behind (open tasks naming them reviewer) and whether it is possible.',
          requestParams: { path: z.object({ tenantId: Uuid, userId: Uuid }) },
          responses: {
            '200': { description: 'Suspension preview', ...json(MemberSuspensionImpact) },
            ...errors,
          },
        }),
        post: op({
          description:
            'Owners only (ADR-0096): suspends an active teammate. Their work history stays attributable; their next tenant request is refused.',
          requestParams: {
            path: z.object({ tenantId: Uuid, userId: Uuid }),
            header: z.object({ 'if-match': z.string() }),
          },
          requestBody: json(MemberSuspend),
          responses: {
            '200': { description: 'The suspended member', headers: etag, ...json(Member) },
            ...errors,
            '409': problem('Not an active member, or yourself'),
            '412': problem('Stale member version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/tenants/{tenantId}/members/{userId}/reinstatement': {
        get: op({
          description:
            'Owners only (ADR-0101): what reinstating this suspended member restores (retained role, design roles, open tasks still naming them reviewer) and whether it is possible.',
          requestParams: { path: z.object({ tenantId: Uuid, userId: Uuid }) },
          responses: {
            '200': { description: 'Reinstatement preview', ...json(MemberReinstatementImpact) },
            ...errors,
          },
        }),
        post: op({
          description:
            'Owners only (ADR-0101): restores a suspended membership with its retained role; an owner or admin role must be confirmed in confirmRole. Audited, with a reason.',
          requestParams: {
            path: z.object({ tenantId: Uuid, userId: Uuid }),
            header: z.object({ 'if-match': z.string() }),
          },
          requestBody: json(MemberReinstate),
          responses: {
            '200': { description: 'The reinstated member', headers: etag, ...json(Member) },
            ...errors,
            '409': problem('Not suspended, or no suspension record to end'),
            '412': problem('Stale member version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/tenants/{tenantId}/invitations': {
        post: op({
          requestParams: { path: z.object({ tenantId: Uuid }) },
          requestBody: json(InvitationCreate),
          responses: {
            '201': {
              description: 'Created; the code is shown only now',
              ...json(InvitationCreated),
            },
            ...errors,
          },
        }),
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }), query: InvitationListQuery },
          responses: { '200': { description: 'Invitations', ...json(InvitationList) }, ...errors },
        }),
      },
      '/v1/tenants/{tenantId}/invitations/{invitationId}/revoke': {
        post: op({
          requestParams: { path: z.object({ tenantId: Uuid, invitationId: Uuid }) },
          responses: {
            '200': { description: 'Revoked', ...json(Invitation) },
            ...errors,
            '409': problem('Redeemed, revoked or expired meanwhile (invitation_not_open)'),
          },
        }),
      },
      '/v1/invitations/redeem': {
        post: op({
          requestBody: json(InvitationRedeem),
          responses: {
            '200': { description: 'Joined', ...json(InvitationRedeemed) },
            ...errors,
            '429': problem('Too many attempts'),
          },
        }),
      },
      '/v1/access-grants': { post: tenantCreate({}, AccessGrantRequest, AccessGrant) },
      '/v1/applications/{applicationId}/access-grants': {
        get: tenantGet({ applicationId: Uuid }, AccessGrantList),
      },
      '/v1/access-grants/{grantId}/decision': {
        post: tenantPost({ grantId: Uuid }, AccessGrantDecision, AccessGrant),
      },
      '/v1/access-grants/{grantId}/revoke': {
        post: tenantPost({ grantId: Uuid }, Escalation, AccessGrant),
      },
      '/v1/applications/{applicationId}/service-credentials': {
        post: tenantPost(
          { applicationId: Uuid },
          ServiceCredentialCreate,
          ServiceCredentialIssued,
          '201',
        ),
        get: tenantGet({ applicationId: Uuid }, ServiceCredentialList),
      },
      '/v1/service-credentials/{credentialId}/revoke': {
        post: tenantPost({ credentialId: Uuid }, null, ServiceCredential),
      },
      '/v1/service-tokens': {
        post: {
          security: [],
          requestBody: json(ServiceTokenRequest),
          responses: {
            '200': { description: 'Token', ...json(ServiceToken) },
            '400': errors['400'],
            '401': errors['401'],
            '403': errors['403'],
          },
        },
      },
      '/v1/interfaces/{interfaceId}/change-proposals': {
        post: tenantCreate({ interfaceId: Uuid }, ChangeProposalCreate, ChangeProposal),
        get: tenantGet({ interfaceId: Uuid }, ChangeProposalList),
      },
      '/v1/change-proposals/{proposalId}': { get: tenantGet({ proposalId: Uuid }, ChangeProposal) },
      // Read-only: computes the impact report of a candidate and records nothing (LIF-011).
      '/v1/interfaces/{interfaceId}/change-simulations': {
        post: tenantPost({ interfaceId: Uuid }, ChangeSimulationRequest, ChangeSimulation),
      },
      '/v1/change-proposals/{proposalId}/decision': {
        post: tenantPost({ proposalId: Uuid }, ChangeProposalDecision, ChangeProposal),
      },
      '/v1/companies/{companyId}/capability-requests': {
        post: tenantCreate({ companyId: Uuid }, CapabilityRequestCreate, CapabilityRequest),
        get: tenantGet({ companyId: Uuid }, CapabilityRequestList),
      },
      '/v1/capability-requests/{requestId}': {
        get: tenantGet({ requestId: Uuid }, CapabilityRequest),
      },
      '/v1/capability-requests/{requestId}/actions': {
        post: tenantPost({ requestId: Uuid }, CapabilityAction, CapabilityRequest),
      },
      '/v1/capability-requests/{requestId}/delivery': {
        post: tenantPost({ requestId: Uuid }, ProviderDelivery, CapabilityRequest),
      },
      '/v1/capability-requests/{requestId}/verification': {
        post: tenantPost({ requestId: Uuid }, ConsumerVerification, CapabilityRequest),
      },
      '/v1/capability-requests/{requestId}/escalation': {
        post: tenantPost({ requestId: Uuid }, Escalation, CapabilityRequest),
      },
      '/v1/capability-requests/{requestId}/consolidate': {
        post: tenantIfMatch({ requestId: Uuid }, CapabilityConsolidate, CapabilityRequest),
      },
      '/v1/capability-requests/{requestId}/schedule': {
        post: tenantIfMatch({ requestId: Uuid }, CapabilitySchedule, CapabilityRequest),
      },
      // ADR-0125: the open provider question, who answers it, and its handoff.
      '/v1/capability-requests/{requestId}/question': {
        get: tenantGet({ requestId: Uuid }, CapabilityQuestion),
      },
      '/v1/capability-requests/{requestId}/question/assignment': {
        post: tenantIfMatch({ requestId: Uuid }, CapabilityQuestionAssign, CapabilityQuestion),
      },
      '/v1/projects/{projectId}/capability-queue': {
        get: tenantGet({ projectId: Uuid }, CapabilityQueue),
      },
      '/v1/companies/{companyId}/reuse-candidates': {
        get: tenantGet({ companyId: Uuid }, ReuseCandidateList),
      },
      '/v1/companies/{companyId}/reuse-proposals': {
        post: tenantCreate({ companyId: Uuid }, ReuseProposalCreate, ReuseProposal),
        get: tenantGet({ companyId: Uuid }, ReuseProposalList),
      },
      '/v1/interface-versions/{versionId}/migrations': {
        get: tenantGet({ versionId: Uuid }, VersionDeprecation),
      },
      '/v1/interface-versions/{versionId}/deprecate': {
        post: tenantIfMatch({ versionId: Uuid }, InterfaceVersionDeprecate, VersionDeprecation),
      },
      '/v1/interface-versions/{versionId}/retire': {
        post: tenantIfMatch({ versionId: Uuid }, InterfaceVersionRetire, VersionDeprecation),
      },
      '/v1/consumer-migrations/{migrationId}/status': {
        post: tenantIfMatch({ migrationId: Uuid }, ConsumerMigrationUpdate, VersionDeprecation),
      },
      '/v1/consumer-migrations/{migrationId}/complete': {
        post: tenantIfMatch({ migrationId: Uuid }, ConsumerMigrationComplete, VersionDeprecation),
      },
      '/v1/change-proposals/{proposalId}/migration-plan': {
        get: tenantGet({ proposalId: Uuid }, MigrationPlan),
      },
      '/v1/change-proposals/{proposalId}/approve-plan': {
        post: tenantIfMatch({ proposalId: Uuid }, MigrationPlanApprove, MigrationPlan),
      },
      '/.well-known/aicos-service-jwks.json': {
        get: {
          security: [],
          responses: {
            '200': {
              description: 'Service token verification keys',
              ...json(z.object({ keys: z.array(z.record(z.string(), z.unknown())) })),
            },
          },
        },
      },
      '/v1/projects/{projectId}/requirement-search': {
        get: tenantGet(
          { projectId: Uuid },
          ProjectRequirementSearchPage,
          ProjectRequirementSearchQuery,
        ),
      },
      '/v1/tenants/{tenantId}/search': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }), query: SearchQuery },
          responses: {
            '200': {
              description: 'Work records the caller may open (ADR-0052)',
              ...json(SearchPage),
            },
            ...errors,
          },
        }),
      },
      '/v1/tenants/{tenantId}/run-search': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }), query: RunSearchQuery },
          responses: {
            '200': {
              description: 'Agent runs across the tenant by task title and/or state (ADR-0146)',
              ...json(SearchPage),
            },
            ...errors,
          },
        }),
      },
      '/v1/tenants/{tenantId}/review-question-search': {
        get: op({
          requestParams: {
            path: z.object({ tenantId: Uuid }),
            query: ReviewQuestionSearchQuery,
          },
          responses: {
            '200': {
              description: 'Review questions and answers by their stored text (ADR-0178)',
              ...json(ReviewQuestionSearchPage),
            },
            ...errors,
          },
        }),
      },
      '/v1/tenants/{tenantId}/file-search': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }), query: FileWriteSearchQuery },
          responses: {
            '200': {
              description: 'Runs by a path they wrote, one row per run and path (ADR-0157)',
              ...json(FileWriteSearchPage),
            },
            ...errors,
          },
        }),
      },
      '/v1/tenants/{tenantId}/signal-search': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }), query: SignalSearchQuery },
          responses: {
            '200': {
              description: 'Signal occurrences by exact id or reported title (ADR-0149)',
              ...json(SearchPage),
            },
            ...errors,
          },
        }),
      },
      '/v1/tenants/{tenantId}/approvals': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }) },
          responses: {
            '200': { description: 'Pending decisions', ...json(ApprovalList) },
            ...errors,
          },
        }),
      },
      '/v1/tenants/{tenantId}/audit-events': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }), query: ListQuery },
          responses: {
            '200': { description: 'Audit trail, newest first', ...json(AuditEventPage) },
            ...errors,
          },
        }),
      },
      '/v1/tenants/{tenantId}/work-queue': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }), query: WorkQueueQuery },
          responses: {
            '200': { description: 'What the caller can act on now', ...json(WorkQueuePage) },
            ...errors,
          },
        }),
      },
      '/v1/tenants/{tenantId}/first-deliverable': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }), query: FirstDeliverableQuery },
          responses: {
            '200': {
              description: 'Projects whose first deliverable is not accepted, and the next step',
              ...json(FirstDeliverableResume),
            },
            ...errors,
          },
        }),
      },
      '/v1/tenants/{tenantId}/usage': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }), query: UsageQuery },
          responses: {
            '200': { description: 'Spend by project for a UTC month', ...json(MonthlyUsage) },
            ...errors,
          },
        }),
      },
      '/v1/tenants/{tenantId}/delivery-cost': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }), query: DeliveryCostQuery },
          responses: {
            '200': {
              description: 'Model cost per task accepted in a UTC month, by project',
              ...json(DeliveryCost),
            },
            ...errors,
          },
        }),
      },
      '/v1/projects/{projectId}/spend-target': {
        put: op({
          requestParams: {
            path: z.object({ projectId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(SpendTargetUpdate),
          responses: {
            '200': { description: 'Stored target', headers: etag, ...json(ProjectSpendTarget) },
            ...errors,
            '412': problem('Stale version ("0" while no target is stored)'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/projects/{projectId}/spend-limit': {
        get: op({
          requestParams: { path: z.object({ projectId: Uuid }), header: tenantHeader },
          responses: {
            '200': {
              description: 'Hard monthly limit, this month’s ledger and the holds behind it',
              headers: etag,
              ...json(ProjectSpendLimit),
            },
            ...errors,
          },
        }),
        put: op({
          requestParams: {
            path: z.object({ projectId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(SpendLimitUpdate),
          responses: {
            '200': { description: 'Stored limit', headers: etag, ...json(ProjectSpendLimit) },
            ...errors,
            '409': problem(
              'spend_limit_below_obligations: below what the month already settled or holds',
            ),
            '412': problem('Stale version ("0" while no limit is stored)'),
            '428': problem('If-Match required'),
          },
        }),
      },
      // ADR-0090: unresolved positive holds of every month, oldest first.
      '/v1/projects/{projectId}/spend-limit/holds': {
        get: op({
          requestParams: {
            path: z.object({ projectId: Uuid }),
            query: OutstandingHoldsQuery,
            header: tenantHeader,
          },
          responses: {
            '200': {
              description:
                'Outstanding holds across UTC months, with each listed month’s balance and the current one',
              ...json(OutstandingHoldPage),
            },
            ...errors,
          },
        }),
      },
      // ADR-0083: settle an ambiguous hold from the provider's usage record of its answer.
      '/v1/projects/{projectId}/spend-limit/holds/{reservationId}/reconciliation': {
        get: op({
          requestParams: {
            path: z.object({ projectId: Uuid, reservationId: Uuid }),
            header: tenantHeader,
          },
          responses: {
            '200': {
              description:
                'The provider record matched to the attempt, the frozen tariff and the change in available spend; or why it cannot be matched',
              ...json(SpendReconciliationPreview),
            },
            ...errors,
          },
        }),
        post: op({
          requestParams: {
            path: z.object({ projectId: Uuid, reservationId: Uuid }),
            header: tenantHeader,
          },
          requestBody: json(SpendReconciliationRequest),
          responses: {
            '200': {
              description: 'Settled from the provider record (or the earlier reconciliation)',
              ...json(SpendReconciliation),
            },
            ...errors,
            '409': problem(
              'spend_reconciliation_unmatched: no matching provider record, the hold stays; spend_reconciliation_conflict: reused receipt, conflicting usage or another endpoint; conflict: not ambiguous',
            ),
          },
        }),
      },
      '/v1/tenants/{tenantId}/ledger-workers': {
        get: tenantGet({ tenantId: Uuid }, LedgerWorkerAvailability),
      },
      '/v1/tenants/{tenantId}/operations': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }) },
          responses: {
            '200': { description: 'Operations summary', ...json(OperationsSummary) },
            ...errors,
          },
        }),
      },
      '/v1/companies/{companyId}/approval-policies': {
        get: tenantGet({ companyId: Uuid }, ApprovalPolicyList),
      },
      '/v1/companies/{companyId}/approval-policies/{action}': {
        put: op({
          requestParams: {
            path: z.object({ companyId: Uuid, action: z.string() }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(ApprovalPolicyUpdate),
          responses: {
            '200': { description: 'Stored policy', headers: etag, ...json(ApprovalPolicy) },
            ...errors,
            '412': problem('Stale version ("0" while the default applies)'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/companies/{companyId}/approval-requests': {
        post: tenantCreate({ companyId: Uuid }, ApprovalRequestCreate, ApprovalRequest),
        get: tenantGet({ companyId: Uuid }, ApprovalRequestList, ApprovalRequestQuery),
      },
      '/v1/approval-requests/{requestId}': {
        get: tenantGet({ requestId: Uuid }, ApprovalRequest),
      },
      '/v1/approval-requests/{requestId}/decisions': {
        post: op({
          requestParams: {
            path: z.object({ requestId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(ApprovalDecisionCreate),
          responses: {
            '200': { description: 'Decision recorded', headers: etag, ...json(ApprovalRequest) },
            ...errors,
            '409': problem('Not pending, expired, or already decided by you'),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/approval-requests/{requestId}/execute': {
        post: op({
          requestParams: {
            path: z.object({ requestId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          responses: {
            '200': {
              description: 'Executed (or already executed)',
              headers: etag,
              ...json(ApprovalRequest),
            },
            ...errors,
            '409': problem(
              'Not approved, expired, policy changed, target changed or provider refused',
            ),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/approval-requests/{requestId}/revoke': {
        post: op({
          requestParams: {
            path: z.object({ requestId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(ApprovalRevoke),
          responses: {
            '200': { description: 'Revoked', headers: etag, ...json(ApprovalRequest) },
            ...errors,
            '409': problem(
              'Not open: already executed, failed, rejected, expired or revoked (the detail names the state; ETag carries the current version)',
            ),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/companies/{companyId}/reconciliation': {
        post: tenantPost({ companyId: Uuid }, null, ReconciliationResult),
      },
      '/v1/companies/{companyId}/reconciliation-schedule': {
        get: tenantGet({ companyId: Uuid }, ReconciliationSchedule),
        put: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(ReconciliationScheduleUpdate),
          responses: {
            '200': {
              description: 'Stored schedule',
              headers: etag,
              ...json(ReconciliationSchedule),
            },
            ...errors,
            '412': problem('Stale version ("0" while no schedule is stored)'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/companies/{companyId}/reconciliation-runs': {
        get: tenantGet({ companyId: Uuid }, ReconciliationRunList),
      },
      '/v1/companies/{companyId}/drift-findings': {
        get: tenantGet({ companyId: Uuid }, DriftFindingList, DriftFindingQuery),
      },
      '/v1/drift-findings/{findingId}/resolve': {
        post: tenantIfMatch({ findingId: Uuid }, DriftFindingResolve, DriftFinding),
      },
      '/v1/applications/{applicationId}/builds': {
        post: {
          ...tenantCreate({ applicationId: Uuid }, BuildCreate, Build),
          description:
            'A member with catalog.write, or the application itself with a build token ' +
            '(service token, audience builds:<applicationId>, scope builds.write).',
        },
        get: tenantGet({ applicationId: Uuid }, BuildList),
      },
      '/v1/repositories/{repositoryId}/sync-builds': {
        post: op({
          requestParams: { path: z.object({ repositoryId: Uuid }), header: tenantHeader },
          responses: {
            '200': {
              description: 'Workflow runs GitHub reported for recent pull request heads',
              ...json(BuildSyncResult),
            },
            ...errors,
            '409': problem('Local git repository or no active GitHub connection'),
            '503': problem('GitHub unavailable'),
          },
        }),
      },
      '/v1/builds/{buildId}': {
        get: tenantGet({ buildId: Uuid }, Build),
      },
      '/v1/builds/{buildId}/ci-history': {
        post: op({
          requestParams: { path: z.object({ buildId: Uuid }), header: tenantHeader },
          responses: {
            '200': {
              description:
                'Every GitHub Actions attempt of the runs at the revision of the build, within a request budget (ADR-0091)',
              ...json(CiHistoryLoadResult),
            },
            ...errors,
            '409': problem('Local git repository or no active GitHub connection'),
          },
        }),
      },
      '/v1/deployments/{deploymentId}/ci-history': {
        post: op({
          requestParams: { path: z.object({ deploymentId: Uuid }), header: tenantHeader },
          responses: {
            '200': {
              description:
                'Every GitHub Actions attempt of the runs at the deployed revision, within a request budget (ADR-0091)',
              ...json(CiHistoryLoadResult),
            },
            ...errors,
            '409': problem('Local git repository or no active GitHub connection'),
          },
        }),
      },
      '/v1/applications/{applicationId}/ci-history': {
        get: tenantGet({ applicationId: Uuid }, CiHistoryLoadList),
      },
      '/v1/applications/{applicationId}/deployments': {
        post: tenantCreate({ applicationId: Uuid }, DeploymentCreate, Deployment),
        get: tenantGet({ applicationId: Uuid }, DeploymentList, DeploymentQuery),
      },
      '/v1/deployments/{deploymentId}': {
        get: op({
          requestParams: { path: z.object({ deploymentId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'OK', headers: etag, ...json(Deployment) },
            ...errors,
          },
        }),
        patch: tenantPatch({ deploymentId: Uuid }, DeploymentUpdate, Deployment),
      },
      '/v1/deployments/{deploymentId}/restore-candidates': {
        get: tenantGet({ deploymentId: Uuid }, DeploymentRestoreCandidates),
      },
      '/v1/deployments/{deploymentId}/live-release': {
        get: tenantGet({ deploymentId: Uuid }, DeploymentLiveRelease),
      },
      '/v1/deployments/{deploymentId}/promote': {
        post: op({
          requestParams: {
            path: z.object({ deploymentId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          responses: {
            '200': {
              description: 'Promoted (in progress or failed)',
              headers: etag,
              ...json(Deployment),
            },
            ...errors,
            '409': problem(
              'Not requested, no approved deployment.promote for a gated environment, approval no longer matches, or provider refused',
            ),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
            '503': problem('Provider unavailable'),
          },
        }),
      },
      '/v1/deployments/{deploymentId}/report': {
        post: {
          ...tenantIfMatch({ deploymentId: Uuid }, DeploymentReport, Deployment),
          description:
            'A member with catalog.write, or the deployed application itself with a build token ' +
            '(scope deployments.report): provider none, non-production, its own environment only.',
        },
      },
      '/v1/deployments/{deploymentId}/abandon': {
        post: tenantIfMatch({ deploymentId: Uuid }, DeploymentAbandon, Deployment),
      },
      '/v1/deployments/{deploymentId}/refresh': {
        post: tenantPost({ deploymentId: Uuid }, null, Deployment),
      },
      '/v1/deployments/{deploymentId}/trace': {
        get: tenantGet({ deploymentId: Uuid }, DeploymentTrace),
      },
      // ADR-0085: promote the exact artifact verified in staging; the opt-in policy requiring it.
      '/v1/deployments/{deploymentId}/promote-verified-staging': {
        post: op({
          requestParams: {
            path: z.object({ deploymentId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(StagingPromotionCreate),
          responses: {
            '201': { description: 'Production deployment requested', ...json(Deployment) },
            '200': {
              description:
                'The production deployment already requested from it (re-bound if its deciding check changed)',
              ...json(Deployment),
            },
            ...errors,
            '409': problem(
              'staging_evidence_stale: not a staging deployment, or not verified evidence now',
            ),
          },
        }),
      },
      '/v1/applications/{applicationId}/release-policy': {
        get: op({
          requestParams: { path: z.object({ applicationId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'OK', headers: etag, ...json(ApplicationReleasePolicy) },
            ...errors,
          },
        }),
        put: op({
          requestParams: {
            path: z.object({ applicationId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(ApplicationReleasePolicyUpdate),
          responses: {
            '200': {
              description: 'Stored policy',
              headers: etag,
              ...json(ApplicationReleasePolicy),
            },
            ...errors,
            '412': problem('Stale version ("0" while no policy is stored)'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/deployments/{deploymentId}/compare': {
        // 422 not_comparable when the base belongs to another application.
        get: tenantGet({ deploymentId: Uuid }, DeploymentComparison, DeploymentCompareQuery),
      },
      // ADR-0064: post-release verification. signal.write for writes; 422 when a signal,
      // change record or evidence belongs to another application or environment.
      '/v1/deployments/{deploymentId}/verification': {
        get: tenantGet({ deploymentId: Uuid }, DeploymentVerification),
      },
      '/v1/deployments/{deploymentId}/verification-links': {
        post: tenantPost(
          { deploymentId: Uuid },
          DeploymentVerificationLinkCreate,
          DeploymentVerification,
          '201',
        ),
      },
      // ADR-0068: withdraw a link (signal.write); 409 when already withdrawn.
      '/v1/deployments/{deploymentId}/verification-links/{linkId}/withdraw': {
        post: tenantPost(
          { deploymentId: Uuid, linkId: Uuid },
          DeploymentVerificationLinkWithdraw,
          DeploymentVerification,
          '201',
        ),
      },
      '/v1/deployments/{deploymentId}/checks': {
        post: tenantPost(
          { deploymentId: Uuid },
          DeploymentCheckCreate,
          DeploymentVerification,
          '201',
        ),
      },
      // ADR-0076: recovery actions on the deciding failed check (signal.write; a rollback also
      // catalog.write). A rollback is a requested deployment; its promotion keeps its approval.
      '/v1/deployments/{deploymentId}/checks/{checkId}/remediation-tasks': {
        post: tenantPost(
          { deploymentId: Uuid, checkId: Uuid },
          DeploymentCheckRemediationCreate,
          DeploymentVerification,
          '201',
        ),
      },
      '/v1/deployments/{deploymentId}/checks/{checkId}/rollbacks': {
        post: tenantPost(
          { deploymentId: Uuid, checkId: Uuid },
          DeploymentCheckRollbackCreate,
          DeploymentVerification,
          '201',
        ),
      },
      '/v1/companies/{companyId}/release-overview': {
        get: tenantGet({ companyId: Uuid }, ReleaseOverviewPage, ListQuery),
      },
      '/v1/companies/{companyId}/signals': {
        post: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(SignalCreate),
          responses: {
            '201': {
              description: 'Recorded (task created when at or above the threshold)',
              ...json(SignalIntake),
            },
            '200': {
              description: 'Duplicate of an earlier signal with this externalId',
              ...json(SignalIntake),
            },
            ...errors,
            '422': problem('Idempotency key reused with different body'),
          },
        }),
        get: tenantGet({ companyId: Uuid }, SignalList, SignalQuery),
      },
      '/v1/signals/{signalId}': {
        get: op({
          requestParams: { path: z.object({ signalId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'OK', headers: etag, ...json(SignalDetail) },
            ...errors,
          },
        }),
        patch: tenantPatch({ signalId: Uuid }, SignalTriage, Signal),
      },
      '/v1/signals/{signalId}/close': {
        post: tenantIfMatch({ signalId: Uuid }, SignalClose, Signal),
      },
      '/v1/companies/{companyId}/signal-sources': {
        post: tenantCreate({ companyId: Uuid }, SignalSourceCreate, SignalSource),
        get: tenantGet({ companyId: Uuid }, SignalSourceList),
      },
      '/v1/signal-sources/{sourceId}/disable': {
        post: tenantIfMatch({ sourceId: Uuid }, null, SignalSource),
      },
      '/v1/repositories/{repositoryId}/sync-security-alerts': {
        post: op({
          requestParams: { path: z.object({ repositoryId: Uuid }), header: tenantHeader },
          responses: {
            '200': {
              description:
                'Recorded read: synced, partial (pagination cut short; nothing closed), not enabled (GitHub 403/404) or failed',
              ...json(SecurityAlertSyncResult),
            },
            ...errors,
            '409': problem('Not a GitHub repository or no active GitHub connection'),
            '503': problem('GitHub unavailable (the failure is recorded)'),
          },
        }),
      },
      '/v1/companies/{companyId}/operations-settings': {
        get: op({
          requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'OK', headers: etag, ...json(OperationsSettings) },
            ...errors,
          },
        }),
        put: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(OperationsSettingsUpdate),
          responses: {
            '200': { description: 'Stored settings', headers: etag, ...json(OperationsSettings) },
            ...errors,
            '412': problem('Stale version ("0" while the default applies)'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/companies/{companyId}/service-ownership': {
        get: tenantGet({ companyId: Uuid }, ServiceOwnershipList),
      },
      '/v1/applications/{applicationId}/on-call': {
        put: op({
          requestParams: {
            path: z.object({ applicationId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(OnCallUpdate),
          responses: {
            '200': { description: 'Updated', headers: etag, ...json(ServiceOwner) },
            ...errors,
            '412': problem('Stale application version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/companies/{companyId}/policy-attestations': {
        post: tenantCreate({ companyId: Uuid }, PolicyAttestationCreate, PolicyAttestation),
        get: tenantGet({ companyId: Uuid }, PolicyAttestationList),
      },
      '/v1/tasks/{taskId}/change-records': {
        post: tenantCreate({ taskId: Uuid }, ChangeRecordCreate, ChangeRecord),
        get: tenantGet({ taskId: Uuid }, ChangeRecordList),
      },
      '/v1/change-records/{changeRecordId}': {
        get: op({
          requestParams: { path: z.object({ changeRecordId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'OK', headers: etag, ...json(ChangeRecord) },
            ...errors,
          },
        }),
      },
      '/v1/change-records/{changeRecordId}/approve': {
        post: tenantIfMatch({ changeRecordId: Uuid }, null, ChangeRecord),
      },
      '/v1/change-records/{changeRecordId}/implement': {
        post: tenantIfMatch({ changeRecordId: Uuid }, null, ChangeRecord),
      },
      '/v1/change-records/{changeRecordId}/verify': {
        post: tenantIfMatch({ changeRecordId: Uuid }, ChangeRecordVerify, ChangeRecord),
      },
      '/v1/change-records/{changeRecordId}/rollback': {
        post: tenantIfMatch({ changeRecordId: Uuid }, ChangeRecordRollback, ChangeRecord),
      },
      '/webhooks/signals/{sourceId}': {
        post: {
          security: [],
          description:
            'Signed signal intake. X-AICOS-Signature: sha256=<hex HMAC-SHA256(secret, "<X-AICOS-Timestamp>.<raw body>")>; the timestamp must be within 5 minutes. Deduplicated on externalId per source.',
          requestParams: {
            path: z.object({ sourceId: Uuid }),
            header: z.object({ 'x-aicos-signature': z.string(), 'x-aicos-timestamp': z.string() }),
          },
          requestBody: json(SignalWebhookBody),
          responses: {
            '202': {
              description: 'Recorded or duplicate',
              ...json(
                z.object({
                  status: z.enum(['recorded', 'duplicate']),
                  signalId: Uuid,
                  taskId: Uuid.nullable(),
                }),
              ),
            },
            '400': problem('Signed body does not match SignalWebhookBody'),
            '401': problem('Unknown or disabled source, invalid signature or stale timestamp'),
            '429': problem('Too many deliveries from this client IP'),
          },
        },
      },
      '/v1/companies/{companyId}/blueprints': {
        post: tenantCreate({ companyId: Uuid }, BlueprintCreate, Blueprint),
      },
      '/v1/blueprints': { get: tenantGet({}, BlueprintList) },
      '/v1/blueprints/{blueprintId}': { get: tenantGet({ blueprintId: Uuid }, BlueprintDetail) },
      '/v1/companies/{companyId}/blueprints/{blueprintId}/versions': {
        post: tenantCreate(
          { companyId: Uuid, blueprintId: Uuid },
          BlueprintCapture,
          BlueprintVersionSummary,
        ),
      },
      '/v1/blueprint-versions/{versionId}': {
        get: tenantGet({ versionId: Uuid }, BlueprintVersion),
      },
      '/v1/companies/{companyId}/apply-blueprint': {
        post: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(BlueprintApply),
          responses: {
            '200': {
              description:
                'The plan (dry run, or nothing left to create), or the applied plan: created, already present, kept policies',
              ...json(BlueprintPlan),
            },
            '201': {
              description: 'Applied; at least one object was created',
              ...json(BlueprintPlan),
            },
            ...errors,
            '409': problem(
              'The plan has conflicts (a slug held by another object), or (ADR-0154 blueprint_plan_changed) it is not the confirmed planDigest; nothing applied',
            ),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      // Cowork 05 (ADR-0218): preview and hire one role of a blueprint version.
      '/v1/companies/{companyId}/role-hire-preview': {
        get: tenantGet({ companyId: Uuid }, RoleHirePreview, RoleHirePreviewQuery),
      },
      // Cowork 23f: which canonical roles are qualified and installable here.
      '/v1/companies/{companyId}/role-qualifications': {
        get: tenantGet({ companyId: Uuid }, RoleQualificationList),
      },
      '/v1/companies/{companyId}/role-hires': {
        post: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(RoleHireCreate),
          responses: {
            '200': {
              description: 'Already installed: the employee holding this exact lineage',
              ...json(RoleHireReceipt),
            },
            '201': { description: 'Hired: one employee and its receipt', ...json(RoleHireReceipt) },
            ...errors,
            '409': problem(
              'A different revision holds the role key, the lineage is retired, or an unrelated employee has the slug; nothing hired',
            ),
            '412': problem('The reviewed basis is not this caller’s, or what it reviewed changed'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
      },
      '/v1/tasks/{taskId}/tracker-link': {
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(TrackerLinkCreate),
          responses: {
            '201': {
              description: 'Linked (and the issue created when asked)',
              ...json(TrackerLink),
            },
            ...errors,
            '409': problem(
              'Already linked, not a GitHub repository, or no active GitHub connection',
            ),
            '422': problem('Idempotency key reused with different body'),
            '503': problem('GitHub unavailable'),
          },
        }),
        get: tenantGet({ taskId: Uuid }, TrackerLink),
      },
      '/v1/tracker-links/{linkId}': {
        patch: tenantPatch({ linkId: Uuid }, TrackerLinkUpdate, TrackerLink),
      },
      '/v1/tracker-links/{linkId}/sync': {
        post: op({
          requestParams: { path: z.object({ linkId: Uuid }), header: tenantHeader },
          responses: {
            '200': {
              description:
                'Recorded sync: in sync, pushed, pulled, conflict (nothing changed) or failed (recorded)',
              ...json(TrackerSyncResult),
            },
            ...errors,
            '409': problem('The task changed during the sync; retry'),
            '503': problem('GitHub unavailable (the failure is recorded)'),
          },
        }),
      },
      '/v1/tracker-links/{linkId}/conflicts': {
        get: tenantGet({ linkId: Uuid }, TrackerConflictList),
      },
      '/v1/tracker-conflicts/{conflictId}/resolve': {
        post: tenantIfMatch({ conflictId: Uuid }, TrackerConflictResolve, TrackerConflict),
      },
      '/health/live': {
        get: {
          security: [],
          responses: {
            '200': { description: 'Process alive', ...json(z.object({ status: z.literal('ok') })) },
          },
        },
      },
    },
  });
}
