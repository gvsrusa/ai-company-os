import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import {
  SkillIntake,
  SkillIntakeItemDetail,
  SkillRevocationImpact,
  SkillUsedBy,
  SkillVersionFile,
  type Company,
} from '@aicos/contracts';
import type { z } from 'zod';
import { Mono, PageHead, Section } from '@/components/bits';
import { shortDigest } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { FormOverlay } from '@/components/overlay';
import { api } from '@/server/api';
import { installSelectedAction, intakeAction, revokeBatchAction } from './intake-actions';
import { IntakeFiles } from './intake-files';
import { RegistryProvenance, readRegistryIntake } from './registry-view';
import {
  INTAKE_SOURCE_LABELS,
  SOURCE_KIND_LABELS,
  bytesLabel,
  intakeHref,
  issueLine,
  itemLabel,
  selectable,
} from './intake-model';
import { diffSummary, skillsHref, toolList } from './model';

/**
 * Cowork 06b (ADR-0223 addendum, Panes ADR-0213): package intake, its per-candidate results and
 * inert file browser, who uses a skill, one exact file of a version, and the review of a batch
 * revocation. Server components; writes go through `intake-actions`.
 */
type CompanyT = z.infer<typeof Company>;
const read = <T,>(p: Promise<T>) => p.catch(() => null);

/** The "Import packages…" dialog: source, files, and the publisher being claimed. */
export function IntakeDialog({ tenantId, company }: { tenantId: string; company: CompanyT }) {
  return (
    <FormOverlay
      trigger="Import packages…"
      title="Import skill packages"
      description="Upload a folder, a folder of several packages, a ZIP or one SKILL.md. Each package is checked and shown to you with its exact digest; nothing is installed until you select it."
    >
      <ActionForm
        id="intake"
        action={intakeAction.bind(null, tenantId, company.id)}
        idempotencyKey={randomUUID()}
        submit="Check packages"
        pending="Checking…"
        fields={[
          {
            kind: 'select',
            name: 'source',
            label: 'What you are uploading',
            options: Object.entries(SOURCE_KIND_LABELS).map(([value, label]) => ({
              value,
              label,
            })),
            defaultValue: 'folder',
          },
          {
            kind: 'select',
            name: 'publisherKind',
            label: 'Publisher',
            options: [
              { value: 'company', label: `Written by ${company.name}` },
              { value: 'thirdParty', label: 'Third-party' },
            ],
            defaultValue: 'company',
          },
          {
            kind: 'text',
            name: 'publisherName',
            label: 'Publisher name',
            required: true,
            maxLength: 120,
            defaultValue: company.name,
          },
          {
            kind: 'text',
            name: 'sourceRef',
            label: 'Where it came from',
            help: 'Required for a third-party package: a URL or other reference.',
            maxLength: 500,
          },
        ]}
        afterField={{ name: 'source', node: <IntakeFiles /> }}
      />
    </FormOverlay>
  );
}

