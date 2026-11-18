import { z } from 'zod';
import type { ChatMessage, ToolCall } from '@aicos/agent-runtime';

/**
 * Data contract between the platform worker and a private worker pool (RUN-012, ADR-0035).
 *
 * Pool activities run on customer-hosted infrastructure and receive only what one step needs:
 * messages, tool specs, a model route with its endpoint coordinates (the credential by reference
 * name, resolved from the pool's own environment), and a repository coordinate without a token.
 * Everything a pool returns is untrusted data: the platform worker parses it with these schemas
 * before anything is persisted, and an invalid result fails the step visibly.
 */

const SecretRefName = z.string().regex(/^env:[A-Z][A-Z0-9_]{2,63}$/);
const Uuid = z.uuid();
const Text = (max: number) => z.string().max(max);
const Count = z.number().int().min(0).max(100_000_000);

export const PoolEndpoint = z
  .object({
    alias: z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/),
    baseUrl: Text(500),
    credentialRef: SecretRefName.nullable(),
    pricing: z.object({ promptPer1kMicros: Count, completionPer1kMicros: Count }).strict(),
  })
  .strict();

/** Tool-call arguments from a pool: at most 64 KB serialized and 8 levels deep. */
export const MAX_TOOL_ARGUMENT_BYTES = 64 * 1024;
export const MAX_TOOL_ARGUMENT_DEPTH = 8;
function depth(v: unknown, limit: number): number {
  if (v === null || typeof v !== 'object') return 0;
  if (limit < 0) return Infinity;
  let d = 0;
  for (const x of Object.values(v)) d = Math.max(d, depth(x, limit - 1));
  return d + 1;
}
const ToolArguments = z
  .record(z.string(), z.unknown())
  .refine((a) => depth(a, MAX_TOOL_ARGUMENT_DEPTH) <= MAX_TOOL_ARGUMENT_DEPTH, {
    message: `arguments nest deeper than ${MAX_TOOL_ARGUMENT_DEPTH} levels`,
    // Zod runs every refinement unless one aborts. The size check serializes the value, and
    // JSON.stringify of a pathologically deep object throws RangeError (stack overflow) on some
    // platforms (observed on linux/arm64, Node 24) instead of yielding a validation failure.
    abort: true,
  })
  .refine((a) => Buffer.byteLength(JSON.stringify(a)) <= MAX_TOOL_ARGUMENT_BYTES, {
    message: `arguments exceed ${MAX_TOOL_ARGUMENT_BYTES} bytes`,
  });

// Output typed as the runtime's own ToolCall/ChatMessage (an absent optional field, never
// `undefined`, under exactOptionalPropertyTypes; strict objects never produce one).
export const PoolToolCall = z
  .object({
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(64),
    arguments: ToolArguments,
    invalid: Text(500).optional(),
  })
  .strict() as unknown as z.ZodType<ToolCall>;

const PoolChatMessage = z.union([
  z.object({ role: z.enum(['system', 'user']), content: z.string() }).strict(),
  z
    .object({
      role: z.literal('assistant'),
      content: z.string(),
      toolCalls: z.array(PoolToolCall).optional(),
    })
    .strict(),
  z
    .object({
      role: z.literal('tool'),
      toolCallId: z.string(),
      name: z.string(),
      content: z.string(),
    })
    .strict(),
]) as unknown as z.ZodType<ChatMessage>;

const PoolToolSpec = z
  .object({
    name: z.string().min(1).max(64),
    description: z.string(),
    parameters: z.record(z.string(), z.unknown()),
  })
  .strict();

export const PoolModelInput = z
  .object({
    tenantId: Uuid,
    runId: Uuid,
    route: z.string().regex(/^[a-z0-9-]+:[A-Za-z0-9._:/-]{1,100}$/),
    endpoint: PoolEndpoint.nullable(),
    messages: z.array(PoolChatMessage).max(500),
    tools: z.array(PoolToolSpec).max(20),
  })
  .strict();
export type PoolModelInput = z.infer<typeof PoolModelInput>;

/** A model call outcome, as data: provider failures are results, not activity failures. */
export const PoolModelOutcome = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      adapter: z
        .object({
          id: z.string().min(1).max(100),
          provider: z.string().min(1).max(100),
          model: z.string().min(1).max(200),
        })
        .strict(),
      response: z
        .object({
          content: Text(200_000),
          toolCalls: z.array(PoolToolCall).max(32),
          promptTokens: Count,
          completionTokens: Count,
          durationMs: Count,
          usageReported: z.boolean().optional(),
        })
        .strict(),
      latencyMs: Count,
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      /** Provider unavailable (connection, timeout, 5xx, 429): may fall back within policy. */
      transient: z.boolean(),
      error: Text(1000),
      latencyMs: Count,
    })
    .strict(),
]);
export type PoolModelOutcome = z.infer<typeof PoolModelOutcome>;

/** The run's repository, without a token: the pool resolves `credentialRef` in its own env. */
export const PoolRepo = z
  .object({
    tenantId: Uuid,
    runId: Uuid,
    owner: z.string().min(1).max(100),
    name: z.string().min(1).max(100),
    credentialRef: SecretRefName,
  })
  .strict();
export type PoolRepo = z.infer<typeof PoolRepo>;

const Sha = z.string().regex(/^[0-9a-f]{40}$/);
export const RelPath = z
  .string()
  .min(1)
  .max(300)
  .refine((p) => !p.startsWith('/') && !p.split('/').includes('..') && !p.includes('\0'), {
    message: 'must be a relative path inside the workspace',
  });

