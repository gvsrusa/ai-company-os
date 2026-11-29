import type { z } from 'zod';
import { RunPublicationChecks, type RunPublicationCheck } from '@aicos/contracts';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { personLabel, type People } from '@/components/person';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  attachPublicationEvidenceAction,
  checkPublicationAction,
} from '@/app/publication-check-actions';
import { api } from '@/server/api';

type Check = z.infer<typeof RunPublicationCheck>;
type Attached = z.infer<typeof RunPublicationChecks>['attachments'][number];
type Outcome = Check['outcome'];
type Cmp = Check['comparison']['parent'];

const TITLE: Record<Outcome, string> = {
  verified: 'Pull request verified',
  branch_without_pull_request: 'Branch pushed, no pull request',
  branch_missing: 'No branch found',
  branch_other_parent: 'Branch on another base',
  branch_other_tree: 'Branch holds other code',
  pull_request_head_moved: 'Pull request at another commit',
  pull_request_retargeted: 'Pull request targets another branch',
  pull_request_closed: 'Pull request closed',
  pull_request_other_repository: 'Pull request in another repository',
  provider_unavailable: 'GitHub did not answer',
  incomplete_response: 'GitHub’s answer was incomplete',
};

function meaning(c: Check): string {
  if (c.outcome === 'verified')
    return `The branch commit sits on the pinned base with exactly this run’s files, and the pull request is at that commit against ${c.expected.baseBranch}. This run stays as it ended and the platform has not recorded the pull request: review it on GitHub before merging.`;
  if (c.outcome === 'branch_without_pull_request')
    return 'The branch holds exactly this run’s files on the pinned base, but GitHub lists no pull request for it. Nothing here opens one: start a clean run, or open a pull request yourself after reviewing the branch.';
  if (c.outcome === 'branch_missing')
    return 'GitHub has no branch of that name now. That does not prove nothing was pushed (it may have been deleted); inspect GitHub before starting clean.';
  if (c.effect === 'mismatch')
    return 'What is on GitHub is not this run’s tested code. Do not treat it as this run’s work; start a clean run and decide what to do with the branch on GitHub.';
  return 'This does not settle what reached GitHub. Check again later, or inspect GitHub yourself before starting clean.';
}

const badge = (c: Check) =>
  c.effect === 'verified' ? (
    <StatusBadge status="verified" text={TITLE[c.outcome]} />
  ) : c.effect === 'mismatch' ? (
    <StatusBadge status="failed" text={TITLE[c.outcome]} />
  ) : (
    <StatusBadge status="pending" text={TITLE[c.outcome]} />
  );

const CMP: Record<Cmp, string> = { match: 'Matches', mismatch: 'Differs', unknown: 'Not read' };
const short = (s: string | null | undefined) => (s ? s.slice(0, 12) : null);

