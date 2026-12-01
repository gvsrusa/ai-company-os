import { sandboxTestOutcome } from '@aicos/backend-native';
import { z } from 'zod';
import { RUNTIME_COMPONENT_KINDS } from '@aicos/contracts';
import {
  MAX_OUTPUT_TOKENS_PER_CALL,
  POOL_MODEL_MAX_MESSAGES,
  untrusted,
  type ChatMessage,
  type ToolCall,
} from '@aicos/agent-runtime';
import {
  POOL_JOB_MAX_BYTES,
  TEST_OUTCOME_TEXT,
  TEST_RUNNER_SPECS,
  TEST_RUNNERS,
  TEST_TIMEOUT_SECONDS,
  testCommand,
  type TestOutcome,
  type TestProfileSnapshot,
  type TestRunner,
} from '@aicos/domain';
import { PUBLICATION_CONFLICT_KINDS } from './publication.js';
import {
  READ_CURSOR_PATTERN,
  READ_WINDOW_MAX_BYTES,
  READ_WINDOW_MIN_BYTES,
} from './read-window.js';
import {
  SEARCH_CURSOR_PATTERN,
  SEARCH_MAX_FILES,
  SEARCH_MAX_MATCHES,
  SEARCH_SCAN_BYTES,
} from './workspace-search.js';
import {
  CHILDREN_CURSOR_PATTERN,
  CHILDREN_NAME_MAX,
  CHILDREN_PAGE_SIZE,
} from './workspace-children.js';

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
    // ADR-0137: the platform's bounded conversation keeps every call within this cap.
    messages: z.array(PoolChatMessage).max(POOL_MODEL_MAX_MESSAGES),
    tools: z.array(PoolToolSpec).max(20),
    /**
     * ADR-0119: the step's output allowance, computed on the platform from the run's recorded
     * usage and pinned limits. The pool sends it (or its own smaller cap) to the provider as an
     * enforced ceiling. Every pool worker released before this field refuses a job that carries
     * it (the input is strict), so an older worker never runs such a call unbounded. Optional
     * here only so this worker still serves a platform that does not send it yet.
     */
    maxOutputTokens: z.number().int().min(1).max(MAX_OUTPUT_TOKENS_PER_CALL).optional(),
  })
  .strict();
export type PoolModelInput = z.infer<typeof PoolModelInput>;
/** The model_step input field an older pool worker does not know (ADR-0119). */
export const POOL_OUTPUT_ALLOWANCE_FIELD = 'maxOutputTokens';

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
          /** The provider's completion reason, normalised (ADR-0097). */
          finishReason: z
            .string()
            .regex(/^[a-z][a-z0-9_]{0,39}$/)
            .optional(),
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

/** The run's test profile snapshot (ADR-0074): a runner name, never a command line. */
export const PoolTestProfile = z
  .object({
    runner: z.enum(TEST_RUNNERS),
    version: z.number().int().min(0).max(1_000_000),
    timeoutSeconds: z.number().int().min(TEST_TIMEOUT_SECONDS.min).max(TEST_TIMEOUT_SECONDS.max),
  })
  .strict();

/** A rework that continues from an open pull request (ADR-0074): its number and pinned head. */
export const PoolContinuation = z
  .object({ number: z.number().int().positive(), headSha: Sha })
  .strict();
export type PoolContinuation = z.infer<typeof PoolContinuation>;
export const RelPath = z
  .string()
  .min(1)
  .max(300)
  .refine((p) => !p.startsWith('/') && !p.split('/').includes('..') && !p.includes('\0'), {
    message: 'must be a relative path inside the workspace',
  });

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
/**
 * ADR-0164 (aicos-private-worker/1.1.0): one recorded operation on a path in a rebuild,
 * preparation or publication: its whole content, or `null` for a deletion (the explicit absent
 * state; `''` is an empty file). Older releases refuse a null content (strict input), and the
 * lease claim never gives a job carrying one to a known-older worker (`workspace_delete`).
 */
