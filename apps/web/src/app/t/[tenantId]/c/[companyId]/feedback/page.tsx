import Link from 'next/link';
import type { Metadata } from 'next';
import { randomUUID } from 'node:crypto';
import {
  Company,
  FEEDBACK_DESCRIPTION_MAX,
  FEEDBACK_SCREENSHOT_MAX,
  FeedbackOverview,
  FeedbackReport,
  type SupportDestination,
} from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge, Strip } from '@/components/bits';
import { SectionTitle } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { FormOverlay } from '@/components/overlay';
import { ListPane, StateGlyph } from '@/components/list-pane';
import { buttonVariants } from '@/components/ui/button';
import { api } from '@/server/api';
import { must } from '@/server/data';
import {
  attachScreenshotAction,
  configureDestinationAction,
  createReportAction,
  discardAction,
  editReportAction,
  previewAction,
  reconcileAction,
  removeScreenshotAction,
  submitAction,
} from './actions';
import {
  DIAGNOSTIC_TEXT,
  GROUPS,
  MODULE_TEXT,
  REASON_TEXT,
  attemptText,
  deliveryLabel,
  diagnosticValue,
  kib,
  payloadText,
  prefill,
} from './model';
import { ScreenshotField } from './screenshot-field';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Report a problem' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MODULE_OPTIONS = Object.entries(MODULE_TEXT).map(([value, label]) => ({ value, label }));

/**
 * Cowork 27 (ADR-0239): write a support report, see exactly what support would receive (after
 * server-side redaction), remove what should not go, and send it once to the displayed
 * destination. Delivered means support's intake confirmed it with a signed receipt.
 */