/** The four comparisons of the latest observation, expected beside observed. */
function Comparison({ c }: { c: Check }) {
  const pr = c.observed.pullRequest;
  const rows: { name: string; expected: string; observed: string | null; result: Cmp }[] = [
    {
      name: 'Parent',
      expected: short(c.expected.baseSha) ?? '',
      observed: c.observed.parents
        ? c.observed.parents.map((x) => x.slice(0, 12)).join(', ')
        : null,
      result: c.comparison.parent,
    },
    {
      name: 'Tree',
      expected: short(c.expected.treeSha) ?? 'not derived',
      observed: short(c.observed.treeSha),
      result: c.comparison.tree,
    },
    {
      name: 'Pull request head',
      expected: short(c.observed.branchSha) ?? 'the branch commit',
      observed: pr ? `#${pr.number} at ${pr.headSha.slice(0, 12)}` : null,
      result: c.comparison.head,
    },
    {
      name: 'Target branch',
      expected: c.expected.baseBranch,
      observed: pr ? pr.baseBranch : null,
      result: c.comparison.target,
    },
  ];
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="pl-4">Compared</TableHead>
          <TableHead className="max-sm:hidden">Recorded work</TableHead>
          <TableHead className="max-sm:hidden">On GitHub</TableHead>
          <TableHead className="pr-4">Result</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.name}>
            <TableCell className="pl-4 whitespace-normal">
              {r.name}
              <span className="block text-[13px] text-muted-foreground break-all sm:hidden">
                {r.expected} → {r.observed ?? 'nothing'}
              </span>
            </TableCell>
            <TableCell className="max-sm:hidden whitespace-normal break-all">
              <Mono>{r.expected}</Mono>
            </TableCell>
            <TableCell className="max-sm:hidden whitespace-normal break-all">
              {r.observed ? (
                <Mono>{r.observed}</Mono>
              ) : (
                <span className="text-muted-foreground">Nothing</span>
              )}
            </TableCell>
            <TableCell className="pr-4">
              {r.result === 'unknown' ? (
                <span className="text-muted-foreground">{CMP[r.result]}</span>
              ) : (
                CMP[r.result]
              )}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/**
 * ADR-0170: the verified pull requests attached to the task from this run: what GitHub held
 * when compared again, and who attached it. An observation at a time, not the run's publication.
 */
