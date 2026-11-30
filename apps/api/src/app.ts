import 'reflect-metadata';
import { Module, type INestApplication } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Kysely } from 'kysely';
import { pino, type Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import { createDb, type DB as Schema } from '@aicos/database';
import { temporalTlsFromEnv } from '@aicos/integrations';
import type { Env } from './config/env.js';
import {
  CURSORS,
  DB,
  ENV,
  GITHUB_CLIENT,
  LOGGER,
  TEMPORAL,
  TENANT_CREATE_LIMITER,
  POOL_HEARTBEAT_LIMITER,
  SECRET_STORE,
  SIGNAL_WEBHOOK_LIMITER,
  VERIFIER,
} from './tokens.js';
import { correlationMiddleware } from './common/correlation.js';
import { HttpMetrics, metricsMiddleware } from './health/metrics.js';
import { ProblemFilter } from './common/problem.filter.js';
import { CursorCodec } from './common/cursor.js';
import { RateLimiter } from './common/rate-limiter.js';
import type { AppRequest } from './common/request-context.js';
import { AuthGuard } from './identity/auth.guard.js';
import { createVerifier, remoteKeys, type TokenVerifier } from './identity/jwt-verifier.js';
import { MeController } from './identity/me.controller.js';
import { TenantGuard } from './tenancy/tenant.guard.js';
import { TenantsController } from './tenants/tenants.controller.js';
import { CompaniesController } from './companies/companies.controller.js';
import { CompaniesService } from './companies/companies.service.js';
import { ProjectsController } from './projects/projects.controller.js';
import { ProjectsService } from './projects/projects.service.js';
import { NextTaskController } from './projects/next-task.controller.js';
import { NextTaskService } from './projects/next-task.service.js';
import { TaskCoordinatorController } from './work/task-coordinator.controller.js';
import { TaskCoordinatorService } from './work/task-coordinator.service.js';
import { HealthController } from './health/health.controller.js';
import { CatalogController } from './catalog/catalog.controller.js';
import { CatalogService } from './catalog/catalog.service.js';
import { RuntimeController } from './runtime/runtime.controller.js';
import { WorkerPoolsController } from './runtime/pools.controller.js';
import { WorkerPoolsService } from './runtime/pools.service.js';
import { RuntimeService } from './runtime/runtime.service.js';
import { EngineeringController, WebhookController } from './engineering/engineering.controller.js';
import {
  defaultGitHubClient,
  EngineeringService,
  type GitHubClientFactory,
} from './engineering/engineering.service.js';
import { DesignService } from './design/design.service.js';
import { DesignController } from './design/design.controller.js';
import { DesignSystemService } from './design/design-system.service.js';
import { ImplReviewService } from './design/impl-review.service.js';
import { InvitationsController } from './people/invitations.controller.js';
import { ReuseController, ServiceJwksController } from './reuse/reuse.controller.js';
import { GrantsService } from './reuse/grants.service.js';
import { ImpactService } from './reuse/impact.service.js';
import { CapabilityService } from './reuse/capability.service.js';
import { LifecycleService } from './reuse/lifecycle.service.js';
import { PortfolioService } from './reuse/portfolio.service.js';
import { PortfolioController } from './reuse/portfolio.controller.js';
import { OperationsController } from './operations/operations.controller.js';
import { OperationsService } from './operations/operations.service.js';
import { ReconciliationService } from './operations/reconciliation.service.js';
import { UsageService } from './operations/usage.service.js';
import { SpendReconciliationService } from './operations/spend-reconciliation.service.js';
import { WorkQueueService } from './operations/work-queue.service.js';
import { ReconciliationScheduler } from './operations/reconciliation.scheduler.js';
import { WorkController } from './work/work.controller.js';
import { WorkService } from './work/work.service.js';
import { PlanningController } from './planning/planning.controller.js';
import { PlanningService } from './planning/planning.service.js';
import { PlanLaunchService } from './planning/plan-launch.service.js';
import { PlanDraftReconciler } from './planning/plan-draft.reconciler.js';
import { PlanDispatchReconciler } from './planning/plan-dispatch.reconciler.js';
import { RunDispatchReconciler } from './runtime/run-dispatch.reconciler.js';
import { RunCancelReconciler } from './runtime/run-cancel.reconciler.js';
import { RunOutcomeReconciler } from './runtime/run-outcome.reconciler.js';
import { RunAbandonService } from './runtime/run-abandon.service.js';
import { RunOutcomeController } from './runtime/run-outcome.controller.js';
import { DeploymentStatusReconciler } from './releases/deployment-status.reconciler.js';
import { SpendLedgerWorkers } from './runtime/ledger-workers.js';
import { InsightsController } from './work/insights.controller.js';
import { ChangesController } from './work/changes.controller.js';
import { ChangesService } from './work/changes.service.js';
import { InsightsService } from './work/insights.service.js';
import { BlockerImpactService } from './work/blocker-impact.service.js';
import { CodingSetupService } from './work/coding-setup.service.js';
import { FirstDeliverableService } from './work/first-deliverable.service.js';
import { ReviewerAssignmentService } from './work/reviewer-assignment.service.js';
import { ReviewQuestionsService } from './work/review-questions.service.js';
import { ReviewQuestionsController } from './work/review-questions.controller.js';
import { RequirementsService } from './work/requirements.service.js';
import { MembersController } from './people/members.controller.js';
import { KnowledgeController } from './knowledge/knowledge.controller.js';
import { KnowledgeService } from './knowledge/knowledge.service.js';
import { KnowledgeIngestService } from './knowledge/knowledge-ingest.service.js';
import { KnowledgeReceiptsService } from './knowledge/knowledge-receipts.service.js';
import { AssetGraphService } from './knowledge/asset-graph.service.js';
import { AssetsController } from './knowledge/assets.controller.js';
import { ApprovalsController } from './approvals/approvals.controller.js';
import { ApprovalsService } from './approvals/approvals.service.js';
import { ReleasesController } from './releases/releases.controller.js';
import { ReleasesService } from './releases/releases.service.js';
import { ReleaseCompareService } from './releases/compare.service.js';
import { DeploymentVerificationService } from './releases/verification.service.js';
import { DeploymentVerificationController } from './releases/verification.controller.js';
import { DeploymentRecoveryService } from './releases/recovery.service.js';
import { DeploymentRecoveryController } from './releases/recovery.controller.js';
import { StagingPromotionService } from './releases/staging-evidence.js';
import { StagingPromotionController } from './releases/staging-promotion.controller.js';
import { DeploymentLiveReleaseController } from './releases/live-release.controller.js';
import { ImpactCheckService } from './engineering/impact-check.service.js';
import { ContractEvidenceService } from './engineering/contract-evidence.js';
import { ContractEvidenceController } from './engineering/contract-evidence.controller.js';
import { TestProfileService } from './engineering/test-profile.service.js';
import { BaselineCheckService } from './engineering/test-profile-baseline.service.js';
import { TestProfileController } from './engineering/test-profile.controller.js';
import { RequiredChecksService } from './engineering/required-checks.service.js';
import { RequiredChecksController } from './engineering/required-checks.controller.js';
import { MergeModeService } from './approvals/merge-mode.service.js';
import { MergeModeController } from './approvals/merge-mode.controller.js';
import { IntegrationsController } from './integrations/integrations.controller.js';
import { IntegrationsService } from './integrations/integrations.service.js';
import { IncidentsController, SignalWebhookController } from './incidents/incidents.controller.js';
import { SignalsService } from './incidents/signals.service.js';
import { ChangeRecordsService } from './incidents/change-records.service.js';
import { BlueprintsController } from './blueprints/blueprints.controller.js';
import { BlueprintsService } from './blueprints/blueprints.service.js';
import { TrackersController } from './trackers/trackers.controller.js';
import { TrackersService } from './trackers/trackers.service.js';
import { TrackerSyncScheduler } from './trackers/tracker-sync.scheduler.js';
import { SecretsController } from './secrets/secrets.controller.js';
import { SecretsService } from './secrets/secrets.service.js';
import { SecretStore } from './secrets/secret-store.js';
import { SearchController } from './search/search.controller.js';
import { RunEvidenceController } from './runtime/run-evidence.controller.js';
import { RunEvidenceService } from './runtime/run-evidence.service.js';
import { RunLeaseAttemptsController } from './runtime/run-lease-attempts.controller.js';
import { RunLeaseAttemptsService } from './runtime/run-lease-attempts.service.js';
import { FileStartController, FileStartService } from './runtime/file-start.js';
import { PublicationChecksController } from './runtime/publication-checks.controller.js';
import { PublicationChecksService } from './runtime/publication-checks.service.js';
import {
  FileStartAttemptsController,
  FileStartAttemptsService,
} from './runtime/file-start-attempts.js';
import { SearchService } from './search/search.service.js';
import { NotificationsController } from './notifications/notifications.controller.js';
import { NotificationsService } from './notifications/notifications.service.js';
import { PushSender } from './notifications/push.sender.js';
import { Client, Connection } from '@temporalio/client';

export interface AppDeps {
  env: Env;
  db: Kysely<Schema>;
  verify: TokenVerifier;
  log: Logger;
  temporal: Client;
  /** GitHub adapter factory; defaults to the public API. */
  github?: GitHubClientFactory;
  /** Request metrics, served on the management port only (NFR-008). */
  metrics?: HttpMetrics;
}

export function createLogger(env: Pick<Env, 'LOG_LEVEL'>): Logger {
  return pino({
    level: env.LOG_LEVEL,
    // Never log credentials, session material or tokens (SAD §15.3).
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'res.headers["set-cookie"]',
        '*.password',
        '*.token',
        '*.access_token',
        '*.refresh_token',
      ],
      censor: '[REDACTED]',
    },
  });
}