const FileOpItem = (max?: number) =>
  z
    .object({ path: RelPath, content: (max ? z.string().max(max) : z.string()).nullable() })
    .strict();
/**
 * ADR-0159: the manifest of a compact rebuild. `history` is the path and content digest of every
 * recorded write in event order (what the committed state is derived from); `files` is the final
 * digest of each changed path in first-write order. The worker checks that the history derives
 * `state` from `baseSha`, that `files` is exactly the history's last write per path, and that the
 * rebuilt directory holds those bytes before it marks the copy current.
 */
export const CompactManifest = z
  .object({
    v: z.literal(1),
    baseSha: Sha,
    state: Digest,
    /** ADR-0164: a deletion's digest is null. */
    history: z.array(z.object({ path: RelPath, sha256: Digest.nullable() }).strict()).max(1000),
    files: z.array(z.object({ path: RelPath, sha256: Digest.nullable() }).strict()).max(1000),
  })
  .strict();
export type CompactManifest = z.infer<typeof CompactManifest>;

export const PoolPrepareInput = z
  .object({
    repo: PoolRepo,
    /** null: download the default-branch head; otherwise rebuild that base plus the writes. */
    baseSha: Sha.nullable(),
    writes: z.array(FileOpItem()).max(1000),
    /** First preparation of a continuing rework: start at the pull request's pinned head. */
    continuation: PoolContinuation.nullable().optional(),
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
    /** ADR-0204: what executed it, as a native private worker's container engine reported. */
    runtime: z
      .object({
        components: z
          .array(
            z
              .object({
                kind: z.enum(RUNTIME_COMPONENT_KINDS),
                version: z.string().min(1).max(300),
              })
              .strict(),
          )
          .max(16),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PoolSandboxResult = z.infer<typeof PoolSandboxResult>;

export const PoolWorkspaceToolInput = z
  .object({
    repo: PoolRepo,
    /**
     * ADR-0147: `workspace_edit` (aicos-private-worker/0.7.0; older releases refuse it).
     * ADR-0151: `workspace_search` (aicos-private-worker/0.8.0; older releases refuse it).
     * ADR-0156: `workspace_children` (aicos-private-worker/0.9.0; older releases refuse it).
     */
    name: z.enum([
      'workspace_list',
      'workspace_read',
      'workspace_write',
      'workspace_edit',
      'workspace_search',
      'workspace_children',
      /** ADR-0164: `workspace_delete` (aicos-private-worker/1.1.0; older releases refuse it). */
      'workspace_delete',
      'run_tests',
    ]),
    arguments: z.record(z.string(), z.unknown()),
    /** run_tests: the run's test profile (absent: the Node.js default). */
    testProfile: PoolTestProfile.optional(),
    /**
     * ADR-0127: the run's committed workspace state (base commit plus recorded writes). The pool
     * answers `lost` unless its working copy holds exactly this state, and binds listing
     * continuations to it. Its presence also asks for the paged listing response; every pool
     * worker released before it refuses the field (the input is strict), so an older worker
     * never serves a run whose listing it would cut off silently.
     */
    workspaceState: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .optional(),
    /**
     * ADR-0136: a bounded workspace_read (one page; the cursor of the previous page, or null for
     * the first). Answered with `read_window`. Sent only with `workspaceState` and only for a
     * bounded read; every pool worker released before it refuses the field (strict input), so
     * an older worker never answers a page request with a whole file.
     */
    readWindow: z
      .object({
        cursor: z.string().regex(READ_CURSOR_PATTERN).nullable(),
        maxBytes: z.number().int().min(READ_WINDOW_MIN_BYTES).max(READ_WINDOW_MAX_BYTES),
      })
      .strict()
      .optional(),
    /**
     * ADR-0151: a bounded read that also asks for the file's revision (sent only with
     * `readWindow`, on runs that offer it). Every pool worker released before 0.8.0 refuses the
     * field (strict input), and the lease claim never gives it to a known-older one.
     */
    readRevision: z.literal(true).optional(),
    /**
     * ADR-0147: a workspace_edit's bound from the run's records: the most serialized bytes the
     * edited content may take in the run's publication and rebuild jobs. Sent with every edit.
     */
    edit: z
      .object({ maxSerializedBytes: z.number().int().min(0).max(POOL_JOB_MAX_BYTES) })
      .strict()
      .optional(),
    /**
     * ADR-0159: a guarded workspace_write's precondition (sent only on runs that offer it):
     * create the file only if it is absent, or replace it only while it is this revision. The
     * pool checks it against its committed copy before marking anything pending. Every pool
     * worker released before 1.0.0 refuses the field (strict input), and the lease claim never
     * gives it to a known-older one.
     */
    writeGuard: z
      .union([
        z.object({ ifAbsent: z.literal(true) }).strict(),
        z.object({ revision: z.string().regex(/^sha256:[0-9a-f]{64}$/) }).strict(),
      ])
      .optional(),
    /**
     * ADR-0132: the working copy was reported lost; this job rebuilds it and runs the operation
     * on the same worker. The pinned base (with its archive digest) and the run's verified
     * recorded writes must reproduce exactly `workspaceState`, or nothing runs. `operation` is
     * the tool call's sequence number in the run (one logical outcome is recorded for it). Every
     * pool worker released before 0.5.0 refuses the field (strict input).
     */
    recovery: z
      .object({
        baseSha: Sha,
        tarballSha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
        /** Every recorded write in order (ADR-0132). */
        writes: z.array(FileOpItem()).max(1000).optional(),
        /**
         * ADR-0159 (compact rebuild, aicos-private-worker/1.0.0): instead of `writes`, the
         * latest committed content of each changed path, in first-write order, with the
         * manifest that ties them to the base and the committed state. Older releases refuse
         * both fields (strict input); the lease claim never gives them to a known-older one.
         */
        files: z.array(FileOpItem(200_000)).max(1000).optional(),
        manifest: CompactManifest.optional(),
        operation: z.object({ seq: z.number().int().min(0).max(1_000_000_000) }).strict(),
      })
      .strict()
      .refine(
        (r) =>
          r.manifest === undefined
            ? r.writes !== undefined && r.files === undefined
            : r.writes === undefined && r.files !== undefined,
        { message: 'either writes, or files with their manifest' },
      )
      .optional(),
  })
  .strict();
/** The workspace_tool operation a pool worker before 1.1.0 refuses (ADR-0164). */
export const POOL_WORKSPACE_DELETE_TOOL = 'workspace_delete';
/** The workspace_tool input field a pool worker before 1.0.0 does not know (ADR-0159). */
export const POOL_WRITE_GUARD_FIELD = 'writeGuard';
/** The recovery field of a compact rebuild a pool worker before 1.0.0 does not know (ADR-0159). */
export const POOL_COMPACT_MANIFEST_FIELD = 'manifest';
/** The workspace_tool input field a pool worker before 0.8.0 does not know (ADR-0151). */
export const POOL_READ_REVISION_FIELD = 'readRevision';
/** The workspace_tool input field a pool worker before 0.5.0 does not know (ADR-0136). */
export const POOL_READ_WINDOW_FIELD = 'readWindow';
/** The workspace_tool / run_tests field of a same-worker recovery (ADR-0132; 0.5.0). */
export const POOL_WORKSPACE_RECOVERY_FIELD = 'recovery';
/** The workspace_tool / run_tests input field an older pool worker does not know (ADR-0127). */
export const POOL_WORKSPACE_STATE_FIELD = 'workspaceState';
export type PoolWorkspaceToolInput = z.infer<typeof PoolWorkspaceToolInput>;

/** `lost`: the pool has no working copy for the run (restart); the platform replays it. */
export const PoolWorkspaceToolResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('lost') }).strict(),
  z.object({ status: z.literal('error'), message: Text(500) }).strict(),
  z
    .object({
      status: z.literal('listed'),
      files: z.array(RelPath).max(500),
      /**
       * ADR-0127 (asked for with `workspaceState`): eligible files under the directory in total,
       * and the continuation of the listing (null: this page completes it). A response without
       * them is from an older pool and is refused, never shown as a complete listing.
       */
      total: Count.optional(),
      next: z
        .string()
        .regex(/^wl1:[A-Za-z0-9_-]{1,2000}$/)
        .nullable()
        .optional(),
    })
    .strict(),
  z.object({ status: z.literal('read'), path: RelPath, content: Text(200_000) }).strict(),
  /** ADR-0136 (asked for with `readWindow`): one page of a file and its continuation. */
  z
    .object({
      status: z.literal('read_window'),
      path: RelPath,
      content: Text(READ_WINDOW_MAX_BYTES),
      start: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      end: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      complete: z.boolean(),
      next: z.string().regex(READ_CURSOR_PATTERN).nullable(),
      /** ADR-0151 (asked for with `readRevision`): the file's revision, null when too large. */
      revision: z
        .string()
        .regex(/^sha256:[0-9a-f]{64}$/)
        .nullable()
        .optional(),
    })
    .strict(),
  /** ADR-0151: one page of a literal search and its continuation. */
  z
    .object({
      status: z.literal('searched'),
      path: z.union([z.literal('.'), RelPath]),
      matches: z
        .array(
          z
            .object({
              path: RelPath,
              start: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
              excerpt: Text(2_000),
            })
            .strict(),
        )
        .max(SEARCH_MAX_MATCHES),
      filesScanned: z.number().int().min(0).max(SEARCH_MAX_FILES),
      bytesScanned: z.number().int().min(0).max(SEARCH_SCAN_BYTES),
      binaryFiles: z.number().int().min(0).max(SEARCH_MAX_FILES),
      exhaustive: z.boolean(),
      next: z.string().regex(SEARCH_CURSOR_PATTERN).nullable(),
    })
    .strict(),
  /** ADR-0156: one page of a directory's immediate entries and its continuation. */
  z
    .object({
      status: z.literal('children'),
      path: z.union([z.literal('.'), RelPath]),
      entries: z
        .array(
          z
            .object({
              name: z.string().min(1).max(CHILDREN_NAME_MAX),
              type: z.enum(['directory', 'file']),
            })
            .strict(),
        )
        .max(CHILDREN_PAGE_SIZE),
      next: z.string().regex(CHILDREN_CURSOR_PATTERN).nullable(),
    })
    .strict(),
  z
    .object({
      status: z.literal('written'),
      path: RelPath,
      /** ADR-0159 (a guarded write only): whether the write created the file. */
      created: z.boolean().optional(),
    })
    .strict(),
  /** ADR-0164: the file was deleted from the revision the call named. */
  z
    .object({
      status: z.literal('deleted'),
      path: RelPath,
      previous: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    })
    .strict(),
  /** ADR-0147: the edited file's whole content and its digest (the platform records both). */
  z
    .object({
      status: z.literal('edited'),
      path: RelPath,
      content: Text(200_000),
      sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    })
    .strict(),
  z.object({ status: z.literal('tested'), sandbox: PoolSandboxResult }).strict(),
  /** run_tests with a runner this pool does not offer (PRIVATE_POOL_TEST_RUNNERS). */
  z.object({ status: z.literal('unsupported'), runner: z.enum(TEST_RUNNERS) }).strict(),
]);
export type PoolWorkspaceToolResult = z.infer<typeof PoolWorkspaceToolResult>;

