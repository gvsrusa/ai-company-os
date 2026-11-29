'use client';

import type { z } from 'zod';
import type { PushLastDelivery } from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { Mono, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { FormOverlay } from '@/components/overlay';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { renamePushDeviceAction, revokePushDeviceAction } from '@/app/notification-actions';

export interface PushDevice {
  id: string;
  /** The person's own name for the browser; null when unnamed (legacy rows included). */
  label: string | null;
  /** SHA-256 of the endpoint (base64url): matched against this browser's, never displayed. */
  endpointDigest: string;
  kinds: string[];
  createdAt: string;
  /** ADR-0142: the most recent recorded delivery to this browser; null when none is recorded. */
  lastDelivery: z.infer<typeof PushLastDelivery> | null;
}

type Last = z.infer<typeof PushLastDelivery>;
/** ADR-0142: a short word for each state, and the badge tone it takes (outcomes only coloured). */
const STATE: Record<Last['state'], { status: string; text: string }> = {
  accepted: { status: 'accepted', text: 'Accepted by push service' },
  waiting: { status: 'queued', text: 'Waiting to send' },
  retry_scheduled: { status: 'pending', text: 'Retry scheduled' },
  retries_exhausted: { status: 'failed', text: 'Not delivered' },
  rejected: { status: 'failed', text: 'Refused by push service' },
  network_uncertain: { status: 'unknown', text: 'Not confirmed' },
  skipped_work_moved: { status: 'skipped', text: 'Skipped: the work moved' },
  skipped_already_alerted: { status: 'skipped', text: 'Skipped: already alerted' },
  skipped_kind_off: { status: 'skipped', text: 'Skipped: kind turned off' },
  skipped_expired: { status: 'skipped', text: 'Skipped: too old to send' },
  skipped_not_member: { status: 'skipped', text: 'Skipped: not an active member' },
  skipped_not_configured: { status: 'skipped', text: 'Skipped: push not set up' },
  skipped: { status: 'skipped', text: 'Skipped' },
};

/** The last notification attempt for one browser, in plain language (ADR-0142). */
function LastDelivery({ d, kindLabels }: { d: Last | null; kindLabels: Record<string, string> }) {
  if (!d) return <span className="text-muted-foreground">No recorded attempt</span>;
  const s = STATE[d.state];
  const at = d.attemptedAt ?? d.finishedAt;
  return (
    <span className="grid justify-items-start gap-1">
      <StatusBadge status={s.status} text={s.text} />
      <span className="text-[13px] text-muted-foreground">
        {d.explanation}
        {d.httpStatus !== null && (d.state === 'rejected' || d.state === 'retries_exhausted') && (
          <> (HTTP {d.httpStatus})</>
        )}
      </span>
      <span className="text-[13px] text-muted-foreground">
        About: {kindLabels[d.kind] ?? d.kind}.{' '}
        {at ? (
          <>
            {d.attemptedAt ? 'Last attempt' : 'Recorded'}{' '}
            <span className="tabular-nums">{when(at)}</span>
          </>
        ) : (
          <>
            Planned <span className="tabular-nums">{when(d.plannedAt)}</span>
          </>
        )}
        {d.attempts > 1 && <>, {d.attempts} attempts</>}
        {d.nextRetryAt && (
          <>
            ; next try <span className="tabular-nums">{when(d.nextRetryAt)}</span>
          </>
        )}
        .
      </span>
    </span>
  );
}

/** A short opaque id that tells unnamed browsers apart (the subscription id's first 8 digits). */
export const shortId = (id: string) => id.slice(0, 8);
const deviceName = (d: PushDevice) => d.label ?? 'Unnamed browser';

/**
 * ADR-0141 "My notification devices": every browser the signed-in person subscribed in this
 * organization, with its name, registration date and kinds, the current one marked, each
 * renamed or revoked on its own, so a lost or replaced browser can be turned off from another.
 * Endpoints and keys never reach this list; only the endpoint digest marks "This browser".
 */
export function PushDevices({
  tenantId,
  devices,
  current,
  kindLabels,
  headingId,
}: {
  tenantId: string;
  devices: PushDevice[];
  /** This browser's endpoint digest, when it has a subscription and the digest is computable. */
  current: string | null;
  kindLabels: Record<string, string>;
  headingId: string;
}) {
  const kinds = (d: PushDevice) => d.kinds.map((k) => kindLabels[k] ?? k).join(', ') || 'Nothing';
  return (
    <div className="grid gap-2">
      <h3 id={headingId} className="m-0 text-[15px] font-semibold">
        My notification devices
        <span className="ml-2 font-normal text-muted-foreground tabular-nums">
          {devices.length}
        </span>
      </h3>
      <p className="m-0 text-[13px] text-muted-foreground">
        Every browser you turned notifications on in, for this organization, and what happened to
        the last notification for it. Revoke one you lost or replaced; it stops receiving
        notifications from here at once.
      </p>
      {devices.length === 0 ? (
        <p className="m-0 text-muted-foreground">No browser is subscribed in this organization.</p>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <Table aria-labelledby={headingId}>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-3">Browser</TableHead>
                <TableHead className="max-sm:hidden">Registered</TableHead>
                <TableHead className="max-sm:hidden">Notifies about</TableHead>
                <TableHead className="max-sm:hidden">Last notification</TableHead>
                <TableHead className="pr-3 text-right">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {devices.map((d) => {
                const here = current !== null && d.endpointDigest === current;
                const name = deviceName(d);
                return (
                  <TableRow key={d.id}>
                    <TableCell className="pl-3 align-top whitespace-normal">
                      <span className="font-medium break-words">{name}</span>{' '}
                      <Mono>{shortId(d.id)}</Mono>
                      {here && (
                        <Badge variant="outline" className="ml-2">
                          This browser
                        </Badge>
                      )}
                      <span className="block text-[13px] text-muted-foreground sm:hidden">
                        Registered <span className="tabular-nums">{when(d.createdAt)}</span> ·{' '}
                        {kinds(d)}
                      </span>
                      <span className="mt-1 block sm:hidden">
                        <LastDelivery d={d.lastDelivery} kindLabels={kindLabels} />
                      </span>
                    </TableCell>
                    <TableCell className="align-top tabular-nums max-sm:hidden">
                      {when(d.createdAt)}
                    </TableCell>
                    <TableCell className="align-top text-[13px] whitespace-normal max-sm:hidden">
                      {kinds(d)}
                    </TableCell>
                    <TableCell className="align-top whitespace-normal max-sm:hidden">
                      <LastDelivery d={d.lastDelivery} kindLabels={kindLabels} />
                    </TableCell>
                    <TableCell className="pr-3 align-top">
                      <div className="flex flex-wrap justify-end gap-2">
                        <FormOverlay
                          size="sm"
                          title="Rename this browser"
                          description={`Registered ${when(d.createdAt)}, id ${shortId(d.id)}. Only you see this name.`}
                          trigger={
                            <>
                              Rename<span className="sr-only"> {name}</span>
                            </>
                          }
                        >
                          <ActionForm
                            id={`rename-${d.id}`}
                            action={renamePushDeviceAction.bind(null, tenantId, d.id)}
                            fields={[
                              {
                                kind: 'text',
                                name: 'label',
                                label: 'Name',
                                help: 'For example “Work laptop”. Up to 60 characters; leave empty to remove the name.',
                                maxLength: 60,
                                defaultValue: d.label ?? '',
                              },
                            ]}
                            submit="Save name"
                            pending="Saving…"
                          />
                        </FormOverlay>
                        <ActionForm
                          id={`revoke-${d.id}`}
                          action={revokePushDeviceAction.bind(null, tenantId, d.id)}
                          fields={[]}
                          submit={
                            <>
                              Revoke<span className="sr-only"> {name}</span>
                            </>
                          }
                          pending="Revoking…"
                          secondary
                          compact
                          destructive
                          confirm={{
                            title: here
                              ? 'Revoke notifications in this browser?'
                              : `Revoke “${name}”?`,
                            description: `${
                              here ? 'This browser' : `The browser registered ${when(d.createdAt)}`
                            } stops receiving notifications from this organization, including any still waiting to be sent. Other organizations and your other browsers are not affected.`,
                            action: 'Revoke',
                          }}
                        />
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
