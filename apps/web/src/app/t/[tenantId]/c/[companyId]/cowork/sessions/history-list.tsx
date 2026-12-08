import Link from 'next/link';
import type { SessionHistoryItem } from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { when } from '@/components/chrome';
import { pinAction } from './history-actions';

const ROLE: Record<SessionHistoryItem['shared']['role'], string> = {
  owner: 'Yours',
  manager: 'Shared with you to manage',
  participant: 'Shared with you',
};

/**
 * Cowork 14b: one session row of the organized history. Personal state (unread, pin) is the
 * viewer's own; the pin controls carry the pinned order the viewer saw, so a change from another
 * tab is refused rather than overwritten.
 */
export function HistoryRow({
  tenantId,
  companyId,
  base,
  item,
  pinned,
  canPin,
}: {
  tenantId: string;
  companyId: string;
  base: string;
  item: SessionHistoryItem;
  pinned: string[];
  canPin: boolean;
}) {
  const s = item.session;
  const isPinned = pinned.includes(s.id);
  const at = pinned.indexOf(s.id);
  const expected = { kind: 'hidden' as const, name: 'expected', value: pinned.join(',') };
  const titleId = `session-${s.id}`;
  return (
    <li className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 border-b py-2 last:border-b-0">
      <Link
        href={`${base}/${encodeURIComponent(s.id)}`}
        className="grid min-w-0 flex-1 gap-0.5 no-underline [overflow-wrap:anywhere]"
        aria-describedby={`${titleId}-meta`}
      >
        <span id={titleId} className="font-medium text-foreground">
          {s.title}
          {item.personal.unread > 0 && (
            <span className="ml-2 text-sm font-normal text-foreground tabular-nums">
              · {item.personal.unread} unread
            </span>
          )}
        </span>
        <span className="text-sm text-muted-foreground">
          {s.lastMessage
            ? `${s.lastMessage.snippet}${s.lastMessage.snippet.length >= 140 ? '…' : ''}`
            : 'No messages yet'}
        </span>
        <span id={`${titleId}-meta`} className="text-xs text-muted-foreground">
          {s.project.name} · {ROLE[item.shared.role]}
          {item.shared.participantCount > 0 && ` · ${item.shared.participantCount + 1} people`} ·
          Last used <time dateTime={s.lastUsedAt}>{when(s.lastUsedAt)}</time>
          {item.shared.archivedAt && ' · Archived'}
        </span>
      </Link>
      {canPin && !item.shared.archivedAt && (
        <div className="flex flex-wrap gap-2">
          {isPinned && at > 0 && (
            <ActionForm
              id={`pin-up-${s.id}`}
              action={pinAction.bind(null, tenantId, companyId, s.id, 'up')}
              fields={[expected]}
              submit={<span aria-label={`Move ${s.title} up`}>Up</span>}
              pending="Moving…"
              secondary
              compact
            />
          )}
          {isPinned && at < pinned.length - 1 && (
            <ActionForm
              id={`pin-down-${s.id}`}
              action={pinAction.bind(null, tenantId, companyId, s.id, 'down')}
              fields={[expected]}
              submit={<span aria-label={`Move ${s.title} down`}>Down</span>}
              pending="Moving…"
              secondary
              compact
            />
          )}
          <ActionForm
            id={`pin-${s.id}`}
            action={pinAction.bind(null, tenantId, companyId, s.id, isPinned ? 'unpin' : 'pin')}
            fields={[expected]}
            submit={
              <span aria-label={`${isPinned ? 'Unpin' : 'Pin'} ${s.title}`}>
                {isPinned ? 'Unpin' : 'Pin'}
              </span>
            }
            pending={isPinned ? 'Unpinning…' : 'Pinning…'}
            secondary
            compact
          />
        </div>
      )}
    </li>
  );
}
