import { diffCatalogEvents } from '@aicos/backend-native';
import { diffContracts, type DiffResult, type Finding } from './diff.js';
import type { InterfaceProtocol } from './protocols.js';

/**
 * Conservative compatibility rules for event payload schemas (LIF-011, ADR-0044), from the
 * consumer's perspective. For what a provider SENDS (AsyncAPI `send`, a JSON Schema event):
 * - removing a field consumers read, changing its type, or no longer guaranteeing it: breaking;
 * - a new field, even a required one the producer must now send: compatible for consumers;
 * - an enum (or const) gaining values, or a new message on a channel: potentially breaking;
 * - a composed or otherwise unknown construct that changed: unknown.
 * For what a provider RECEIVES (AsyncAPI `receive`), consumers are the senders: a newly required
 * field, a narrowed enum or a changed type breaks them. "compatible" only ever means "no known
 * breaking structural change found by these rules".
 */
export const EVENT_DIFF_RULES_VERSION = 'aicos-event-diff@1';

function eventDiff(baseline: unknown, candidate: unknown, asyncapi: boolean): DiffResult {
  return JSON.parse(
    diffCatalogEvents(
      JSON.stringify(baseline) ?? 'null',
      JSON.stringify(candidate) ?? 'null',
      asyncapi,
    ),
  ) as DiffResult;
}
export function diffAsyncApi(baseline: unknown, candidate: unknown): DiffResult {
  return eventDiff(baseline, candidate, true);
}
export function diffEventSchemas(baseline: unknown, candidate: unknown): DiffResult {
  return eventDiff(baseline, candidate, false);
}

/** The diff rules of a protocol: `aicos-openapi-diff@1` or `aicos-event-diff@1`. */
export function diffForProtocol(
  protocol: InterfaceProtocol,
  baseline: unknown,
  candidate: unknown,
): DiffResult {
  if (protocol === 'asyncapi') return diffAsyncApi(baseline, candidate);
  if (protocol === 'json_schema_event') return diffEventSchemas(baseline, candidate);
  return diffContracts(baseline, candidate);
}

/**
 * Operations (`METHOD /path`, `SEND channel`, `EVENT name`) that a finding concerns. Findings are
 * located as `<operation key>` or `<operation key> <detail>`.
 */
export function affectedOperations(
  findings: Finding[],
  operations: readonly string[],
  severities: readonly Finding['severity'][] = ['breaking', 'unknown', 'potentially_breaking'],
): string[] {
  const relevant = findings.filter((f) => severities.includes(f.severity));
  return operations.filter((op) =>
    relevant.some((f) => f.location === op || f.location.startsWith(`${op} `)),
  );
}
