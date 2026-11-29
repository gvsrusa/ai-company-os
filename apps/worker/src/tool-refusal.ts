import { createHash } from 'node:crypto';
import type { ToolRefusal } from '@aicos/agent-runtime';

/**
 * ADR-0137: structured, deterministic workspace refusals (activity side). Only workspace
 * operations that change nothing outside the run are covered: listing, reading and writing.
 * Test runs (a failing test is a result, not a refusal), authorization refusals, provider and
 * pool outages, and lost working copies never produce one.
 */
export const REFUSABLE_TOOLS = [
  'workspace_list',
  'workspace_read',
  'workspace_write',
  // ADR-0147: a refused targeted edit changes nothing either.
  'workspace_edit',
  // ADR-0151: nor does a refused literal search.
  'workspace_search',
  // ADR-0156: nor does a refused listing of a directory's immediate entries.
  'workspace_children',
  // ADR-0164: nor does a refused deletion.
  'workspace_delete',
];

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** JSON with object keys sorted at every level: the same arguments always digest the same. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v !== null && typeof v === 'object')
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

/** A stable code for a refusal message (the message itself is digested into the key too). */
export function refusalCode(message: string): string {
  // ADR-0147: the targeted edit's own refusals.
  if (/^the file changed since revision /.test(message)) return 'stale_revision';
  // ADR-0159: a guarded whole-file write that would create a file that already exists.
  if (/\(file exists; its revision is /.test(message)) return 'file_exists';
  if (/\(split character\)/.test(message)) return 'split_character';
  if (/\(text mismatch\)/.test(message)) return 'text_mismatch';
  if (/^oldText occurs (?:\d+|more than 5) times in the file/.test(message))
    return 'ambiguous_text';
  if (/too large|more than|exceed|at most \d+/i.test(message)) return 'size_limit';
  if (/cursor|changed since this read began/i.test(message)) return 'stale_cursor';
  if (/no such file/i.test(message)) return 'not_found';
  if (/path|not allowed|escapes|symlink|relative|not a regular file/i.test(message))
    return 'path_refused';
  return 'invalid_input';
}

/** The refusal of one workspace call, keyed over everything that decides whether it repeats. */
export function workspaceRefusal(
  name: string,
  args: Record<string, unknown>,
  message: string,
  committedState: string | null,
): ToolRefusal | undefined {
  if (!REFUSABLE_TOOLS.includes(name)) return undefined;
  const code = refusalCode(message);
  const argumentsSha256 = sha256(canonicalJson(args));
  const key = sha256(
    JSON.stringify([name, argumentsSha256, code, sha256(message), committedState ?? 'unprepared']),
  );
  return { key, tool: name, code, message: message.slice(0, 300) };
}

/** The arguments' digest as recorded on the refused call's TOOL_FAILED event. */
export const argumentsDigest = (args: Record<string, unknown>) => sha256(canonicalJson(args));
