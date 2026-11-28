import type { z } from 'zod';
import type { ImpactVersionResult } from '@aicos/contracts';
import { Mono, StatusBadge } from '@/components/bits';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

type Version = Omit<z.infer<typeof ImpactVersionResult>, 'interfaceId'>;

/** Outcome words, and the badge tone that carries them (outcome colour only). */
export const OUTCOME = {
  compatible: { status: 'succeeded', text: 'Compatible' },
  potentially_breaking: { status: 'pending', text: 'Potentially breaking' },
  breaking: { status: 'failed', text: 'Breaking' },
  unknown: { status: 'pending', text: 'Unknown' },
} as const;

export const VERSION_REASON: Record<string, string> = {
  comparison_limit: 'Not compared: this check reached its comparison limit.',
  not_compared: 'Not compared: the spec itself could not be compared.',
};

/** "1.0.0 · latest · sha256:abc…" — the version a comparison was made with. */
export function VersionLabel({ v }: { v: Version }) {
  return (
    <>
      <span className="font-medium">{v.semanticVersion}</span>
      {v.latest && <span className="text-muted-foreground"> (latest)</span>}
      <span className="block text-muted-foreground">
        <Mono>{v.digest.replace(/^sha256:/, '').slice(0, 12)}</Mono>
      </span>
    </>
  );
}

/** Why a version was not compared, or its first findings. */
export function VersionDetail({ v, className = '' }: { v: Version; className?: string }) {
  if (v.reason)
    return (
      <span className={`mt-1 block text-muted-foreground ${className}`}>
        {VERSION_REASON[v.reason]}
      </span>
    );
  if (v.findings.length === 0) return null;
  return (
    <ul className={`m-0 mt-1 list-disc pl-5 text-muted-foreground ${className}`}>
      {v.findings.slice(0, 3).map((f, n) => (
        <li key={n}>
          <Mono>{f.location}</Mono>: {f.message}
        </li>
      ))}
      {v.findingCount > 3 && <li>{v.findingCount - 3} more</li>}
    </ul>
  );
}

/**
 * Outcome badge with its detail. On narrow screens the detail moves under the version (render
 * `<VersionDetail className="sm:hidden" />` there) so the badge column stays narrow.
 */
export function VersionOutcome({ v }: { v: Version }) {
  return (
    <>
      <StatusBadge status={OUTCOME[v.compatibility].status} text={OUTCOME[v.compatibility].text} />
      <VersionDetail v={v} className="max-sm:hidden" />
    </>
  );
}

/** Consumers pinned to one version, with the environment of their dependency. */
export function pinnedText(v: Version) {
  return v.consumers.length
    ? v.consumers.map((c) => `${c.consumerName} (${c.environment})`).join(', ')
    : v.latest
      ? 'No consumer pins it'
      : 'No consumers';
}

/**
 * The per-version results a check recorded (ADR-0066), one row per interface and version:
 * the version and digest, the outcome, and the consumers pinned to it by environment.
 */
export function VersionTable({
  versions,
  caption,
}: {
  versions: (Version & { interfaceName?: string })[];
  caption: string;
}) {
  return (
    <Table>
      <caption className="sr-only">{caption}</caption>
      <TableHeader className="max-sm:hidden">
        <TableRow>
          <TableHead className="pl-0">Version</TableHead>
          <TableHead>Outcome</TableHead>
          <TableHead className="hidden sm:table-cell">Pinned by</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {versions.map((v) => (
          <TableRow
            key={`${v.interfaceName ?? ''}-${v.versionId}`}
            className="max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-y-1 max-sm:py-2 max-sm:[&>td]:border-0"
          >
            <TableCell className="pl-0 whitespace-normal max-sm:h-auto">
              {v.interfaceName && (
                <span className="block text-muted-foreground">{v.interfaceName}</span>
              )}
              <VersionLabel v={v} />
              <span className="block text-muted-foreground sm:hidden">{pinnedText(v)}</span>
              <VersionDetail v={v} className="sm:hidden" />
            </TableCell>
            <TableCell className="whitespace-normal max-sm:h-auto">
              <VersionOutcome v={v} />
            </TableCell>
            <TableCell className="hidden whitespace-normal sm:table-cell">
              <span className={v.consumers.length ? '' : 'text-muted-foreground'}>
                {pinnedText(v)}
              </span>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
