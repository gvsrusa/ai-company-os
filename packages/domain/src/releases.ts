/**
 * Builds, built artifacts and deployments (PRD LIF-009, OPS-003; ADR-0038). Mirrored by CHECK
 * constraints and the deployment state-machine trigger in migration 0019.
 */
export const DEPLOYMENT_ENVIRONMENTS = ['development', 'staging', 'production'] as const;
export type DeploymentEnvironment = (typeof DEPLOYMENT_ENVIRONMENTS)[number];

/** Environments whose promotion needs an approved `deployment.promote` request by default. */
export const DEFAULT_GATED_ENVIRONMENTS: readonly DeploymentEnvironment[] = Object.freeze([
  'production',
]);

export const BUILD_SOURCES = ['github_actions', 'manual', 'api'] as const;
export type BuildSource = (typeof BUILD_SOURCES)[number];

export const BUILD_STATUSES = [
  'queued',
  'in_progress',
  'succeeded',
  'failed',
  'cancelled',
] as const;
export type BuildStatus = (typeof BUILD_STATUSES)[number];
export const TERMINAL_BUILD_STATUSES: readonly BuildStatus[] = ['succeeded', 'failed', 'cancelled'];

export const ARTIFACT_KINDS = ['container', 'package', 'bundle'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export const DEPLOYMENT_STATUSES = [
  'requested',
  'approved',
  'in_progress',
  'succeeded',
  'failed',
  'rolled_back',
] as const;
export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

/**
 * Allowed deployment transitions (also enforced by a trigger). `rolled_back` is reached only when
 * a later deployment that rolls this one back succeeds.
 */
export const DEPLOYMENT_TRANSITIONS: Readonly<
  Record<DeploymentStatus, readonly DeploymentStatus[]>
> = {
  requested: ['approved'],
  approved: ['in_progress'],
  in_progress: ['succeeded', 'failed'],
  succeeded: ['rolled_back'],
  failed: [],
  rolled_back: [],
};

/** Where a deployment was recorded: GitHub Deployments, or nowhere outside the platform. */
export const DEPLOYMENT_PROVIDERS = ['github', 'none'] as const;
export type DeploymentProvider = (typeof DEPLOYMENT_PROVIDERS)[number];

/**
 * Maps a GitHub Actions workflow run (status, conclusion) to a build status. The provider's own
 * conclusion is kept beside it, so nothing is lost by the mapping.
 */
export function workflowRunStatus(status: string, conclusion: string | null): BuildStatus {
  if (status !== 'completed') return status === 'in_progress' ? 'in_progress' : 'queued';
  if (conclusion === 'success') return 'succeeded';
  if (conclusion === 'cancelled' || conclusion === 'skipped' || conclusion === 'stale')
    return 'cancelled';
  // failure, timed_out, startup_failure, action_required, neutral or anything new: not a success.
  return 'failed';
}

/** Maps the latest GitHub deployment status state to a deployment status (null: still running). */
export function githubDeploymentState(state: string): 'succeeded' | 'failed' | null {
  if (state === 'success') return 'succeeded';
  if (state === 'failure' || state === 'error') return 'failed';
  return null;
}