export default async function Feedback({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const here = `/t/${tenantId}/c/${companyId}/feedback`;
  const [company, overview] = await Promise.all([
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(FeedbackOverview, `/v1/companies/${c}/feedback`, t),
  ]);
  const head = (
    <SectionTitle
      tenantId={tenantId}
      companyId={companyId}
      companyName={company.name}
      title="Report a problem"
      lede="Describe what went wrong. Before anything is sent you see exactly what support will receive and where it goes; secrets and record IDs are removed first."
      readOnly={
        overview.ok && !overview.data.viewer.canReport
          ? 'Read-only: reporting needs an owner, admin or member role.'
          : undefined
      }
    />
  );
  if (!overview.ok)
    return (
      <>
        {head}
        <div className="notice grid gap-1" role="alert">
          <p className="m-0">Reports could not be loaded: {overview.problem.detail}</p>
          <p className="m-0">Nothing was changed. Reload the page to try again.</p>
        </div>
      </>
    );
  const o = overview.data;
  const openId = sp.report && UUID.test(sp.report) ? sp.report : undefined;
  const open = openId ? await api(FeedbackReport, `/v1/feedback/reports/${openId}`, t) : null;
  const groups = GROUPS.map(([name, states]) => ({
    name,
    items: o.reports
      .filter((r) => states.includes(r.delivery))
      .map((r) => ({
        id: r.id,
        href: `${here}?report=${r.id}`,
        title: r.excerpt ?? `${MODULE_TEXT[r.module]} report`,
        right: <StateGlyph state={deliveryLabel(r.delivery).status} />,
      })),
  }));

  return (
    <>
      {head}
      <DestinationSection
        tenantId={tenantId}
        companyId={companyId}
        destination={o.destination}
        canConfigure={o.viewer.canConfigure}
      />
      <div className="pane-split">
        <div className="pane-record">
          {open && !open.ok ? (
            <div className="notice grid gap-1" role="alert">
              <p className="m-0">
                {open.status === 404
                  ? 'This report does not exist or is not yours. Reports are visible only to the person who wrote them.'
                  : `The report could not be loaded: ${open.problem.detail}`}
              </p>
              <p className="m-0">
                <Link href={here}>Start a new report</Link>
              </p>
            </div>
          ) : open?.ok ? (
            <ReportRecord
              tenantId={tenantId}
              companyId={companyId}
              here={here}
              r={open.data}
              destination={o.destination}
            />
          ) : o.viewer.canReport ? (
            <NewReport tenantId={tenantId} companyId={companyId} sp={sp} />
          ) : (
            <p className="text-muted-foreground py-2">
              Your role cannot send reports. An owner or admin can report a problem for you.
            </p>
          )}
        </div>
        <ListPane
          label="Your reports"
          title="Your reports"
          href={here}
          count={o.reports.length}
          groups={groups}
          currentId={openId}
          foot={
            o.reports.length === 0 ? (
              <p className="text-muted-foreground px-3 py-2 text-[13px]">No reports yet.</p>
            ) : undefined
          }
        />
      </div>
    </>
  );
}

function DestinationSection({
  tenantId,
  companyId,
  destination: d,
  canConfigure,
}: {
  tenantId: string;
  companyId: string;
  destination: SupportDestination | null;
  canConfigure: boolean;
}) {
  return (
    <Section
      id="destination"
      title="Where reports go"
      action={
        canConfigure ? (
          <FormOverlay
            trigger={d ? 'Change destination' : 'Set destination'}
            size="sm"
            title="Support destination"
            description="The operator-owned support intake for this company. Credentials stay in the secret store; only references are saved."
          >
            <ActionForm
              id="feedback-destination"
              action={configureDestinationAction.bind(null, tenantId, companyId)}
              fields={[
                {
                  kind: 'text',
                  name: 'label',
                  label: 'Name shown to people',
                  required: true,
                  maxLength: 120,
                  defaultValue: d?.label ?? '',
                },
                {
                  kind: 'text',
                  name: 'intakeUrl',
                  label: 'Intake URL',
                  help: 'The support-intake-v1 endpoint, such as https://support.example.com/intake.',
                  required: true,
                  maxLength: 500,
                  defaultValue: d?.intakeUrl ?? '',
                },
                {
                  kind: 'text',
                  name: 'tokenRef',
                  label: 'Bearer token secret',
                  help: 'A secret reference such as vault:SUPPORT_TOKEN.',
                  required: true,
                  maxLength: 134,
                  defaultValue: d?.tokenRef ?? '',
                },
                {
                  kind: 'text',
                  name: 'acceptanceKeyRef',
                  label: 'Acceptance key secret',
                  help: 'The key support signs receipts with. Must differ from the token.',
                  required: true,
                  maxLength: 134,
                  defaultValue: d?.acceptanceKeyRef ?? '',
                },
                { kind: 'hidden', name: 'expectedRevision', value: String(d?.revision ?? 0) },
              ]}
              submit="Save destination"
              pending="Saving…"
            />
          </FormOverlay>
        ) : undefined
      }
    >
      {d ? (
        <p className="m-0 py-1 text-sm">
          <strong>{d.label}</strong> at <Mono>{d.host}</Mono>, revision {d.revision}.{' '}
          {d.available
            ? 'Support delivery is not yet qualified: this deployment delivers only to a local test stand-in.'
            : 'Delivery to it is not available on this deployment (the support intake is not yet qualified), so reports stay as drafts.'}
        </p>
      ) : (
        <p className="m-0 py-1 text-sm" role="status">
          This company has no support destination yet. You can still write a report; it is kept as a
          draft until {canConfigure ? 'you set one' : 'an owner or admin sets one'}.
        </p>
      )}
    </Section>
  );
}

function NewReport({
  tenantId,
  companyId,
  sp,
}: {
  tenantId: string;
  companyId: string;
  sp: Record<string, string | undefined>;
}) {
  const p = prefill(sp);
  return (
    <>
      <PageHead title="New report" lede="It stays a private draft until you review and send it." />
      <ActionForm
        id="feedback-new"
        action={createReportAction.bind(null, tenantId, companyId)}
        idempotencyKey={randomUUID()}
        fields={[
          {
            kind: 'select',
            name: 'module',
            label: 'Where it happened',
            options: MODULE_OPTIONS,
            defaultValue: p.module,
          },
          {
            kind: 'textarea',
            name: 'description',
            label: 'What went wrong',
            help: 'What you did, what you expected and what happened. Do not paste passwords or tokens; anything that looks like one is removed.',
            required: true,
            maxLength: FEEDBACK_DESCRIPTION_MAX,
          },
          {
            kind: 'text',
            name: 'contact',
            label: 'Contact (optional)',
            help: 'How support can reach you, if you want a reply.',
            maxLength: 254,
          },
          ...(p.diagnostics.length
            ? [
                {
                  kind: 'checkboxes' as const,
                  name: 'diagnostics',
                  label: 'Diagnostics to include (untick to leave out)',
                  options: p.diagnostics.map((d) => ({
                    value: diagnosticValue(d),
                    label: `${DIAGNOSTIC_TEXT[d.key]}: ${d.value}`,
                  })),
                  defaultValues: p.diagnostics.map(diagnosticValue),
                },
              ]
            : []),
        ]}
        submit="Save draft"
        pending="Saving…"
      />
    </>
  );
}

function ReportRecord({
  tenantId,
  companyId,
  here,
  r,
  destination,
}: {
  tenantId: string;
  companyId: string;
  here: string;
  r: FeedbackReport;
  destination: SupportDestination | null;
}) {
  const l = deliveryLabel(r.delivery);
  const latest = r.attempts[0];
  const draft = r.status === 'draft';
  const reviewed =
    draft && r.review?.current && destination ? { review: r.review, destination } : null;
  const shotSrc = `${here}/screenshot/${r.id}?v=${r.screenshot?.sha256 ?? ''}`;
  return (
    <>
      <PageHead
        title={`${MODULE_TEXT[r.module]} report`}
        reading={`Revision ${r.revision}`}
        meta={
          <>
            <StatusBadge status={l.status} text={l.text} />
            <span>Updated {when(r.updatedAt)}</span>
          </>
        }
        actions={
          <Link className={buttonVariants({ variant: 'outline', size: 'sm' })} href={here}>
            New report
          </Link>
        }
      />

      {latest && (
        <Section id="delivery" title="Delivery">
          {latest.state === 'delivered' ? (
            <div
              id="receipt"
              tabIndex={0}
              role="group"
              aria-label="Delivery receipt"
              className="notice grid gap-1 focus-visible:outline-2"
            >
              <p className="m-0 font-medium">Delivered. Support confirmed it.</p>
              <Strip
                label="Receipt"
                bays={[
                  { label: 'Receipt', value: latest.acceptanceId, mono: true },
                  { label: 'Delivered', value: latest.finishedAt ? when(latest.finishedAt) : '' },
                  { label: 'Delivery key', value: latest.deliveryKey, mono: true },
                  { label: 'Payload digest', value: latest.payloadDigest, mono: true },
                ]}
              />
              <p className="text-muted-foreground m-0 text-[13px]">
                Its text, contact, diagnostics and screenshot were deleted here; this receipt is
                kept.
              </p>
            </div>
          ) : (
            <div className="notice grid gap-2" role="status">
              <p className="m-0">{attemptText(latest)}</p>
              <p className="text-muted-foreground m-0 text-[13px]">
                Delivery key <Mono>{latest.deliveryKey}</Mono>, sent {latest.sendCount}{' '}
                {latest.sendCount === 1 ? 'time' : 'times'}, claimed {when(latest.claimedAt)}
              </p>
              {latest.reconcilable && (
                <ActionForm
                  id="feedback-reconcile"
                  action={reconcileAction.bind(null, tenantId, companyId, r.id, latest.id)}
                  fields={[]}
                  submit="Check delivery"
                  pending="Asking support…"
                  secondary
                  compact
                />
              )}
            </div>
          )}
        </Section>
      )}

      {draft && (
        <Section id="review" title="What support will receive">
          {reviewed ? (
            <ReviewedPayload
              tenantId={tenantId}
              companyId={companyId}
              r={r}
              review={reviewed.review}
              d={reviewed.destination}
              shotSrc={shotSrc}
            />
          ) : (
            <div className="grid gap-2 py-1">
              <p className="m-0 text-sm">
                {r.review && !r.review.current
                  ? 'The report or the destination changed since your last review. Review it again before sending.'
                  : 'Review the exact payload and destination before sending. Nothing is sent by reviewing.'}
              </p>
              <ActionForm
                id="feedback-preview"
                action={previewAction.bind(null, tenantId, companyId, r.id, r.revision)}
                fields={[]}
                submit="Review before sending"
                pending="Preparing…"
              />
            </div>
          )}
        </Section>
      )}

      {(r.redactions.removed.length > 0 || r.redactions.descriptionRedactions > 0) && (
        <Section id="redactions" title="Removed before review">
          <ul className="m-0 grid gap-1 py-1 pl-5 text-sm">
            {r.redactions.descriptionRedactions > 0 && (
              <li>
                {r.redactions.descriptionRedactions} part
                {r.redactions.descriptionRedactions === 1 ? '' : 's'} of your description that
                looked like a secret or a private path, replaced by [redacted].
              </li>
            )}
            {r.redactions.removed.map((x, i) => (
              <li key={`${x.key}-${i}`}>
                {DIAGNOSTIC_TEXT[x.key]}: removed because it {REASON_TEXT[x.reason]}. The value was
                not kept.
              </li>
            ))}
          </ul>
        </Section>
      )}

      {draft && (
        <Section id="edit" title="Edit">
          <ActionForm
            id={`feedback-edit-${r.revision}`}
            action={editReportAction.bind(null, tenantId, companyId, r.id, r.revision)}
            fields={[
              {
                kind: 'select',
                name: 'module',
                label: 'Where it happened',
                options: MODULE_OPTIONS,
                defaultValue: r.module,
              },
              {
                kind: 'textarea',
                name: 'description',
                label: 'What went wrong',
                required: true,
                maxLength: FEEDBACK_DESCRIPTION_MAX,
                defaultValue: r.description ?? '',
              },
              {
                kind: 'text',
                name: 'contact',
                label: 'Contact (optional)',
                maxLength: 254,
                defaultValue: r.contact ?? '',
              },
              ...(r.diagnostics.length
                ? [
                    {
                      kind: 'checkboxes' as const,
                      name: 'diagnostics',
                      label: 'Diagnostics to include (untick to remove)',
                      options: r.diagnostics.map((d) => ({
                        value: diagnosticValue(d),
                        label: `${DIAGNOSTIC_TEXT[d.key]}: ${d.value}`,
                      })),
                      defaultValues: r.diagnostics.map(diagnosticValue),
                    },
                  ]
                : []),
            ]}
            submit="Save changes"
            pending="Saving…"
            secondary
          />
          <div className="grid gap-2 pt-4">
            {r.screenshot ? (
              <figure className="m-0 grid gap-1">
                {/* eslint-disable-next-line @next/next/no-img-element -- authenticated BFF route, not a static asset */}
                <img
                  src={shotSrc}
                  alt="The screenshot attached to this report"
                  className="max-h-72 w-auto max-w-full border object-contain"
                />
                <figcaption className="text-muted-foreground text-[13px]">
                  {r.screenshot.contentType}, {kib(r.screenshot.size)}, SHA-256{' '}
                  <Mono>{r.screenshot.sha256.slice(0, 16)}</Mono>
                </figcaption>
                <ActionForm
                  id="feedback-shot-remove"
                  action={removeScreenshotAction.bind(null, tenantId, companyId, r.id, r.revision)}
                  fields={[]}
                  submit="Remove screenshot"
                  pending="Removing…"
                  secondary
                  compact
                />
              </figure>
            ) : null}
            <ScreenshotField
              action={attachScreenshotAction.bind(null, tenantId, companyId, r.id, r.revision)}
              maxBytes={FEEDBACK_SCREENSHOT_MAX}
            />
          </div>
          <div className="pt-4">
            <ActionForm
              id="feedback-discard"
              action={discardAction.bind(null, tenantId, companyId, r.id, r.revision)}
              fields={[]}
              submit="Discard report"
              pending="Discarding…"
              destructive
              compact
              confirm={{
                title: 'Discard this report?',
                description:
                  'Its text, contact and screenshot are deleted now. It cannot be sent afterwards.',
                action: 'Discard',
              }}
            />
          </div>
        </Section>
      )}

      {r.attempts.length > 0 && (
        <Section id="attempts" title="Send attempts" count={r.attempts.length}>
          <ul className="grid">
            {r.attempts.map((a) => (
              <li key={a.id} className="grid gap-0.5 border-b py-2 text-sm last:border-b-0">
                <span className="flex flex-wrap items-baseline gap-x-3">
                  <StatusBadge
                    status={
                      a.state === 'delivered'
                        ? 'accepted'
                        : a.state === 'sending'
                          ? 'running'
                          : a.state === 'unknown'
                            ? 'pending'
                            : 'rejected'
                    }
                    text={
                      a.state === 'not_sent'
                        ? 'Not sent'
                        : a.state.charAt(0).toUpperCase() + a.state.slice(1)
                    }
                  />
                  <span className="text-muted-foreground text-[13px]">
                    {when(a.claimedAt)}, revision {a.reportRevision}, destination revision{' '}
                    {a.destinationRevision}
                  </span>
                </span>
                <span className="text-muted-foreground break-all text-[13px]">
                  Key <Mono>{a.deliveryKey}</Mono>
                  {a.acceptanceId ? (
                    <>
                      , receipt <Mono>{a.acceptanceId}</Mono>
                    </>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

function ReviewedPayload({
  tenantId,
  companyId,
  r,
  review,
  d,
  shotSrc,
}: {
  tenantId: string;
  companyId: string;
  r: FeedbackReport;
  review: NonNullable<FeedbackReport['review']>;
  d: SupportDestination;
  shotSrc: string;
}) {
  return (
    <div className="grid gap-3 py-1">
      <p className="m-0 text-sm">
        Destination: <strong>{d.label}</strong> at <Mono>{d.host}</Mono> (revision {d.revision}).
        Payload digest <Mono>{review.payloadDigest.slice(0, 19)}…</Mono>
      </p>
      <pre
        aria-label="The exact payload support will receive"
        tabIndex={0}
        className="bg-muted m-0 max-h-96 overflow-auto p-3 font-mono text-[12.5px] break-all whitespace-pre-wrap"
      >
        {payloadText(r)}
      </pre>
      {r.screenshot && (
        <figure className="m-0 grid gap-1">
          {/* eslint-disable-next-line @next/next/no-img-element -- authenticated BFF route, not a static asset */}
          <img
            src={shotSrc}
            alt="The screenshot that will be sent"
            className="max-h-72 w-auto max-w-full border object-contain"
          />
          <figcaption className="text-muted-foreground text-[13px]">
            Sent exactly as shown.
          </figcaption>
        </figure>
      )}
      {!d.available ? (
        <p className="notice m-0" role="status">
          Delivery to this destination is not available on this deployment. Your report is kept as a
          draft.
        </p>
      ) : (
        <ActionForm
          id={`feedback-submit-${r.revision}`}
          action={submitAction.bind(null, tenantId, companyId, r.id, {
            revision: r.revision,
            payloadDigest: review.payloadDigest,
            destinationRevision: review.destinationRevision,
          })}
          idempotencyKey={randomUUID()}
          fields={[]}
          submit={`Send to ${d.label}`}
          pending="Sending…"
          confirm={{
            title: `Send this report to ${d.label}?`,
            description: `Exactly the payload shown goes to ${d.host}. It is sent once; you will see whether support confirmed it.`,
            action: 'Send report',
          }}
        />
      )}
    </div>
  );
}
