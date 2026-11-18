import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  TrackerConflict,
  TrackerLink,
  TrackerLinkCreate,
  TrackerSyncResult,
} from '@aicos/contracts';
import {
  DomainError,
  decideSync,
  projectToIssue,
  projectToTask,
  sourceLabel,
  TRACKER_MAX_DESCRIPTION,
  type TaskProjection,
  type TrackedIssue,
  type TrackedTask,
  type TrackerConflictReason,
  type TrackerConflictSide,
  type TrackerSyncStatus,
} from '@aicos/domain';
import {
  GitHubIssuesTracker,
  ProviderError,
  redact,
  type TrackerContainer,
  type TrackerItem,
  type TrackerItemWrite,
  type TrackerService,
} from '@aicos/integrations';
import {
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
  type TasksTable,
  type TenantScope,
  type TrackerConflictsTable,
  type TrackerLinksTable,
} from '@aicos/database';
import { can } from '@aicos/authz';
import { DB, GITHUB_CLIENT, SECRET_STORE } from '../tokens.js';
import { atFor, type SecretStore } from '../secrets/secret-store.js';
import { recordChange } from '../audit/record.js';
import { actorTx, type ActorCtx } from '../common/actor-tx.js';
import {
  github,
  providerError,
  type GitHubClientFactory,
} from '../engineering/engineering.service.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
type LinkRow = Selectable<TrackerLinksTable>;
type TaskRow = Selectable<TasksTable>;
type ConflictRow = Selectable<TrackerConflictsTable>;

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
/** A transient tracker failure that sync() already recorded on the link (answered 503). */
export class TrackerFailureRecorded extends DomainError {}
const stale = () =>
  new DomainError('precondition_failed', 'If-Match does not match the current version.');
/** Mirrors tracker_links.issue_url's CHECK, so a mismatch is a clear 409 rather than a 500. */
const GITHUB_ISSUE_URL = /^https:\/\/github\.com\/\S+$/;
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const raced = () =>
  new DomainError(
    'conflict',
    'The task changed while the tracker was being read. Nothing was changed; sync again.',
  );

const toLink = (l: LinkRow, openConflictId: string | null): In<typeof TrackerLink> => ({
  id: l.id,
  companyId: l.company_id,
  taskId: l.task_id,
  provider: l.provider,
  repositoryId: l.repository_id,
  issueNumber: l.issue_number,
  issueUrl: l.issue_url,
  conflictPolicy: l.conflict_policy,
  needsSync: l.needs_sync,
  lastSyncedAt: iso(l.last_synced_at),
  lastSyncStatus: l.last_sync_status,
  lastSyncError: l.last_sync_error,
  externalUpdatedAt: iso(l.external_updated_at),
  localVersionSynced: l.local_version_synced,
  trackerText: l.tracker_text_at !== null,
  openConflictId,
  createdBy: l.created_by,
  version: l.version,
  createdAt: l.created_at.toISOString(),
});

const toConflict = (c: ConflictRow): In<typeof TrackerConflict> => ({
  id: c.id,
  linkId: c.link_id,
  taskId: c.task_id,
  reason: c.reason,
  local: c.local_snapshot as In<typeof TrackerConflict>['local'],
  external: c.external_snapshot as In<typeof TrackerConflict>['external'],
  status: c.status,
  resolution: c.resolution,
  resolvedBy: c.resolved_by,
  resolvedAt: iso(c.resolved_at),
  detectedBy: c.detected_by,
  detectedAt: c.detected_at.toISOString(),
  version: c.version,
});

const tracked = (t: TaskRow): TrackedTask => ({
  title: t.title,
  description: t.description,
  state: t.state,
  source: t.source,
  version: t.version,
});
const issueView = (i: TrackerItem): TrackedIssue => ({
  title: i.title,
  body: i.body,
  state: i.state,
  labels: i.labels,
  updatedAt: i.updatedAt,
});
/** The issue already shows what would be written (label order aside): skip the write. */
const sameIssue = (i: TrackerItem, w: TrackerItemWrite) =>
  i.title === w.title &&
  i.body === w.body &&
  i.state === w.state &&
  [...i.labels].sort().join('\n') === [...w.labels].sort().join('\n');