export function defaultDeps(env: Env): AppDeps {
  const log = createLogger(env);
  return {
    env,
    db: createDb(env.DATABASE_URL, {
      max: env.DATABASE_POOL_MAX,
      onIdleError: (e) => log.warn({ err: e }, 'database connection dropped while idle'),
    }),
    verify: createVerifier({
      issuer: env.OIDC_ISSUER,
      audience: env.OIDC_AUDIENCE,
      keys: remoteKeys(env.OIDC_JWKS_URL),
    }),
    log,
    metrics: new HttpMetrics(),
    // Lazy: the API starts and serves non-runtime routes even while Temporal is unavailable.
    temporal: new Client({
      connection: Connection.lazy({
        address: env.TEMPORAL_ADDRESS,
        tls: temporalTlsFromEnv(env),
      }),
      namespace: env.TEMPORAL_NAMESPACE,
    }),
  };
}

function appModule(deps: AppDeps) {
  @Module({
    controllers: [
      HealthController,
      MeController,
      TenantsController,
      CompaniesController,
      ProjectsController,
      NextTaskController,
      TaskCoordinatorController,
      CatalogController,
      RuntimeController,
      RunEvidenceController,
      RunLeaseAttemptsController,
      PublicationChecksController,
      FileStartController,
      FileStartAttemptsController,
      WorkerPoolsController,
      EngineeringController,
      DesignController,
      WebhookController,
      InvitationsController,
      ReuseController,
      ServiceJwksController,
      OperationsController,
      WorkController,
      InsightsController,
      ReviewQuestionsController,
      MembersController,
      KnowledgeController,
      AssetsController,
      ApprovalsController,
      ReleasesController,
      DeploymentVerificationController,
      DeploymentRecoveryController,
      StagingPromotionController,
      DeploymentLiveReleaseController,
      PortfolioController,
      IntegrationsController,
      IncidentsController,
      BlueprintsController,
      TrackersController,
      SignalWebhookController,
      SecretsController,
      SearchController,
      NotificationsController,
      PlanningController,
      ContractEvidenceController,
      TestProfileController,
      RunOutcomeController,
      RequiredChecksController,
      MergeModeController,
      ChangesController,
    ],
    providers: [
      { provide: ENV, useValue: deps.env },
      { provide: DB, useValue: deps.db },
      { provide: VERIFIER, useValue: deps.verify },
      { provide: LOGGER, useValue: deps.log },
      { provide: CURSORS, useValue: new CursorCodec(deps.env.CURSOR_HMAC_KEY) },
      {
        provide: TENANT_CREATE_LIMITER,
        useValue: new RateLimiter(deps.env.TENANT_CREATE_LIMIT_PER_MIN, 60_000),
      },
      {
        provide: SIGNAL_WEBHOOK_LIMITER,
        useValue: new RateLimiter(deps.env.SIGNAL_WEBHOOK_IP_LIMIT_PER_MIN, 60_000),
      },
      {
        provide: POOL_HEARTBEAT_LIMITER,
        useValue: {
          ip: new RateLimiter(deps.env.POOL_HEARTBEAT_IP_LIMIT_PER_MIN, 60_000),
          pool: new RateLimiter(deps.env.POOL_HEARTBEAT_LIMIT_PER_MIN, 60_000),
        },
      },
      CompaniesService,
      WorkerPoolsService,
      ProjectsService,
      NextTaskService,
      TaskCoordinatorService,
      WorkService,
      InsightsService,
      BlockerImpactService,
      CodingSetupService,
      FirstDeliverableService,
      ReviewerAssignmentService,
      ReviewQuestionsService,
      RequirementsService,
      KnowledgeService,
      KnowledgeIngestService,
      KnowledgeReceiptsService,
      AssetGraphService,
      CatalogService,
      RuntimeService,
      RunEvidenceService,
      RunLeaseAttemptsService,
      PublicationChecksService,
      FileStartService,
      FileStartAttemptsService,
      DesignService,
      DesignSystemService,
      ImplReviewService,
      EngineeringService,
      GrantsService,
      ImpactService,
      CapabilityService,
      LifecycleService,
      PortfolioService,
      OperationsService,
      ReconciliationService,
      WorkQueueService,
      UsageService,
      SpendReconciliationService,
      ReconciliationScheduler,
      ApprovalsService,
      ReleasesService,
      StagingPromotionService,
      ReleaseCompareService,
      DeploymentVerificationService,
      DeploymentRecoveryService,
      ImpactCheckService,
      ContractEvidenceService,
      TestProfileService,
      BaselineCheckService,
      RequiredChecksService,
      MergeModeService,
      IntegrationsService,
      SignalsService,
      ChangeRecordsService,
      BlueprintsService,
      TrackersService,
      TrackerSyncScheduler,
      SecretsService,
      SearchService,
      NotificationsService,
      PushSender,
      PlanningService,
      PlanLaunchService,
      PlanDraftReconciler,
      PlanDispatchReconciler,
      RunDispatchReconciler,
      RunCancelReconciler,
      RunOutcomeReconciler,
      RunAbandonService,
      DeploymentStatusReconciler,
      SpendLedgerWorkers,
      ChangesService,
      {
        provide: SECRET_STORE,
        useValue: new SecretStore(deps.db, deps.env.SECRET_STORE_KEYRING, deps.log),
      },
      { provide: TEMPORAL, useValue: deps.temporal },
      { provide: GITHUB_CLIENT, useValue: deps.github ?? defaultGitHubClient },
      // Order matters: authenticate, then resolve tenant + authorize.
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: TenantGuard },
    ],
  })
  class AppModule {}
  return AppModule;
}

export async function createApp(deps: AppDeps): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(appModule(deps), {
    bodyParser: false,
    logger: false,
  });
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.set('query parser', 'simple');
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(correlationMiddleware);
  if (deps.metrics) app.use(metricsMiddleware(deps.metrics));
  app.use(
    pinoHttp({
      logger: deps.log,
      genReqId: (req) => (req as unknown as AppRequest).correlationId,
      customProps: (req) => ({ correlationId: (req as unknown as AppRequest).correlationId }),
      autoLogging: { ignore: (req) => req.url === '/health/live' },
    }),
  );
  // 1 MB: OpenAPI contract snapshots are published as JSON bodies (M2).
  // Webhooks need the exact raw bytes for HMAC verification; parse them before the JSON parser.
  app.use('/webhooks/github', express.raw({ type: 'application/json', limit: '1mb' }));
  app.use('/webhooks/signals', express.raw({ type: 'application/json', limit: '256kb' }));
  app.use(express.json({ limit: '1mb', strict: true, type: 'application/json' }));
  app.enableCors({ origin: deps.env.CORS_ORIGINS.length ? deps.env.CORS_ORIGINS : false });
  app.useGlobalFilters(new ProblemFilter(deps.log));
  return app;
}
