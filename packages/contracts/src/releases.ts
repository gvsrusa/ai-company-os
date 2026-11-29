import { z } from 'zod';
import {
  ARTIFACT_KINDS,
  BUILD_STATUSES,
  CHANGE_STATUSES,
  DEPLOYMENT_PROVIDERS,
  DEPLOYMENT_STATUSES,
  SEVERITIES,
  SIGNAL_KINDS,
  SIGNAL_STATUSES,
  TASK_STATES,
} from '@aicos/domain';
import { Timestamp, Uuid } from './common.js';
import { Environment } from './catalog.js';

/**
 * Builds, built artifacts, deployments and the deployed-revision trace (PRD LIF-009, OPS-003,
 * KNW-004; ADR-0038).
 */
export const CommitSha = z
  .string()
  .regex(/^[0-9a-f]{40}$/, 'must be a 40-character lowercase commit SHA')
  .meta({ example: 'a'.repeat(40) });
export const ArtifactDigest = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/, 'must be sha256:<64 lowercase hex>')
  .meta({ example: `sha256:${'0'.repeat(64)}` });
/** No whitespace or control characters (they would be rewritten or hidden when displayed). */
const printable = (u: string) =>
  ![...u].some((c) => /\s/.test(c) || c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
const HttpUrl = z
  .url({ protocol: /^https?$/ })
  .max(500)
  .refine(printable, 'must not contain whitespace or control characters');
const ArtifactUri = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(printable, 'must not contain whitespace or control characters');
const Detail = z.string().trim().min(1).max(1000);

export const BuildStatus = z.enum(BUILD_STATUSES);
export const ArtifactKind = z.enum(ARTIFACT_KINDS);
export const DeploymentStatus = z.enum(DEPLOYMENT_STATUSES);
export const DeploymentProvider = z.enum(DEPLOYMENT_PROVIDERS);

// ------------------------------------------------------------------ builds
export const BuiltArtifactInput = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._/@:+-]*$/, 'letters, digits and . _ / @ : + - only'),
    digest: ArtifactDigest,
    kind: ArtifactKind,
    uri: ArtifactUri.optional(),
  })
  .strict()
  .meta({ id: 'BuiltArtifactInput' });

/**
 * A build a pipeline or a person reports (`api` or `manual`). Only finished builds are recorded
 * this way; artifacts only for a succeeded build. GitHub Actions runs arrive through sync.
 */
export const BuildCreate = z
  .object({
    repositoryId: Uuid,
    revision: CommitSha,
    source: z.enum(['api', 'manual']).default('api'),
    externalId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9._:/#-]+$/, 'letters, digits and . _ : / # - only')
      .optional(),
    name: z.string().trim().min(1).max(200).optional(),
    status: z.enum(['succeeded', 'failed', 'cancelled']),
    url: HttpUrl.optional(),
    startedAt: Timestamp,
    finishedAt: Timestamp,
    artifacts: z.array(BuiltArtifactInput).max(20).default([]),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (Date.parse(v.finishedAt) < Date.parse(v.startedAt))
      ctx.addIssue({ code: 'custom', path: ['finishedAt'], message: 'must not precede startedAt' });
    if (v.status !== 'succeeded' && v.artifacts.length > 0)
      ctx.addIssue({
        code: 'custom',
        path: ['artifacts'],
        message: 'only a succeeded build has artifacts',
      });
    const names = v.artifacts.map((a) => a.name);
    if (new Set(names).size !== names.length)
      ctx.addIssue({ code: 'custom', path: ['artifacts'], message: 'names must be unique' });
  })
  .meta({ id: 'BuildCreate' });