interface Prepared {
  link: LinkRow;
  task: TaskRow;
  where: TrackerContainer;
  credentialRef: string;
  companyId: string;
}

/**
 * Task ↔ external issue sync (WORK-003, INT-006; ADR-0042) through the provider-neutral
 * TrackerService (GitHub Issues today). Reads and writes to the tracker happen outside database
 * transactions; what they change is written afterwards in the actor's transaction, after checking
 * the task did not move in between. Issue text is untrusted: it is stored as data, and a task
 * holding it is marked so agents receive it as untrusted data.
 */
@Injectable()
export class TrackersService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(GITHUB_CLIENT) private readonly githubClient: GitHubClientFactory,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
  ) {}

  private audit(
    trx: Trx,
    ctx: ActorCtx,
    action: string,
    type: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      actorType: ctx.actorType ?? 'human',
      correlationId: ctx.correlationId,
      action,
      resourceType: type,
      resourceId: id,
      metadata,
      event: { type: event, version: 1, payload: { id, ...metadata } },
    });
  }

  private async tracker(
    ctx: ActorCtx,
    r: { credentialRef: string; companyId: string },
  ): Promise<{ tracker: TrackerService; token: string }> {
    const { gh, token } = await github(
      this.secrets,
      r.credentialRef,
      { tenantId: ctx.scope.tenantId, companyId: r.companyId, at: atFor(ctx) },
      this.githubClient,
    );
    return { tracker: new GitHubIssuesTracker(gh), token };
  }

  /** The repository of the task's company and its active GitHub connection. */
  private async repository(trx: Trx, repositoryId: string, companyId: string) {
    const repo = await trx
      .selectFrom('repositories')
      .selectAll()
      .where('id', '=', repositoryId)
      .executeTakeFirst();
    if (!repo || repo.company_id !== companyId) throw notFound();
    if (repo.provider !== 'github')
      throw new DomainError('conflict', 'Only GitHub repositories have GitHub Issues.');
    const conn = repo.connection_id
      ? await trx
          .selectFrom('connections')
          .select(['credential_ref', 'status', 'provider'])
          .where('id', '=', repo.connection_id)
          .executeTakeFirst()
      : undefined;
    if (!conn?.credential_ref || conn.provider !== 'github' || conn.status !== 'active')
      throw new DomainError('conflict', 'The repository has no active GitHub connection.');
    return {
      where: { owner: repo.owner_name, name: repo.repo_name },
      credentialRef: conn.credential_ref,
      companyId: repo.company_id,
    };
  }

  private async openConflict(trx: Trx, linkId: string) {
    return trx
      .selectFrom('tracker_conflicts')
      .selectAll()
      .where('link_id', '=', linkId)
      .where('status', '=', 'open')
      .executeTakeFirst();
  }

  private async view(trx: Trx, link: LinkRow) {
    return toLink(link, (await this.openConflict(trx, link.id))?.id ?? null);
  }

  // ------------------------------------------------------------------ links
  /** Reads (or creates) the issue before the link is stored; nothing is stored if that fails. */
  async prepareLink(
    ctx: ActorCtx,
    taskId: string,
    input: In<typeof TrackerLinkCreate>,
  ): Promise<{ issue: TrackerItem; taskVersion: number | null }> {
    const pre = await actorTx(this.db, ctx, async (trx) => {
      const task = await trx
        .selectFrom('tasks')
        .selectAll()
        .where('id', '=', taskId)
        .executeTakeFirst();
      if (!task) throw notFound();
      if (
        await trx
          .selectFrom('tracker_links')
          .select('id')
          .where('task_id', '=', taskId)
          .executeTakeFirst()
      )
        throw new DomainError('conflict', 'The task is already linked to an issue.');
      return { task, ...(await this.repository(trx, input.repositoryId, task.company_id)) };
    });
    const { tracker, token } = await this.tracker(ctx, pre);
    try {
      if (input.createIssue) {
        const issue = await tracker.createItem(pre.where, {
          title: pre.task.title,
          body: pre.task.description,
          labels: [sourceLabel(pre.task.source)],
        });
        return { issue, taskVersion: pre.task.version };
      }
      if (input.issueNumber === undefined)
        throw new DomainError(
          'validation_failed',
          'issueNumber is required to link an existing issue.',
        );
      return { issue: await tracker.getItem(pre.where, input.issueNumber), taskVersion: null };
    } catch (e) {
      return providerError(e, token);
    }
  }

  async createLink(
    trx: Trx,
    ctx: ActorCtx,
    taskId: string,
    input: In<typeof TrackerLinkCreate>,
    prepared: { issue: TrackerItem; taskVersion: number | null },
  ) {
    const task = await trx
      .selectFrom('tasks')
      .selectAll()
      .where('id', '=', taskId)
      .executeTakeFirst();
    if (!task) throw notFound();
    await this.repository(trx, input.repositoryId, task.company_id);
    const { issue, taskVersion } = prepared;
    const created = taskVersion !== null;
    if (!GITHUB_ISSUE_URL.test(issue.url) || issue.url.length > 500)
      throw new DomainError(
        'conflict',
        'The tracker answered with an issue URL outside https://github.com; only github.com repositories can be linked.',
      );
    let link: LinkRow;
    try {
      link = await trx
        .insertInto('tracker_links')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: task.company_id,
          task_id: taskId,
          provider: 'github_issues',
          repository_id: input.repositoryId,
          issue_number: issue.number,
          issue_url: issue.url,
          conflict_policy: input.conflictPolicy,
          // A new issue was written from the task: both sides are in step. An existing issue
          // has no baseline: its first sync treats both sides as changed (the policy decides).
          last_synced_at: created ? new Date() : null,
          last_sync_status: created ? 'pushed' : null,
          external_updated_at: created ? new Date(issue.updatedAt) : null,
          local_version_synced: taskVersion,
          created_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError('conflict', 'The task or the issue is already linked.');
      throw e;
    }
    await this.audit(
      trx,
      ctx,
      'tracker_link.created',
      'task',
      taskId,
      {
        linkId: link.id,
        provider: link.provider,
        repositoryId: link.repository_id,
        issueNumber: link.issue_number,
        issueCreated: created,
        conflictPolicy: link.conflict_policy,
      },
      'TrackerLinkCreated',
    );
    return toLink(link, null);
  }

  /**
   * The issue opened for a link that was then not stored (e.g. a concurrent link of the task):
   * recorded in the audit trail and closed as not planned, best effort. Never hides the error.
   */
  async orphanedIssue(
    ctx: ActorCtx,
    taskId: string,
    input: In<typeof TrackerLinkCreate>,
    issue: TrackerItem,
    error: unknown,
  ): Promise<void> {
    let closed = false;
    try {
      const r = await actorTx(this.db, ctx, async (trx) => {
        const task = await trx
          .selectFrom('tasks')
          .select('company_id')
          .where('id', '=', taskId)
          .executeTakeFirstOrThrow();
        return this.repository(trx, input.repositoryId, task.company_id);
      });
      const { tracker } = await this.tracker(ctx, r);
      await tracker.updateItem(r.where, issue.number, {
        title: issue.title,
        body: issue.body,
        state: 'closed',
        stateReason: 'not_planned',
        labels: issue.labels,
      });
      closed = true;
    } catch {
      /* best effort: the audit event below still names the issue */
    }
    await actorTx(this.db, ctx, (trx) =>
      this.audit(
        trx,
        ctx,
        'tracker_link.orphaned_issue',
        'task',
        taskId,
        {
          repositoryId: input.repositoryId,
          issueNumber: issue.number,
          issueUrl: issue.url,
          closed,
          reason: error instanceof DomainError ? error.code : 'internal_error',
        },
        'TrackerIssueOrphaned',
      ),
    ).catch(() => undefined);
  }

  async linkForTask(scope: TenantScope, taskId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      const l = await trx
        .selectFrom('tracker_links')
        .selectAll()
        .where('task_id', '=', taskId)
        .executeTakeFirst();
      if (!l) throw notFound();
      return this.view(trx, l);
    });
  }

  async updateLink(
    ctx: ActorCtx,
    linkId: string,
    expected: number,
    policy: LinkRow['conflict_policy'],
  ) {
    return actorTx(this.db, ctx, async (trx) => {
      const cur = await trx
        .selectFrom('tracker_links')
        .selectAll()
        .where('id', '=', linkId)
        .executeTakeFirst();
      if (!cur) throw notFound();
      if (cur.version !== expected) throw stale();
      const row = await trx
        .updateTable('tracker_links')
        .set({ conflict_policy: policy })
        .where('id', '=', linkId)
        .where('version', '=', expected)
        .returningAll()
        .executeTakeFirst();
      if (!row) throw stale();
      await this.audit(
        trx,
        ctx,
        'tracker_link.updated',
        'task',
        row.task_id,
        { linkId, conflictPolicy: policy, from: cur.conflict_policy },
        'TrackerLinkUpdated',
      );
      return this.view(trx, row);
    });
  }

  async conflicts(scope: TenantScope, linkId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('tracker_links')
          .select('id')
          .where('id', '=', linkId)
          .executeTakeFirst())
      )
        throw notFound();
      const rows = await trx
        .selectFrom('tracker_conflicts')
        .selectAll()
        .where('link_id', '=', linkId)
        .orderBy('detected_at', 'desc')
        .limit(100)
        .execute();
      return { items: rows.map(toConflict) };
    });
  }

  // ------------------------------------------------------------------ sync
  private async prepare(trx: Trx, linkId: string): Promise<Prepared> {
    const link = await trx
      .selectFrom('tracker_links')
      .selectAll()
      .where('id', '=', linkId)
      .executeTakeFirst();
    if (!link) throw notFound();
    const task = await trx
      .selectFrom('tasks')
      .selectAll()
      .where('id', '=', link.task_id)
      .executeTakeFirstOrThrow();
    const r = await this.repository(trx, link.repository_id, link.company_id);
    return { link, task, ...r };
  }

  /** Records a failed read or write on the link (never silent), then answers. */
  private async failed(ctx: ActorCtx, p: Prepared, e: unknown, token: string) {
    if (!(e instanceof ProviderError)) throw e;
    const error = redact(e.message, [token]).slice(0, 1000) || 'GitHub request failed';
    const link = await actorTx(this.db, ctx, async (trx) => {
      const row = await trx
        .updateTable('tracker_links')
        .set({ last_synced_at: new Date(), last_sync_status: 'failed', last_sync_error: error })
        .where('id', '=', p.link.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'tracker_link.sync_failed',
        'task',
        p.task.id,
        { linkId: p.link.id, error, transient: e.transient },
        'TrackerSyncFailed',
      );
      return this.view(trx, row);
    });
    if (e.transient)
      throw new TrackerFailureRecorded(
        'not_ready',
        'GitHub is unavailable right now; the failure was recorded.',
      );
    return { outcome: 'failed' as const, link, conflict: null, changed: [], error };
  }

  /** Marks the link synced at the given baseline. */
  private async marked(
    trx: Trx,
    read: Pick<LinkRow, 'id' | 'version' | 'conflict_policy'>,
    status: TrackerSyncStatus,
    localVersion: number,
    externalUpdatedAt: string,
    trackerText = false,
  ) {
    // The link may have moved while the tracker was called: an `issues` webhook flagged it (keep
    // the flag: the issue may have changed after it was read) or someone changed the policy the
    // decision was made under (refuse: sync again).
    const cur = await trx
      .selectFrom('tracker_links')
      .select(['tracker_text_at', 'version', 'needs_sync', 'conflict_policy'])
      .where('id', '=', read.id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const moved = cur.version !== read.version;
    if (moved && cur.conflict_policy !== read.conflict_policy)
      throw new DomainError(
        'conflict',
        'The link changed during the sync (conflict policy). Nothing was recorded; sync again.',
      );
    const row = await trx
      .updateTable('tracker_links')
      .set({
        last_synced_at: new Date(),
        last_sync_status: status,
        last_sync_error: null,
        local_version_synced: localVersion,
        external_updated_at: new Date(externalUpdatedAt),
        needs_sync: moved ? cur.needs_sync : false,
        ...(trackerText && !cur.tracker_text_at ? { tracker_text_at: new Date() } : {}),
      })
      .where('id', '=', read.id)
      .where('version', '=', cur.version)
      .returningAll()
      .executeTakeFirst();
    if (!row) throw new DomainError('conflict', 'The link changed during the sync. Sync again.');
    return row;
  }

  /** Writes the tracker's side into the task, if the task has not moved since it was read. */
  private async pull(
    trx: Trx,
    ctx: ActorCtx,
    p: Prepared,
    change: TaskProjection,
  ): Promise<{ task: TaskRow; changed: string[] }> {
    const cur = await trx
      .selectFrom('tasks')
      .selectAll()
      .where('id', '=', p.task.id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (cur.version !== p.task.version) throw raced();
    let task = cur;
    const changed: string[] = [];
    const text: { title?: string; description?: string } = {};
    if (change.title !== undefined) text.title = change.title;
    if (change.description !== undefined) text.description = change.description;
    if (Object.keys(text).length) {
      task = await trx
        .updateTable('tasks')
        .set(text)
        .where('id', '=', cur.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      changed.push(...Object.keys(text));
      await this.audit(
        trx,
        ctx,
        'task.updated',
        'task',
        cur.id,
        {
          changed: Object.keys(text),
          fromVersion: cur.version,
          toVersion: task.version,
          via: 'tracker_sync',
          linkId: p.link.id,
        },
        'TaskUpdated',
      );
    }
    if (change.cancel) {
      const from = task.state;
      task = await trx
        .updateTable('tasks')
        .set({ state: 'cancelled' })
        .where('id', '=', cur.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      const reason = `The linked GitHub issue #${p.link.issue_number} was closed (tracker sync).`;
      await trx
        .insertInto('task_transitions')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: task.company_id,
          task_id: task.id,
          from_state: from,
          to_state: 'cancelled',
          actor_type: ctx.actorType ?? 'human',
          actor_id: ctx.scope.userId,
          reason,
          run_id: null,
          correlation_id: ctx.correlationId,
        })
        .execute();
      changed.push('state');
      await this.audit(
        trx,
        ctx,
        'task.cancelled',
        'task',
        task.id,
        { from, to: 'cancelled', reason, linkId: p.link.id },
        'TaskTransitioned',
      );
    }
    return { task, changed };
  }

  private async recordConflict(
    trx: Trx,
    ctx: ActorCtx,
    p: Prepared,
    issue: TrackerItem,
    reason: TrackerConflictReason,
  ): Promise<ConflictRow> {
    const existing = await this.openConflict(trx, p.link.id);
    if (existing) return existing;
    try {
      const row = await trx
        .insertInto('tracker_conflicts')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: p.link.company_id,
          link_id: p.link.id,
          task_id: p.task.id,
          reason,
          local_snapshot: JSON.stringify({
            title: p.task.title,
            body: p.task.description,
            state: p.task.state,
            version: p.task.version,
          }),
          external_snapshot: JSON.stringify({
            title: issue.title.slice(0, 1000),
            body: issue.body.slice(0, TRACKER_MAX_DESCRIPTION),
            state: issue.state,
            updatedAt: issue.updatedAt,
          }),
          detected_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'tracker_link.conflict',
        'task',
        p.task.id,
        { linkId: p.link.id, conflictId: row.id, reason },
        'TrackerConflictDetected',
      );
      return row;
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      const open = await this.openConflict(trx, p.link.id);
      if (!open) throw e;
      return open;
    }
  }

  /**
   * One sync of a link. Nothing changes while a conflict is open (it is resolved first). A side
   * that changed alone is copied to the other; both changed: the link's policy decides, `manual`
   * records a conflict. A failed read or write is recorded on the link and answered.
   */
  async sync(ctx: ActorCtx, linkId: string): Promise<In<typeof TrackerSyncResult>> {
    if (ctx.actorType === 'service' && !can('service', 'tracker.sync'))
      throw new DomainError('forbidden', 'tracker.sync is not granted to the service.');
    const { p, open } = await actorTx(this.db, ctx, async (trx) => ({
      p: await this.prepare(trx, linkId),
      open: await this.openConflict(trx, linkId),
    }));
    if (open)
      return {
        outcome: 'conflict' as const,
        link: toLink(p.link, open.id),
        conflict: toConflict(open),
        changed: [],
        error: null,
      };
    const { tracker, token } = await this.tracker(ctx, p);
    let issue: TrackerItem;
    try {
      issue = await tracker.getItem(p.where, p.link.issue_number);
    } catch (e) {
      return this.failed(ctx, p, e, token);
    }
    const decision = decideSync(tracked(p.task), issueView(issue), {
      localVersionSynced: p.link.local_version_synced,
      externalUpdatedAt: iso(p.link.external_updated_at),
      policy: p.link.conflict_policy,
    });
    if (decision.kind === 'push') {
      let updated = issue;
      const changed: string[] = [];
      if (!sameIssue(issue, decision.issue)) {
        try {
          updated = await tracker.updateItem(p.where, p.link.issue_number, decision.issue);
        } catch (e) {
          return this.failed(ctx, p, e, token);
        }
        for (const f of ['title', 'body', 'state', 'labels'] as const)
          if (
            f === 'labels'
              ? [...issue.labels].sort().join('\n') !== [...decision.issue.labels].sort().join('\n')
              : issue[f] !== decision.issue[f]
          )
            changed.push(f);
      }
      return actorTx(this.db, ctx, async (trx) => {
        // The version pushed is the baseline: a task edit made meanwhile is pushed next time.
        const row = await this.marked(trx, p.link, 'pushed', p.task.version, updated.updatedAt);
        await this.audit(
          trx,
          ctx,
          'tracker_link.synced',
          'task',
          p.task.id,
          { linkId, outcome: 'pushed', changed },
          'TrackerSynced',
        );
        return {
          outcome: 'pushed' as const,
          link: await this.view(trx, row),
          conflict: null,
          changed,
          error: null,
        };
      });
    }
    return actorTx(this.db, ctx, async (trx) => {
      if (decision.kind === 'conflict') {
        const c = await this.recordConflict(trx, ctx, p, issue, decision.reason);
        const row = await trx
          .updateTable('tracker_links')
          .set({
            last_synced_at: new Date(),
            last_sync_status: 'conflict',
            last_sync_error: null,
            needs_sync: false,
          })
          .where('id', '=', linkId)
          .returningAll()
          .executeTakeFirstOrThrow();
        return {
          outcome: 'conflict' as const,
          link: toLink(row, c.id),
          conflict: toConflict(c),
          changed: [],
          error: null,
        };
      }
      if (decision.kind === 'in_sync') {
        // The version read is the baseline: a task edit made meanwhile is pushed next time.
        const row = await this.marked(trx, p.link, 'in_sync', p.task.version, issue.updatedAt);
        await this.audit(
          trx,
          ctx,
          'tracker_link.synced',
          'task',
          p.task.id,
          { linkId, outcome: 'in_sync' },
          'TrackerSynced',
        );
        return {
          outcome: 'in_sync' as const,
          link: await this.view(trx, row),
          conflict: null,
          changed: [],
          error: null,
        };
      }
      const { task, changed } = await this.pull(trx, ctx, p, decision.task);
      const text = changed.includes('title') || changed.includes('description');
      const row = await this.marked(trx, p.link, 'pulled', task.version, issue.updatedAt, text);
      await this.audit(
        trx,
        ctx,
        'tracker_link.synced',
        'task',
        p.task.id,
        { linkId, outcome: 'pulled', changed },
        'TrackerSynced',
      );
      return {
        outcome: 'pulled' as const,
        link: await this.view(trx, row),
        conflict: null,
        changed,
        error: null,
      };
    });
  }

  /**
   * Records on the link a scheduled sync that failed before reaching the tracker (no active
   * connection, an unavailable secret, …), so the failure is visible and audited, never silent.
   * `error` is a problem detail or a generic text, never a provider body or a secret.
   */
  async recordScheduledFailure(ctx: ActorCtx, linkId: string, error: string): Promise<void> {
    await actorTx(this.db, ctx, async (trx) => {
      const row = await trx
        .updateTable('tracker_links')
        .set({
          last_synced_at: new Date(),
          last_sync_status: 'failed',
          last_sync_error: error.slice(0, 1000) || 'scheduled sync failed',
        })
        .where('id', '=', linkId)
        .returning(['id', 'task_id'])
        .executeTakeFirst();
      if (!row) return;
      await this.audit(
        trx,
        ctx,
        'tracker_link.sync_failed',
        'task',
        row.task_id,
        { linkId, error: error.slice(0, 1000), scheduled: true },
        'TrackerSyncFailed',
      );
    });
  }

  // ------------------------------------------------------------------ conflicts
  /**
   * An owner/admin picks a side. `platform` writes the task to the issue; `tracker` writes the
   * issue to the task, except what only the platform decides (a closed issue never accepts or
   * reopens work): that is refused with 409.
   */
  async resolve(
    ctx: ActorCtx,
    conflictId: string,
    expected: number,
    side: TrackerConflictSide,
  ): Promise<In<typeof TrackerConflict>> {
    const { p, conflict } = await actorTx(this.db, ctx, async (trx) => {
      const c = await trx
        .selectFrom('tracker_conflicts')
        .selectAll()
        .where('id', '=', conflictId)
        .executeTakeFirst();
      if (!c) throw notFound();
      if (c.version !== expected) throw stale();
      if (c.status !== 'open')
        throw new DomainError('conflict', 'The conflict is already resolved.');
      return { p: await this.prepare(trx, c.link_id), conflict: c };
    });
    const { tracker, token } = await this.tracker(ctx, p);
    let issue: TrackerItem;
    try {
      issue = await tracker.getItem(p.where, p.link.issue_number);
    } catch (e) {
      return providerError(e, token);
    }
    let pulled: TaskProjection | null = null;
    if (side === 'platform') {
      const write = projectToIssue(tracked(p.task), issueView(issue));
      if (!sameIssue(issue, write))
        try {
          issue = await tracker.updateItem(p.where, p.link.issue_number, write);
        } catch (e) {
          return providerError(e, token);
        }
    } else {
      const d = projectToTask(tracked(p.task), issueView(issue));
      if (d.kind === 'conflict')
        throw new DomainError(
          'conflict',
          d.reason === 'closed_in_review'
            ? 'The issue is closed but the task waits for review: the platform owns acceptance. Resolve with the platform side.'
            : d.reason === 'closed_not_cancellable'
              ? 'The issue is closed but the task is running and cannot be cancelled now. Resolve with the platform side or retry later.'
              : 'The task is accepted or cancelled: the issue cannot reopen or rewrite it. Resolve with the platform side.',
        );
      if (d.kind === 'pull') pulled = d.task;
    }
    return actorTx(this.db, ctx, async (trx) => {
      const c = await trx
        .selectFrom('tracker_conflicts')
        .selectAll()
        .where('id', '=', conflictId)
        .executeTakeFirst();
      if (!c || c.version !== expected || c.status !== 'open') throw stale();
      let version = p.task.version;
      let text = false;
      if (pulled) {
        const r = await this.pull(trx, ctx, p, pulled);
        version = r.task.version;
        text = r.changed.includes('title') || r.changed.includes('description');
      } else {
        const cur = await trx
          .selectFrom('tasks')
          .select('version')
          .where('id', '=', p.task.id)
          .executeTakeFirstOrThrow();
        if (side === 'tracker' && cur.version !== p.task.version) throw raced();
      }
      await this.marked(
        trx,
        p.link,
        side === 'platform' ? 'pushed' : 'pulled',
        version,
        issue.updatedAt,
        text,
      );
      const row = await trx
        .updateTable('tracker_conflicts')
        .set({
          status: 'resolved',
          resolution: side,
          resolved_by: ctx.scope.userId,
          resolved_at: new Date(),
        })
        .where('id', '=', conflictId)
        .where('version', '=', expected)
        .returningAll()
        .executeTakeFirst();
      if (!row) throw stale();
      await this.audit(
        trx,
        ctx,
        'tracker_conflict.resolved',
        'task',
        p.task.id,
        { conflictId, linkId: p.link.id, side, reason: conflict.reason },
        'TrackerConflictResolved',
      );
      return toConflict(row);
    });
  }
}
