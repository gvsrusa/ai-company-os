import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { Plus } from 'lucide-react';
import type { z } from 'zod';
import type { FirstDeliverableResume } from '@aicos/contracts';
import { ago, when } from '@/components/chrome';
import { Section } from '@/components/bits';
import { Button, buttonVariants } from '@/components/ui/button';
import { personLabel, type People } from '@/components/person';
import { continueSummary, setupLink } from '@/components/setup-actions';
import { FormOverlay } from '@/components/overlay';
import { CreateProjectForm } from '@/components/forms';

type Resume = z.infer<typeof FirstDeliverableResume>;
const where = (x: { company: { name: string }; project: { name: string } }) =>
  `${x.company.name} › ${x.project.name}`;

/**
 * ADR-0138: "Continue first deliverable" on organization Home. Names the actual project and the
 * next step its checklist shows (recomputed on every visit, so a teammate's acceptance, a
 * cancelled attempt or a replacement run changes it), and lets the founder choose between several
 * projects in setup by company and project name. Opening it starts nothing.
 */
export function FirstDeliverableSection({
  tenantId,
  resume,
  people,
  keep,
  canCreate,
  askedCompany,
  objectives = [],
  createdObjective,
}: {
  tenantId: string;
  resume: Resume;
  people: People;
  /** The page's other query parameters, kept when another project is chosen. */
  keep: Record<string, string>;
  /** ADR-0171: the caller's role may create projects (the project-create permission). */
  canCreate: boolean;
  /** ADR-0171: the company the page asked to offer the first project of. */
  askedCompany?: string | undefined;
  /** ADR-0188: the offered company's objectives, for the first project's optional link. */
  objectives?: { id: string; title: string }[];
  /**
   * ADR-0188: the objective the project a teammate created first is actually linked to (null:
   * none; undefined: not read).
   */
  createdObjective?: { id: string; title: string } | null | undefined;
}) {
  const { selected, accepted, candidates, firstProject } = resume;
  // ADR-0171: a company that has never had a project is offered its first one when nothing is
  // in setup, or when the founder asked for that company (chosen by name below).
  const chosen =
    firstProject.chosen && (!selected || askedCompany === firstProject.chosen.id)
      ? firstProject.chosen
      : null;
  const created = firstProject.created;
  if (!selected && !accepted && !chosen && !created) return null;
  const base = `/t/${tenantId}`;
  const companies = [...firstProject.companies];
  if (chosen && !companies.some((c) => c.id === chosen.id)) companies.push(chosen);
  companies.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const options = [...candidates];
  if (selected && !options.some((c) => c.project.id === selected.project.id))
    options.push({ ...selected, lastActivityAt: resume.generatedAt });
  options.sort(
    (a, b) =>
      a.company.name.localeCompare(b.company.name) ||
      a.project.name.localeCompare(b.project.name) ||
      a.project.id.localeCompare(b.project.id),
  );
  const next = selected?.next;
  // ADR-0144: the checklist's own resolver and permission result pick the destination.
  const link =
    selected && setupLink(base, selected.company.id, selected.project.id, selected.actionStep);
  // ADR-0175: a failed first attempt whose files can be kept: its final test, and the way on.
  const recovery = selected?.actionStep?.recovery;
  const continuing =
    recovery?.continueFrom?.pin && recovery.permitted && link?.kind === 'checklist';
  return (
    <Section
      id="first-deliverable-h"
      title="First deliverable"
      className="mb-5"
      {...(options.length > 1 ? { count: options.length } : {})}
    >
      {accepted && (
        <p className="m-0 border-b px-4 py-2 break-words" role="status">
          “{accepted.taskTitle}” in {where(accepted)} was accepted by{' '}
          {personLabel(accepted.acceptedBy, people)}{' '}
          <time dateTime={accepted.acceptedAt} title={when(accepted.acceptedAt)}>
            {ago(accepted.acceptedAt)}
          </time>
          .{' '}
          <Link href={`${base}/task/${accepted.taskId}`}>
            Open the accepted task<span className="sr-only"> “{accepted.taskTitle}”</span>
          </Link>
        </p>
      )}
      {created && (
        <p className="m-0 border-b px-4 py-2 break-words" role="status">
          {created.company.name} already has a project, “{created.project.name}”
          {createdObjective === null && ', with no objective linked'}
          {createdObjective && (
            <>
              , linked to the objective{' '}
              <Link href={`${base}/o/${createdObjective.id}`}>“{createdObjective.title}”</Link>
            </>
          )}
          , so no other one was created and your choices were not applied.{' '}
          <Link href={`${base}/p/${created.project.id}?tab=tasks#setup-h`}>
            Continue with “{created.project.name}”
          </Link>
        </p>
      )}
      {chosen && (
        <div className="flex flex-wrap items-start gap-x-4 gap-y-2 border-b px-4 py-3 last:border-b-0">
          <div className="min-w-0 flex-1 basis-72">
            <p className="m-0 font-semibold break-words">{chosen.name}</p>
            <p className="m-0 text-[13px] text-muted-foreground">
              No project yet. A project holds the tasks your AI employees work on; its checklist
              then sets up the first deliverable.
            </p>
            {!canCreate && (
              <p className="m-0 mt-1.5 text-[13px] text-muted-foreground">
                An owner, admin or member can create it.
              </p>
            )}
          </div>
          {canCreate && (
            <FormOverlay
              trigger={
                <>
                  <Plus aria-hidden="true" />
                  Create the first project<span className="sr-only"> in {chosen.name}</span>
                </>
              }
              variant="default"
              size="sm"
              title={`Create the first project in ${chosen.name}`}
              description={`Created in ${chosen.name}. Its checklist opens next.`}
            >
              <CreateProjectForm
                tenantId={tenantId}
                companyId={chosen.id}
                idempotencyKey={randomUUID()}
                objectives={objectives}
                onlyIfFirst
              />
            </FormOverlay>
          )}
        </div>
      )}
      {chosen && companies.length > 1 && (
        <form
          method="get"
          action={`${base}#first-deliverable-h`}
          aria-label="Choose a company without a project"
          className="flex flex-wrap items-end gap-3 border-b px-4 py-3 last:border-b-0"
        >
          {Object.entries(keep).map(([k, v]) => (
            <input key={k} type="hidden" name={k} value={v} />
          ))}
          <div className="field min-w-44 flex-1 sm:max-w-96">
            <label htmlFor="first-project-company">Company without a project</label>
            <select id="first-project-company" name="firstProject" defaultValue={chosen.id}>
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit" variant="outline" size="lg">
            Show company
          </Button>
          {firstProject.more && (
            <p className="m-0 basis-full text-[13px] text-muted-foreground">
              Showing the first {firstProject.companies.length} by name; open a company to create
              its first project there.
            </p>
          )}
        </form>
      )}
      {selected && (
        <div className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3">
          <div className="min-w-0 flex-1 basis-72">
            <p className="m-0 font-semibold break-words">{where(selected)}</p>
            <p className="m-0 text-[13px] text-muted-foreground tabular-nums">
              {selected.delivering ? 'Delivering the first result' : 'Setting up coding'} ·{' '}
              {selected.done} of {selected.total} steps done
            </p>
            {/* ADR-0187: the checklist follows the project's Next task before a delivery attempt. */}
            {selected.nextTask?.followed && (
              <p className="m-0 text-[13px] break-words text-muted-foreground">
                Following the Next task{' '}
                <Link href={`${base}/task/${selected.nextTask.taskId}`}>
                  “{selected.nextTask.title}”
                </Link>
                .
              </p>
            )}
            {/* ADR-0191: a Next task naming no repository is run without one; the coding
                checklist stays for repository setup. */}
            {selected.nextTask?.notFollowed === 'not_coding' && (
              <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] break-words">
                <span className="text-muted-foreground">
                  The Next task{' '}
                  <Link href={`${base}/task/${selected.nextTask.taskId}`}>
                    “{selected.nextTask.title}”
                  </Link>{' '}
                  names no repository; an AI employee can run it without one.
                </span>
                <Link
                  href={`${base}/p/${selected.project.id}?tab=tasks&nextFind=employee#next-task-h`}
                >
                  Find an employee for this task
                  <span className="sr-only"> “{selected.nextTask.title}”</span>
                </Link>
              </p>
            )}
            {selected.nextTask?.notFollowed === 'repository_outside_project' && (
              <p className="m-0 text-[13px] break-words text-muted-foreground">
                The Next task{' '}
                <Link href={`${base}/task/${selected.nextTask.taskId}`}>
                  “{selected.nextTask.title}”
                </Link>{' '}
                names another project’s repository; choose one of this project’s for it.
              </p>
            )}
            {next && (
              <>
                <p className="m-0 mt-1.5">
                  <span className="text-muted-foreground">Next: </span>
                  {next.title}
                  {next.state === 'waiting' && (
                    <span className="text-muted-foreground"> (waiting)</span>
                  )}
                </p>
                <p className="m-0 text-[13px] break-words text-muted-foreground line-clamp-3">
                  {next.evidence}
                </p>
                {recovery?.continueFrom && (
                  <p className="m-0 text-[13px] break-words">
                    {continueSummary(recovery.continueFrom)}
                  </p>
                )}
                {link?.kind === 'other' && (
                  <p className="m-0 text-[13px] text-muted-foreground">
                    {link.who}
                    {link.evidence && (
                      <>
                        {' '}
                        <Link href={link.evidence}>
                          View the record<span className="sr-only">: {next.title}</span>
                        </Link>
                      </>
                    )}
                  </p>
                )}
              </>
            )}
          </div>
          {link?.kind === 'act' ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <Link href={link.href} className={buttonVariants({ variant: 'default', size: 'sm' })}>
                {link.label}
                <span className="sr-only"> in {where(selected)}</span>
              </Link>
              <Link href={`${base}/p/${selected.project.id}?tab=tasks#setup-h`}>
                Full checklist<span className="sr-only"> for {where(selected)}</span>
              </Link>
            </div>
          ) : (
            <Link
              href={`${base}/p/${selected.project.id}?tab=tasks#setup-h`}
              className={buttonVariants({ variant: 'default', size: 'sm' })}
            >
              {continuing ? 'Continue from this attempt' : 'Continue first deliverable'}
              <span className="sr-only"> in {where(selected)}</span>
            </Link>
          )}
        </div>
      )}
      {options.length > 1 && (
        <form
          method="get"
          action={`${base}#first-deliverable-h`}
          aria-label="Choose a project in setup"
          className="flex flex-wrap items-end gap-3 border-t px-4 py-3"
        >
          {Object.entries(keep).map(([k, v]) => (
            <input key={k} type="hidden" name={k} value={v} />
          ))}
          <div className="field min-w-44 flex-1 sm:max-w-96">
            <label htmlFor="first-deliverable-project">Project in setup</label>
            <select
              id="first-deliverable-project"
              name="setup"
              defaultValue={selected?.project.id ?? ''}
            >
              {options.map((c) => (
                <option key={c.project.id} value={c.project.id}>
                  {where(c)}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit" variant="outline" size="lg">
            Show project
          </Button>
          {resume.more && (
            <p className="m-0 basis-full text-[13px] text-muted-foreground">
              Showing the {candidates.length} projects changed most recently; open a company to find
              the others.
            </p>
          )}
        </form>
      )}
    </Section>
  );
}
