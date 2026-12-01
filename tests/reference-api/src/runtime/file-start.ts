import { createHash } from 'node:crypto';
import { Controller, Get, Inject, Injectable, Param, Req } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import {
  FILE_START_BYTES_MAX,
  FILE_START_FILES_MAX,
  type FileStartRefusal,
  type RunFileStart,
  type RunStartFromFiles,
} from '@aicos/contracts';
import { DomainError, POOL_JOB_MAX_BYTES } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';

type In<T extends z.ZodType> = z.infer<T>;
type Trx = Transaction<Schema>;
type Source = In<typeof RunFileStart>['source'];

/**
 * ADR-0161: a fresh coding run started from the final files of an unpublished terminal attempt
 * of the same task. Everything here reads recorded rows under the caller's tenant (RLS): the
 * attempt's terminal event, its prepared base commit, its successful writes (and the files it
 * inherited itself) and their stored artifacts. Nothing calls the worker or GitHub.
 */

const TERMINAL = ['RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED', 'BUDGET_EXHAUSTED'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Room a private-pool job needs besides the inherited files (repository, base, framing). */
const POOL_JOB_HEADROOM = 64 * 1024;

/** One inherited file as a start pins it. */
export interface ManifestEntry {
  path: string;
  /** ADR-0164: for a deletion, the revision it deleted. */
  sha256: string;
  bytes: number;
  /** The source write that recorded the content (an inherited file: its own source write). */
  sourceSeq: number;
  /** The source run's artifact holding the content (null for a deletion). */
  sourceArtifactId: string | null;
  /** ADR-0164: the source's last operation on the path deleted it (no content). */
  deleted?: true;
}

export interface ResolvedSource {
  runId: string;
  taskId: string;
  companyId: string;
  source: Source;
  manifest: ManifestEntry[];
}

const REFUSAL_TEXT: Record<FileStartRefusal, string> = {
  not_terminal: 'This run has not ended yet.',
  pull_request:
    'This run opened a pull request. Request rework on the task to continue from the reviewed pull request instead.',
  publication_unresolved:
    'This run began publishing but no pull request was recorded, so what reached GitHub is unknown. Check the repository and start a clean run.',
  no_workspace: 'This run never prepared a working copy, so it has no recorded base commit.',
  continuation:
    'This run continued a reviewed pull request. Request rework on the task to continue from that pull request instead.',
  no_files: 'This run wrote no file.',
  artifact_missing: 'The stored content of a final file of this run is missing.',
  digest_mismatch:
    'The stored content of a final file of this run does not match its recorded digest.',
  too_large: `This run changed more than ${FILE_START_FILES_MAX} files or ${FILE_START_BYTES_MAX / 1024 / 1024} MB, more than a run may start from.`,
  repository_changed:
    'The task’s repository is not the one this run worked on, so its files cannot be applied there.',
};

/** Digest of the ordered manifest: what the person saw is exactly what the start pins. */
export function manifestDigest(
  runId: string,
  terminalSeq: number,
  baseSha: string,
  files: readonly { path: string; sha256: string; deleted?: true }[],
): string {
  const h = createHash('sha256');
  h.update(`aicos file-start v1\nsource ${runId}\nterminal ${terminalSeq}\nbase ${baseSha}\n`);
  // ADR-0164: a deletion is pinned as absent from the revision it deleted.
  for (const f of files)
    h.update(f.deleted ? `${f.path}\0absent ${f.sha256}\n` : `${f.path}\0${f.sha256}\n`);
  return `sha256:${h.digest('hex')}`;
}

/**
 * The attempt `runId` as a source for a fresh run of the same task, or null when the caller's
 * tenant has no such run. `taskRepositoryId` is the task's repository now.
 */
export async function resolveSource(
  trx: Trx,
  tenantId: string,
  runId: string,
  taskRepositoryId: string | null,
): Promise<ResolvedSource | null> {
  const run = await trx
    .selectFrom('agent_runs')
    .select(['id', 'task_id', 'company_id', 'state', 'test_profile'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', runId)
    .executeTakeFirst();
  if (!run) return null;
  const repositoryId =
    (run.test_profile as { repositoryId?: unknown } | null)?.repositoryId ?? null;
  const out: Source = {
    eligible: false,
    refusal: null,
    terminal: null,
    baseSha: null,
    repositoryId: typeof repositoryId === 'string' ? repositoryId : null,
    files: [],
    totalBytes: 0,
    manifestDigest: null,
    lastTest: null,
  };
  const done = (code: FileStartRefusal | null, manifest: ManifestEntry[] = []) => ({
    runId,
    taskId: run.task_id,
    companyId: run.company_id,
    source: {
      ...out,
      eligible: code === null,
      refusal: code ? { code, message: REFUSAL_TEXT[code] } : null,
    },
    manifest,
  });
  const terminal = await trx
    .selectFrom('run_events')
    .select(['seq', 'type', 'created_at'])
    .where('tenant_id', '=', tenantId)
    .where('run_id', '=', runId)
    .where('type', 'in', TERMINAL)
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!terminal || !['succeeded', 'failed', 'cancelled'].includes(run.state))
    return done('not_terminal');
  out.terminal = {
    seq: terminal.seq,
    type: terminal.type,
    recordedAt: new Date(terminal.created_at).toISOString(),
  };
  const pr = await trx
    .selectFrom('pull_requests')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('run_id', '=', runId)
    .executeTakeFirst();
  const opened = await trx
    .selectFrom('run_events')
    .select('seq')
    .where('tenant_id', '=', tenantId)
    .where('run_id', '=', runId)
    .where('type', '=', 'PR_OPENED')
    .executeTakeFirst();
  if (pr || opened) return done('pull_request');
  // A publication authorized but never recorded may have pushed a branch or opened a pull
  // request the platform does not know of.
  // ADR-0169: except when the run withheld its publication: every publication it authorized was
  // settled before any repository write, by a recorded withholding (PUBLICATION_WITHHELD) or a
  // returned repair (TEST_REPAIR_REQUESTED) at the authorization's sequence + 1.
  const { rows: unsettled } = await sql<{ seq: number }>`
    SELECT a.seq FROM run_effect_authorizations a
     WHERE a.tenant_id = ${tenantId}::uuid AND a.run_id = ${runId}::uuid
       AND a.kind = 'publication'
       AND (NOT EXISTS (SELECT 1 FROM run_events w
                         WHERE w.tenant_id = a.tenant_id AND w.run_id = a.run_id
                           AND w.type = 'PUBLICATION_WITHHELD')
            OR NOT EXISTS (SELECT 1 FROM run_events e
                            WHERE e.tenant_id = a.tenant_id AND e.run_id = a.run_id
                              AND e.seq = a.seq + 1
                              AND e.type IN ('PUBLICATION_WITHHELD', 'TEST_REPAIR_REQUESTED')))
     LIMIT 1`.execute(trx);
  if (unsettled.length > 0) return done('publication_unresolved');
  const prepared = await trx
    .selectFrom('run_events')
    .select('payload')
    .where('tenant_id', '=', tenantId)
    .where('run_id', '=', runId)
    .where('type', '=', 'WORKSPACE_PREPARED')
    .where('seq', '<=', terminal.seq)
    .orderBy('seq')
    .limit(1)
    .executeTakeFirst();
  const p = (prepared?.payload ?? null) as { baseSha?: unknown; continuation?: unknown } | null;
  if (!p || typeof p.baseSha !== 'string' || !/^[0-9a-f]{40}$/.test(p.baseSha))
    return done('no_workspace');
  out.baseSha = p.baseSha;
  if (p.continuation) return done('continuation');

  // The final version of each path: the files this attempt inherited (in their order), then
  // its own successful writes up to the terminal event; the last write of a path wins and the
  // first-write order is kept.
  interface Version {
    sha256: string | null;
    artifactId: string | null;
    sourceSeq: number;
    lastSeq: number | null;
    writes: number;
    /** ADR-0164: the last operation deleted the path (`sha256`: the revision it deleted). */
    deleted: boolean;
  }
  const byPath = new Map<string, Version>();
  const inherited = await trx
    .selectFrom('run_file_start_files')
    .select(['path', 'sha256', 'artifact_id', 'source_seq', 'deleted'])
    .where('tenant_id', '=', tenantId)
    .where('run_id', '=', runId)
    .orderBy('ordinal')
    .execute();
  for (const f of inherited)
    byPath.set(f.path, {
      sha256: f.sha256,
      artifactId: f.artifact_id,
      sourceSeq: f.source_seq,
      lastSeq: null,
      writes: 1,
      deleted: f.deleted,
    });
  const { rows: writes } = await sql<{
    seq: number;
    tool: string;
    path: string | null;
    sha256: string | null;
    previous: string | null;
    artifact_id: string | null;
  }>`
    SELECT e.seq, e.payload->>'tool' AS tool, e.payload->>'path' AS path,
           e.payload->>'sha256' AS sha256, e.payload->>'previous' AS previous,
           e.payload->>'artifactId' AS artifact_id
      FROM run_events e
     WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = ${runId}::uuid
       AND e.type = 'TOOL_SUCCEEDED'
       AND e.payload->>'tool' IN ('workspace_write', 'workspace_edit', 'workspace_delete')
       AND e.seq <= ${terminal.seq}
     ORDER BY e.seq`.execute(trx);
  let lastWrite = -1;
  for (const w of writes) {
    if (typeof w.path !== 'string' || !w.path) return done('artifact_missing');
    const prev = byPath.get(w.path);
    const deleted = w.tool === 'workspace_delete';
    byPath.set(w.path, {
      sha256: deleted ? w.previous : w.sha256,
      artifactId: deleted ? null : w.artifact_id,
      sourceSeq: w.seq,
      lastSeq: w.seq,
      writes: (prev?.writes ?? 0) + 1,
      deleted,
    });
    lastWrite = w.seq;
  }
  const last = await lastTest(trx, tenantId, runId, terminal.seq, lastWrite);
  out.lastTest = last;
  if (byPath.size === 0) return done('no_files');

  // Every final version must be stored for this attempt and hold exactly its recorded digest.
  const ids = [...byPath.values()]
    .map((v) => v.artifactId)
    .filter((x): x is string => typeof x === 'string' && UUID.test(x));
  const { rows: arts } = await sql<{ id: string; sha256: string; computed: string; size: number }>`
    SELECT a.id, a.sha256, 'sha256:' || encode(sha256(a.bytes), 'hex') AS computed,
           octet_length(a.bytes) AS size
      FROM artifacts a
     WHERE a.tenant_id = ${tenantId}::uuid AND a.run_id = ${runId}::uuid
       AND a.kind = 'file_content' AND a.id = ANY(${ids}::uuid[])`.execute(trx);
  const stored = new Map(arts.map((a) => [a.id, a]));
  const manifest: ManifestEntry[] = [];
  let mismatch = false;
  for (const [path, v] of byPath) {
    // ADR-0164: a deletion carries no content; it is pinned with the revision it deleted.
    if (v.deleted) {
      if (!v.sha256 || !/^sha256:[0-9a-f]{64}$/.test(v.sha256)) return done('artifact_missing');
      manifest.push({
        path,
        sha256: v.sha256,
        bytes: 0,
        sourceSeq: v.sourceSeq,
        sourceArtifactId: null,
        deleted: true,
      });
      out.files.push({
        path,
        sha256: v.sha256,
        bytes: 0,
        deleted: true,
        writes: v.writes,
        lastSeq: v.lastSeq,
      });
      continue;
    }
    const a = v.artifactId ? stored.get(v.artifactId.toLowerCase()) : undefined;
    if (!a || !v.sha256 || !v.artifactId) return done('artifact_missing');
    if (a.sha256 !== v.sha256 || a.computed !== v.sha256) mismatch = true;
    manifest.push({
      path,
      sha256: v.sha256,
      bytes: a.size,
      sourceSeq: v.sourceSeq,
      sourceArtifactId: a.id,
    });
    out.files.push({
      path,
      sha256: v.sha256,
      bytes: a.size,
      writes: v.writes,
      lastSeq: v.lastSeq,
    });
  }
  out.totalBytes = manifest.reduce((n, f) => n + f.bytes, 0);
  if (mismatch) return done('digest_mismatch');
  if (manifest.length > FILE_START_FILES_MAX || out.totalBytes > FILE_START_BYTES_MAX)
    return done('too_large');
  out.manifestDigest = manifestDigest(runId, terminal.seq, p.baseSha, manifest);
  if (out.repositoryId === null || out.repositoryId !== taskRepositoryId)
    return done('repository_changed', manifest);
  return done(null, manifest);
}

/** The attempt's most recent test before it ended: run by the agent, or the final one. */
async function lastTest(
  trx: Trx,
  tenantId: string,
  runId: string,
  terminalSeq: number,
  lastWrite: number,
): Promise<Source['lastTest']> {
  const { rows } = await sql<{
    seq: number;
    type: string;
    outcome: string | null;
    exit_code: string | null;
    created_at: Date;
  }>`
    SELECT e.seq, e.type, e.created_at,
           COALESCE(e.payload->>'outcome', e.payload->'report'->>'outcome') AS outcome,
           e.payload->>'exitCode' AS exit_code
      FROM run_events e
     WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = ${runId}::uuid AND e.seq <= ${terminalSeq}
       AND ((e.type = 'TOOL_SUCCEEDED' AND e.payload->>'tool' = 'run_tests')
         OR (e.type = 'SANDBOX_EXECUTED' AND e.payload->>'purpose' = 'pre-publish verification'))
     ORDER BY e.seq DESC
     LIMIT 1`.execute(trx);
  const t = rows[0];
  if (!t) return null;
  const exit =
    t.exit_code !== null && /^-?[0-9]{1,9}$/.test(t.exit_code) ? Number(t.exit_code) : null;
  return {
    seq: t.seq,
    source: t.type === 'SANDBOX_EXECUTED' ? 'pre_publish' : 'run_tests',
    outcome: t.outcome,
    exitCode: exit,
    afterLastWrite: t.seq > lastWrite,
    recordedAt: new Date(t.created_at).toISOString(),
  };
}

/** What the run `runId` inherited when it was started from another attempt's files. */
async function startedFrom(
  trx: Trx,
  tenantId: string,
  runId: string,
): Promise<In<typeof RunFileStart>['startedFrom']> {
  const s = await trx
    .selectFrom('run_file_starts')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('run_id', '=', runId)
    .executeTakeFirst();
  if (!s) return null;
  const files = await trx
    .selectFrom('run_file_start_files')
    .select(['path', 'sha256', 'size_bytes', 'source_seq', 'deleted'])
    .where('tenant_id', '=', tenantId)
    .where('run_id', '=', runId)
    .orderBy('ordinal')
    .execute();
  const { rows: edits } = await sql<{ path: string; n: number }>`
    SELECT e.payload->>'path' AS path, count(*)::int AS n
      FROM run_events e
     WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = ${runId}::uuid
       AND e.type = 'TOOL_SUCCEEDED'
       AND e.payload->>'tool' IN ('workspace_write', 'workspace_edit', 'workspace_delete')
     GROUP BY 1`.execute(trx);
  const edited = new Map(edits.map((e) => [e.path, e.n]));
  return {
    sourceRunId: s.source_run_id,
    terminalSeq: s.source_terminal_seq,
    terminalType: s.source_terminal_type,
    baseSha: s.base_sha,
    manifestDigest: s.manifest_digest,
    createdAt: new Date(s.created_at).toISOString(),
    files: files.map((f) => ({
      path: f.path,
      sha256: f.sha256,
      bytes: f.size_bytes,
      ...(f.deleted ? { deleted: true as const } : {}),
      sourceSeq: f.source_seq,
      editedAfter: edited.get(f.path) ?? 0,
    })),
  };
}

/**
 * The bytes a private-pool job carrying every inherited file needs (each as `{path, content}`
 * JSON), measured from the stored content.
 */
async function poolJobBytes(trx: Trx, tenantId: string, src: ResolvedSource): Promise<number> {
  const files = src.manifest.filter((f) => f.sourceArtifactId !== null);
  const ids = files.map((f) => f.sourceArtifactId);
  const paths = files.map((f) => f.path);
  // ADR-0164: a deletion is carried as `{"path":…,"content":null}`.
  const deletions = src.manifest
    .filter((f) => f.sourceArtifactId === null)
    .reduce(
      (n, f) => n + Buffer.byteLength(JSON.stringify({ path: f.path, content: null })) + 1,
      0,
    );
  const { rows } = await sql<{ n: string | null }>`
    SELECT sum(octet_length(json_build_object('path', m.path, 'content', convert_from(a.bytes, 'UTF8'))::text) + 1)::text AS n
      FROM unnest(${ids}::uuid[], ${paths}::text[]) AS m(id, path)
      JOIN artifacts a ON a.tenant_id = ${tenantId}::uuid AND a.id = m.id`.execute(trx);
  return Number(rows[0]?.n ?? 0) + deletions;
}

/** Why a start of this attempt's files for this task and employee would be refused, or null. */
export async function fileStartProblem(
  trx: Trx,
  tenantId: string,
  task: { id: string; repository_id: string | null },
  src: ResolvedSource | null,
  opts: { workerPoolId: string | null; coding: boolean; continuation: boolean },
): Promise<{ reason: string; message: string } | null> {
  if (!src || src.taskId !== task.id)
    return { reason: 'not_found', message: 'That attempt is not a run of this task.' };
  if (src.source.refusal)
    return { reason: src.source.refusal.code, message: src.source.refusal.message };
  if (!opts.coding)
    return {
      reason: 'not_coding',
      message:
        'Starting from files needs a task with a repository and an AI employee with workspace tools.',
    };
  if (opts.continuation)
    return {
      reason: 'continuation',
      message:
        'The task was sent back to continue from a reviewed pull request; the next run starts there, not from these files.',
    };
  if (
    opts.workerPoolId &&
    (await poolJobBytes(trx, tenantId, src)) > POOL_JOB_MAX_BYTES - POOL_JOB_HEADROOM
  )
    return {
      reason: 'too_large_for_pool',
      message: `These files are more than one private worker job can carry (${Math.floor((POOL_JOB_MAX_BYTES - POOL_JOB_HEADROOM) / 1024)} KB). Start a clean run, or use an employee on the platform worker.`,
    };
  return null;
}

/** Refuses a start that does not match what the person saw (terminal event and manifest). */
export function assertPinned(src: ResolvedSource, pin: In<typeof RunStartFromFiles>): void {
  if (
    src.source.terminal?.seq !== pin.terminalSeq ||
    src.source.manifestDigest !== pin.manifestDigest
  )
    throw new DomainError(
      'precondition_failed',
      'The attempt’s files are not the ones shown. Open the start again to see them as recorded.',
      { runId: src.runId },
    );
}

/**
 * Records the start's source and copies each inherited file into an artifact of the new run
 * (its own evidence). The insert trigger re-checks ownership and digests.
 */
export async function pinFileStart(
  trx: Trx,
  scope: TenantScope,
  run: { id: string; company_id: string; task_id: string },
  src: ResolvedSource,
): Promise<void> {
  const s = src.source;
  if (!s.terminal || !s.baseSha || !s.manifestDigest || !s.repositoryId)
    throw new Error('pinFileStart: the source is not eligible');
  await trx
    .insertInto('run_file_starts')
    .values({
      tenant_id: scope.tenantId,
      company_id: run.company_id,
      task_id: run.task_id,
      run_id: run.id,
      source_run_id: src.runId,
      source_terminal_seq: s.terminal.seq,
      source_terminal_type: s.terminal.type,
      repository_id: s.repositoryId,
      base_sha: s.baseSha,
      manifest_digest: s.manifestDigest,
      file_count: src.manifest.length,
      total_bytes: s.totalBytes,
      created_by: scope.userId,
    })
    .execute();
  for (const [ordinal, f] of src.manifest.entries()) {
    // ADR-0164: an inherited deletion has no content to copy; the insert trigger checks that
    // the source recorded it.
    if (f.deleted || f.sourceArtifactId === null) {
      await trx
        .insertInto('run_file_start_files')
        .values({
          tenant_id: scope.tenantId,
          company_id: run.company_id,
          run_id: run.id,
          ordinal,
          path: f.path,
          sha256: f.sha256,
          size_bytes: 0,
          source_seq: f.sourceSeq,
          source_artifact_id: null,
          artifact_id: null,
          deleted: true,
        })
        .execute();
      continue;
    }
    const { rows } = await sql<{ id: string }>`
      INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
      SELECT a.tenant_id, a.company_id, 'file_content', a.content_type, a.sha256, a.size_bytes, a.bytes,
             ${run.id}::uuid
        FROM artifacts a
       WHERE a.tenant_id = ${scope.tenantId}::uuid AND a.run_id = ${src.runId}::uuid
         AND a.id = ${f.sourceArtifactId}::uuid AND a.sha256 = ${f.sha256}
      RETURNING id`.execute(trx);
    const copy = rows[0];
    if (!copy)
      throw new DomainError('file_start_unavailable', REFUSAL_TEXT.artifact_missing, {
        reason: 'artifact_missing',
      });
    await trx
      .insertInto('run_file_start_files')
      .values({
        tenant_id: scope.tenantId,
        company_id: run.company_id,
        run_id: run.id,
        ordinal,
        path: f.path,
        sha256: f.sha256,
        size_bytes: f.bytes,
        source_seq: f.sourceSeq,
        source_artifact_id: f.sourceArtifactId,
        artifact_id: copy.id,
      })
      .execute();
  }
}

/** What RUN_QUEUED and the audit record of such a start say. */
export const fileStartPayload = (src: ResolvedSource) => ({
  startsFrom: {
    runId: src.runId,
    terminalSeq: src.source.terminal?.seq ?? null,
    baseSha: src.source.baseSha,
    manifestDigest: src.source.manifestDigest,
    files: src.manifest.length,
  },
});

@Injectable()
export class FileStartService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  async describe(scope: TenantScope, runId: string): Promise<In<typeof RunFileStart>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const run = await trx
        .selectFrom('agent_runs as r')
        .innerJoin('tasks as t', (j) =>
          j.onRef('t.tenant_id', '=', 'r.tenant_id').onRef('t.id', '=', 'r.task_id'),
        )
        .select(['r.id', 't.repository_id'])
        .where('r.tenant_id', '=', scope.tenantId)
        .where('r.id', '=', runId)
        .executeTakeFirst();
      if (!run) throw new DomainError('not_found', 'The requested resource was not found.');
      const src = await resolveSource(trx, scope.tenantId, runId, run.repository_id);
      if (!src) throw new DomainError('not_found', 'The requested resource was not found.');
      return {
        runId,
        taskId: src.taskId,
        source: src.source,
        startedFrom: await startedFrom(trx, scope.tenantId, runId),
      };
    });
  }
}

/** ADR-0161: whether a fresh run can start from a run's files, and what a run inherited. */
@Controller('v1')
export class FileStartController {
  constructor(@Inject(FileStartService) private readonly fileStarts: FileStartService) {}

  @Get('agent-runs/:runId/file-start')
  @RequireAction('run.read')
  describe(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.fileStarts.describe(
      { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      uuidParam('runId', id),
    );
  }
}
