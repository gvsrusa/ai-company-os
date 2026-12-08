import { GitIndexAttempt, type FolderExplorerRoot } from '@aicos/contracts';
import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { Section, StatusBadge } from '@/components/bits';
import { api } from '@/server/api';
import { inspectGitAction } from './git-actions';
import { GitWorktreeReview } from './git-review';

const RECEIPT = {
  confirmed: { status: 'succeeded', text: 'Done' },
  refused: { status: 'revoked', text: 'Not changed' },
  reconciliation: { status: 'failed', text: 'Needs inspection' },
} as const;

const OUTCOME: Record<string, string> = {
  applied: 'Applied',
  partial: 'Partly applied',
  refused: 'Nothing changed',
  reconciliation: 'Needs inspection: the installation could not confirm what happened',
  expired: 'Expired before the installation answered',
  revoked: 'Cancelled: a grant, the folder or the installation changed',
};

const ACTION = { stage: 'Stage', unstage: 'Unstage', discard: 'Discard' } as const;

/**
 * Cowork 10c: review and change the index of one granted Git worktree. Inspecting reads only; a
 * reviewed change stages, unstages or discards exactly the selected paths of one worktree on the
 * folder's own installation, with one receipt per path. Nothing commits, pushes or moves a ref.
 */
export async function GitChanges({
  tenantId,
  companyId,
  projectId,
  roots,
  here,
  inspectionId,
  worktreeId,
  changeId,
  keep,
}: {
  tenantId: string;
  companyId: string;
  projectId: string;
  roots: FolderExplorerRoot[];
  here: string;
  inspectionId: string | undefined;
  worktreeId: string | undefined;
  changeId: string | undefined;
  keep: { action: string | undefined; paths: string[] };
}) {
  const active = roots.filter((r) => r.state === 'active');
  const load = (id: string) =>
    api(GitIndexAttempt, `/v1/git-index-attempts/${encodeURIComponent(id)}`, { tenantId });
  const [inspection, change] = await Promise.all([
    inspectionId ? load(inspectionId) : null,
    changeId ? load(changeId) : null,
  ]);
  return (
    <Section id="git-h" title="Git changes">
      {active.length === 0 ? (
        <p className="m-0 px-4 py-4 text-muted-foreground">
          No active folder is granted to this project.
        </p>
      ) : (
        <div className="px-4 py-4">
          <ActionForm
            id="inspect-git"
            action={inspectGitAction.bind(null, tenantId, companyId, projectId)}
            submit="Inspect Git worktrees"
            pending="Queuing…"
            fields={[
              {
                kind: 'select',
                name: 'rootHandle',
                label: 'Folder',
                options: active.map((r) => ({ value: r.rootHandle, label: r.label })),
                defaultValue:
                  (inspection?.ok ? inspection.data.rootHandle : active[0]?.rootHandle) ?? '',
              },
            ]}
          />
          <p className="m-0 mt-2 text-muted-foreground">
            Lists worktrees inside the folder, their branch, staged and unstaged changes. Inspecting
            changes nothing.
          </p>
        </div>
      )}
      {inspection &&
        (!inspection.ok ? (
          <p className="m-0 px-4 pb-4" role="alert">
            The inspection could not be loaded ({inspection.problem.title}).{' '}
            <Link href={`${here}#git-h`}>Start again</Link>
          </p>
        ) : (
          <Inspection
            tenantId={tenantId}
            companyId={companyId}
            projectId={projectId}
            here={here}
            attempt={inspection.data}
            worktreeId={worktreeId}
            change={change?.ok ? change.data : null}
            keep={keep}
          />
        ))}
    </Section>
  );
}

