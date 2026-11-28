import { z } from 'zod';
import {
  ARTIFACT_KINDS,
  BUILD_STATUSES,
  DEPLOYMENT_PROVIDERS,
  DEPLOYMENT_STATUSES,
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
export const BuildList = z
  .object({ items: z.array(Build) })
  .strict()
  .meta({ id: 'BuildList' });

/** Result of reading GitHub Actions workflow runs for recent pull request heads. */
export const BuildSyncResult = z
  .object({
    repositoryId: Uuid,
    /** `none`: GitHub reported no workflow run for any revision checked. */
    result: z.enum(['runs_found', 'none']),
    revisions: z.array(
      z
        .object({
          revision: z.string(),
          pullRequestIds: z.array(Uuid),
          runs: z.number().int().nonnegative(),
        })
        .strict(),
    ),
    recorded: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    builds: z.array(Build),
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'BuildSyncResult' });

// ------------------------------------------------------------------ deployments
export const DeploymentCreate = z
  .object({
    environment: Environment,
    revision: CommitSha,
    artifactDigest: ArtifactDigest,
    /** A succeeded deployment in the same environment this one rolls back. */
    rollsBackDeploymentId: Uuid.optional(),
  })
  .strict()
  .meta({ id: 'DeploymentCreate' });
/** Re-points a requested deployment at another built artifact (invalidates approvals). */
export const DeploymentUpdate = z
  .object({ revision: CommitSha, artifactDigest: ArtifactDigest })
  .strict()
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
    task: TraceTask,
  })
  .strict();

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
    checksStatus: z.enum(['unknown', 'pending', 'success', 'failure', 'neutral']),
    checks: z.array(
      z
        .object({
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