/** One upload: every candidate with its result, the selection form and the open file browser. */
export async function IntakeView({
  tenantId,
  company,
  intakeId,
  itemId,
  crumbs,
}: {
  tenantId: string;
  company: CompanyT;
  intakeId: string;
  itemId: string | undefined;
  crumbs: React.ReactNode;
}) {
  const c = encodeURIComponent(company.id);
  const r = await read(
    api(SkillIntake, `/v1/companies/${c}/skill-intakes/${encodeURIComponent(intakeId)}`, {
      tenantId,
    }),
  );
  if (!r?.ok)
    return (
      <>
        {crumbs}
        <PageHead title="Uploaded packages" />
        <p className="notice" role="status">
          {r && !r.ok && r.status !== 404
            ? r.problem.detail
            : 'That upload was not found, or it is not yours to review.'}{' '}
          <Link href={skillsHref(tenantId, company.id)}>Show every skill</Link>
        </p>
      </>
    );
  const i = r.data;
  const open = itemId ? i.items.find((x) => x.id === itemId) : undefined;
  const detail =
    open && open.disposition === 'accepted'
      ? await read(
          api(
            SkillIntakeItemDetail,
            `/v1/companies/${c}/skill-intakes/${encodeURIComponent(i.id)}/items/${encodeURIComponent(open.id)}`,
            { tenantId },
          ),
        )
      : null;
  // Cowork 25: a registry import whose version has since been served with other bytes no longer
  // stands; its review is shown with the remedy and nothing can be selected.
  const registry =
    i.source === 'registry' ? await readRegistryIntake(tenantId, company.id, i.id) : null;
  const upstreamChanged = registry?.ok === true && registry.data.upstream.changed;
  const choices = upstreamChanged ? [] : i.items.filter((x) => selectable(x).ok);
  const reviewed = Object.fromEntries(
    choices.map((x) => [
      x.id,
      { packageDigest: x.packageDigest ?? '', priorRevision: x.priorRevision },
    ]),
  );
  const accepted = i.items.filter((x) => x.disposition === 'accepted').length;
  return (
    <>
      {crumbs}
      <div id="intake" role="region" aria-label="Uploaded packages">
        <PageHead
          title="Uploaded packages"
          reading={`${INTAKE_SOURCE_LABELS[i.source]} · ${i.publisher.name}`}
          meta={
            <span>
              {accepted} of {i.items.length} accepted · {bytesLabel(i.receivedBytes)} received ·
              staged bytes removed after {new Date(i.discardAfter).toUTCString()}
            </span>
          }
        />
        <p className="notice m-0 mb-4" role="note">
          Nothing is installed until you select a package. Installing grants no tools; an employee
          uses a skill only when it already has every tool the skill needs.
          {!i.canApprove &&
            ' You are not an owner or admin, so selected packages are saved as your private drafts for one to review.'}
        </p>
        {i.source === 'registry' && (
          <RegistryProvenance tenantId={tenantId} companyId={company.id} r={registry} />
        )}
        {i.ignored.length > 0 && (
          <p className="m-0 mb-3 text-[13px] text-muted-foreground">
            Not part of any package: {i.ignored.join(', ')}
          </p>
        )}
        <Section id="intake-items" title="Packages" count={i.items.length}>
          <ul className="m-0 list-none p-0">
            {i.items.map((x) => {
              const s = selectable(x);
              return (
                <li key={x.id} className="inbox-row grid gap-1">
                  <div className="flex flex-wrap items-baseline gap-x-3">
                    <Link
                      href={intakeHref(
                        tenantId,
                        company.id,
                        { intake: i.id, item: x.id },
                        'file-browser',
                      )}
                      className="font-medium"
                      aria-current={open?.id === x.id ? 'true' : undefined}
                    >
                      {itemLabel(x)}
                    </Link>
                    {x.root && <Mono>{x.root}/</Mono>}
                    <span className={x.disposition === 'accepted' ? '' : 'text-destructive'}>
                      {x.disposition === 'accepted' ? 'Accepted' : 'Rejected'}
                    </span>
                    {x.packageDigest && <Mono>{shortDigest(x.packageDigest)}</Mono>}
                  </div>
                  {x.disposition === 'accepted' && (
                    <span className="text-[13px] text-muted-foreground">
                      {x.key} {x.version} · {x.fileCount} file{x.fileCount === 1 ? '' : 's'},{' '}
                      {bytesLabel(x.totalBytes)} · needs {toolList(x.requiredTools)}
                      {x.diff ? ` · update ${diffSummary(x.diff)}` : ' · not installed yet'}
                      {!s.ok && ` · ${s.why}`}
                    </span>
                  )}
                  {x.issues.length > 0 && (
                    <ul className="m-0 grid list-disc gap-0.5 pl-5 text-[13px]">
                      {x.issues.map((is, n) => (
                        <li key={n}>{issueLine(is)}</li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </Section>

        {choices.length > 0 ? (
          <Section id="intake-select" title="Install selected">
            <div className="px-4 py-3">
              <ActionForm
                id="intake-select-form"
                action={installSelectedAction.bind(null, tenantId, company.id, i.id, reviewed)}
                idempotencyKey={randomUUID()}
                submit={i.canApprove ? 'Install selected' : 'Save selected as my drafts'}
                pending="Installing…"
                fields={[
                  {
                    kind: 'checkboxes',
                    name: 'items',
                    label: 'Packages to install (each pinned to the digest shown)',
                    options: choices.map((x) => ({
                      value: x.id,
                      label: `${itemLabel(x)} ${x.version} — ${shortDigest(x.packageDigest ?? '')}`,
                    })),
                  },
                ]}
              />
            </div>
          </Section>
        ) : (
          <p className="m-0 my-4 text-muted-foreground">
            No package from this upload can be installed.
          </p>
        )}

        {open && (
          <Section
            id="file-browser"
            title={`Files of ${itemLabel(open)}`}
            count={open.files.length}
          >
            {open.disposition === 'rejected' ? (
              <p className="m-0 px-4 py-3 text-muted-foreground">
                A rejected package keeps none of its bytes; only the findings above.
              </p>
            ) : !detail?.ok ? (
              <p className="notice error mx-4" role="alert">
                The files could not be read. {detail && !detail.ok ? detail.problem.detail : ''}
              </p>
            ) : (
              <>
                {open.diff && (
                  <p className="m-0 px-4 py-2 text-[13px]">
                    Manifest change: {diffSummary(open.diff)}. Digest{' '}
                    {shortDigest(open.diff.digestFrom)} → {shortDigest(open.diff.digestTo)}.
                  </p>
                )}
                {detail.data.files.map((f) => (
                  <details key={f.path} className="px-4 py-2">
                    <summary>
                      <Mono>{f.path}</Mono> · {f.kind} · {bytesLabel(f.bytes)} ·{' '}
                      <Mono>{shortDigest(f.digest)}</Mono>
                    </summary>
                    {f.content === null ? (
                      <p className="m-0 text-muted-foreground">Removed after 24 hours.</p>
                    ) : (
                      <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words text-[13px]">
                        {f.content}
                      </pre>
                    )}
                  </details>
                ))}
              </>
            )}
          </Section>
        )}
      </div>
    </>
  );
}

/** Who uses one skill: employees assigned it, runs and plan drafts given it. */
export async function UsedBy({
  tenantId,
  companyId,
  skillKey,
}: {
  tenantId: string;
  companyId: string;
  skillKey: string;
}) {
  const r = await read(
    api(
      SkillUsedBy,
      `/v1/companies/${encodeURIComponent(companyId)}/skills/${encodeURIComponent(skillKey)}/used-by`,
      { tenantId },
    ),
  );
  if (!r || (!r.ok && r.status === 404)) return null;
  if (!r.ok)
    return (
      <Section id="used-by-h" title="Used by">
        <p className="notice error mx-4" role="alert">
          Who uses this skill could not be read. {r.problem.detail}
        </p>
      </Section>
    );
  const u = r.data;
  const total = u.assignments.length + u.runs.length + u.planDrafts.length;
  return (
    <Section id="used-by-h" title="Used by" count={total}>
      {total === 0 ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">
          No employee is assigned it and no run or plan was given it.
        </p>
      ) : (
        <ul className="m-0 list-none p-0">
          {u.assignments.map((a) => (
            <li key={`a-${a.agentId}`} className="inbox-row">
              <span className="font-medium">{a.agentName}</span>{' '}
              <span className="text-muted-foreground">assigned</span>
            </li>
          ))}
          {u.runs.map((x) => (
            <li key={`r-${x.runId}`} className="inbox-row flex flex-wrap items-baseline gap-x-3">
              <Link href={`/t/${tenantId}/run/${x.runId}`}>Run {x.runId.slice(0, 8)}</Link>
              <span>{x.inFlight ? 'In flight' : x.runState}</span>
              <Link
                href={intakeHref(
                  tenantId,
                  companyId,
                  { version: x.versionId, path: 'SKILL.md' },
                  'version-file',
                )}
              >
                {x.version} <Mono>{shortDigest(x.packageDigest)}</Mono>
              </Link>
              {x.receiptState === 'excluded' && (
                <span className="text-muted-foreground">not given (excluded)</span>
              )}
            </li>
          ))}
          {u.planDrafts.map((d) => (
            <li
              key={`d-${d.planDraftId}`}
              className="inbox-row flex flex-wrap items-baseline gap-x-3"
            >
              <span>Plan draft {d.planDraftId.slice(0, 8)}</span>
              <span className="text-muted-foreground">{d.status}</span>
              <Mono>{shortDigest(d.packageDigest)}</Mono>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** One exact file of one version, as it was reviewed and digested. */
export async function VersionFileView({
  tenantId,
  companyId,
  versionId,
  path,
  crumbs,
}: {
  tenantId: string;
  companyId: string;
  versionId: string;
  path: string;
  crumbs: React.ReactNode;
}) {
  const r = await read(
    api(
      SkillVersionFile,
      `/v1/companies/${encodeURIComponent(companyId)}/skill-versions/${encodeURIComponent(versionId)}/files?path=${encodeURIComponent(path)}`,
      { tenantId },
    ),
  );
  if (!r?.ok)
    return (
      <>
        {crumbs}
        <PageHead title={path} />
        <p className="notice" role="status">
          That file was not found, or its version is not visible to you.{' '}
          <Link href={skillsHref(tenantId, companyId)}>Show every skill</Link>
        </p>
      </>
    );
  const f = r.data;
  return (
    <>
      {crumbs}
      <div id="version-file" role="region" aria-label={`${f.path} of ${f.key} ${f.version}`}>
        <PageHead
          title={f.path}
          reading={`${f.key} ${f.version} · ${f.kind}`}
          meta={
            <span>
              Package <Mono>{f.packageDigest}</Mono> · file <Mono>{f.digest}</Mono>
            </span>
          }
        />
        <p className="m-0 mb-3 text-[13px]">
          <Link href={skillsHref(tenantId, companyId, { skill: f.key }, 'skill')}>
            Open the skill
          </Link>
        </p>
        <pre className="max-h-[70vh] overflow-auto whitespace-pre-wrap break-words rounded border p-3 text-[13px]">
          {f.content}
        </pre>
      </div>
    </>
  );
}

/** The batch-revoke picker (GET form) and, with `?revoke=`, the review of that exact set. */
export async function RevokeSet({
  tenantId,
  companyId,
  installed,
  selected,
}: {
  tenantId: string;
  companyId: string;
  installed: { versionId: string; name: string; version: string }[];
  selected: string[];
}) {
  if (installed.length === 0) return null;
  const impact =
    selected.length > 0
      ? await read(
          api(
            SkillRevocationImpact,
            `/v1/companies/${encodeURIComponent(companyId)}/skill-revocation-previews`,
            {
              tenantId,
              method: 'POST',
              body: { versionIds: selected },
            },
          ),
        )
      : null;
  return (
    <Section id="revoke-set" title="Revoke several">
      <form method="get" className="grid gap-2 px-4 py-3">
        <fieldset className="m-0 grid gap-1 border-0 p-0">
          <legend className="text-[13px] font-medium">
            Installed versions to review for revocation
          </legend>
          {installed.map((v) => (
            <label key={v.versionId} className="flex items-center gap-2 text-[13px]">
              <input
                type="checkbox"
                name="revoke"
                value={v.versionId}
                defaultChecked={selected.includes(v.versionId)}
              />
              {v.name} {v.version}
            </label>
          ))}
        </fieldset>
        <div>
          <button type="submit" className="underline">
            Review what this would affect
          </button>
        </div>
      </form>
      {impact && !impact.ok && (
        <p className="notice error mx-4" role="alert">
          {impact.problem.detail}
        </p>
      )}
      {impact?.ok && (
        <div className="grid gap-3 px-4 pb-4 text-[13px]" aria-live="polite">
          <h3 className="m-0 text-base font-medium">Review the revocation</h3>
          <ul className="m-0 grid list-disc gap-0.5 pl-5">
            {impact.data.versions.map((v) => (
              <li key={v.versionId}>
                {v.name} {v.version} (revision {v.installationRevision}) ·{' '}
                <Mono>{shortDigest(v.packageDigest)}</Mono>
              </li>
            ))}
          </ul>
          <p className="m-0">
            {impact.data.assignments.length === 0
              ? 'No employee is assigned these.'
              : `Assigned to ${impact.data.assignments.map((a) => `${a.agentName} (${a.key})`).join(', ')}: they stop being given them.`}
          </p>
          <p className="m-0">
            {impact.data.runs.length === 0
              ? 'No queued or running run uses them.'
              : `${impact.data.runs.length} queued or running run${impact.data.runs.length === 1 ? ' is' : 's are'} refused ${impact.data.runs.length === 1 ? 'its' : 'their'} next step.`}{' '}
            {impact.data.planDrafts.length > 0 &&
              `${impact.data.planDrafts.length} plan draft${impact.data.planDrafts.length === 1 ? '' : 's'} still planning stop at the next model call.`}
          </p>
          <p className="m-0 text-muted-foreground">
            Revoked versions can never be installed again. Earlier runs keep their receipts. If
            anything above changes before you confirm, nothing is revoked.
          </p>
          <ActionForm
            id="revoke-batch"
            destructive
            action={revokeBatchAction.bind(null, tenantId, companyId, {
              versionIds: impact.data.versions.map((v) => v.versionId),
              impactDigest: impact.data.impactDigest,
            })}
            idempotencyKey={randomUUID()}
            submit={`Revoke ${impact.data.versions.length} version${impact.data.versions.length === 1 ? '' : 's'}`}
            pending="Revoking…"
            confirm={{
              title: 'Revoke the reviewed versions?',
              description: 'This cannot be undone.',
              action: 'Revoke',
            }}
            fields={[
              { kind: 'textarea', name: 'reason', label: 'Reason', required: true, maxLength: 500 },
            ]}
          />
        </div>
      )}
    </Section>
  );
}