function Attachments({
  tenantId,
  items,
  people,
}: {
  tenantId: string;
  items: Attached[];
  people: People;
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="pl-4">Attached to the task</TableHead>
          <TableHead className="max-sm:hidden">Observed head</TableHead>
          <TableHead className="max-sm:hidden">Observed</TableHead>
          <TableHead className="pr-4">Attached by</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((a) => (
          <TableRow key={a.id}>
            <TableCell className="pl-4 whitespace-normal break-all">
              <a href={a.pullRequest.url} target="_blank" rel="noopener noreferrer">
                {a.repository} #{a.pullRequest.number}
              </a>
              <span className="block text-[13px] text-muted-foreground sm:hidden">
                Head {a.headSha.slice(0, 12)} · observed {when(a.observedAt)}
              </span>
              <span className="block text-[13px]">
                <a href={`/t/${tenantId}/task/${a.taskId}#evidence-h`}>Task evidence</a>
              </span>
            </TableCell>
            <TableCell className="max-sm:hidden">
              <Mono>{a.headSha.slice(0, 12)}</Mono>
            </TableCell>
            <TableCell className="max-sm:hidden tabular-nums">{when(a.observedAt)}</TableCell>
            <TableCell className="pr-4 whitespace-normal">
              {personLabel(a.attachedBy, people)}
              <span className="block text-[13px] text-muted-foreground tabular-nums">
                {when(a.attachedAt)}
              </span>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/**
 * ADR-0167: "Check publication on GitHub" on a terminal run whose publication was authorized
 * but recorded no pull request. Shows each dated, read-only observation (newest first): what was
 * expected and what GitHub held. Only a verified match links to the pull request; nothing here
 * changes the run or its review. Provider text is untrusted and shown as text.
 */
export async function RunPublicationCheckSection({
  tenantId,
  runId,
  canCheck,
  people,
}: {
  tenantId: string;
  runId: string;
  canCheck: boolean;
  people: People;
}) {
  const r = await api(
    RunPublicationChecks,
    `/v1/agent-runs/${encodeURIComponent(runId)}/publication-checks`,
    { tenantId },
  );
  if (!r.ok)
    return r.status === 404 ? null : (
      <p className="m-0 text-muted-foreground md:col-span-2">
        The publication checks of this run could not be loaded.
      </p>
    );
  const d = r.data;
  if (!d.checkable && d.checks.length === 0 && d.attachments.length === 0) return null;
  const [latest, ...earlier] = d.checks;
  // ADR-0170: a verified latest check not yet attached at its pull request and head.
  const latestPr = latest?.outcome === 'verified' ? latest.observed.pullRequest : null;
  const attachable =
    latest &&
    latestPr &&
    latest.pullRequest &&
    !d.attachments.some(
      (a) =>
        a.attemptSeq === latest.attemptSeq &&
        a.pullRequest.number === latestPr.number &&
        a.headSha === latestPr.headSha,
    )
      ? { check: latest, pr: latestPr }
      : null;
  return (
    <Section
      id="publication-check-h"
      title="Publication on GitHub"
      count={d.checkCount}
      className="md:col-span-2"
      action={
        d.checkable && canCheck ? (
          <ActionForm
            id="publication-check"
            action={checkPublicationAction.bind(null, tenantId, runId)}
            submit={latest ? 'Check again' : 'Check publication on GitHub'}
            pending="Checking GitHub…"
            fields={[]}
            secondary={Boolean(latest)}
            compact
          />
        ) : undefined
      }
    >
      <p className="m-0 px-4 py-3">
        {d.checkable
          ? 'This run was allowed to publish, but no pull request was recorded. A check reads the run’s branch and pull request on GitHub and compares them with the pinned base and the run’s recorded files. It only reads: it publishes nothing and does not change this run.'
          : d.refusal?.message}
        {d.checkable && !canCheck && (
          <span className="text-muted-foreground">
            {' '}
            Your role can read checks but not make one.
          </span>
        )}
      </p>
      {latest ? (
        <>
          <div className="flex flex-col gap-2 border-t px-4 py-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {badge(latest)}
              <span className="text-muted-foreground">
                Checked {when(latest.checkedAt)} by {personLabel(latest.checkedBy, people)}
              </span>
            </div>
            <p className="m-0">{meaning(latest)}</p>
            {latest.pullRequest && (
              <p className="m-0">
                <a href={latest.pullRequest.url} target="_blank" rel="noopener noreferrer">
                  Open pull request #{latest.pullRequest.number} on GitHub
                </a>
              </p>
            )}
            {attachable && d.checkable && canCheck && (
              <div className="flex flex-col gap-1">
                <p className="m-0 text-muted-foreground">
                  Attaching compares GitHub again and records what it shows now as dated evidence of
                  the task, which reviewers can cite. It does not record this run’s publication,
                  change its outcome or tests, or accept or merge anything.
                </p>
                <ActionForm
                  id="publication-attach"
                  action={attachPublicationEvidenceAction.bind(
                    null,
                    tenantId,
                    runId,
                    attachable.check.id,
                    attachable.pr.number,
                    attachable.pr.headSha,
                  )}
                  submit="Attach verified PR to task"
                  pending="Comparing GitHub again…"
                  fields={[]}
                  secondary
                  compact
                />
              </div>
            )}
            <p className="m-0 text-muted-foreground break-all">
              Branch <Mono>{latest.branch}</Mono>
              {latest.detail && <> · GitHub said: {latest.detail}</>}
            </p>
          </div>
          <Comparison c={latest} />
        </>
      ) : (
        <p className="m-0 border-t px-4 py-3 text-muted-foreground">Not checked yet.</p>
      )}
      {d.attachments.length > 0 && (
        <Attachments tenantId={tenantId} items={d.attachments} people={people} />
      )}
      {earlier.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">Earlier check</TableHead>
              <TableHead className="max-sm:hidden">Branch head</TableHead>
              <TableHead className="pr-4">Result</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {earlier.map((c) => (
              <TableRow key={c.id}>
                <TableCell className="pl-4 whitespace-normal">
                  {when(c.checkedAt)}
                  <span className="block text-[13px] text-muted-foreground sm:hidden">
                    {short(c.observed.branchSha) ?? 'No branch'}
                  </span>
                </TableCell>
                <TableCell className="max-sm:hidden">
                  {c.observed.branchSha ? (
                    <Mono>{c.observed.branchSha.slice(0, 12)}</Mono>
                  ) : (
                    <span className="text-muted-foreground">No branch</span>
                  )}
                </TableCell>
                <TableCell className="pr-4 whitespace-normal">{badge(c)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Section>
  );
}
