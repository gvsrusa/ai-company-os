import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import { Company, SkillChatDraft, SkillChatDraftList } from '@aicos/contracts';
import { Mono, PageHead, Section, Strip } from '@/components/bits';
import { shortDigest } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { when } from '@/components/chrome';
import { ListPane, type PaneGroup } from '@/components/list-pane';
import { api } from '@/server/api';
import { must } from '@/server/data';
import { approveAction } from '../../actions';
import { skillsHref } from '../../model';
import {
  addFileAction,
  detailsAction,
  removeFileAction,
  saveFileAction,
  submitAction,
} from '../actions';
import { FileDiff } from '../diff-view';
import { CHANGE_LABEL, chatDraftHref, chatDraftsHref } from '../model';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Skill draft' };
export const dynamic = 'force-dynamic';

/**
 * Cowork 06c (ADR-0223): one private skill draft made from selected conversation history, beside
 * the author's other drafts (Panes, ADR-0213). The author inspects every extracted passage, edits
 * files privately and compares installed with proposed text, then submits one digest for review.
 * Approval is the separate action an owner or admin takes on that exact digest. Anyone else's
 * draft is "not found": nothing of it is rendered.
 */
export default async function SkillChatDraftPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string; draftId: string }>;
  searchParams: Promise<{ file?: string }>;
}) {
  const { tenantId, companyId, draftId } = await params;
  const { file } = await searchParams;
  const t = { tenantId };
  const co$ = `/v1/companies/${encodeURIComponent(companyId)}`;
  const [company, d, list] = await Promise.all([
    api(Company, co$, t).then(must),
    api(SkillChatDraft, `${co$}/skill-drafts/${encodeURIComponent(draftId)}`, t).then(must),
    // If the list cannot be read, only the pane disappears (ADR-0213).
    api(SkillChatDraftList, `${co$}/skill-drafts`, t),
  ]);
  const open = d.state === 'open';
  const current =
    d.changes.find((c) => c.path === file) ??
    d.changes.find((c) => c.kind === 'instructions' && c.change !== 'removed') ??
    d.changes[0];
  const currentFile = d.files.find((f) => f.path === current?.path);
  const base = chatDraftsHref(tenantId, companyId);
  const groups: PaneGroup[] = list.ok
    ? (['open', 'submitted'] as const).map((s) => ({
        name: s === 'open' ? 'Private drafts' : 'Submitted for review',
        items: list.data.items
          .filter((i) => i.state === s)
          .map((i) => ({
            id: i.id,
            href: chatDraftHref(tenantId, companyId, i.id),
            title: `${i.name} ${i.version}`,
          })),
      }))
    : [];
  const sub = d.submission;
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}`}>{company.name}</Link> ›{' '}
        <Link href={skillsHref(tenantId, companyId)}>Skills</Link> ›{' '}
        <Link href={base}>Drafts from conversations</Link> ›{' '}
        <span aria-current="page">{d.name}</span>
      </nav>
      <div className="pane-split">
        <div className="pane-record">
          <PageHead
            title={d.name}
            reading={`${d.key} ${d.version} · draft revision ${d.revision}`}
            meta={
              <>
                <span>{d.mode === 'new' ? 'New skill' : `Revision of ${d.key}`}</span>
                <span>Private to you</span>
                <span>
                  Updated <time dateTime={d.updatedAt}>{when(d.updatedAt)}</time>
                </span>
              </>
            }
            lede={
              open
                ? 'Only you can see this draft. Edit it here, then submit it for review. Submitting does not approve, activate or assign it.'
                : 'Submitted for review. Its package is frozen; an owner or admin approves it as a separate action.'
            }
          />
          <Strip
            label="Draft facts"
            bays={[
              {
                label: 'Based on',
                value: d.base ? (
                  <>
                    Installed {d.base.version}, <Mono>{shortDigest(d.base.packageDigest)}</Mono>
                  </>
                ) : (
                  'Nothing installed (new skill)'
                ),
              },
              {
                label: 'Candidate',
                value: d.candidateDigest ? (
                  <Mono>{shortDigest(d.candidateDigest)}</Mono>
                ) : (
                  'Does not verify yet'
                ),
              },
              { label: 'Sources', value: `${d.sources.length} selected messages` },
            ]}
          />
          {!d.baseCurrent && open && (
            <p className="notice error m-0" role="alert">
              The installed version of {d.key} changed since this draft was made, so its diff is out
              of date and it cannot be submitted. Start a fresh draft from the conversation to
              compare with what is installed now.
            </p>
          )}

          <Section id="sources" title="Extracted passages" count={d.sources.length}>
            <p className="m-0 text-[13px] text-muted-foreground">
              Only these selected messages, with your redactions applied, went into the draft.
              Nothing was sent to a skill registry.
            </p>
            <ol className="m-0 grid list-none gap-3 p-0">
              {d.sources.map((s) => (
                <li key={s.messageId} className="grid gap-1 [overflow-wrap:anywhere]">
                  <p className="m-0 text-xs text-muted-foreground">
                    Message <span className="tabular-nums">#{s.sequence}</span>
                    {s.redactions.length > 0 &&
                      `, ${s.redactions.length} passage${s.redactions.length === 1 ? '' : 's'} redacted`}
                    , <Mono>{shortDigest(s.contentDigest)}</Mono>
                  </p>
                  {s.available ? (
                    <p className="m-0 whitespace-pre-wrap">{s.excerpt}</p>
                  ) : (
                    <p className="m-0 text-muted-foreground" role="status">
                      You can no longer read this message, so its text is not shown and this draft
                      cannot be submitted.
                    </p>
                  )}
                </li>
              ))}
            </ol>
            <p className="m-0">
              <Link
                href={`/t/${tenantId}/c/${companyId}/cowork/sessions/${encodeURIComponent(d.sessionId)}`}
              >
                Open the conversation
              </Link>
            </p>
          </Section>

          <Section id="files" title="Files" count={d.files.length}>
            <nav aria-label="Package files">
              <ul className="m-0 grid list-none gap-1 p-0">
                {d.changes.map((c) => (
                  <li key={c.path} className="flex flex-wrap items-baseline gap-2">
                    {c.change === 'removed' ? (
                      <span className="font-mono text-[13px] line-through">{c.path}</span>
                    ) : (
                      <Link
                        href={chatDraftHref(tenantId, companyId, d.id, c.path)}
                        aria-current={c.path === current?.path ? 'page' : undefined}
                        className="font-mono text-[13px]"
                      >
                        {c.path}
                      </Link>
                    )}
                    <span className="text-xs text-muted-foreground">
                      {CHANGE_LABEL[c.change]}
                      {c.kind === 'instructions' ? ', instructions' : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </nav>
            {d.issues.length > 0 && (
              <div className="notice error" role="status">
                <p className="m-0 font-medium">The package does not verify yet</p>
                <ul className="m-0 pl-5">
                  {d.issues.map((i) => (
                    <li key={`${i.path}:${i.message}`}>
                      <Mono>{i.path}</Mono>: {i.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {current && currentFile && open && (
              <ActionForm
                key={`${current.path}:${d.revision}`}
                id={`file-${current.path}`}
                action={saveFileAction.bind(
                  null,
                  tenantId,
                  companyId,
                  d.id,
                  d.revision,
                  current.path,
                )}
                fields={[
                  {
                    kind: 'textarea',
                    name: 'content',
                    label: `Edit ${current.path}`,
                    code: true,
                    defaultValue: currentFile.content,
                  },
                ]}
                submit="Save file"
                pending="Saving…"
              />
            )}
            {current && currentFile && open && current.kind === 'data' && (
              <ActionForm
                id={`remove-${current.path}`}
                action={removeFileAction.bind(
                  null,
                  tenantId,
                  companyId,
                  d.id,
                  d.revision,
                  current.path,
                )}
                fields={[]}
                submit={`Remove ${current.path}`}
                pending="Removing…"
                secondary
                compact
                confirm={{
                  title: `Remove ${current.path}?`,
                  description: 'The file leaves this private draft. You can add it again.',
                  action: 'Remove file',
                }}
              />
            )}
            {current && !open && currentFile && (
              <pre className="m-0 overflow-x-auto rounded-md border p-3 text-[13px] whitespace-pre-wrap">
                {currentFile.content}
              </pre>
            )}
            {open && (
              <details>
                <summary>Add a data file</summary>
                <ActionForm
                  id="add-file"
                  action={addFileAction.bind(null, tenantId, companyId, d.id, d.revision)}
                  fields={[
                    {
                      kind: 'text',
                      name: 'path',
                      label: 'Path',
                      help: 'A relative path such as data/terms.csv: letters, digits, ".", "_", "-", up to 5 folders.',
                      required: true,
                      maxLength: 600,
                    },
                    { kind: 'textarea', name: 'content', label: 'Content', code: true },
                  ]}
                  submit="Add file"
                  pending="Adding…"
                  secondary
                />
              </details>
            )}
          </Section>

          {current && (
            <Section id="diff" title={`Installed versus proposed: ${current.path}`}>
              <FileDiff path={current.path} before={current.baseContent} after={current.content} />
            </Section>
          )}

          {open && (
            <Section id="details" title="Name, version and tools">
              <ActionForm
                key={`details:${d.revision}`}
                id="details-form"
                action={detailsAction.bind(null, tenantId, companyId, d.id, d.revision)}
                fields={[
                  {
                    kind: 'text',
                    name: 'name',
                    label: 'Name',
                    required: true,
                    maxLength: 120,
                    defaultValue: d.name,
                  },
                  {
                    kind: 'textarea',
                    name: 'description',
                    label: 'Description',
                    required: true,
                    maxLength: 1000,
                    defaultValue: d.description,
                  },
                  {
                    kind: 'text',
                    name: 'version',
                    label: 'Version',
                    help: 'MAJOR.MINOR.PATCH, new for this key.',
                    required: true,
                    defaultValue: d.version,
                  },
                  {
                    kind: 'textarea',
                    name: 'requiredTools',
                    label: 'Required tools',
                    help: 'One per line. A skill only names what it needs; it grants no tool.',
                    defaultValue: d.requiredTools.join('\n'),
                  },
                ]}
                submit="Save details"
                pending="Saving…"
                secondary
              />
            </Section>
          )}

          <Section id="review" title="Review">
            {open ? (
              d.candidateDigest && d.baseCurrent && d.sources.every((s) => s.available) ? (
                <ActionForm
                  key={`submit:${d.revision}`}
                  id="submit-form"
                  action={submitAction.bind(null, tenantId, companyId, d.id, {
                    revision: d.revision,
                    candidateDigest: d.candidateDigest,
                  })}
                  fields={[]}
                  idempotencyKey={randomUUID()}
                  submit="Submit for review"
                  pending="Submitting…"
                  confirm={{
                    title: 'Submit this package for review?',
                    description: `Package ${shortDigest(d.candidateDigest)} at draft revision ${d.revision} becomes an unapproved version of ${d.key}. It is frozen; it is not approved, activated or assigned until an owner or admin approves it separately.`,
                    action: 'Submit for review',
                  }}
                />
              ) : (
                <p className="m-0 text-muted-foreground">
                  This draft cannot be submitted yet: fix what is listed above.
                </p>
              )
            ) : sub ? (
              <div className="grid gap-2">
                <p className="m-0">
                  Submitted <time dateTime={sub.submittedAt}>{when(sub.submittedAt)}</time> as{' '}
                  {sub.version.name} {sub.version.version},{' '}
                  <Mono>{shortDigest(sub.packageDigest)}</Mono>. Status:{' '}
                  {sub.version.status === 'draft'
                    ? 'waiting for approval'
                    : sub.version.status === 'approved'
                      ? 'approved'
                      : 'revoked'}
                  .
                </p>
                {sub.version.status === 'draft' &&
                  (d.canApprove ? (
                    <ActionForm
                      id="approve-form"
                      action={approveAction.bind(null, tenantId, companyId, d.key, {
                        versionId: sub.versionId,
                        packageDigest: sub.packageDigest,
                        priorRevision: d.installation?.revision ?? 0,
                      })}
                      fields={[]}
                      submit="Approve this version"
                      pending="Approving…"
                      secondary
                      confirm={{
                        title: `Approve ${sub.version.name} ${sub.version.version}?`,
                        description: `This pins digest ${shortDigest(sub.packageDigest)} for company use. It is not assigned to anyone until you assign it.`,
                        action: 'Approve',
                      }}
                    />
                  ) : (
                    <p className="m-0 text-muted-foreground">
                      An owner or admin approves it on the{' '}
                      <Link href={skillsHref(tenantId, companyId, { skill: d.key })}>
                        skill page
                      </Link>
                      .
                    </p>
                  ))}
              </div>
            ) : null}
          </Section>
        </div>
        {list.ok && (
          <ListPane
            label="Your skill drafts"
            title="Drafts from conversations"
            href={base}
            count={list.data.items.length}
            groups={groups}
            currentId={d.id}
          />
        )}
      </div>
    </>
  );
}
