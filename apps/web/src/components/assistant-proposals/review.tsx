import Link from 'next/link';
import type { AssistantProposal, AssistantProposalChange } from '@aicos/contracts';
import { Mono, Section } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { shortDigest } from '@/components/catalog-bits';
import { applyProposalAction, refreshProposalAction, rejectProposalAction } from './actions';
import { FIELD_LABELS, appliersText, fieldAnchor, sideText, stateText } from './model';

/**
 * Cowork 05c (ADR-0240): per-editor diff leaves. Each shows what the record holds now (as it was
 * when proposed) and what the proposal would write; nothing else is part of the proposal.
 */
function Lines({ lines, mark }: { lines: string[]; mark?: boolean }) {
  return lines.length > 1 ? (
    <ul className="m-0 pl-5">
      {lines.map((l, i) => (
        <li key={i} className="break-words whitespace-pre-wrap">
          {mark && <span className="sr-only">Proposed: </span>}
          {l}
        </li>
      ))}
    </ul>
  ) : (
    <span className="break-words whitespace-pre-wrap">{lines[0]}</span>
  );
}

function DiffTable({ caption, changes }: { caption: string; changes: AssistantProposalChange[] }) {
  return (
    <div className="mx-4 overflow-x-auto">
      <table className="w-full border-collapse text-[13px]">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="text-left text-muted-foreground">
            <th scope="col" className="py-1 pr-4 font-medium">
              Field
            </th>
            <th scope="col" className="py-1 pr-4 font-medium">
              When proposed
            </th>
            <th scope="col" className="py-1 font-medium">
              Proposed
            </th>
          </tr>
        </thead>
        <tbody>
          {changes.map((c) => (
            <tr key={c.field} className="border-t align-top">
              <th scope="row" className="py-2 pr-4 text-left font-medium">
                {FIELD_LABELS[c.field] ?? c.field}
              </th>
              <td className="py-2 pr-4 text-muted-foreground">
                <Lines lines={sideText(c, 'before')} />
              </td>
              <td className="py-2">
                <Lines lines={sideText(c, 'after')} mark />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Shared assistant settings: avatar, emoji, prompt suggestions. */
export function SettingsDiff({ p }: { p: AssistantProposal }) {
  return (
    <DiffTable
      caption={`Proposed change to ${p.review.assistantName}’s settings`}
      changes={p.changes}
    />
  );
}

/** One person's picker defaults: model and thought level (permission is never proposed). */
export function DefaultsDiff({ p }: { p: AssistantProposal }) {
  return (
    <DiffTable
      caption={`Proposed change to your defaults for ${p.review.assistantName}`}
      changes={p.changes}
    />
  );
}

/**
 * The review of one proposal: state, who can apply, why it is out of date, the diff, and the
 * actions the reader is allowed. A rejected, replaced or stale proposal stays readable.
 */
export function ProposalReview({
  p,
  tenantId,
  companyId,
  returnHref,
}: {
  p: AssistantProposal;
  tenantId: string;
  companyId: string;
  /** The editor page without a hash; focus returns to the originating field. */
  returnHref: string;
}) {
  const pending = p.status === 'pending';
  const back = `${returnHref}#${fieldAnchor(p.originField)}`;
  const Diff = p.target.type === 'assistantSettings' ? SettingsDiff : DefaultsDiff;
  return (
    <Section id="proposal-h" title="Proposed change">
      <div id="proposal" role="region" aria-label="Proposal under review" className="grid gap-3">
        <p className="m-0 px-4 text-[13px]" role="status">
          <strong>{stateText(p)}.</strong> {appliersText(p)} Opened from{' '}
          <Link href={back}>{FIELD_LABELS[p.originField] ?? p.originField}</Link>.
        </p>
        {pending && p.review.stale && (
          <div className="notice mx-4" role="alert">
            <strong>This proposal no longer matches the record.</strong>
            <ul className="m-0 mt-1 pl-5">
              {p.review.staleReasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
            Refresh it to review the same values against what is true now.
          </div>
        )}
        {pending && p.expired && (
          <p className="notice mx-4" role="alert">
            This proposal expired before anyone applied it. Refresh it to review it again.
          </p>
        )}
        {p.status === 'superseded' && p.disposition?.supersededBy && (
          <p className="notice mx-4" role="status">
            A refreshed proposal replaced this one.{' '}
            <Link
              href={`${returnHref}&proposal=${encodeURIComponent(p.disposition.supersededBy)}#proposal`}
            >
              Open the refreshed proposal
            </Link>
          </p>
        )}
        {p.status === 'rejected' && p.disposition?.reason && (
          <p className="mx-4 my-0 text-[13px]">Reason: {p.disposition.reason}</p>
        )}
        <Diff p={p} />
        <p className="m-0 px-4 text-[12px] text-muted-foreground">
          {p.affectedScope === 'company' ? 'Affects everyone in the company' : 'Affects only you'} ·
          made from revision {p.baseRevision} · expires{' '}
          {new Date(p.expiresAt).toLocaleString('en-GB', {
            dateStyle: 'medium',
            timeStyle: 'short',
          })}{' '}
          · digest <Mono>{shortDigest(p.digest)}</Mono>
        </p>
        <div className="flex flex-wrap items-start gap-3 px-4">
          {p.review.canApply && (
            <ActionForm
              id="proposal-apply"
              action={applyProposalAction.bind(null, tenantId, companyId, p)}
              fields={[]}
              submit="Apply this change"
              pending="Applying…"
              compact
            />
          )}
          {pending && (p.review.stale || p.expired) && p.review.canReject && (
            <ActionForm
              id="proposal-refresh"
              action={refreshProposalAction.bind(null, tenantId, companyId, p)}
              fields={[]}
              submit="Refresh against the current record"
              pending="Refreshing…"
              secondary
              compact
            />
          )}
          {p.review.canReject && (
            <ActionForm
              id="proposal-reject"
              action={rejectProposalAction.bind(null, tenantId, companyId, p)}
              fields={[
                {
                  kind: 'text',
                  name: 'reason',
                  label: 'Reason (optional)',
                  maxLength: 500,
                },
              ]}
              submit="Reject"
              pending="Rejecting…"
              secondary
              compact
            />
          )}
        </div>
        {pending && !p.review.canApply && !p.review.stale && !p.expired && (
          <p className="m-0 px-4 text-[13px] text-muted-foreground">
            You can read this proposal; {appliersText(p).toLowerCase()}
          </p>
        )}
        <p className="m-0 px-4 text-[13px]">
          <Link href={back}>Back to the field</Link>
        </p>
      </div>
    </Section>
  );
}
