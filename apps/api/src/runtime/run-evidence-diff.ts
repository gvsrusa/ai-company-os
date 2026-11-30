import { workspaceLineDiff } from '@aicos/backend-native';
/**
 * ADR-0157: a bounded line diff of two recorded file versions for the run inspector. Pure: no
 * I/O. Work is bounded (a Myers alignment that gives up past `maxWork` steps and then shows the
 * changed region as removed then added), and so is output (`maxLines` diff lines, each cut at
 * `maxChars` characters). Texts are untrusted content: returned as data, never interpreted.
 */

export interface DiffLine {
  op: 'context' | 'add' | 'remove';
  oldLine: number | null;
  newLine: number | null;
  text: string;
  clipped: boolean;
  noNewline: boolean;
}
export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}
export interface LineDiff {
  added: number;
  removed: number;
  hunks: DiffHunk[];
  truncated: boolean;
  minimal: boolean;
}
export interface DiffLimits {
  maxLines: number;
  maxChars: number;
  /** Most alignment steps before giving up on a minimal diff. */
  maxWork?: number;
  context?: number;
}

export function lineDiff(before: string, after: string, limits: DiffLimits): LineDiff {
  return JSON.parse(
    workspaceLineDiff(
      before,
      after,
      limits.maxLines,
      limits.maxChars,
      limits.maxWork ?? 1_000_000,
      limits.context ?? 3,
    ),
  ) as LineDiff;
}