export const PoolPrepareInput = z
  .object({
    repo: PoolRepo,
    /** null: download the default-branch head; otherwise rebuild that base plus the writes. */
    baseSha: Sha.nullable(),
    writes: z.array(z.object({ path: RelPath, content: z.string() }).strict()).max(1000),
  })
  .strict();
export type PoolPrepareInput = z.infer<typeof PoolPrepareInput>;

export const PoolPrepared = z
  .object({
    baseSha: Sha,
    defaultBranch: z.string().min(1).max(255),
    files: Count,
    tarballSha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict();
export type PoolPrepared = z.infer<typeof PoolPrepared>;

export const PoolSandboxResult = z
  .object({
    exitCode: z.number().int().nullable(),
    stdout: Text(200_000),
    stderr: Text(200_000),
    timedOut: z.boolean(),
    durationMs: Count,
  })
  .strict();
export type PoolSandboxResult = z.infer<typeof PoolSandboxResult>;

export const PoolWorkspaceToolInput = z
  .object({
    repo: PoolRepo,
    name: z.enum(['workspace_list', 'workspace_read', 'workspace_write', 'run_tests']),
    arguments: z.record(z.string(), z.unknown()),
  })
  .strict();
export type PoolWorkspaceToolInput = z.infer<typeof PoolWorkspaceToolInput>;

/** `lost`: the pool has no working copy for the run (restart); the platform replays it. */
export const PoolWorkspaceToolResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('lost') }).strict(),
  z.object({ status: z.literal('error'), message: Text(500) }).strict(),
  z.object({ status: z.literal('listed'), files: z.array(RelPath).max(500) }).strict(),
  z.object({ status: z.literal('read'), path: RelPath, content: Text(200_000) }).strict(),
  z.object({ status: z.literal('written'), path: RelPath }).strict(),
  z.object({ status: z.literal('tested'), sandbox: PoolSandboxResult }).strict(),
]);
export type PoolWorkspaceToolResult = z.infer<typeof PoolWorkspaceToolResult>;

export const PoolPublishInput = z
  .object({
    repo: PoolRepo,
    baseSha: Sha,
    defaultBranch: z.string().min(1).max(255),
    branch: z.string().regex(/^aicos\/run-[0-9a-f]{8}$/),
    paths: z.array(RelPath).min(1).max(1000),
    taskTitle: z.string().max(300),
  })
  .strict();
export type PoolPublishInput = z.infer<typeof PoolPublishInput>;

export const PoolPublished = z.discriminatedUnion('status', [
  z.object({ status: z.literal('lost') }).strict(),
  z
    .object({
      status: z.literal('published'),
      sandbox: PoolSandboxResult,
      commitSha: Sha,
      pr: z
        .object({
          number: z.number().int().positive(),
          url: z
            .string()
            .max(500)
            .regex(/^https:\/\/[^\s/]+\/[^\s]+\/pull\/[0-9]+$/),
          state: z.enum(['open', 'closed', 'merged']),
        })
        .strict(),
    })
    .strict(),
]);
export type PoolPublished = z.infer<typeof PoolPublished>;

/**
 * A publication is accepted only for the run's own GitHub repository and an open pull request
 * (it was just created or found for the run branch). Returns the reason, or null.
 */
export function publicationProblem(
  pr: { url: string; number: number; state: string },
  repo: { owner: string; name: string },
): string | null {
  // GitHub owner and repository names are case-insensitive.
  const expected = `https://github.com/${repo.owner}/${repo.name}/pull/${pr.number}`;
  if (pr.url.toLowerCase() !== expected.toLowerCase())
    return "the pull request is not in the run's GitHub repository";
  if (pr.state !== 'open') return `the pull request is ${pr.state}, not open`;
  return null;
}

/** The sandbox test log as stored (same format on the platform and on a pool). */
export function testLog(r: PoolSandboxResult): string {
  return `$ node --test\n# exit ${r.exitCode}${r.timedOut ? ' (timed out)' : ''} after ${r.durationMs} ms\n\n${r.stdout}\n${r.stderr}`;
}

/** Pull request text for a run (same on the platform and on a pool). */
export function pullRequestText(input: {
  runId: string;
  taskTitle: string;
  paths: string[];
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  logSha256: string;
}): { title: string; body: string; commitMessage: string } {
  return {
    commitMessage: `${input.taskTitle.slice(0, 60)}\n\nAI Company OS run ${input.runId}`,
    title: `[AI] ${input.taskTitle.slice(0, 200)}${input.passed ? '' : ' (tests failing)'}`,
    body: [
      `Opened by an AI Company OS agent run (${input.runId}). **Unverified until a person reviews it.**`,
      '',
      `Task: ${input.taskTitle}`,
      `Files changed: ${input.paths.map((p) => `\`${p}\``).join(', ')}`,
      `Sandbox tests before publishing: ${input.passed ? 'passed' : `failed (exit ${input.exitCode}${input.timedOut ? ', timed out' : ''})`}; log digest \`${input.logSha256}\`.`,
    ].join('\n'),
  };
}

/** Human-readable first issue of a failed parse, for the visible failure event. */
export function firstIssue(e: z.ZodError): string {
  const i = e.issues[0];
  return i ? `${i.path.join('.') || '(root)'}: ${i.message}` : 'invalid';
}