function Inspection({
  tenantId,
  companyId,
  projectId,
  here,
  attempt,
  worktreeId,
  change,
  keep,
}: {
  tenantId: string;
  companyId: string;
  projectId: string;
  here: string;
  attempt: GitIndexAttempt;
  worktreeId: string | undefined;
  change: GitIndexAttempt | null;
  keep: { action: string | undefined; paths: string[] };
}) {
  const link = (q: Record<string, string>) =>
    `${here}?${new URLSearchParams({ git: attempt.id, ...q })}#git-h`;
  if (attempt.kind !== 'inspect') return null;
  if (attempt.status === 'queued' || attempt.status === 'leased')
    return (
      <p className="m-0 border-t border-border px-4 py-3" role="status">
        {attempt.rootLabel}: the installation is inspecting. <Link href={link({})}>Refresh</Link> to
        see the worktrees.
      </p>
    );
  if (!attempt.inspection)
    return (
      <p className="m-0 border-t border-border px-4 py-3" role="status">
        {attempt.rootLabel} was not inspected:{' '}
        {attempt.reason ?? OUTCOME[attempt.outcome ?? ''] ?? attempt.status}.
      </p>
    );
  const trees = attempt.inspection.worktrees;
  if (trees.length === 0)
    return (
      <p className="m-0 border-t border-border px-4 py-3" role="status">
        No Git worktree was found in {attempt.rootLabel} (its top level and Git directory must be
        inside the folder, at most two levels down).
      </p>
    );
  const tree = trees.find((t) => t.id === worktreeId) ?? trees[0];
  if (!tree) return null;
  const staged = tree.entries.filter((e) => e.staged).length;
  const unstaged = tree.entries.filter((e) => e.unstaged).length;
  return (
    <div className="border-t border-border">
      <nav aria-label="Worktrees" className="px-4 pt-3">
        <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0">
          {trees.map((t) => (
            <li key={t.id}>
              <Link href={link({ wt: t.id })} aria-current={t.id === tree.id ? 'page' : undefined}>
                {t.path || attempt.rootLabel}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <div className="px-4 py-3">
        <h3 className="m-0 text-base font-medium [overflow-wrap:anywhere]">
          {tree.path || attempt.rootLabel}
        </h3>
        <p className="m-0 text-muted-foreground">
          {tree.head.state === 'unborn'
            ? `No commit yet${tree.head.branch ? ` on ${tree.head.branch}` : ''}`
            : tree.head.branch
              ? `Branch ${tree.head.branch}`
              : 'Detached HEAD'}
          {tree.head.oid && (
            <>
              {' '}
              at <span className="font-mono">{tree.head.oid.slice(0, 12)}</span>
            </>
          )}
          {` · ${staged} staged, ${unstaged} unstaged`}
          {tree.truncated && ' · more changes than can be listed'}
        </p>
      </div>
      <GitWorktreeReview
        key={`${attempt.id}-${tree.id}`}
        tenantId={tenantId}
        companyId={companyId}
        projectId={projectId}
        rootHandle={attempt.rootHandle}
        inspectionId={attempt.id}
        worktree={tree}
        availability={attempt.mutationAvailability}
        initial={tree.id === worktreeId ? keep : { action: undefined, paths: [] }}
        changeHref={`${here}?${new URLSearchParams({ git: attempt.id, wt: tree.id })}&change=`}
      />
      {attempt.changes.length > 0 && (
        <div className="px-4 py-4">
          <h3 className="m-0 text-base font-medium">Changes from this inspection</h3>
          <ul className="m-0 mt-2 pl-5">
            {attempt.changes.map((c) => (
              <li key={c.id}>
                <Link href={link({ wt: tree.id, change: c.id })}>
                  {ACTION[c.action]} · {c.createdAt.slice(0, 19).replace('T', ' ')}
                </Link>{' '}
                <span className="text-muted-foreground">
                  {c.outcome ? OUTCOME[c.outcome] : 'Waiting for the installation'}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {change?.mutation && change.mutation.inspectionId === attempt.id && (
        <div className="px-4 pb-4" role="status">
          <h3 className="m-0 text-base font-medium">
            {ACTION[change.mutation.action]} in {change.mutation.worktree || attempt.rootLabel}
          </h3>
          <p className="m-0 text-muted-foreground">
            {change.outcome ? OUTCOME[change.outcome] : 'Waiting for the installation.'}{' '}
            {!change.outcome && (
              <Link href={link({ wt: tree.id, change: change.id })}>Refresh</Link>
            )}
            {change.reason && ` ${change.reason}`}
          </p>
          <ul className="m-0 mt-2 pl-5">
            {change.mutation.receipts.map((r) => (
              <li key={r.reference} className="[overflow-wrap:anywhere]">
                {r.path}: <StatusBadge {...RECEIPT[r.outcome]} />
                {r.reason && <span className="text-muted-foreground"> {r.reason}</span>}
              </li>
            ))}
          </ul>
          {change.outcome && (
            <p className="m-0 mt-2">
              <Link href={`${here}#git-h`}>Inspect again</Link> to see the worktree now.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
