import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import { BookOpen } from 'lucide-react';
import type { z } from 'zod';
import { Company, SkillCatalog, SkillDetail, SkillPreview } from '@aicos/contracts';
import { Mono, PageHead, Section, Strip } from '@/components/bits';
import { shortDigest } from '@/components/catalog-bits';
import { FocusOnHash } from '@/components/keep-in-view';
import { ListPane } from '@/components/list-pane';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { buttonVariants } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { api, type ApiResult } from '@/server/api';
import { must } from '@/server/data';
import { approveAction, assignAction, importAction, installAction, revokeAction } from './actions';
import {
  SOURCE_LABELS,
  assignmentLine,
  diffSummary,
  readQuery,
  skillsHref,
  toolList,
} from './model';
import { readIntakeQuery } from './intake-model';
import { IntakeDialog, IntakeView, RevokeSet, UsedBy, VersionFileView } from './intake-view';
import { readRegistryQuery } from './registry-model';
import { RegistryPanel } from './registry-view';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Skills' };

export const dynamic = 'force-dynamic';

type Version = z.infer<typeof SkillDetail>['versions'][number];
type Preview = z.infer<typeof SkillPreview>;

async function maybe<T>(read: Promise<ApiResult<T>>): Promise<ApiResult<T> | null> {
  return read.catch((err: unknown) => {
    unstable_rethrow(err);
    return null;
  });
}

const STATUS: Record<Version['status'], string> = {
  draft: 'Draft, not reviewed',
  approved: 'Approved',
  revoked: 'Revoked',
};