export const PoolPublishInput = z
  .object({
    repo: PoolRepo,
    baseSha: Sha,
    defaultBranch: z.string().min(1).max(255),
    /** ADR-0122: the full run id; runs prepared before it keep the eight-character branch. */
    branch: z
      .string()
      .regex(
        /^aicos\/run-(?:[0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
      ),
    paths: z.array(RelPath).min(1).max(1000),
    /**
     * ADR-0127: the final content of every changed path, from the run's verified records. The
     * pool tests and publishes exactly these files on the base commit, in a clean copy, never its
     * working copy. Every pool worker released before it refuses the field (strict input).
     */
    files: z.array(FileOpItem(200_000)).min(1).max(1000).optional(),
    taskTitle: z.string().max(300),
    testProfile: PoolTestProfile,
    /** The pull request this replacement continues (linked in its text), or null. */
    continuation: PoolContinuation.nullable(),
    /**
     * ADR-0122: the run's one repair is still available. A repairable test failure is then
     * returned (`repair`) without publishing anything.
     */
    repair: z.boolean().optional(),
    /**
     * ADR-0169: publish only if the clean-copy report of these files passes; otherwise return
     * `withheld` without any repository write. Every pool worker released before it refuses the
     * field (strict input), and the lease gives it only to a release that has it (1.2.0).
     */
    onlyIfGreen: z.literal(true).optional(),
    /**
     * ADR-0179: the run must leave a net change against the base commit. When the clean copy of
     * these files equals the base (every write reverted, a deletion of a path the base lacks),
     * return `unchanged` before any test or repository write. Every pool worker released before
     * it refuses the field (strict input), and the lease gives it only to a release that has it
     * (1.4.0).
     */
    requireChange: z.literal(true).optional(),
  })
  .strict();
export type PoolPublishInput = z.infer<typeof PoolPublishInput>;
/** The publish input field an older pool worker does not know (ADR-0127). */
export const POOL_PUBLISH_FILES_FIELD = 'files';

const PrUrl = z
  .string()
  .max(500)
  .regex(/^https:\/\/[^\s/]+\/[^\s]+\/pull\/[0-9]+$/);
const Revision = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const BranchName = z.string().max(255);
/**
 * ADR-0164: the deletions a clean-copy publication made: each deleted path the base commit holds
 * and the digest of its base bytes (a recorded deletion of a path the base does not hold changes
 * nothing and is not listed). Sent only for a publication that carried a deletion.
 */
const PublishedDeletions = z
  .array(z.object({ path: RelPath, sha256: Revision }).strict())
  .max(1000)
  .optional();

export const PoolPublished = z.discriminatedUnion('status', [
  z.object({ status: z.literal('lost') }).strict(),
  z
    .object({
      status: z.literal('published'),
      /** null: this pool does not offer the profile's runner, so no test ran (opened as draft). */
      sandbox: PoolSandboxResult.nullable(),
      testRunner: z.enum(TEST_RUNNERS),
      draft: z.boolean(),
      commitSha: Sha,
      pr: z
        .object({
          number: z.number().int().positive(),
          url: PrUrl,
          state: z.enum(['open', 'closed', 'merged']),
        })
        .strict(),
      /** ADR-0122 (absent from older pools): the verified commit's git tree. */
      treeSha: Sha.optional(),
      /** ADR-0122: the workspace revision the tests ran on. */
      revision: Revision.optional(),
      /** ADR-0122: the branch or pull request existed from an earlier attempt. */
      recovered: z.boolean().optional(),
      deleted: PublishedDeletions,
    })
    .strict(),
  /** ADR-0122: the tests failed repairably and the run's repair is available: nothing published. */
  z
    .object({
      status: z.literal('repair'),
      sandbox: PoolSandboxResult,
      testRunner: z.enum(TEST_RUNNERS),
      revision: Revision,
      deleted: PublishedDeletions,
    })
    .strict(),
  /**
   * ADR-0169: asked with `onlyIfGreen`, the tests did not pass (or did not run): nothing was
   * written to the repository (no branch, no commit, no pull request).
   */
  z
    .object({
      status: z.literal('withheld'),
      /** null: this pool does not offer the profile's runner, so no test ran. */
      sandbox: PoolSandboxResult.nullable(),
      testRunner: z.enum(TEST_RUNNERS),
      revision: Revision,
      deleted: PublishedDeletions,
    })
    .strict(),
  /**
   * ADR-0179: asked with `requireChange`, the files hold no net change against the base commit:
   * nothing was tested or written to the repository.
   */
  z
    .object({
      status: z.literal('unchanged'),
      revision: Revision,
    })
    .strict(),
  /** ADR-0122: what the branch or pull request holds is not the tested code: nothing recorded. */
  z
    .object({
      status: z.literal('conflict'),
      sandbox: PoolSandboxResult.nullable(),
      testRunner: z.enum(TEST_RUNNERS),
      revision: Revision,
      deleted: PublishedDeletions,
      conflict: z
        .object({
          kind: z.enum(PUBLICATION_CONFLICT_KINDS),
          branch: BranchName,
          expected: z.object({ baseSha: Sha, treeSha: Sha, baseBranch: BranchName }).strict(),
          observed: z
            .object({
              branchSha: Sha.nullable(),
              treeSha: Sha.nullable(),
              parents: z.array(Sha).max(20).nullable(),
              pullRequest: z
                .object({
                  number: z.number().int().positive(),
                  url: PrUrl,
                  state: z.enum(['open', 'closed', 'merged']),
                  headSha: Sha,
                  baseBranch: BranchName,
                })
                .strict()
                .nullable(),
            })
            .strict(),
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
  /** ADR-0122: a recovered pull request may already have been merged (never closed). */
  recovered = false,
): string | null {
  // GitHub owner and repository names are case-insensitive.
  const expected = `https://github.com/${repo.owner}/${repo.name}/pull/${pr.number}`;
  if (pr.url.toLowerCase() !== expected.toLowerCase())
    return "the pull request is not in the run's GitHub repository";
  if (pr.state !== 'open' && !(recovered && pr.state === 'merged'))
    return `the pull request is ${pr.state}, not open`;
  return null;
}

/**
 * ADR-0122: a report the run's one repair may be offered for: an actual test failure (a complete
 * summary with at least one failed test, not a timeout) with output to learn from. Missing
 * dependencies, an unsupported runner, zero tests and an unreadable report keep their outcomes.
 */
export function repairableFailure(
  report: Pick<TestReportData, 'outcome' | 'tests' | 'failed' | 'timedOut'>,
  r: PoolSandboxResult | null,
): boolean {
  return (
    report.outcome === 'failed' &&
    !report.timedOut &&
    report.tests !== null &&
    report.tests > 0 &&
    report.failed !== null &&
    report.failed > 0 &&
    r !== null &&
    `${r.stdout}${r.stderr}`.trim().length > 0
  );
}

/** ADR-0169: what each report outcome that is not a pass means for a withheld publication. */
const WITHHELD_OUTCOME: Record<Exclude<TestOutcome, 'passed'>, string> = {
  failed: 'the tests failed',
  no_tests: 'no tests ran',
  all_skipped: 'no test passed (all skipped, TODO or expected failures)',
  unreadable_report: 'the test report was unreadable',
  missing_dependencies: 'the test dependencies were missing',
  timed_out: 'the tests timed out',
  unsupported_runner: "the tests did not run (this executor does not offer the profile's runner)",
};

/** ADR-0169: what PUBLICATION_WITHHELD records (the report is the one SANDBOX_EXECUTED holds). */
export interface PublicationWithheld {
  revision: string;
  artifactId: string;
  logSha256: string;
  report: TestReportData;
}

/** ADR-0169: the run's failure reason when its publication was withheld. */
export function withheldReason(report: TestReportData, revision: string): string {
  const what =
    report.outcome === 'passed' ? 'the tests did not pass' : WITHHELD_OUTCOME[report.outcome];
  return `publication_withheld: the run publishes only if the final tests pass, and on its final workspace revision ${revision} ${what} (\`${report.command}\` exited ${report.exitCode ?? 'without an exit code'}${report.timedOut ? ', timed out' : ''}; ${testCountText(report)}). Nothing was written to the repository: no branch, no commit, no pull request. The report and its log are recorded with the run; a fresh run can start from its files.`;
}

/** The most output a repair message carries (the end of the log, where failures are summarized). */
export const REPAIR_OUTPUT_CHARS = 6000;

/**
 * ADR-0122: the message that returns the failing report to the run. The test output is untrusted
 * data (it can contain anything the repository prints), wrapped like a tool result.
 */
export function repairMessage(report: TestReportData, log: string): string {
  return [
    `The pre-publication tests failed: \`${report.command}\` exited ${report.exitCode} (${testCountText(report)}).`,
    'Nothing has been published yet. You have one attempt to fix the failure: change the code with the workspace tools (change a test only if the test itself is wrong), then give your final answer without tool calls. The tests run again before publishing, and the pull request is published according to that result. Your remaining limits still apply.',
    untrusted('run_tests', { outputTail: log.slice(-REPAIR_OUTPUT_CHARS) }),
  ].join('\n\n');
}

/** The sandbox test log as stored (same format on the platform and on a pool). */
export function testLog(r: PoolSandboxResult, runner: TestRunner = 'node_test'): string {
  return `$ ${testCommand(runner)}\n# exit ${r.exitCode}${r.timedOut ? ' (timed out)' : ''} after ${r.durationMs} ms\n\n${r.stdout}\n${r.stderr}`;
}

/** The log stored when a worker does not offer the profile's runner (nothing was executed). */
export function unsupportedLog(runner: TestRunner): string {
  return `$ ${testCommand(runner)}\n# not run: this worker does not offer the ${runner} test runner\n`;
}

export interface TestReportData {
  runner: TestRunner;
  profileVersion: number;
  command: string;
  image: string;
  outcome: TestOutcome;
  tests: number | null;
  failed: number | null;
  /** Ordinary passes, skipped, TODO and expected-failure counts (null: not reported). */
  passing: number | null;
  skipped: number | null;
  todo: number | null;
  expectedFailures: number | null;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  logSha256: string | null;
}

/**
 * The pre-publication test report (ADR-0074), computed from the sandbox output (`null`: the
 * runner was not offered). Passed only with a complete, consistent summary showing at least one
 * ordinary pass and no failure, within the timeout (`testOutcome`).
 */
export function testReport(
  profile: TestProfileSnapshot,
  r: PoolSandboxResult | null,
  logSha256: string | null,
): TestReportData {
  const c = sandboxTestOutcome(profile.runner, r);
  return {
    runner: profile.runner,
    profileVersion: profile.version,
    command: testCommand(profile.runner),
    image: TEST_RUNNER_SPECS[profile.runner].image,
    outcome: c.outcome,
    tests: c.tests,
    failed: c.failed,
    passing: c.passing,
    skipped: c.skipped,
    todo: c.todo,
    expectedFailures: c.expectedFailures,
    passed: c.outcome === 'passed',
    exitCode: r?.exitCode ?? null,
    timedOut: r?.timedOut ?? false,
    logSha256,
  };
}

/**
 * The counts a report carries, in words: `3 tests: 1 passed, 1 skipped, 1 failed` (zero counts
 * and counts the runner does not report are left out).
 */
export function testCountText(r: {
  tests: number | null;
  failed: number | null;
  passing?: number | null;
  skipped?: number | null;
  todo?: number | null;
  expectedFailures?: number | null;
}): string {
  if (r.tests === null) return 'no complete test summary reported';
  const parts = (
    [
      [r.passing, 'passed'],
      [r.skipped, 'skipped'],
      [r.todo, 'TODO'],
      [r.expectedFailures, r.expectedFailures === 1 ? 'expected failure' : 'expected failures'],
      [r.failed, 'failed'],
    ] as const
  )
    .filter(([n]) => typeof n === 'number' && n > 0)
    .map(([n, label]) => `${n} ${label}`);
  return `${r.tests} test${r.tests === 1 ? '' : 's'}${parts.length ? `: ${parts.join(', ')}` : ''}`;
}

/** Short title suffixes where the outcome text is long. */
const TITLE_NOTE: Partial<Record<TestOutcome, string>> = {
  failed: 'tests failing',
  all_skipped: 'all tests skipped',
  unreadable_report: 'test report unreadable',
};

/** Why a draft stays a draft, where "until the tests pass" would mislead the reviewer. */
const DRAFT_NOTE: Partial<Record<TestOutcome, string>> = {
  all_skipped:
    'Kept as a draft: no test passed outright. Every test was skipped, marked TODO or an expected failure, so nothing verified the change.',
  unreadable_report:
    "Kept as a draft: the runner's summary was missing, cut off or did not add up, so the result is unknown. The full log is stored with the run.",
};

/** Pull request text for a run (same on the platform and on a pool). */
export function pullRequestText(input: {
  runId: string;
  taskTitle: string;
  /** The written paths (ADR-0164: a deleted path is listed in `deleted` instead). */
  paths: string[];
  report: TestReportData;
  continuation?: PoolContinuation | null;
  /** ADR-0164: each deleted path and the digest of the base bytes it removes. */
  deleted?: readonly { path: string; sha256: string }[];
}): { title: string; body: string; commitMessage: string } {
  const deleted = input.deleted ?? [];
  const r = input.report;
  const ran = testCountText(r);
  const result = r.passed
    ? `passed (${ran})`
    : `${TEST_OUTCOME_TEXT[r.outcome]} (${r.outcome === 'unsupported_runner' ? 'not run' : `exit ${r.exitCode}${r.timedOut ? ', timed out' : ''}, ${ran}`})`;
  const c = input.continuation;
  return {
    commitMessage: `${input.taskTitle.slice(0, 60)}\n\nAI Company OS run ${input.runId}`,
    title: `[AI] ${input.taskTitle.slice(0, 200)}${r.passed ? '' : ` (${TITLE_NOTE[r.outcome] ?? TEST_OUTCOME_TEXT[r.outcome]})`}`,
    body: [
      `Opened by an AI Company OS agent run (${input.runId}). **Unverified until a person reviews it.**`,
      ...(c
        ? [
            '',
            `Replaces #${c.number}: continues its reviewed head \`${c.headSha}\` with the requested rework. #${c.number} and its review stay as they are.`,
          ]
        : []),
      '',
      `Task: ${input.taskTitle}`,
      ...(input.paths.length || !deleted.length
        ? [`Files changed: ${input.paths.map((p) => `\`${p}\``).join(', ') || 'none'}`]
        : []),
      ...(deleted.length
        ? [`Files deleted: ${deleted.map((d) => `\`${d.path}\` (was \`${d.sha256}\`)`).join(', ')}`]
        : []),
      `Sandbox tests before publishing: \`${r.command}\` (test profile version ${r.profileVersion}): ${result}; log digest \`${r.logSha256 ?? 'none'}\`.`,
      ...(r.passed ? [] : ['', DRAFT_NOTE[r.outcome] ?? 'Kept as a draft until the tests pass.']),
    ].join('\n'),
  };
}

/** Human-readable first issue of a failed parse, for the visible failure event. */
export function firstIssue(e: z.ZodError): string {
  const i = e.issues[0];
  return i ? `${i.path.join('.') || '(root)'}: ${i.message}` : 'invalid';
}
