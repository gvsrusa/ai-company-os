import type { z } from 'zod';
import type { RunReadinessReason } from '@aicos/contracts';
import { repositoryRowHref } from './setup-actions';

type Reason = z.infer<typeof RunReadinessReason>;

/**
 * ADR-0165: where a repository coding blocker is fixed. Local git: the project's repositories
 * (choose or register a GitHub one); otherwise the repository's own row, whose verify action
 * offers the company's active GitHub connections (or links to Integrations when there is none).
 */
export function repositoryFix(base: string, r: Reason): { href: string; label: string } | null {
  const repo = r.repository;
  if (!repo) return null;
  switch (r.code) {
    case 'repository_local_only':
      return {
        href: `${base}/a/${repo.applicationId}?tab=repositories#repos-h`,
        label: 'Open the project’s repositories',
      };
    case 'repository_unverified':
      return { href: repositoryRowHref(base, repo.applicationId, repo.id), label: 'Verify it' };
    case 'repository_connection_inactive':
    case 'repository_credential_missing':
      return {
        href: repositoryRowHref(base, repo.applicationId, repo.id),
        label: 'Verify through an active GitHub connection',
      };
    default:
      return null;
  }
}

/**
 * The fix link beside a blocking reason in the run form. It opens in a new tab, so the form keeps
 * the task and the employee chosen; "Check again" re-runs the preview when the founder is back.
 */
export function RepositoryFixLink({ base, reason }: { base: string; reason: Reason }) {
  const fix = repositoryFix(base, reason);
  if (!fix) return null;
  return (
    <>
      {' '}
      <a href={fix.href} target="_blank" rel="noopener">
        {fix.label}
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    </>
  );
}