/** What installing would change: digest, tools, files and the employees it affects. */
function Review({ p }: { p: Preview }) {
  return (
    <div className="grid gap-3 text-[13px]">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">Package</dt>
        <dd className="m-0">
          {p.name} {p.version} · {p.publisher.name}
        </dd>
        <dt className="text-muted-foreground">Digest</dt>
        <dd className="m-0 break-all font-mono text-[12.5px]">{p.packageDigest}</dd>
        <dt className="text-muted-foreground">Tools it needs</dt>
        <dd className="m-0">{toolList(p.requiredTools)}</dd>
        {p.diff && (
          <>
            <dt className="text-muted-foreground">Change</dt>
            <dd className="m-0">{diffSummary(p.diff)}</dd>
          </>
        )}
      </dl>
      <p className="notice m-0" role="note">
        Installing grants no tools. An employee uses the skill only when it already has every tool
        the skill needs.
      </p>
      <ul className="m-0 grid list-none gap-1 p-0">
        {p.assignments.map((a) => (
          <li key={a.agentId}>
            <span className="font-medium">{a.agentName}</span> — {assignmentLine(a)}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Cowork 06 — skills catalog (ADR-0223, Panes ADR-0213). Installed skills, the reader's drafts
 * (all drafts for owners/admins, who review them) and the platform's built-ins. Opening one
 * (`?skill=`) shows its versions with their digests, the tools it needs, who it would affect,
 * assignment toggles and revocation. Installing pins one exact digest; it grants no tools.
 */
export default async function Skills({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const query = readQuery(sp);
  const iq = readIntakeQuery(sp);
  const rq = readRegistryQuery(sp);
  const T = { tenantId };
  const c = encodeURIComponent(companyId);
  const base = `/t/${tenantId}/c/${companyId}`;
  const [company, catalog] = await Promise.all([
    api(Company, `/v1/companies/${c}`, T).then(must),
    maybe(
      api(
        SkillCatalog,
        `/v1/companies/${c}/skills${query.source ? `?source=${query.source}` : ''}`,
        T,
      ),
    ),
  ]);
  const cat = catalog?.ok ? catalog.data : null;
  const manage = cat?.canManage ?? false;
  const author = cat?.canAuthor ?? false;
  const here = (q: { skill?: string } = {}, hash?: string) =>
    skillsHref(tenantId, companyId, { source: query.source, ...q }, hash);
  const readOnly = manage
    ? undefined
    : author
      ? 'You can import a skill as a private draft; owners and admins install, assign and revoke.'
      : 'Read-only: you can read skills and their versions.';

  const crumbs = (name?: string) => (
    <nav aria-label="Breadcrumb" className="crumbs">
      <Link href={base}>{company.name}</Link> › <Link href={`${base}/agents`}>AI employees</Link> ›{' '}
      {name ? (
        <>
          <Link href={here()}>Skills</Link> › <span aria-current="page">{name}</span>
        </>
      ) : (
        <span aria-current="page">Skills</span>
      )}
    </nav>
  );
  const importer = author && (
    <FormOverlay
      trigger="Import a skill…"
      title="Import a skill"
      description="Paste an aicos.skill/v1 package. It is verified against its manifest digests and shown to you before anything is saved."
    >
      <ActionForm
        id="import"
        action={importAction.bind(null, tenantId, companyId)}
        idempotencyKey={randomUUID()}
        submit="Verify package"
        confirmSubmit={manage ? 'Install this digest' : 'Save as my draft'}
        pending="Verifying…"
        fields={[
          {
            kind: 'select',
            name: 'source',
            label: 'Source',
            options: [
              { value: 'company', label: `Written by ${company.name}` },
              { value: 'thirdParty', label: 'Third-party' },
            ],
            defaultValue: 'company',
          },
          {
            kind: 'textarea',
            name: 'package',
            label: 'Package JSON',
            help: 'An object with manifest and files. Instructions and data files only; at most 16 files and 64 KiB.',
            required: true,
            code: true,
            maxLength: 200_000,
          },
        ]}
      />
    </FormOverlay>
  );
  const actions = author ? (
    <>
      {importer}
      <IntakeDialog tenantId={tenantId} company={company} />
      <Link href={`/t/${tenantId}/c/${companyId}/agents/skills/chat-drafts`}>
        Drafts from conversations
      </Link>
    </>
  ) : undefined;
  const listError = !cat && (
    <div className="notice error" role="alert">
      <strong>Skills unavailable.</strong>{' '}
      {catalog && !catalog.ok ? catalog.problem.detail : 'The skills could not be read.'}{' '}
      <Link href={here(query.skill ? { skill: query.skill } : {})}>Try again</Link>
    </div>
  );
  const groups = cat
    ? [
        {
          name: 'Installed',
          items: cat.installed.map((i) => ({
            id: i.key,
            href: here({ skill: i.key }, 'skill'),
            title: i.version.name,
            state: i.state === 'active' ? 'done' : 'failed',
            right: i.version.version,
          })),
        },
        {
          name: 'Drafts',
          items: cat.drafts
            .filter((d) => !cat.installed.some((i) => i.key === d.key))
            .map((d) => ({
              id: d.key,
              href: here({ skill: d.key }, 'skill'),
              title: d.name,
              state: 'pending',
              right: d.version,
            })),
        },
        {
          name: 'Built-in',
          items: cat.builtins
            .filter((b) => !cat.installed.some((i) => i.key === b.key))
            .map((b) => ({
              id: b.key,
              href: here({ skill: b.key }, 'skill'),
              title: b.name,
              right: b.version,
            })),
        },
      ]
    : [];
  const filters = (
    <nav aria-label="Source" className="mb-4 flex flex-wrap gap-2">
      {([undefined, 'builtin', 'company', 'thirdParty'] as const).map((s) => (
        <Link
          key={s ?? 'all'}
          href={skillsHref(tenantId, companyId, { source: s })}
          aria-current={query.source === s ? 'page' : undefined}
          className={buttonVariants({
            variant: query.source === s ? 'default' : 'outline',
            size: 'sm',
          })}
        >
          {s ? SOURCE_LABELS[s] : 'All'}
        </Link>
      ))}
    </nav>
  );

  // ---------------------------------------------------------------- Cowork 06b views
  if (iq.intake)
    return (
      <IntakeView
        tenantId={tenantId}
        company={company}
        intakeId={iq.intake}
        itemId={iq.item}
        crumbs={crumbs('Uploaded packages')}
      />
    );
  if (iq.version && iq.path)
    return (
      <VersionFileView
        tenantId={tenantId}
        companyId={companyId}
        versionId={iq.version}
        path={iq.path}
        crumbs={crumbs(iq.path)}
      />
    );

  // ---------------------------------------------------------------- the catalog
  if (!query.skill)
    return (
      <>
        {crumbs()}
        <PageHead
          title="Skills"
          lede="Versioned instructions an employee is given for its runs. Installing pins one exact package digest for the company; it grants no tools. Revoking stops every run using it at its next step."
          readOnly={readOnly}
          actions={actions}
        />
        {listError}
        {filters}
        {cat &&
          groups.map((g) => (
            <Section key={g.name} id={`sk-${g.name}`} title={g.name} count={g.items.length}>
              {g.items.length === 0 ? (
                <p className="m-0 px-4 py-3 text-muted-foreground">
                  {g.name === 'Installed'
                    ? `No skill is installed in ${company.name}${query.source ? ` from ${SOURCE_LABELS[query.source].toLowerCase()} sources` : ''}.`
                    : g.name === 'Drafts'
                      ? 'No drafts waiting for review.'
                      : 'Every built-in skill is installed, or the filter hides them.'}
                </p>
              ) : (
                <ul className="m-0 list-none p-0">
                  {g.items.map((i) => (
                    <li key={i.id} className="inbox-row">
                      <Link href={i.href} className="font-medium">
                        {i.title}
                      </Link>{' '}
                      <span className="text-muted-foreground">{i.right}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Section>
          ))}
        {cat && groups.every((g) => g.items.length === 0) && (
          <Empty className="py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <BookOpen aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>
                <h3 className="m-0 text-base font-medium">Nothing from this source</h3>
              </EmptyTitle>
              <EmptyDescription>
                Show every source, or import a package for review.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Link
                href={skillsHref(tenantId, companyId)}
                className={buttonVariants({ variant: 'outline' })}
              >
                Show all skills
              </Link>
            </EmptyContent>
          </Empty>
        )}
        {author && (
          <RegistryPanel tenantId={tenantId} companyId={companyId} rq={rq.rq} rpkg={rq.rpkg} />
        )}
        {manage && cat && (
          <RevokeSet
            tenantId={tenantId}
            companyId={companyId}
            installed={cat.installed
              .filter((i) => i.state === 'active')
              .map((i) => ({
                versionId: i.versionId,
                name: i.version.name,
                version: i.version.version,
              }))}
            selected={iq.revoke}
          />
        )}
      </>
    );

  // ---------------------------------------------------------------- the open skill
  const key = query.skill;
  const detail = await maybe(api(SkillDetail, `/v1/companies/${c}/skills/${key}`, T));
  if (!detail?.ok)
    return (
      <>
        {crumbs(key)}
        <PageHead title={key} readOnly={readOnly} />
        <p className="notice" role="status">
          {detail && !detail.ok && detail.status !== 404
            ? detail.problem.detail
            : 'That skill was not found in this company, or it is not visible to you.'}{' '}
          <Link href={here()}>Show every skill</Link>
        </p>
      </>
    );
  const d = detail.data;
  const inst = d.installation;
  const current = inst?.version ?? d.versions[0];
  const b = d.builtin;
  // A built-in that is not installed, or newer than what is: preview it for review.
  const offer =
    manage &&
    b &&
    (!inst || (inst.state === 'active' && inst.version.packageDigest !== b.packageDigest));
  const preview = offer
    ? await maybe(
        api(SkillPreview, `/v1/companies/${c}/skill-previews`, {
          ...T,
          method: 'POST',
          body: { source: 'builtin', key },
        }),
      )
    : null;
  const name = current?.name ?? b?.name ?? key;
  const files = current?.files ?? b?.files ?? [];
  const drafts = d.versions.filter((v) => v.status === 'draft');

  return (
    <>
      {crumbs(name)}
      <div className="pane-split">
        <div className="pane-record">
          <FocusOnHash key={key} id="skill" />
          <div id="skill" role="region" aria-label={`${name}, skill`}>
            <PageHead
              title={name}
              reading={`Skill · ${current ? SOURCE_LABELS[current.source] : 'Built-in'}`}
              meta={
                <span>
                  {inst
                    ? inst.state === 'active'
                      ? `Installed ${inst.version.version} · revision ${inst.revision}`
                      : `Revoked · revision ${inst.revision}`
                    : drafts.length
                      ? 'Draft, not installed'
                      : 'Not installed'}
                </span>
              }
              readOnly={readOnly}
              actions={
                <>
                  {preview?.ok && (
                    <FormOverlay
                      trigger={inst ? 'Review update…' : 'Review installation…'}
                      variant="default"
                      title={`${inst ? 'Update' : 'Install'} ${preview.data.name}`}
                      description={`Pins ${preview.data.version} for ${company.name}. Later versions need another review.`}
                    >
                      <Review p={preview.data} />
                      <div className="mt-4">
                        <ActionForm
                          id="install"
                          action={installAction.bind(null, tenantId, companyId, {
                            source: 'builtin',
                            key,
                            packageDigest: preview.data.packageDigest,
                            priorRevision: preview.data.priorRevision,
                          })}
                          idempotencyKey={randomUUID()}
                          submit={`Install ${preview.data.version}`}
                          pending="Installing…"
                          fields={[]}
                        />
                      </div>
                    </FormOverlay>
                  )}
                  {manage && inst?.state === 'active' && (
                    <FormOverlay
                      trigger="Revoke…"
                      variant="destructive"
                      title={`Revoke ${name} ${inst.version.version}`}
                      description="Every employee stops being given it. A run already using it is refused its next step. This version cannot be installed again."
                    >
                      <ActionForm
                        id="revoke"
                        destructive
                        action={revokeAction.bind(null, tenantId, companyId, key, {
                          versionId: inst.versionId,
                          priorRevision: inst.revision,
                        })}
                        submit="Revoke"
                        pending="Revoking…"
                        confirm={{
                          title: `Revoke ${name}?`,
                          description: `${inst.assignedCount} employee${inst.assignedCount === 1 ? ' is' : 's are'} assigned it. This cannot be undone.`,
                          action: 'Revoke',
                        }}
                        fields={[
                          {
                            kind: 'textarea',
                            name: 'reason',
                            label: 'Reason',
                            required: true,
                            maxLength: 500,
                          },
                        ]}
                      />
                    </FormOverlay>
                  )}
                </>
              }
            />
            {preview && !preview.ok && (
              <p className="notice error" role="alert">
                <strong>Verification failed.</strong> {preview.problem.detail} Nothing was
                installed.
              </p>
            )}
            <Strip
              label="Skill"
              bays={[
                { label: 'Skill', value: key, mono: true },
                {
                  label: 'Publisher',
                  value: current?.publisher.name ?? 'AI Company OS, built in',
                },
                {
                  label: 'Tools it needs',
                  value: toolList(current?.requiredTools ?? b?.requiredTools ?? []),
                },
                ...(current
                  ? [{ label: 'Digest', value: <Mono>{shortDigest(current.packageDigest)}</Mono> }]
                  : []),
              ]}
            />
            {current && <p className="page-lede">{current.description}</p>}

            <Section id="versions-h" title="Versions" count={d.versions.length}>
              {d.versions.length === 0 ? (
                <p className="m-0 px-4 py-3 text-muted-foreground">
                  Not installed. {b ? `Built-in ${b.version} is available to review.` : ''}
                </p>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Version</th>
                        <th scope="col">State</th>
                        <th scope="col" className="max-sm:hidden">
                          Digest
                        </th>
                        <th scope="col">Tools it needs</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.versions.map((v) => (
                        <tr key={v.id}>
                          <td>{v.version}</td>
                          <td>
                            {STATUS[v.status]}
                            {v.revocation && (
                              <span className="block text-muted-foreground">
                                {v.revocation.reason}
                              </span>
                            )}
                            {v.status === 'draft' && manage && !v.createdBy.you && (
                              <ActionForm
                                id={`approve-${v.id}`}
                                compact
                                secondary
                                action={approveAction.bind(null, tenantId, companyId, key, {
                                  versionId: v.id,
                                  packageDigest: v.packageDigest,
                                  priorRevision: inst?.revision ?? 0,
                                })}
                                submit={`Approve ${shortDigest(v.packageDigest)}`}
                                pending="Approving…"
                                fields={[]}
                              />
                            )}
                            {v.status === 'draft' && v.createdBy.you && (
                              <span className="block text-muted-foreground">
                                Yours; another owner or admin reviews it.
                              </span>
                            )}
                          </td>
                          <td className="max-sm:hidden">
                            <Mono>{shortDigest(v.packageDigest)}</Mono>
                          </td>
                          <td>{toolList(v.requiredTools)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Section>

            <Section id="assign-h" title="Employees" count={d.assignments.length}>
              {d.assignments.length === 0 ? (
                <p className="m-0 px-4 py-3 text-muted-foreground">
                  This company has no employees.
                </p>
              ) : (
                <ul className="m-0 list-none p-0">
                  {d.assignments.map((a) => (
                    <li key={a.agentId} className="inbox-row flex flex-wrap items-center gap-3">
                      <span className="font-medium">{a.agentName}</span>
                      <span className="flex-1 text-muted-foreground">{assignmentLine(a)}</span>
                      {manage && inst?.state === 'active' && a.agentStatus !== 'retired' && (
                        <ActionForm
                          id={`assign-${a.agentId}`}
                          compact
                          secondary={a.state === 'assigned'}
                          action={assignAction.bind(
                            null,
                            tenantId,
                            companyId,
                            a.agentId,
                            key,
                            a.revision,
                            a.state !== 'assigned',
                          )}
                          submit={a.state === 'assigned' ? 'Remove' : 'Assign'}
                          pending="Saving…"
                          fields={[]}
                        />
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {inst?.state === 'active' && (
                <p className="mt-3 px-4 text-[13px] text-muted-foreground">
                  Assigning grants no tools. Grant missing tools on the employee’s page.
                </p>
              )}
            </Section>

            <UsedBy tenantId={tenantId} companyId={companyId} skillKey={key} />

            {files.length > 0 && (
              <Section id="files-h" title="Files" count={files.length}>
                {files.map((f) => (
                  <details key={f.path} className="px-4 py-2">
                    <summary>
                      <Mono>{f.path}</Mono> · {f.kind}
                    </summary>
                    <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words text-[13px]">
                      {f.content}
                    </pre>
                  </details>
                ))}
              </Section>
            )}
          </div>
        </div>
        <ListPane label="Skills" title="Skills" href={here()} groups={groups} currentId={key} />
      </div>
    </>
  );
}