export const BuiltArtifact = z
  .object({
    id: Uuid,
    buildId: Uuid,
    name: z.string(),
    digest: z.string(),
    kind: ArtifactKind,
    uri: z.string().nullable(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'BuiltArtifact' });

export const Build = z
  .object({
    id: Uuid,
    companyId: Uuid,
    applicationId: Uuid,
    repositoryId: Uuid,
    revision: z.string(),
    source: z.enum(['github_actions', 'manual', 'api']),
    externalId: z.string().nullable(),
    /**
     * The GitHub Actions run attempt (1, then one per rerun; ADR-0085). Null for other sources and
     * for runs recorded before attempts were kept, until GitHub identifies the attempt.
     */
    runAttempt: z.number().int().positive().nullable(),
    name: z.string().nullable(),
    status: BuildStatus,
    /** The provider's own conclusion (GitHub Actions), kept beside the mapped status. */
    conclusion: z.string().nullable(),
    url: z.string().nullable(),
    startedAt: Timestamp.nullable(),
    finishedAt: Timestamp.nullable(),
    recordedBy: Uuid,
    artifacts: z.array(BuiltArtifact),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Build' });
/**
 * One revision a build sync inspected (ADR-0085): how many run attempts GitHub listed and whether
 * that listing was read to its end (`complete`), only in part (`partial`: a later page failed or
 * repeated, a page was malformed, or the page budget ran out) or not at all (`unavailable`).
 */
export const BuildSyncRevision = z
  .object({
    revision: z.string(),
    pullRequestIds: z.array(Uuid),
    runs: z.number().int().nonnegative(),
    coverage: z.enum(['complete', 'partial', 'unavailable']),
    pages: z.number().int().nonnegative(),
    reason: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'BuildSyncRevision' });
/**
 * `none`: every inspected revision was read completely and GitHub listed no run for any of them;
 * `incomplete`: no run was found, but at least one revision was not read completely, so absence
 * is not established.
 */
export const BuildSyncOutcome = z.enum(['runs_found', 'none', 'incomplete']);
/** What revisions are inspected: discovery is limited to recent tracked pull requests. */
export const BUILD_SYNC_SCOPE =
  'Inspected revisions are the head and merge commits of the 20 most recently tracked pull requests of the repository; runs of other commits are not read.';
/** A recorded build sync of one repository: what it inspected and how completely. */
export const BuildSync = z
  .object({
    id: Uuid,
    repositoryId: Uuid,
    result: BuildSyncOutcome,
    revisions: z.array(BuildSyncRevision),
    recorded: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    syncedBy: Uuid,
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'BuildSync' });
export const BuildList = z
  .object({
    items: z.array(Build),
    /** The latest build sync of each repository of the application, newest first. */
    syncs: z.array(BuildSync),
    /** Which revisions a sync inspects. */
    syncScope: z.string(),
  })
  .strict()
  .meta({ id: 'BuildList' });

/** Result of reading GitHub Actions workflow runs for recent pull request heads. */
export const BuildSyncResult = z
  .object({
    repositoryId: Uuid,
    syncId: Uuid,
    result: BuildSyncOutcome,
    revisions: z.array(BuildSyncRevision),
    /** Which revisions were inspected, and why only those. */
    scope: z.string(),
    recorded: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    builds: z.array(Build),
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'BuildSyncResult' });

// ------------------------------------------------------------------ CI history (ADR-0091)
/**
 * How completely GitHub's run listing of the revision was read by a CI history load — the
 * revision-list coverage, reported apart from the attempt-history coverage below.
 */
export const CiHistoryListing = z
  .object({
    coverage: z.enum(['complete', 'partial', 'unavailable']),
    pages: z.number().int().nonnegative(),
    /** Runs the listing showed (each at its latest attempt). */
    runs: z.number().int().nonnegative(),
    reason: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'CiHistoryListing' });
/**
 * One run attempt a CI history load looked for. `fetched`: read through GitHub's per-attempt
 * lookup and recorded; `listed`: the latest attempt, as the run listing showed it;
 * `already_recorded`: a build already exists; `missing` (GitHub has no such attempt any more),
 * `refused` (GitHub refused the lookup) and `mismatch` (the answer named another run, attempt,
 * revision or repository) are visible gaps, never builds; `not_read`: the request budget, a rate
 * limit or an outage stopped the load first — loading again resumes there.
 */
export const CiHistoryAttempt = z
  .object({
    runId: z.string(),
    attempt: z.number().int().positive(),
    outcome: z.enum([
      'fetched',
      'listed',
      'already_recorded',
      'missing',
      'refused',
      'mismatch',
      'not_read',
    ]),
    buildId: Uuid.nullable(),
    reason: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'CiHistoryAttempt' });
/**
 * `complete`: every attempt of every discovered run is a build; `gaps`: some attempts are
 * missing, refused or mismatched (shown, not inferred); `budget_exhausted` / `interrupted`: some
 * attempts were not read (request budget; rate limit, outage or credential) — load again to
 * resume.
 */
export const CiHistoryResult = z.enum(['complete', 'gaps', 'budget_exhausted', 'interrupted']);
export const CiHistoryLoad = z
  .object({
    id: Uuid,
    repositoryId: Uuid,
    revision: z.string(),
    buildId: Uuid.nullable(),
    deploymentId: Uuid.nullable(),
    result: CiHistoryResult,
    listing: CiHistoryListing,
    attempts: z.array(CiHistoryAttempt),
    /** GitHub requests this load made (listing pages and per-attempt lookups). */
    requests: z.number().int().nonnegative(),
    recorded: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    loadedBy: Uuid,
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'CiHistoryLoad' });
/** A CI history load with the builds now recorded at its revision (newest first). */
export const CiHistoryLoadResult = CiHistoryLoad.extend({ builds: z.array(Build) })
  .strict()
  .meta({ id: 'CiHistoryLoadResult' });
/** The latest CI history load of each revision of an application (newest first, at most 50). */
export const CiHistoryLoadList = z
  .object({ items: z.array(CiHistoryLoad) })
  .strict()
  .meta({ id: 'CiHistoryLoadList' });

// ------------------------------------------------------------------ deployments
/**
 * Which recorded build an artifact came from (ADR-0087): two builds of one revision can produce
 * the same digest from different runs or repositories, so the build is shown beside the digest.
 */
export const BuildIdentity = z
  .object({
    buildId: Uuid,
    artifactId: Uuid,
    repositoryId: Uuid,
    source: z.enum(['github_actions', 'manual', 'api']),
    name: z.string().nullable(),
    externalId: z.string().nullable(),
    runAttempt: z.number().int().positive().nullable(),
    finishedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'BuildIdentity' });
/**
 * One of several recorded artifacts a revision-and-digest deployment request matches (problem
 * `artifact_ambiguous`, ADR-0087): send its `artifactId` to choose it.
 */
export const ArtifactChoice = BuildIdentity.extend({
  revision: CommitSha,
  artifactDigest: ArtifactDigest,
}).meta({ id: 'ArtifactChoice' });
/**
 * A deployment request. A forward deployment names the exact recorded artifact (`artifactId`,
 * ADR-0087): build, repository, revision and digest are taken from it (if revision or digest are
 * sent too, they must match it). Revision and digest alone still work when exactly one succeeded
 * build artifact of the application matches; several matches are refused (409
 * `artifact_ambiguous`, listing the choices). A rollback names the live deployment it replaces
 * (`rollsBackDeploymentId`) and the earlier deployment it restores (`restoresDeploymentId`,
 * ADR-0078); revision and digest are then taken from the restored deployment (if sent, they must
 * match it). A rollback sent with revision and digest only resolves to the most recent earlier
 * deployment that ran exactly that artifact there, or is refused.
 */
export const DeploymentCreate = z
  .object({
    environment: Environment,
    /** The exact built artifact a forward deployment deploys (not with a rollback). */
    artifactId: Uuid.optional(),
    revision: CommitSha.optional(),
    artifactDigest: ArtifactDigest.optional(),
    /** A succeeded deployment in the same environment this one rolls back. */
    rollsBackDeploymentId: Uuid.optional(),
    /** The earlier deployment, in the same environment, a rollback restores exactly. */
    restoresDeploymentId: Uuid.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.restoresDeploymentId && !v.rollsBackDeploymentId)
      ctx.addIssue({
        code: 'custom',
        path: ['restoresDeploymentId'],
        message: 'Only a rollback (rollsBackDeploymentId) restores an earlier deployment.',
      });
    if (v.artifactId && v.rollsBackDeploymentId)
      ctx.addIssue({
        code: 'custom',
        path: ['artifactId'],
        message:
          'A rollback restores an earlier deployment (restoresDeploymentId), not an artifact.',
      });
    if (!v.restoresDeploymentId && !v.artifactId)
      for (const k of ['revision', 'artifactDigest'] as const)
        if (!v[k])
          ctx.addIssue({
            code: 'custom',
            path: [k],
            message: `${k} is required unless artifactId (or, for a rollback, restoresDeploymentId) is given.`,
          });
  })
  .meta({ id: 'DeploymentCreate' });
/**
 * Re-points a requested deployment at another built artifact (invalidates approvals): the exact
 * `artifactId`, or a revision and digest that match exactly one (ADR-0087). A rollback is
 * re-pointed only at another earlier deployment it restores: `restoresDeploymentId`, or a
 * revision and digest that resolve to one exactly (ADR-0078).
 */
export const DeploymentUpdate = z
  .object({
    artifactId: Uuid.optional(),
    revision: CommitSha.optional(),
    artifactDigest: ArtifactDigest.optional(),
    restoresDeploymentId: Uuid.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.artifactId && v.restoresDeploymentId)
      ctx.addIssue({
        code: 'custom',
        path: ['artifactId'],
        message: 'Send artifactId or restoresDeploymentId, not both.',
      });
    if (v.restoresDeploymentId || v.artifactId) return;
    for (const k of ['revision', 'artifactDigest'] as const)
      if (!v[k])
        ctx.addIssue({
          code: 'custom',
          path: [k],
          message: `${k} is required unless restoresDeploymentId is given.`,
        });
  })
  .meta({ id: 'DeploymentUpdate' });
/** The outcome the deploying pipeline reports for an in-progress deployment. */
export const DeploymentReport = z
  .object({
    outcome: z.enum(['succeeded', 'failed']),
    detail: Detail.optional(),
    environmentUrl: HttpUrl.optional(),
    logUrl: HttpUrl.optional(),
  })
  .strict()
  .meta({ id: 'DeploymentReport' });
/** Ends a stuck promotion locally (no provider status is written). Owners and admins. */
export const DeploymentAbandon = z
  .object({ reason: Detail })
  .strict()
  .meta({ id: 'DeploymentAbandon' });
export const DeploymentQuery = z
  .object({
    environment: Environment.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

export const Deployment = z
  .object({
    id: Uuid,
    companyId: Uuid,
    applicationId: Uuid,
    environment: Environment,
    repositoryId: Uuid,
    buildId: Uuid,
    artifactId: Uuid,
    revision: z.string(),
    artifactDigest: z.string(),
    status: DeploymentStatus,
    /** Whether promoting to this environment needs an approved `deployment.promote` request. */
    requiresApproval: z.boolean(),
    approvalRequestId: Uuid.nullable(),
    /** github: recorded as a GitHub Deployment; none: recorded in the platform only. */
    provider: DeploymentProvider.nullable(),
    externalId: z.string().nullable(),
    externalUrl: z.string().nullable(),
    environmentUrl: z.string().nullable(),
    logUrl: z.string().nullable(),
    statusDetail: z.string().nullable(),
    rollsBackDeploymentId: Uuid.nullable(),
    /**
     * The earlier deployment a rollback restores exactly (ADR-0078). Null on a rollback requested
     * before that binding existed and not resolvable to one deployment: it must be re-pointed
     * (PATCH with restoresDeploymentId) before it can be promoted.
     */
    restoresDeploymentId: Uuid.nullable(),
    /**
     * The verified staging deployment this forward production deployment promotes (ADR-0085), and
     * that deployment's deciding post-release check when it was bound. Null otherwise.
     */
    stagingDeploymentId: Uuid.nullable(),
    stagingCheckId: Uuid.nullable(),
    requestedBy: Uuid,
    promotedBy: Uuid.nullable(),
    startedAt: Timestamp.nullable(),
    finishedAt: Timestamp.nullable(),
    version: z.number().int().positive(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Deployment' });
export const DeploymentList = z
  .object({ items: z.array(Deployment) })
  .strict()
  .meta({ id: 'DeploymentList' });
/**
 * An earlier deployment a rollback can restore (ADR-0078, ADR-0087): its exact revision, digest
 * and the build that produced the artifact. `sameRevision`: it ran the revision of the deployment
 * being replaced, with another artifact digest.
 */
export const RollbackTarget = z
  .object({
    deploymentId: Uuid,
    revision: CommitSha,
    artifactDigest: ArtifactDigest,
    finishedAt: Timestamp,
    build: BuildIdentity,
    sameRevision: z.boolean(),
  })
  .strict()
  .meta({ id: 'RollbackTarget' });
/** The live deployment a rollback replaces, with the build of its artifact (ADR-0087). */
export const RollbackReplaced = z
  .object({
    deploymentId: Uuid,
    revision: CommitSha,
    artifactDigest: ArtifactDigest,
    build: BuildIdentity,
  })
  .strict()
  .meta({ id: 'RollbackReplaced' });
/**
 * The earlier deployments a requested rollback can restore (ADR-0078, ADR-0087): those of its
 * application and environment that went live before the deployment it replaces with another
 * artifact (another revision, or the same revision with another digest), latest first, one per
 * artifact. `replaces` is the deployment it replaces. `unavailable` says why there is no choice.
 */
export const DeploymentRestoreCandidates = z
  .object({
    items: z.array(RollbackTarget),
    replaces: RollbackReplaced.nullable(),
    unavailable: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'DeploymentRestoreCandidates' });

// ------------------------------------------------------------------ trace (LIF-009)
/** A link in the trace: known, or explicitly unknown with the reason (never guessed). */
export function traceLink<T extends z.ZodType>(value: T) {
  return z.discriminatedUnion('status', [
    z.object({ status: z.literal('known'), value }).strict(),
    z.object({ status: z.literal('unknown'), reason: z.string() }).strict(),
  ]);
}

const TraceEvidence = z
  .object({
    id: Uuid,
    subjectType: z.string(),
    subjectId: Uuid,
    evidenceType: z.string(),
    origin: z.string(),
    artifactUri: z.string().nullable(),
    contentSha256: z.string().nullable(),
    observedAt: Timestamp,
    /** The commit the evidence describes, where it names one (e.g. a check run's head). */
    revision: z.string().nullable(),
    /** Whether that commit is the deployed revision; evidence is never filtered out. */
    revisionMatch: z.enum(['deployed_revision', 'different_revision', 'unknown']),
  })
  .strict();

const TraceDesign = z
  .object({
    briefId: Uuid,
    title: z.string(),
    status: z.enum(['exploring', 'approved']),
    /** The brief's record version: its design revision. */
    version: z.number().int(),
    approvedConcept: traceLink(
      z
        .object({
          id: Uuid,
          title: z.string(),
          prototypeArtifactId: Uuid,
          authorType: z.enum(['human', 'agent']),
        })
        .strict(),
    ),
  })
  .strict();

const TraceTask = z
  .object({
    id: Uuid,
    projectId: Uuid,
    title: z.string(),
    state: z.string(),
    evidence: z.array(TraceEvidence),
    /** Evidence of a test or check (ci_check, contract_test, consumer_test, provider_test). */
    tests: z.array(TraceEvidence),
    design: traceLink(TraceDesign),
  })
  .strict();

// ADR-0071 (the same values as ChecksStatus / ChecksCompleteness in engineering.ts, which
// imports this module).
const ChecksStatus = z.enum(['unknown', 'pending', 'success', 'failure', 'neutral', 'incomplete']);
const ChecksCompleteness = z.enum(['complete', 'truncated', 'unavailable']);

const TracePullRequest = z
  .object({
    id: Uuid,
    number: z.number().int(),
    url: z.string(),
    state: z.enum(['open', 'closed', 'merged']),
    headSha: z.string(),
    mergeCommitSha: z.string().nullable(),
    /** How the pull request was matched to the revision. */
    matchedBy: z.enum(['head_sha', 'merge_commit_sha']),
    checksStatus: z.string(),
    /** Coverage of the last check read (ADR-0071); null while never read. */
    checksCompleteness: ChecksCompleteness.nullable(),
    task: TraceTask,
  })
  .strict();

// ------------------------------------------------------------------ post-release verification
/**
 * Post-release verification of a deployment (ADR-0064). `unknown` unless a person recorded a
 * post-release check: a succeeded deployment is never treated as verified because time passed.
 */
// Built from the domain lists, not signals.ts: signals → engineering → releases would be a cycle.
const SignalKind = z.enum(SIGNAL_KINDS);
const Severity = z.enum(SEVERITIES);
const SignalStatus = z.enum(SIGNAL_STATUSES);
const ChangeStatus = z.enum(CHANGE_STATUSES);
export const DeploymentVerificationStatus = z.enum(['verified', 'failed', 'unknown']);
export const DeploymentVerificationSummary = z
  .object({
    status: DeploymentVerificationStatus,
    /** The uncorrected check with the latest observation time; null when unknown. */
    checkId: Uuid.nullable(),
    observedAt: Timestamp.nullable(),
    /** Why the status is what it is, in words. */
    reason: z.string(),
  })
  .strict()
  .meta({ id: 'DeploymentVerificationSummary' });

/** Link a signal or a remediation change record to the exact deployment meant to fix it. */
export const DeploymentVerificationLinkCreate = z
  .object({
    signalId: Uuid.optional(),
    changeRecordId: Uuid.optional(),
    note: z.string().trim().min(1).max(2000).optional(),
  })
  .strict()
  .refine((v) => (v.signalId === undefined) !== (v.changeRecordId === undefined), {
    message: 'name exactly one of signalId or changeRecordId',
    path: ['signalId'],
  })
  .meta({ id: 'DeploymentVerificationLinkCreate' });

/**
 * Withdraw a verification link that was wrong (ADR-0068). The link stays as history; a withdrawn
 * link no longer says what the deployment is meant to fix and its evidence is not citable.
 */
export const DeploymentVerificationLinkWithdraw = z
  .object({ reason: z.string().trim().min(1).max(2000) })
  .strict()
  .meta({ id: 'DeploymentVerificationLinkWithdraw' });

/**
 * Names one invalidation of a production deployment's bound staging evidence (ADR-0089): the
 * staging deployment, then what invalidated it — a later deciding `check`, a link `withdrawal`
 * (by link id), or the staging deployment's `status`.
 */
export const StagingInvalidationKey = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(check|withdrawal|status):[0-9a-z_-]{1,64}$/,
  )
  .meta({ id: 'StagingInvalidationKey' });

/** One post-release check. A correction names the check it corrects (`correctsId`). */
export const DeploymentCheckCreate = z
  .object({
    /** What was checked, e.g. "Error rate on /checkout under 0.1% for 30 minutes". */
    checked: z.string().trim().min(1).max(2000),
    /** When the observation was made: after the deployment finished, not in the future. */
    observedAt: Timestamp,
    outcome: z.enum(['verified', 'failed']),
    /** Evidence records of change records linked to this deployment. */
    evidenceIds: z.array(Uuid).max(10).default([]),
    evidenceUrls: z.array(HttpUrl).max(10).default([]),
    correctsId: Uuid.optional(),
    /**
     * On a production deployment: the current invalidation of its bound staging evidence this
     * check addresses (`StagingEvidence.invalidation.key`, ADR-0089). Only the current one is
     * accepted, so a check never acknowledges a later invalidation.
     */
    addressesStagingInvalidation: StagingInvalidationKey.optional(),
  })
  .strict()
  .meta({ id: 'DeploymentCheckCreate' });

const LinkedSignal = z
  .object({
    type: z.literal('signal'),
    id: Uuid,
    kind: SignalKind,
    severity: Severity,
    /** Untrusted reporter text: shown escaped. */
    title: z.string(),
    status: SignalStatus,
    environment: Environment.nullable(),
    receivedAt: Timestamp,
    /** The verified change record the signal was closed with (incident closure rules). */
    closingChangeRecordId: Uuid.nullable(),
    /** Remediation change records of this signal (candidates to link to the deployment). */
    changeRecords: z.array(
      z.object({ id: Uuid, summary: z.string(), status: ChangeStatus }).strict(),
    ),
  })
  .strict();
const LinkedChange = z
  .object({
    type: z.literal('change_record'),
    id: Uuid,
    taskId: Uuid,
    signalId: Uuid.nullable(),
    summary: z.string(),
    status: ChangeStatus,
    /** Evidence records of this change record (citable by a check of this deployment). */
    evidenceIds: z.array(Uuid),
  })
  .strict();
export const DeploymentVerificationLink = z
  .object({
    id: Uuid,
    deploymentId: Uuid,
    target: z.discriminatedUnion('type', [LinkedSignal, LinkedChange]),
    note: z.string().nullable(),
    linkedBy: Uuid,
    createdAt: Timestamp,
    /** Set once the link is withdrawn (ADR-0068): it then stays only as history. */
    withdrawal: z
      .object({ reason: z.string(), withdrawnBy: Uuid, withdrawnAt: Timestamp })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'DeploymentVerificationLink' });
const TaskState = z.enum(TASK_STATES);
/** One recovery action on a failed check (ADR-0076). Immutable; `active` is read live. */
export const DeploymentCheckResponse = z
  .object({
    id: Uuid,
    checkId: Uuid,
    kind: z.enum(['remediation_task', 'rollback']),
    task: z.object({ id: Uuid, title: z.string(), state: TaskState }).strict().nullable(),
    rollback: z
      .object({
        deploymentId: Uuid,
        revision: CommitSha,
        artifactDigest: ArtifactDigest,
        status: DeploymentStatus,
        /** The latest deployment.promote request for it that is pending or approved, if any. */
        approvalRequestId: Uuid.nullable(),
      })
      .strict()
      .nullable(),
    note: z.string().nullable(),
    /** False once the task is cancelled or the rollback failed: it no longer answers the check. */
    active: z.boolean(),
    respondedBy: Uuid,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DeploymentCheckResponse' });
export const DeploymentCheck = z
  .object({
    id: Uuid,
    deploymentId: Uuid,
    checked: z.string(),
    observedAt: Timestamp,
    outcome: z.enum(['verified', 'failed']),
    evidenceIds: z.array(Uuid),
    evidenceUrls: z.array(z.string()),
    correctsId: Uuid.nullable(),
    /** The later check that corrects this one; a corrected check no longer counts. */
    correctedById: Uuid.nullable(),
    /**
     * Withdrawn links whose change record's evidence this check cites (ADR-0068): the check
     * relied on a withdrawn link and no longer decides the status until it is corrected.
     */
    reliesOnWithdrawnLinkIds: z.array(Uuid),
    /** Recovery actions recorded on this (failed) check, oldest first (ADR-0076). */
    responses: z.array(DeploymentCheckResponse),
    /** The staging invalidation this production check addresses (ADR-0089), if any. */
    addressesStagingInvalidation: z.string().nullable(),
    recordedBy: Uuid,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DeploymentCheck' });

/**
 * The recovery of a deployment whose deciding post-release check failed (ADR-0076): who should
 * act is the work queue's routing; what they can do is link a remediation task or request a
 * rollback to an earlier successful release (revision and artifact). A rollback request is an
 * ordinary requested deployment: promoting it keeps its own deployment.promote approval.
 */
export const DeploymentRecovery = z
  .object({
    /** The failed check that decides the deployment's status. */
    checkId: Uuid,
    /**
     * `needed`: nothing answers the check yet; `rollback_unapproved`: a rollback is requested but
     * no promotion approval is asked for or granted yet; `in_hand`: a remediation task or a
     * rollback under way answers it.
     */
    state: z.enum(['needed', 'rollback_unapproved', 'in_hand']),
    reason: z.string(),
    /**
     * Earlier releases of this application and environment it can roll back to, latest first:
     * another revision, or the same revision with another artifact digest (ADR-0087).
     */
    rollbackTargets: z.array(RollbackTarget),
    /** The build that produced this deployment's artifact (compared with each target's). */
    liveBuild: BuildIdentity,
    /** Why no rollback can be requested now; null when targets are offered. */
    rollbackUnavailable: z.string().nullable(),
    /** Open tasks of the application's owning project and of linked change records. */
    taskCandidates: z
      .array(z.object({ id: Uuid, title: z.string(), state: TaskState }).strict())
      .max(50),
  })
  .strict()
  .meta({ id: 'DeploymentRecovery' });

/** Link a remediation task to the deciding failed check of a deployment (ADR-0076). */
export const DeploymentCheckRemediationCreate = z
  .object({ taskId: Uuid, note: z.string().trim().min(1).max(2000).optional() })
  .strict()
  .meta({ id: 'DeploymentCheckRemediationCreate' });
/**
 * Request a rollback from the deciding failed check: back to an earlier successful deployment of
 * the same application and environment, at its exact revision and artifact. Creates a requested
 * deployment only; it is promoted like any other (gated environments need approval).
 */
export const DeploymentCheckRollbackCreate = z
  .object({ targetDeploymentId: Uuid, note: z.string().trim().min(1).max(2000).optional() })
  .strict()
  .meta({ id: 'DeploymentCheckRollbackCreate' });
const NearbySignal = z
  .object({
    id: Uuid,
    kind: SignalKind,
    severity: Severity,
    title: z.string(),
    status: SignalStatus,
    environment: Environment.nullable(),
    receivedAt: Timestamp,
  })
  .strict();
export const DeploymentVerification = z
  .object({
    deploymentId: Uuid,
    summary: DeploymentVerificationSummary,
    links: z.array(DeploymentVerificationLink),
    /** Newest observation first. */
    checks: z.array(DeploymentCheck),
    /** Set while the deciding check failed and the deployment is live (ADR-0076). */
    recovery: DeploymentRecovery.nullable(),
    /**
     * Unlinked signals of the same application (and environment, or none reported) received in
     * the window around the deployment. Context only: they are not linked and say nothing about
     * whether the deployment caused or fixed them.
     */
    nearbySignals: z
      .object({
        from: Timestamp,
        to: Timestamp,
        items: z.array(NearbySignal),
        /** True when more signals matched than are listed. */
        truncated: z.boolean(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'DeploymentVerification' });

/**
 * Staging evidence for production (ADR-0085). On a staging deployment: whether it is verified
 * evidence now (it succeeded and its deciding post-release check is `verified`, not relying on a
 * withdrawn link), that check, and the production deployments requested from it. On a production
 * deployment: whether its application requires the evidence, which staging deployment and check
 * it is bound to, and whether that evidence still holds (`holds` null when there is none).
 */
export const StagingInvalidation = z
  .object({
    key: StagingInvalidationKey,
    cause: z.enum(['check_superseded', 'link_withdrawn', 'staging_not_live']),
    reason: z.string(),
    /** When the evidence stopped holding (the later check, the withdrawal, the status change). */
    since: Timestamp,
    /** The staging check that decides now, when a later one superseded the bound one. */
    decidingCheckId: Uuid.nullable(),
    /** The production check recorded to address exactly this invalidation, if any. */
    addressedByCheckId: Uuid.nullable(),
  })
  .strict()
  .meta({ id: 'StagingInvalidation' });
export const StagingEvidence = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('staging'),
        eligible: z.boolean(),
        reason: z.string(),
        checkId: Uuid.nullable(),
        productionDeployments: z.array(
          z
            .object({
              deploymentId: Uuid,
              status: DeploymentStatus,
              checkId: Uuid,
              createdAt: Timestamp,
            })
            .strict(),
        ),
      })
      .strict(),
    z
      .object({
        kind: z.literal('production'),
        required: z.boolean(),
        stagingDeploymentId: Uuid.nullable(),
        checkId: Uuid.nullable(),
        holds: z.boolean().nullable(),
        reason: z.string(),
        /**
         * Why the bound evidence no longer holds, as one identifiable invalidation (ADR-0089):
         * null while it holds or when there is none. The promotion's own evidence (staging
         * deployment and check above) stays as it was recorded.
         */
        invalidation: StagingInvalidation.nullable(),
      })
      .strict(),
  ])
  .nullable()
  .meta({ id: 'StagingEvidence' });

/** Promotes a verified staging deployment's exact artifact: no fields, all derived from it. */
export const StagingPromotionCreate = z.object({}).strict().meta({ id: 'StagingPromotionCreate' });

/** The application's release policy (ADR-0085); version 0 while none is stored (off). */
export const ApplicationReleasePolicy = z
  .object({
    applicationId: Uuid,
    /** Forward production releases need a verified staging deployment of the exact artifact. */
    requireVerifiedStaging: z.boolean(),
    version: z.number().int().nonnegative(),
    updatedBy: Uuid.nullable(),
    updatedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'ApplicationReleasePolicy' });
export const ApplicationReleasePolicyUpdate = z
  .object({ requireVerifiedStaging: z.boolean() })
  .strict()
  .meta({ id: 'ApplicationReleasePolicyUpdate' });

/**
 * How the platform reads a GitHub deployment's outcome without a person (ADR-0089): a
 * `deployment_status` delivery prompts a read, and a periodic catch-up reads in-progress
 * deployments a delivery never reached. The last read, why it ran, and any retryable failure.
 */
export const DeploymentStatusReads = z
  .object({
    lastReadAt: Timestamp.nullable(),
    trigger: z.enum(['webhook', 'catch_up']).nullable(),
    result: z.enum(['in_progress', 'finished', 'already_finished', 'failed']).nullable(),
    /** What GitHub reported, or why the read failed (value-free). */
    detail: z.string().nullable(),
    consecutiveFailures: z.number().int().nonnegative(),
    /** A delivery asked for a read that has not been taken yet. */
    prompted: z.boolean(),
    /** When the next automatic read is due; null once the deployment is no longer in progress. */
    nextReadAt: Timestamp.nullable(),
  })
  .strict()
  .nullable()
  .meta({ id: 'DeploymentStatusReads' });

export const DeploymentTrace = z
  .object({
    deployment: Deployment,
    /** The built artifact, from the `deployed_as` relation (or the request record before promotion). */
    artifact: traceLink(
      z
        .object({
          id: Uuid,
          name: z.string(),
          digest: z.string(),
          kind: ArtifactKind,
          uri: z.string().nullable(),
          via: z.enum(['deployed_as', 'deployment_record']),
          build: z
            .object({
              id: Uuid,
              source: z.string(),
              status: BuildStatus,
              externalId: z.string().nullable(),
              url: z.string().nullable(),
            })
            .strict(),
        })
        .strict(),
    ),
    /** The repository the artifact was built from (`built_from`). */
    repository: traceLink(
      z
        .object({
          id: Uuid,
          provider: z.enum(['github', 'local_git']),
          ownerName: z.string(),
          repoName: z.string(),
        })
        .strict(),
    ),
    revision: z.string(),
    pullRequests: traceLink(z.array(TracePullRequest)),
    /** How pull requests were matched; containment in a range is not computed. */
    coverage: z.string(),
    /** Post-release verification: linked signals and changes, checks, nearby signals. */
    verification: DeploymentVerification,
    /** Staging evidence for production (ADR-0085); null for other environments. */
    stagingEvidence: StagingEvidence,
    /** The platform's own reads of a GitHub deployment's status (ADR-0089); null otherwise. */
    statusReads: DeploymentStatusReads,
  })
  .strict()
  .meta({ id: 'DeploymentTrace' });

// ------------------------------------------------------------------ release overview (Portfolio)
/** The live (last succeeded) deployment of one application in one environment. */
const ReleaseSuccess = z
  .object({
    deploymentId: Uuid,
    revision: z.string(),
    /** The first 12 characters of the revision, for display. */
    shortRevision: z.string(),
    /** github: the outcome came from the GitHub Deployment; platform: reported to the platform. */
    outcomeSource: z.enum(['github', 'platform']),
    finishedAt: Timestamp.nullable(),
    /** When the record last changed (the outcome was recorded). */
    recordedAt: Timestamp,
    /** Post-release verification of this deployment; `unknown` without a recorded check. */
    verification: DeploymentVerificationSummary,
  })
  .strict();
/** The most recent deployment attempt, when it is not the live one (e.g. a failed promotion). */
const ReleaseAttempt = z
  .object({
    deploymentId: Uuid,
    revision: z.string(),
    shortRevision: z.string(),
    status: DeploymentStatus,
    /** When the attempt last changed state. */
    updatedAt: Timestamp,
  })
  .strict();
export const EnvironmentRelease = z
  .object({
    /** Known only when a succeeded deployment is recorded; never inferred from attempts. */
    lastSuccess: traceLink(ReleaseSuccess),
    /** Null when nothing was attempted or the latest attempt is the live deployment. */
    latestAttempt: ReleaseAttempt.nullable(),
  })
  .strict()
  .meta({ id: 'EnvironmentRelease' });
export const ReleaseOverviewItem = z
  .object({
    applicationId: Uuid,
    name: z.string(),
    staging: EnvironmentRelease,
    production: EnvironmentRelease,
  })
  .strict()
  .meta({ id: 'ReleaseOverviewItem' });
/** Release status per application of a company, paged by application (registration order). */
export const ReleaseOverviewPage = z
  .object({ items: z.array(ReleaseOverviewItem), nextCursor: z.string().nullable() })
  .strict()
  .meta({ id: 'ReleaseOverviewPage' });

// ------------------------------------------------------------------ compare (release candidate)
export const DeploymentCompareQuery = z
  .object({
    /** The deployment to compare against; defaults to the live deployment of the environment. */
    baseDeploymentId: Uuid.optional(),
  })
  .strict();

const CompareSide = z
  .object({
    deploymentId: Uuid,
    environment: Environment,
    status: DeploymentStatus,
    revision: z.string(),
    repositoryId: Uuid,
    finishedAt: Timestamp.nullable(),
  })
  .strict();

const ComparedPullRequest = z
  .object({
    id: Uuid,
    number: z.number().int(),
    url: z.string(),
    state: z.enum(['open', 'closed', 'merged']),
    headSha: z.string(),
    mergeCommitSha: z.string().nullable(),
    /** Which of the pull request's recorded commits is one of the range's commits. */
    matchedBy: z.enum(['merge_commit_sha', 'head_sha']),
    checksStatus: ChecksStatus,
    /** Coverage of the last check read (ADR-0071); null while never read. */
    checksCompleteness: ChecksCompleteness.nullable(),
    checks: z.array(
      z
        .object({
          id: z.string().nullable(),
          name: z.string(),
          status: z.string(),
          conclusion: z.string().nullable(),
          url: z.string().nullable(),
        })
        .strict(),
    ),
    observedAt: Timestamp,
    task: z.object({ id: Uuid, projectId: Uuid, title: z.string(), state: z.string() }).strict(),
  })
  .strict();

/**
 * What a deployment contains that its base does not: the commit range `base..head` as the
 * repository provider computed it (bounded), and the tracked pull requests (with their tasks and
 * checks) whose head or merge commit is exactly one of the range's commits. Every gap is an
 * explicit flag; an unknown range is never shown as an empty one.
 */
export const DeploymentComparison = z
  .object({
    head: CompareSide,
    /** Null when no base was named and the environment has no live deployment. */
    base: CompareSide.nullable(),
    /** explicit: the caller named the base; environment_live: the environment's live deployment. */
    baseSelection: z.enum(['explicit', 'environment_live']),
    range: traceLink(
      z
        .object({
          /** ahead, behind (head is older: a rollback), identical, or diverged. */
          status: z.enum(['ahead', 'behind', 'identical', 'diverged']),
          aheadBy: z.number().int().min(0),
          behindBy: z.number().int().min(0),
          mergeBaseSha: z.string().nullable(),
          /** The listed commits of base..head (at most 250). */
          commits: z.array(z.string()),
        })
        .strict(),
    ),
    pullRequests: traceLink(z.array(ComparedPullRequest)),
    coverage: z
      .object({
        /** The base has commits the head does not (behind or diverged): they leave with this release. */
        divergentHistory: z.boolean(),
        /** The range holds more commits than were listed; pull requests may be missing. */
        truncated: z.boolean(),
        /** The provider could not be reached or failed; nothing about the range is known. */
        providerUnavailable: z.boolean(),
        /** No base deployment to compare with. */
        noBase: z.boolean(),
        /** The two deployments were built from different repositories. */
        differentRepositories: z.boolean(),
      })
      .strict(),
    /** How pull requests are matched, in words. */
    note: z.string(),
  })
  .strict()
  .meta({ id: 'DeploymentComparison' });
