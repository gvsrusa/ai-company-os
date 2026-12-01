import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import { can, type Action } from '@aicos/authz';
import type {
  FileWriteSearchPage,
  FileWriteSearchQuery,
  ProjectRequirementSearchPage,
  SearchRun,
  ProjectRequirementSearchQuery,
  RunSearchQuery,
  ReviewQuestionSearchPage,
  ReviewQuestionSearchQuery,
  SignalSearchQuery,
  SearchIdentifier,
  SearchPlanDraft,
  SearchKind,
  SearchPage,
  SearchQuery,
  SearchResult,
} from '@aicos/contracts';
import { PROJECT_SCOPED_KINDS, RUN_STOP_CITED_MAX, SEARCH_KINDS } from '@aicos/contracts';
import { DomainError, isUuid, type Role, type RunOutcome, type RunState } from '@aicos/domain';
import {
  knowledgeProvenance,
  withTenantTx,
  type DB as Schema,
  type KnowledgeKind,
  type KnowledgeSourceType,
  type KnowledgeStatus,
  type TenantScope,
} from '@aicos/database';
import { CURSORS, DB } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';
import { approvalTitle } from '../approvals/actions.js';
import { ORDINARY_STATUSES, seesRestricted } from '../knowledge/knowledge.service.js';
import {
  byRelevance,
  excerpt,
  likeEscape,
  MATCH_TIERS,
  TITLE_TIERS,
  matchTier,
  identifierOf,
  issueRefOf,
  pullRequestRefOf,
  requirementSeq,
  type Identifier,
  type IssueRef,
  type MatchTier,
  type PullRequestRef,
  type Ranked,
} from './ranking.js';
import { fileKeyOf, fileWriteResult, fileWriteRows } from './file-search.js';
import { reviewQuestionResult, reviewQuestionRows } from './review-question-search.js';
import { runStopFrom, stopOf, type RunStopFields } from './run-stop.js';
import { finalTestOf, runTestFrom, type RunTestFields } from './run-test-result.js';
import { eventPlaces } from '../runtime/event-places.js';
import {
  signalFrom,
  signalResult,
  signalTextWhere,
  signalTier,
  tierMatch,
  type SignalRow,
} from './signal-search.js';

type Trx = Transaction<Schema>;

/** ADR-0108: the project and status a requirement search keeps to (both optional). */
interface RequirementFilter {
  projectId?: string | undefined;
  status?: 'draft' | 'agreed' | 'superseded' | undefined;
}
/** The filter's predicates on `requirements r`, as `AND …` clauses (empty when unfiltered). */
function requirementFilter(f: RequirementFilter): RawBuilder<unknown> {
  return sql`${f.projectId ? sql`AND r.project_id = ${f.projectId}::uuid` : sql``}
    ${f.status ? sql`AND r.status = ${f.status}` : sql``}`;
}
/** A project requirement search position (ADR-0108), as sealed by the cursor codec. */
function keysetOf(v: unknown): { tier: number; seq: number } {
  const o = v as { v?: unknown; tier?: unknown; seq?: unknown } | null;
  if (
    typeof o !== 'object' ||
    o === null ||
    o.v !== 1 ||
    !Number.isInteger(o.tier) ||
    (o.tier as number) < 0 ||
    (o.tier as number) > 3 ||
    !Number.isInteger(o.seq) ||
    (o.seq as number) < 1
  )
    throw new DomainError('invalid_cursor', 'The pagination cursor is invalid.');
  return { tier: o.tier as number, seq: o.seq as number };
}

/**
 * ADR-0120: the kinds a project scope (`projectId`) applies to. With no `kind`, a scoped search
 * reads only these, each kept to the project before ranking, per-kind caps and paging.
 */
const PROJECT_SCOPED: ReadonlySet<SearchKind> = new Set(PROJECT_SCOPED_KINDS);

/** With no `kind`, no kind contributes more than this many results (ADR-0052). */
export const PER_KIND_CAP = 5;
/** Deepest offset a `kind` cursor may reach; past it, refine the query instead. */
export const MAX_OFFSET = 100;

/** The read each kind's own page requires (the same actions its routes declare). */
const KIND_ACTION: Record<SearchKind, Action> = {
  company: 'company.read',
  project: 'project.read',
  objective: 'company.read',
  task: 'project.read',
  application: 'catalog.read',
  interface: 'catalog.read',
  approval: 'approval.read',
  deployment: 'catalog.read',
  run: 'run.read',
  build: 'catalog.read',
  knowledge: 'knowledge.read',
  // The requirement trace page's own read (ADR-0105).
  requirement: 'project.read',
  // The pull request read and its task page (ADR-0115).
  pull_request: 'project.read',
  // The capability request detail route's own read (ADR-0134).
  capability_request: 'catalog.read',
  // ADR-0146: the plan draft detail route's own read.
  plan_draft: 'company.read',
  // ADR-0149: the signal detail route's own read.
  signal: 'project.read',
  // ADR-0193: the tracker link read and its task page.
  issue: 'project.read',
};

/**
 * Kinds found only by an exact identifier, never by title text (ADR-0095). ADR-0140: a run is
 * also found by its task title, but only within one project (`projectId`).
 */
const IDENTIFIER_ONLY: ReadonlySet<SearchKind> = new Set(['run', 'build']);

/** Approval titles exist only in code: requests are read in pages of this size (ADR-0095). */
export const APPROVAL_BATCH = 500;

/** Kinds read by their own query rather than the shared `base` SELECT. */
type Own =
  | 'approval'
  | 'knowledge'
  | 'requirement'
  | 'pull_request'
  | 'capability_request'
  | 'run'
  | 'plan_draft'
  | 'signal'
  | 'issue';

/** The alias each kind's SELECT gives its own table (constant SQL, never user input). */
const ALIAS: Record<Exclude<SearchKind, Own>, string> = {
  company: 'c',
  project: 'p',
  objective: 'o',
  task: 'k',
  application: 'a',
  interface: 'i',
  deployment: 'd',
  build: 'b',
};

/**
 * The condition an identifier puts on one kind's own row, or null when that kind cannot carry
 * it. Revisions and digests are stored lowercase (CommitSha, ArtifactDigest), so equality uses
 * the indexes. A digest finds the builds that recorded an artifact with it, and deployments of it.
 */
function identifierWhere(
  kind: Exclude<SearchKind, Own>,
  ident: Identifier,
): RawBuilder<unknown> | null {
  const a = sql.raw(ALIAS[kind]);
  if (ident.type === 'id') return sql`${a}.id = ${ident.value}::uuid`;
  if (ident.type === 'revision')
    return kind === 'deployment' || kind === 'build' ? sql`${a}.revision = ${ident.value}` : null;
  if (ident.type !== 'digest') return null;
  if (kind === 'deployment') return sql`d.artifact_digest = ${ident.value}`;
  if (kind === 'build')
    return sql`EXISTS (SELECT 1 FROM artifacts_built x
      WHERE x.tenant_id = b.tenant_id AND x.build_id = b.id AND x.digest = ${ident.value})`;
  return null;
}

/** ADR-0140: a run row: the shared columns plus what tells two attempts apart. */
type RunRow = Row & {
  brief_title: string | null;
  task_id: string;
  task_title: string;
  state: RunState;
  outcome: RunOutcome | null;
  agent_id: string;
  agent_name: string;
  created_at: Date;
  started_at: Date | null;
  ended_at: Date | null;
};

interface Row {
  id: string;
  title: string;
  company_id: string | null;
  company_name: string | null;
  project_id: string | null;
  project_name: string | null;
  application_id: string | null;
  application_name: string | null;
  repository_id: string | null;
  repository_name: string | null;
  ts: Date;
}

/**
 * One SELECT per kind yielding the `Row` columns. Each joins its context through the composite
 * `(tenant_id, id)` keys and states the tenant explicitly; RLS applies on top (ADR-0052).
 */
function base(kind: Exclude<SearchKind, Own>, t: string): RawBuilder<Row> {
  switch (kind) {
    case 'company':
      return sql`SELECT c.id, c.name AS title, c.id AS company_id, c.name AS company_name,
          NULL::uuid AS project_id, NULL::text AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, c.updated_at AS ts
        FROM companies c WHERE c.tenant_id = ${t}`;
    case 'project':
      return sql`SELECT p.id, p.name AS title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, p.updated_at AS ts
        FROM projects p JOIN companies c ON c.tenant_id = p.tenant_id AND c.id = p.company_id
        WHERE p.tenant_id = ${t}`;
    case 'objective':
      return sql`SELECT o.id, o.title, c.id AS company_id, c.name AS company_name,
          NULL::uuid AS project_id, NULL::text AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, o.updated_at AS ts
        FROM objectives o JOIN companies c ON c.tenant_id = o.tenant_id AND c.id = o.company_id
        WHERE o.tenant_id = ${t}`;
    case 'task':
      return sql`SELECT k.id, k.title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, k.updated_at AS ts
        FROM tasks k
        JOIN projects p ON p.tenant_id = k.tenant_id AND p.id = k.project_id
        JOIN companies c ON c.tenant_id = k.tenant_id AND c.id = k.company_id
        WHERE k.tenant_id = ${t}`;
    case 'application':
      return sql`SELECT a.id, a.name AS title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          a.id AS application_id, a.name AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, a.updated_at AS ts
        FROM applications a
        JOIN companies c ON c.tenant_id = a.tenant_id AND c.id = a.company_id
        LEFT JOIN projects p ON p.tenant_id = a.tenant_id AND p.id = a.owning_project_id
        WHERE a.tenant_id = ${t}`;
    case 'interface':
      return sql`SELECT i.id, i.name AS title, c.id AS company_id, c.name AS company_name,
          NULL::uuid AS project_id, NULL::text AS project_name,
          a.id AS application_id, a.name AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, i.created_at AS ts
        FROM interfaces i
        JOIN applications a ON a.tenant_id = i.tenant_id AND a.id = i.application_id
        JOIN companies c ON c.tenant_id = i.tenant_id AND c.id = i.company_id
        WHERE i.tenant_id = ${t}`;
    case 'deployment':
      return sql`SELECT d.id,
          a.name || ' · ' || d.environment || ' · ' || left(d.revision, 12) AS title,
          c.id AS company_id, c.name AS company_name,
          NULL::uuid AS project_id, NULL::text AS project_name,
          a.id AS application_id, a.name AS application_name,
          d.repository_id, g.owner_name || '/' || g.repo_name AS repository_name, d.updated_at AS ts
        FROM deployments d
        JOIN applications a ON a.tenant_id = d.tenant_id AND a.id = d.application_id
        JOIN companies c ON c.tenant_id = d.tenant_id AND c.id = d.company_id
        JOIN repositories g ON g.tenant_id = d.tenant_id AND g.id = d.repository_id
        WHERE d.tenant_id = ${t}`;
    case 'build':
      // The build's own id, its run and attempt tell two builds of one commit apart.
      return sql`SELECT b.id,
          a.name || ' · ' || left(b.revision, 12) || ' · '
            || coalesce(b.name, CASE b.source WHEN 'github_actions' THEN 'GitHub Actions'
                                              WHEN 'manual' THEN 'Manual' ELSE 'API' END)
            || coalesce(', attempt ' || b.run_attempt, '')
            || ' · build ' || left(b.id::text, 8) AS title,
          c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          a.id AS application_id, a.name AS application_name,
          b.repository_id, g.owner_name || '/' || g.repo_name AS repository_name, b.updated_at AS ts
        FROM builds b
        JOIN applications a ON a.tenant_id = b.tenant_id AND a.id = b.application_id
        JOIN companies c ON c.tenant_id = b.tenant_id AND c.id = b.company_id
        JOIN repositories g ON g.tenant_id = b.tenant_id AND g.id = b.repository_id
        LEFT JOIN projects p ON p.tenant_id = a.tenant_id AND p.id = a.owning_project_id
        WHERE b.tenant_id = ${t}`;
  }
}

/**
 * ADR-0140, ADR-0146: the runs of the tenant with their task, project, company and employee,
 * kept to the recorded project, state and id given. Only titles and structured state are read;
 * prompts, tool arguments, output and workspace contents are not.
 */
function runFrom(
  t: string,
  f: { projectId?: string | undefined; state?: RunState | undefined; id?: string | undefined },
): RawBuilder<RunRow> {
  return sql<RunRow>`SELECT r.id, coalesce(r.brief_snapshot->>'title', k.title) AS title,
          c.id AS company_id, c.name AS company_name, p.id AS project_id, p.name AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name,
          coalesce(r.ended_at, r.started_at, r.created_at) AS ts,
          r.brief_snapshot->>'title' AS brief_title, k.id AS task_id, k.title AS task_title,
          r.state, r.outcome, r.agent_id, a.name AS agent_name,
          r.created_at, r.started_at, r.ended_at
        FROM agent_runs r
        JOIN tasks k ON k.tenant_id = r.tenant_id AND k.id = r.task_id
        JOIN projects p ON p.tenant_id = r.tenant_id AND p.id = r.project_id
        JOIN companies c ON c.tenant_id = r.tenant_id AND c.id = r.company_id
        JOIN agents a ON a.tenant_id = r.tenant_id AND a.id = r.agent_id
        WHERE r.tenant_id = ${t}
          ${f.projectId === undefined ? sql`` : sql`AND r.project_id = ${f.projectId}::uuid`}
          ${f.state === undefined ? sql`` : sql`AND r.state = ${f.state}`}
          ${f.id === undefined ? sql`` : sql`AND r.id = ${f.id}::uuid`}`;
}

/** A run's title tier: the better of its pinned brief title and its task's current title. */
function runTier(q: string): RawBuilder<number> {
  const lit = likeEscape(q);
  const tierOf = (col: RawBuilder<unknown>) =>
    sql`CASE WHEN ${col} IS NULL THEN 3 WHEN lower(${col}) = lower(${q}) THEN 0
             WHEN ${col} ILIKE ${`${lit}%`} ESCAPE '\\' THEN 1
             WHEN ${col} ILIKE ${`%${lit}%`} ESCAPE '\\' THEN 2 ELSE 3 END`;
  return sql<number>`LEAST(${tierOf(sql`b.brief_title`)}, ${tierOf(sql`b.task_title`)})`;
}

/** Either title of a run (`b`) contains q, literally. */
function runTextWhere(q: string): RawBuilder<boolean> {
  const any = `%${likeEscape(q)}%`;
  return sql<boolean>`(b.brief_title ILIKE ${any} ESCAPE '\\' OR b.task_title ILIKE ${any} ESCAPE '\\')`;
}

function runResult(r: RunRow, match: MatchTier, identifier: SearchIdentifier | null = null) {
  const run: SearchRun = {
    state: r.state,
    outcome: r.outcome,
    taskId: r.task_id,
    taskTitle: r.task_title,
    titleSource: r.brief_title === null ? 'task' : 'brief',
    agentId: r.agent_id,
    agentName: r.agent_name,
    queuedAt: new Date(r.created_at).toISOString(),
    startedAt: r.started_at ? new Date(r.started_at).toISOString() : null,
    endedAt: r.ended_at ? new Date(r.ended_at).toISOString() : null,
  };
  return result(
    'run',
    { ...r, title: `Run of ${r.title}` },
    match,
    identifier,
    null,
    null,
    null,
    null,
    null,
    run,
  );
}

/** ADR-0146: a run finder keyset position, as sealed by the cursor codec. */
function runKeyOf(v: unknown): { tier: number; ts: string; id: string } {
  const o = v as { v?: unknown; tier?: unknown; ts?: unknown; id?: unknown } | null;
  if (
    typeof o !== 'object' ||
    o === null ||
    o.v !== 1 ||
    !Number.isInteger(o.tier) ||
    (o.tier as number) < 0 ||
    (o.tier as number) > 2 ||
    typeof o.ts !== 'string' ||
    Number.isNaN(Date.parse(o.ts)) ||
    typeof o.id !== 'string' ||
    !isUuid(o.id)
  )
    throw new DomainError('invalid_cursor', 'The pagination cursor is invalid.');
  return { tier: o.tier as number, ts: o.ts, id: o.id };
}

const ranked = (r: SearchResult): Ranked => ({
  id: r.id,
  match: r.match,
  identified: r.identifier !== null,
  updatedAt: new Date(r.updatedAt),
});

function result(
  kind: SearchKind,
  r: Row,
  match: MatchTier,
  identifier: SearchIdentifier | null = null,
  knowledge: SearchResult['knowledge'] = null,
  requirement: SearchResult['requirement'] = null,
  pullRequest: SearchResult['pullRequest'] = null,
  taskMatch: SearchResult['taskMatch'] = null,
  capabilityRequest: SearchResult['capabilityRequest'] = null,
  run: SearchResult['run'] = null,
  planDraft: SearchResult['planDraft'] = null,
): SearchResult {
  return {
    kind,
    id: r.id,
    title: r.title,
    match,
    identifier,
    context: {
      companyId: r.company_id,
      companyName: r.company_name,
      projectId: r.project_id,
      projectName: r.project_name,
      applicationId: r.application_id,
      applicationName: r.application_name,
      repositoryId: r.repository_id,
      repositoryName: r.repository_name,
    },
    knowledge,
    requirement,
    pullRequest,
    taskMatch,
    capabilityRequest,
    run,
    planDraft,
    signal: null,
    issue: null,
    updatedAt: r.ts.toISOString(),
  };
}

/**
 * Tenant-wide lookup of work records for the command palette (ADR-0052, ADR-0095): an exact
 * identifier (record id, full commit SHA, artifact digest), or name/title text ranked exact →
 * prefix → contains, then most recent. Runs as the caller under RLS.
 */
@Injectable()
export class SearchService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
  ) {}

  async search(scope: TenantScope, role: Role, input: SearchQuery): Promise<SearchPage> {
    const q = input.q;
    if (input.cursor && !input.kind)
      throw new DomainError('validation_failed', 'Paging needs a kind.', {
        errors: [{ path: 'cursor', message: 'requires kind' }],
      });
    // ADR-0108: status scopes only requirements. ADR-0120: a project scopes tasks, requirements
    // and tracked pull requests, and (ADR-0124) knowledge scoped directly to it (all of these
    // when no kind is given). Both are bound to the cursor.
    if (input.status !== undefined && input.kind !== 'requirement')
      throw new DomainError('validation_failed', 'The status filter needs kind=requirement.', {
        errors: [{ path: 'status', message: 'requires kind=requirement' }],
      });
    if (input.projectId !== undefined && input.kind && !PROJECT_SCOPED.has(input.kind))
      throw new DomainError(
        'validation_failed',
        'The project filter needs kind=task, requirement, pull_request, knowledge, capability_request, run or issue, or no kind.',
        {
          errors: [
            {
              path: 'projectId',
              message:
                'requires kind=task, requirement, pull_request, knowledge, capability_request, run or issue',
            },
          ],
        },
      );
    // ADR-0140: the run-state filter keeps a project's run search to one recorded state.
    if (input.runState !== undefined && (input.kind !== 'run' || input.projectId === undefined))
      throw new DomainError(
        'validation_failed',
        'The run state filter needs kind=run and a project.',
        {
          errors: [{ path: 'runState', message: 'requires kind=run and projectId' }],
        },
      );
    const scoped = input.projectId !== undefined || input.status !== undefined;
    const filter: RequirementFilter = { projectId: input.projectId, status: input.status };
    const ident = identifierOf(q);
    // ADR-0115: a pull request reference is looked up among tracked pull requests only; every
    // other kind keeps reading it as title text, as before.
    const pr = ident ? null : pullRequestRefOf(q);
    // ADR-0193: an issue URL is looked up among tracked issues only (no other kind reads it);
    // `owner/repo#n` and `#n` find tracked issues as well as pull requests.
    const issue = ident || pr ? null : issueRefOf(q);
    const text = issue ? `issue:${issue.value}` : pr ? `pr:${pr.value}` : q.toLowerCase();
    const cursorScope =
      input.kind === 'requirement' && scoped
        ? `search-requirement:${JSON.stringify([scope.tenantId, q.toLowerCase(), filter.projectId ?? null, filter.status ?? null])}`
        : input.projectId !== undefined
          ? `search-project:${JSON.stringify([scope.tenantId, input.projectId, input.kind, text, input.runState ?? null])}`
          : `search:${scope.tenantId}:${input.kind}:${text}`;
    const offset = input.cursor ? this.offsetOf(cursorScope, input.cursor) : 0;
    const kinds = (input.kind ? [input.kind] : SEARCH_KINDS).filter(
      (k) =>
        can(role, KIND_ACTION[k]) &&
        (input.projectId === undefined || PROJECT_SCOPED.has(k)) &&
        (issue !== null
          ? k === 'issue'
          : k === 'issue'
            ? ident?.type === 'id' || (pr !== null && pr.via !== 'url')
            : k === 'pull_request'
              ? // ADR-0154: by its delivered task's title only when asked for kind=pull_request.
                pr !== null ||
                ident?.type === 'id' ||
                (ident === null && input.kind === 'pull_request')
              : k === 'run'
                ? // ADR-0140: by task title only within a project; by id anywhere (not a SHA/digest).
                  ident?.type === 'id' ||
                  (ident === null && pr === null && input.projectId !== undefined)
                : k === 'plan_draft'
                  ? // ADR-0146: by title text only when asked for; by its exact id in any search.
                    ident?.type === 'id' || (ident === null && input.kind === 'plan_draft')
                  : k === 'signal'
                    ? // ADR-0149: likewise, by reported title only with kind=signal.
                      ident?.type === 'id' ||
                      (ident === null && pr === null && input.kind === 'signal')
                    : ident !== null || !IDENTIFIER_ONLY.has(k)),
    );
    // One more than the page so we know whether another page exists.
    const take = input.kind ? input.limit + 1 : Math.min(input.limit, PER_KIND_CAP);

    const found = await withTenantTx(this.db, scope, async (trx) => {
      // Bounded: a search statement is cut off instead of holding a pooled connection.
      await sql`SET LOCAL statement_timeout = '2s'`.execute(trx);
      // ADR-0120: the project is resolved under the caller's tenant RLS; one they cannot see
      // (another tenant's, or none) is not found rather than an empty page.
      if (input.projectId !== undefined) await this.visibleProject(trx, input.projectId);
      const all: SearchResult[] = [];
      for (const kind of kinds)
        all.push(
          ...(kind === 'approval'
            ? await this.approvals(trx, scope.tenantId, q, ident, take, offset)
            : kind === 'knowledge'
              ? await this.knowledge(
                  trx,
                  scope.tenantId,
                  role,
                  q,
                  ident,
                  take,
                  offset,
                  input.projectId,
                )
              : kind === 'requirement'
                ? await this.requirements(trx, scope.tenantId, q, ident, take, offset, filter)
                : kind === 'capability_request'
                  ? await this.capabilityRequests(
                      trx,
                      scope.tenantId,
                      q,
                      ident,
                      take,
                      offset,
                      input.projectId,
                    )
                  : kind === 'plan_draft'
                    ? await this.planDrafts(trx, scope.tenantId, q, ident, take, offset)
                    : kind === 'signal'
                      ? await this.signals(trx, scope.tenantId, q, ident, take, offset)
                      : kind === 'run'
                        ? await this.runs(trx, scope.tenantId, q, ident, take, offset, {
                            projectId: input.projectId,
                            state: input.runState,
                          })
                        : kind === 'issue'
                          ? await this.issues(
                              trx,
                              scope.tenantId,
                              ident,
                              issue,
                              pr,
                              take,
                              offset,
                              input.projectId,
                            )
                          : kind === 'pull_request'
                            ? await this.pullRequests(
                                trx,
                                scope.tenantId,
                                q,
                                ident,
                                pr,
                                take,
                                offset,
                                input.projectId,
                              )
                            : await this.records(
                                trx,
                                kind,
                                scope.tenantId,
                                q,
                                ident,
                                take,
                                offset,
                                input.projectId,
                              )),
        );
      return all;
    });

    // A single kind has already applied its ordering and OFFSET. Sorting that page in JS
    // truncates PostgreSQL timestamps to milliseconds and can promote the lookahead row.
    const ordered = input.kind
      ? found
      : found
          .map((r) => ({ r, k: ranked(r) }))
          .sort((a, b) => byRelevance(a.k, b.k))
          .map((x) => x.r);
    const items = ordered.slice(0, input.limit);
    const more = input.kind !== undefined && ordered.length > input.limit;
    const next = offset + input.limit;
    return {
      items,
      nextCursor: more && next < MAX_OFFSET ? this.cursorFor(cursorScope, next) : null,
    };
  }

  private async records(
    trx: Trx,
    kind: Exclude<SearchKind, Own>,
    tenantId: string,
    q: string,
    ident: Identifier | null,
    take: number,
    offset: number,
    projectId?: string,
  ): Promise<SearchResult[]> {
    // ADR-0120: a project scope is part of the kind's own WHERE, before ranking and paging.
    const from =
      projectId === undefined
        ? base(kind, tenantId)
        : sql<Row>`${base(kind, tenantId)} AND ${sql.raw(ALIAS[kind])}.project_id = ${projectId}::uuid`;
    if (ident) {
      // An identifier is matched exactly, on the kind's own row inside its tenant-filtered
      // SELECT; it is never also matched as title text.
      const where = identifierWhere(kind, ident);
      if (!where) return [];
      const { rows } = await sql<Row>`
        SELECT * FROM (${from} AND ${where}) b
        ORDER BY b.ts DESC, b.id DESC
        LIMIT ${take} OFFSET ${offset}`.execute(trx);
      return rows.map((r) => result(kind, r, 'exact', ident.type));
    }
    if (kind === 'task') return this.taskText(trx, tenantId, from, q, take, offset);
    const lit = likeEscape(q);
    const { rows } = await sql<Row & { tier: number }>`
      SELECT b.*, CASE WHEN lower(b.title) = lower(${q}) THEN 0
                       WHEN b.title ILIKE ${`${lit}%`} ESCAPE '\\' THEN 1 ELSE 2 END AS tier
      FROM (${from}) b
      WHERE b.title ILIKE ${`%${lit}%`} ESCAPE '\\'
      ORDER BY tier, b.ts DESC, b.id DESC
      LIMIT ${take} OFFSET ${offset}`.execute(trx);
    return rows.map((r) => result(kind, r, MATCH_TIERS[r.tier] ?? 'contains'));
  }

  /**
   * ADR-0140: agent runs, by their exact id anywhere in the tenant or, within one project, by
   * their task's title: the title the run pinned in its brief and the task's current title (so
   * a renamed task is found by either name), exact → prefix → contains, LIKE metacharacters
   * literal. The run's own recorded project and the optional state filter are in the WHERE, so
   * they apply before ranking, per-kind caps, LIMIT and OFFSET; ties order by time, then id.
   * Only titles and structured state are read; prompts, tool arguments, output and workspace
   * contents are not.
   */
  private async runs(
    trx: Trx,
    tenantId: string,
    q: string,
    ident: Identifier | null,
    take: number,
    offset: number,
    f: { projectId?: string | undefined; state?: RunState | undefined },
  ): Promise<SearchResult[]> {
    if (ident && ident.type !== 'id') return [];
    if (!ident && f.projectId === undefined) return [];
    const from = runFrom(tenantId, { ...f, id: ident?.value });
    const { rows } = ident
      ? await sql<RunRow & { tier: number }>`
          SELECT b.*, 0 AS tier FROM (${from}) b
          ORDER BY b.ts DESC, b.id DESC LIMIT ${take} OFFSET ${offset}`.execute(trx)
      : await sql<RunRow & { tier: number }>`
          SELECT b.*, ${runTier(q)} AS tier
            FROM (${from}) b
           WHERE ${runTextWhere(q)}
           ORDER BY tier, b.ts DESC, b.id DESC
           LIMIT ${take} OFFSET ${offset}`.execute(trx);
    return rows.map((r) =>
      runResult(r, ident ? 'exact' : (MATCH_TIERS[r.tier] ?? 'contains'), ident ? 'id' : null),
    );
  }

  /**
   * ADR-0146: the explicit run finder. Runs across every project of the tenant (or the one
   * recorded project given), by task title as the project-scoped run search matches it (pinned
   * brief title or current title, exact → prefix → contains, LIKE metacharacters literal), by
   * recorded state, or both. Every filter is in the WHERE, before ranking and the keyset; ties
   * order by time, then id. The cursor is sealed to tenant, reader, text, state and project.
   */
  async findRuns(scope: TenantScope, input: RunSearchQuery): Promise<SearchPage> {
    const q = input.q;
    const cursorScope = `run-search:${JSON.stringify([
      scope.tenantId,
      scope.userId,
      q.toLowerCase(),
      input.state ?? null,
      input.projectId ?? null,
      // ADR-0162: the cause binds the cursor too (absent keeps earlier cursors valid).
      ...(input.cause === undefined ? [] : [input.cause]),
      // ADR-0168: so does the final test result (absent keeps earlier cursors valid).
      ...(input.testResult === undefined ? [] : [`test:${input.testResult}`]),
    ])}`;
    const after = input.cursor ? runKeyOf(this.cursors.open(cursorScope, input.cursor)) : null;
    const { rows, places } = await withTenantTx(this.db, scope, async (trx) => {
      await sql`SET LOCAL statement_timeout = '2s'`.execute(trx);
      if (input.projectId !== undefined) await this.visibleProject(trx, input.projectId);
      // ADR-0162: every failed run carries its terminal event's recorded cause; the cause filter
      // is in the same WHERE as text, state and project, before the keyset and LIMIT.
      // ADR-0168: and its final pre-publication test result, filtered in that same WHERE.
      const from = runTestFrom(
        scope.tenantId,
        runStopFrom(
          scope.tenantId,
          runFrom(scope.tenantId, { projectId: input.projectId, state: input.state }),
        ),
      );
      const tier = q ? runTier(q) : sql`0`;
      const { rows } = await sql<
        RunRow & RunStopFields & RunTestFields & { tier: number; ts_key: string }
      >`
        SELECT x.* FROM (
          SELECT b.*, b.ts::text AS ts_key, ${tier} AS tier FROM (${from}) b
           WHERE ${q ? runTextWhere(q) : sql`true`}
             AND ${input.cause === undefined ? sql`true` : sql`b.stop_cause = ${input.cause}`}
             AND ${
               input.testResult === undefined ? sql`true` : sql`b.test_result = ${input.testResult}`
             }) x
        WHERE ${
          after
            ? sql`(x.tier > ${after.tier} OR (x.tier = ${after.tier} AND (x.ts < ${after.ts}::timestamptz
                  OR (x.ts = ${after.ts}::timestamptz AND x.id < ${after.id}::uuid))))`
            : sql`true`
        }
        ORDER BY x.tier, x.ts DESC, x.id DESC
        LIMIT ${input.limit + 1}`.execute(trx);
      // The inspector places of each shown terminal event, the refused calls it cites and the
      // final test report.
      const places = await eventPlaces(
        trx,
        scope.tenantId,
        rows.slice(0, input.limit).flatMap((r) => [
          ...(r.test_seq === null ? [] : [{ runId: r.id, seq: r.test_seq }]),
          ...(r.stop_seq === null
            ? []
            : [
                { runId: r.id, seq: r.stop_seq },
                ...stopOf(r, new Map(), RUN_STOP_CITED_MAX).citedSeqs.map((seq) => ({
                  runId: r.id,
                  seq,
                })),
              ]),
        ]),
      );
      return { rows, places };
    });
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => {
        const res = runResult(r, q ? (MATCH_TIERS[r.tier] ?? 'contains') : 'state');
        const stop = stopOf(r, places, RUN_STOP_CITED_MAX).stop;
        if (!res.run) return res;
        return {
          ...res,
          run: {
            ...res.run,
            ...(stop ? { stoppedBecause: stop } : {}),
            finalTest: finalTestOf(r, places),
          },
        };
      }),
      nextCursor:
        rows.length > input.limit && last
          ? this.cursors.seal(cursorScope, { v: 1, tier: last.tier, ts: last.ts_key, id: last.id })
          : null,
    };
  }

  /**
   * ADR-0157: the Files written finder: one row per run and recorded write path matching `q`
   * (exact path → exact basename → literal suffix), across the tenant or kept to one visible
   * project or repository (404 otherwise) before ranking and the keyset. Only successful write
   * and edit paths are read. The cursor is sealed to tenant, reader, text and scope.
   * ADR-0173: successful deletes are read too, folded per run and path to the latest operation
   * before the `last` filter; the filter is part of the cursor scope.
   */
  async findFileWrites(
    scope: TenantScope,
    input: FileWriteSearchQuery,
  ): Promise<FileWriteSearchPage> {
    const cursorScope = `file-search:${JSON.stringify([
      scope.tenantId,
      scope.userId,
      input.q,
      input.projectId ?? null,
      input.repositoryId ?? null,
      // ADR-0173: the operation filter is in the scope (an unfiltered scope is unchanged, so its
      // existing cursors still open).
      ...(input.last === undefined ? [] : [input.last]),
    ])}`;
    const after = input.cursor ? fileKeyOf(this.cursors.open(cursorScope, input.cursor)) : null;
    const rows = await withTenantTx(this.db, scope, async (trx) => {
      await sql`SET LOCAL statement_timeout = '2s'`.execute(trx);
      if (input.projectId !== undefined) await this.visibleProject(trx, input.projectId);
      if (input.repositoryId !== undefined) {
        const g = await trx
          .selectFrom('repositories')
          .select('id')
          .where('id', '=', input.repositoryId)
          .executeTakeFirst();
        if (!g) throw new DomainError('not_found', 'The requested resource was not found.');
      }
      return fileWriteRows(trx, scope.tenantId, input, after);
    });
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      items: page.map(fileWriteResult),
      nextCursor:
        rows.length > input.limit && last
          ? this.cursors.seal(cursorScope, {
              v: 1,
              tier: last.tier,
              ts: last.ts_key,
              run: last.run_id,
              path: last.path,
            })
          : null,
    };
  }

  /**
   * ADR-0149: signal occurrences in the mixed search: by exact id anywhere in the tenant, or by
   * reported title with `kind=signal` (exact → prefix → contains, LIKE metacharacters literal),
   * ties by received time, then id.
   */
  private async signals(
    trx: Trx,
    tenantId: string,
    q: string,
    ident: Identifier | null,
    take: number,
    offset: number,
  ): Promise<SearchResult[]> {
    if (ident && ident.type !== 'id') return [];
    const from = signalFrom(tenantId, { id: ident?.value });
    const { rows } = await sql<SignalRow & { tier: number }>`
      SELECT b.*, ${ident ? sql`0` : signalTier(q)} AS tier FROM (${from}) b
       WHERE ${ident ? sql`true` : signalTextWhere(q)}
       ORDER BY tier, b.ts DESC, b.id DESC
       LIMIT ${take} OFFSET ${offset}`.execute(trx);
    return rows.map((r) =>
      signalResult(r, ident ? 'exact' : tierMatch(r.tier), ident ? 'id' : null),
    );
  }

  /**
   * ADR-0149: the explicit signal finder. Signal occurrences in every company of the tenant (or
   * the one visible company given) by exact id or reported title, kept to a status and/or
   * severity. Every filter is in the WHERE, before ranking and the keyset; ties order by received
   * time, then id. The cursor is sealed to tenant, reader, text and every filter, so a cursor
   * from one search cannot continue another.
   */
  async findSignals(scope: TenantScope, input: SignalSearchQuery): Promise<SearchPage> {
    const q = input.q;
    const byId = isUuid(q) ? q.toLowerCase() : undefined;
    const cursorScope = `signal-search:${JSON.stringify([
      scope.tenantId,
      scope.userId,
      q.toLowerCase(),
      input.companyId ?? null,
      input.status ?? null,
      input.severity ?? null,
    ])}`;
    const after = input.cursor ? runKeyOf(this.cursors.open(cursorScope, input.cursor)) : null;
    const rows = await withTenantTx(this.db, scope, async (trx) => {
      await sql`SET LOCAL statement_timeout = '2s'`.execute(trx);
      if (input.companyId !== undefined) {
        const c = await trx
          .selectFrom('companies')
          .select('id')
          .where('id', '=', input.companyId)
          .executeTakeFirst();
        if (!c) throw new DomainError('not_found', 'The requested resource was not found.');
      }
      const from = signalFrom(scope.tenantId, {
        companyId: input.companyId,
        status: input.status,
        severity: input.severity,
        id: byId,
      });
      const tier = q && !byId ? signalTier(q) : sql`0`;
      const { rows } = await sql<SignalRow & { tier: number }>`
        SELECT x.* FROM (
          SELECT b.*, ${tier} AS tier FROM (${from}) b
           WHERE ${q && !byId ? signalTextWhere(q) : sql`true`}) x
        WHERE ${
          after
            ? sql`(x.tier > ${after.tier} OR (x.tier = ${after.tier} AND (x.ts < ${after.ts}::timestamptz
                  OR (x.ts = ${after.ts}::timestamptz AND x.id < ${after.id}::uuid))))`
            : sql`true`
        }
        ORDER BY x.tier, x.ts DESC, x.id DESC
        LIMIT ${input.limit + 1}`.execute(trx);
      return rows;
    });
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      items: page.map((r) =>
        signalResult(r, byId ? 'exact' : q ? tierMatch(r.tier) : 'state', byId ? 'id' : null),
      ),
      nextCursor:
        rows.length > input.limit && last
          ? this.cursors.seal(cursorScope, { v: 1, tier: last.tier, ts: last.ts_key, id: last.id })
          : null,
    };
  }

  /**
   * ADR-0146: plan drafts, by their exact id or by text: the objective's title as the draft
   * snapshotted it and as it is now, and the titles of the draft's proposed tasks (exact → prefix
   * → contains, LIKE metacharacters literal). One row per draft: the best tier of any of those
   * titles stands for it, so several matching tasks never repeat it; a failed draft with no
   * proposed tasks still matches by its objective. Project, objective and company come from the
   * draft's own row; the tenant is in the WHERE and RLS applies on top, before ranking and paging.
   * A retry is its own draft and its own result, naming the draft it generates again.
   */
  private async planDrafts(
    trx: Trx,
    tenantId: string,
    q: string,
    ident: Identifier | null,
    take: number,
    offset: number,
  ): Promise<SearchResult[]> {
    if (ident && ident.type !== 'id') return [];
    const lit = likeEscape(q);
    const any = `%${lit}%`;
    const tierOf = (col: RawBuilder<unknown>) =>
      sql`CASE WHEN lower(${col}) = lower(${q}) THEN 0
               WHEN ${col} ILIKE ${`${lit}%`} ESCAPE '\\' THEN 1
               WHEN ${col} ILIKE ${any} ESCAPE '\\' THEN 2 ELSE 3 END`;
    const { rows } = await sql<
      Row & {
        objective_id: string;
        objective_title: string;
        status: SearchPlanDraft['status'];
        planner_name: string;
        created_at: Date;
        retry_of: string | null;
        replaced_by: string | null;
        task_count: number;
        task_title: string | null;
        task_tier: number | null;
        objective_tier: number;
        tier: number;
      }
    >`
      SELECT b.*, LEAST(b.objective_tier, coalesce(b.task_tier, 3)) AS tier FROM (
        SELECT d.id, 'Plan: ' || d.objective_title AS title,
               c.id AS company_id, c.name AS company_name, p.id AS project_id, p.name AS project_name,
               NULL::uuid AS application_id, NULL::text AS application_name,
               NULL::uuid AS repository_id, NULL::text AS repository_name, d.updated_at AS ts,
               d.objective_id, o.title AS objective_title, d.status, d.planner_name, d.created_at,
               d.retry_of, n.id AS replaced_by,
               (SELECT count(*)::int FROM plan_draft_tasks t
                 WHERE t.tenant_id = d.tenant_id AND t.draft_id = d.id) AS task_count,
               m.title AS task_title, m.tier AS task_tier,
               ${ident ? sql`0` : sql`LEAST(${tierOf(sql`o.title`)}, ${tierOf(sql`d.objective_title`)})`} AS objective_tier
          FROM plan_drafts d
          JOIN objectives o ON o.tenant_id = d.tenant_id AND o.id = d.objective_id
          JOIN projects p ON p.tenant_id = d.tenant_id AND p.id = d.project_id
          JOIN companies c ON c.tenant_id = d.tenant_id AND c.id = d.company_id
          LEFT JOIN plan_drafts n ON n.tenant_id = d.tenant_id AND n.retry_of = d.id
          LEFT JOIN LATERAL (
            SELECT t.title, ${tierOf(sql`t.title`)} AS tier
              FROM plan_draft_tasks t
             WHERE ${ident ? sql`false` : sql`true`}
               AND t.tenant_id = d.tenant_id AND t.draft_id = d.id
               AND t.title ILIKE ${any} ESCAPE '\\'
             ORDER BY 2, t.position LIMIT 1) m ON true
         WHERE d.tenant_id = ${tenantId}
           ${
             ident
               ? sql`AND d.id = ${ident.value}::uuid`
               : sql`AND (o.title ILIKE ${any} ESCAPE '\\' OR d.objective_title ILIKE ${any} ESCAPE '\\'
                          OR m.title IS NOT NULL)`
           }) b
      ORDER BY tier, b.ts DESC, b.id DESC
      LIMIT ${take} OFFSET ${offset}`.execute(trx);
    return rows.map((r) => {
      const byTask = !ident && r.task_tier !== null && r.task_tier < r.objective_tier;
      const planDraft: SearchPlanDraft = {
        objectiveId: r.objective_id,
        objectiveTitle: r.objective_title,
        status: r.status,
        plannerName: r.planner_name,
        createdAt: new Date(r.created_at).toISOString(),
        retryOf: r.retry_of,
        replacedBy: r.replaced_by,
        taskCount: Number(r.task_count),
        field: ident ? 'id' : byTask ? 'task' : 'objective',
        taskTitle: byTask ? r.task_title : null,
      };
      return result(
        'plan_draft',
        r,
        ident ? 'exact' : (MATCH_TIERS[r.tier] ?? 'contains'),
        ident ? 'id' : null,
        null,
        null,
        null,
        null,
        null,
        null,
        planDraft,
      );
    });
  }

  /**
   * ADR-0130: tasks by text, read from each task's current row: its title (exact → prefix →
   * contains, as every kind), then one of its acceptance criteria, then its description, LIKE
   * metacharacters literal. Each task appears once: the first matching criterion stands for it,
   * and a title match wins over both. Tenant (and, ADR-0120, project) filters are part of `from`,
   * so they apply before ranking, LIMIT and OFFSET. Acceptance receipts are not read here.
   */
  private async taskText(
    trx: Trx,
    tenantId: string,
    from: RawBuilder<Row>,
    q: string,
    take: number,
    offset: number,
  ): Promise<SearchResult[]> {
    const lit = likeEscape(q);
    const any = `%${lit}%`;
    const { rows } = await sql<
      Row & {
        tier: number;
        criterion: string | null;
        criterion_text: string | null;
        description: string;
      }
    >`
      SELECT b.*, x.ord AS criterion, x.text AS criterion_text, t.description,
             CASE WHEN lower(b.title) = lower(${q}) THEN 0
                  WHEN b.title ILIKE ${`${lit}%`} ESCAPE '\\' THEN 1
                  WHEN b.title ILIKE ${any} ESCAPE '\\' THEN 2
                  WHEN x.ord IS NOT NULL THEN 3 ELSE 4 END AS tier
      FROM (${from}) b
      JOIN tasks t ON t.tenant_id = ${tenantId} AND t.id = b.id
      LEFT JOIN LATERAL (
        SELECT e.ord, e.text
          FROM jsonb_array_elements_text(t.acceptance_criteria) WITH ORDINALITY AS e(text, ord)
         WHERE e.text ILIKE ${any} ESCAPE '\\'
         ORDER BY e.ord LIMIT 1) x ON true
      WHERE b.title ILIKE ${any} ESCAPE '\\' OR x.ord IS NOT NULL
         OR t.description ILIKE ${any} ESCAPE '\\'
      ORDER BY tier, b.ts DESC, b.id DESC
      LIMIT ${take} OFFSET ${offset}`.execute(trx);
    return rows.map((r) => {
      if (r.tier < 3) return result('task', r, MATCH_TIERS[r.tier] ?? 'contains');
      const criterion = r.tier === 3 && r.criterion !== null && r.criterion_text !== null;
      return result('task', r, criterion ? 'criterion' : 'description', null, null, null, null, {
        field: criterion ? 'acceptance_criterion' : 'description',
        criterion: criterion ? Number(r.criterion) : null,
        excerpt: excerpt(criterion ? (r.criterion_text ?? '') : r.description, q),
      });
    });
  }

  /**
   * Company knowledge across the tenant (ADR-0100), under the knowledge store's own rules
   * (KnowledgeService.search): only current and stale items, restricted ones for owners and
   * admins only, both applied in the WHERE before ranking, LIMIT and OFFSET, so nothing hidden
   * shapes a page or its cursor; the row policy enforces the same. Text matches the title
   * (exact → prefix → contains) or, ranked as `contains`, the full-text index over title and
   * body. An identifier matches only an item's own id, under the same filters. ADR-0124: with a
   * project, only knowledge scoped directly to that project (`scope_type = 'project'`), in the
   * same WHERE; a summary of accepted work names the acceptance decision it records.
   */
  private async knowledge(
    trx: Trx,
    tenantId: string,
    role: Role,
    q: string,
    ident: Identifier | null,
    take: number,
    offset: number,
    projectId?: string,
  ): Promise<SearchResult[]> {
    if (ident && ident.type !== 'id') return [];
    const inProject =
      projectId === undefined
        ? sql``
        : sql`AND k.scope_type = 'project' AND k.scope_id = ${projectId}::uuid`;
    const restricted = seesRestricted(role) ? sql`` : sql`AND k.classification <> 'restricted'`;
    const lit = likeEscape(q);
    const match = ident
      ? sql`AND k.id = ${ident.value}::uuid`
      : sql`AND (k.title ILIKE ${`%${lit}%`} ESCAPE '\\'
                 OR k.search @@ websearch_to_tsquery('english', ${q}))`;
    const tier = ident
      ? sql`0`
      : sql`CASE WHEN lower(k.title) = lower(${q}) THEN 0
                 WHEN k.title ILIKE ${`${lit}%`} ESCAPE '\\' THEN 1 ELSE 2 END`;
    const { rows } = await sql<
      Row & {
        tier: number;
        kind: KnowledgeKind;
        status: KnowledgeStatus;
        source_type: KnowledgeSourceType;
        source_uri: string | null;
        source_revision: string | null;
        captured_at: Date;
        valid_until: Date | null;
        origin_task_id: string | null;
        origin_transition_id: string | null;
        origin_task_title: string | null;
      }
    >`
      SELECT k.id, k.title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          a.id AS application_id, a.name AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, k.updated_at AS ts,
          k.kind, k.status, k.source_type, k.source_uri, k.source_revision, k.captured_at,
          k.valid_until, ${tier} AS tier,
          k.origin_task_id, k.origin_transition_id, ot.title AS origin_task_title
        FROM knowledge_items k
        JOIN companies c ON c.tenant_id = k.tenant_id AND c.id = k.company_id
        LEFT JOIN tasks ot ON k.source_type = 'task_completion'
          AND ot.tenant_id = k.tenant_id AND ot.company_id = k.company_id AND ot.id = k.origin_task_id
        LEFT JOIN projects p ON k.scope_type = 'project'
          AND p.tenant_id = k.tenant_id AND p.id = k.scope_id
        LEFT JOIN applications a ON k.scope_type = 'application'
          AND a.tenant_id = k.tenant_id AND a.id = k.scope_id
        WHERE k.tenant_id = ${tenantId}
          AND k.status IN (${sql.join(ORDINARY_STATUSES.map((x) => sql`${x}`))})
          ${inProject}
          ${restricted}
          ${match}
        ORDER BY tier, k.updated_at DESC, k.id DESC
        LIMIT ${take} OFFSET ${offset}`.execute(trx);
    const now = new Date();
    return rows.map((r) =>
      result(
        'knowledge',
        r,
        ident ? 'exact' : (MATCH_TIERS[r.tier] ?? 'contains'),
        ident ? 'id' : null,
        {
          kind: r.kind,
          ...knowledgeProvenance(r, now),
          acceptance:
            r.origin_task_id && r.origin_task_title !== null
              ? {
                  taskId: r.origin_task_id,
                  taskTitle: r.origin_task_title,
                  transitionId: r.origin_transition_id,
                }
              : null,
        },
      ),
    );
  }

  /**
   * Project requirements across the tenant (ADR-0105), opened on their trace page. `REQ-n`
   * matches that key exactly in every project (keys are project-local, so the context names the
   * project) and ranks first, as an identifier; then the statement text (exact → prefix →
   * contains, LIKE metacharacters literal). Superseded requirements are found only by their exact
   * key or id, and are labelled. Tenant filter and RLS apply before ranking, LIMIT and OFFSET, and
   * so do the ADR-0108 project and status filters.
   */
  private async requirements(
    trx: Trx,
    tenantId: string,
    q: string,
    ident: Identifier | null,
    take: number,
    offset: number,
    filter: RequirementFilter = {},
  ): Promise<SearchResult[]> {
    if (ident && ident.type !== 'id') return [];
    const scoped = requirementFilter(filter);
    const seq = requirementSeq(q);
    const lit = likeEscape(q);
    const key = seq === null ? sql`false` : sql`r.seq = ${seq}`;
    const match = ident
      ? sql`r.id = ${ident.value}::uuid`
      : sql`(${key} OR (r.status <> 'superseded' AND r.statement ILIKE ${`%${lit}%`} ESCAPE '\\'))`;
    const tier = ident
      ? sql`0`
      : sql`CASE WHEN ${key} THEN 0 WHEN lower(r.statement) = lower(${q}) THEN 1
                 WHEN r.statement ILIKE ${`${lit}%`} ESCAPE '\\' THEN 2 ELSE 3 END`;
    const { rows } = await sql<
      Row & { tier: number; key: string; status: 'draft' | 'agreed' | 'superseded' }
    >`
      SELECT r.id, r.statement AS title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, r.updated_at AS ts,
          r.key, r.status, ${tier} AS tier
        FROM requirements r
        JOIN projects p ON p.tenant_id = r.tenant_id AND p.company_id = r.company_id
          AND p.id = r.project_id
        JOIN companies c ON c.tenant_id = r.tenant_id AND c.id = r.company_id
        WHERE r.tenant_id = ${tenantId} ${scoped} AND ${match}
        ORDER BY tier, r.updated_at DESC, r.id DESC
        LIMIT ${take} OFFSET ${offset}`.execute(trx);
    return rows.map((r) => {
      const byKey = !ident && r.tier === 0;
      return result(
        'requirement',
        r,
        ident || byKey ? 'exact' : (MATCH_TIERS[r.tier - 1] ?? 'contains'),
        ident ? 'id' : byKey ? 'key' : null,
        null,
        { key: r.key, status: r.status },
      );
    });
  }

  /**
   * Tracked pull requests (ADR-0115), opened on their task. Found only by a reference: the record
   * id, or a repository and number (from a GitHub URL or `owner/repo#n`, matched on the stored
   * repository identity, case-insensitively), or a bare number in every visible repository, so
   * the context names repository and project for the caller to choose. Read from stored rows
   * under tenant RLS; nothing is fetched from GitHub, so an untracked pull request is not found.
   * ADR-0154: other text (only reached with kind=pull_request) matches the stored title of the
   * task the pull request delivers, ranked exact → prefix → contains, then most recently
   * observed, then id; LIKE metacharacters are literal and the tenant and project filters are
   * in the WHERE, before ranking and paging. A task with several pull requests lists each.
   */
  private async pullRequests(
    trx: Trx,
    tenantId: string,
    q: string,
    ident: Identifier | null,
    ref: PullRequestRef | null,
    take: number,
    offset: number,
    projectId?: string,
  ): Promise<SearchResult[]> {
    const match =
      ident?.type === 'id'
        ? sql`pr.id = ${ident.value}::uuid`
        : ref?.via === 'number'
          ? sql`pr.number = ${ref.number}`
          : ref
            ? sql`pr.number = ${ref.number} AND lower(g.owner_name) = ${ref.owner}
                AND lower(g.repo_name) = ${ref.repo}`
            : ident
              ? null
              : sql`k.title ILIKE ${`%${likeEscape(q)}%`} ESCAPE '\\'`;
    if (!match) return [];
    const byTitle = !ident && !ref;
    const tier = byTitle
      ? sql`CASE WHEN lower(k.title) = lower(${q}) THEN 0
                 WHEN k.title ILIKE ${`${likeEscape(q)}%`} ESCAPE '\\' THEN 1 ELSE 2 END`
      : sql`0`;
    const { rows } = await sql<
      Row & {
        number: number;
        url: string;
        state: 'open' | 'closed' | 'merged';
        checks_status: NonNullable<SearchResult['pullRequest']>['checksStatus'];
        needs_refresh: boolean;
        task_id: string;
        task_title: string;
        tier: number;
      }
    >`
      SELECT pr.id, g.owner_name || '/' || g.repo_name || '#' || pr.number AS title,
          c.id AS company_id, c.name AS company_name, p.id AS project_id, p.name AS project_name,
          a.id AS application_id, a.name AS application_name,
          g.id AS repository_id, g.owner_name || '/' || g.repo_name AS repository_name,
          pr.observed_at AS ts, pr.number, pr.url, pr.state, pr.checks_status, pr.needs_refresh,
          k.id AS task_id, k.title AS task_title, ${tier} AS tier
        FROM pull_requests pr
        JOIN repositories g ON g.tenant_id = pr.tenant_id AND g.company_id = pr.company_id
          AND g.id = pr.repository_id
        JOIN tasks k ON k.tenant_id = pr.tenant_id AND k.company_id = pr.company_id
          AND k.id = pr.task_id
        JOIN projects p ON p.tenant_id = k.tenant_id AND p.id = k.project_id
        JOIN companies c ON c.tenant_id = pr.tenant_id AND c.id = pr.company_id
        LEFT JOIN applications a ON a.tenant_id = g.tenant_id AND a.id = g.application_id
        WHERE pr.tenant_id = ${tenantId} AND ${match}
          ${projectId === undefined ? sql`` : sql`AND k.project_id = ${projectId}::uuid`}
        ORDER BY tier, pr.observed_at DESC, pr.id DESC
        LIMIT ${take} OFFSET ${offset}`.execute(trx);
    const via: SearchIdentifier | null = byTitle ? null : ident ? 'id' : (ref?.via ?? 'id');
    return rows.map((r) =>
      result(
        'pull_request',
        r,
        byTitle ? (MATCH_TIERS[r.tier] ?? 'contains') : 'exact',
        via,
        null,
        null,
        {
          repository: r.repository_name ?? '',
          number: r.number,
          url: r.url,
          state: r.state,
          checksStatus: r.checks_status,
          observedAt: r.ts.toISOString(),
          needsRefresh: r.needs_refresh,
          taskId: r.task_id,
          taskTitle: r.task_title,
          matchedOn: byTitle ? 'task_title' : 'reference',
        },
      ),
    );
  }

  /**
   * ADR-0193: tracked GitHub issues, opened on their task's tracker section. Found only by a
   * reference: the tracker link's id, an issue URL or `owner/repo#n` (matched on the stored
   * repository identity, case-insensitively, and the stored issue number), or a bare `#n` in
   * every visible repository. Read from stored tracker links under tenant RLS with the task as
   * titled now, the last recorded sync state and the link's open conflict (at most one per
   * link); nothing is fetched from or synced to GitHub, so an untracked issue is not found. The
   * project filter is in the WHERE, before ranking and paging.
   */
  private async issues(
    trx: Trx,
    tenantId: string,
    ident: Identifier | null,
    url: IssueRef | null,
    ref: PullRequestRef | null,
    take: number,
    offset: number,
    projectId?: string,
  ): Promise<SearchResult[]> {
    const named = url ?? (ref && ref.via !== 'number' ? ref : null);
    const match =
      ident?.type === 'id'
        ? sql`l.id = ${ident.value}::uuid`
        : named
          ? sql`l.issue_number = ${named.number} AND lower(g.owner_name) = ${named.owner}
              AND lower(g.repo_name) = ${named.repo}`
          : ref?.via === 'number'
            ? sql`l.issue_number = ${ref.number}`
            : null;
    if (!match) return [];
    const { rows } = await sql<
      Row & {
        number: number;
        url: string;
        sync_status: NonNullable<SearchResult['issue']>['syncStatus'];
        last_synced_at: Date | null;
        needs_sync: boolean;
        task_id: string;
        task_title: string;
        open_conflict_id: string | null;
      }
    >`
      SELECT l.id, g.owner_name || '/' || g.repo_name || '#' || l.issue_number AS title,
          c.id AS company_id, c.name AS company_name, p.id AS project_id, p.name AS project_name,
          a.id AS application_id, a.name AS application_name,
          g.id AS repository_id, g.owner_name || '/' || g.repo_name AS repository_name,
          l.updated_at AS ts, l.issue_number AS number, l.issue_url AS url,
          l.last_sync_status AS sync_status, l.last_synced_at, l.needs_sync,
          k.id AS task_id, k.title AS task_title, oc.id AS open_conflict_id
        FROM tracker_links l
        JOIN repositories g ON g.tenant_id = l.tenant_id AND g.company_id = l.company_id
          AND g.id = l.repository_id
        JOIN tasks k ON k.tenant_id = l.tenant_id AND k.company_id = l.company_id
          AND k.id = l.task_id
        JOIN projects p ON p.tenant_id = k.tenant_id AND p.id = k.project_id
        JOIN companies c ON c.tenant_id = l.tenant_id AND c.id = l.company_id
        LEFT JOIN applications a ON a.tenant_id = g.tenant_id AND a.id = g.application_id
        LEFT JOIN tracker_conflicts oc ON oc.tenant_id = l.tenant_id
          AND oc.company_id = l.company_id AND oc.link_id = l.id AND oc.status = 'open'
        WHERE l.tenant_id = ${tenantId} AND ${match}
          ${projectId === undefined ? sql`` : sql`AND k.project_id = ${projectId}::uuid`}
        ORDER BY l.updated_at DESC, l.id DESC
        LIMIT ${take} OFFSET ${offset}`.execute(trx);
    const via: SearchIdentifier = ident ? 'id' : url ? 'url' : (ref?.via ?? 'id');
    return rows.map((r) => ({
      ...result('issue', r, 'exact', via),
      issue: {
        repository: r.repository_name ?? '',
        number: r.number,
        url: r.url,
        taskId: r.task_id,
        taskTitle: r.task_title,
        syncStatus: r.sync_status,
        lastSyncedAt: r.last_synced_at?.toISOString() ?? null,
        needsSync: r.needs_sync,
        openConflictId: r.open_conflict_id,
      },
    }));
  }

  /**
   * Cross-team capability requests (ADR-0134), opened on their own detail page. An exact id
   * matches that request only; text matches its title (exact → prefix → contains) or, ranked
   * after every title match, its requested outcome (LIKE metacharacters literal). One row per
   * request: a title match wins over an outcome match in the same request. Every state is found,
   * closed and consolidated requests included; a consolidated one keeps its own id and names
   * its primary. With a project, only requests whose recorded requester or provider project is
   * that project, in the WHERE, before ranking, LIMIT and OFFSET. Tenant filter and RLS apply.
   */
  private async capabilityRequests(
    trx: Trx,
    tenantId: string,
    q: string,
    ident: Identifier | null,
    take: number,
    offset: number,
    projectId?: string,
  ): Promise<SearchResult[]> {
    if (ident && ident.type !== 'id') return [];
    const lit = likeEscape(q);
    const any = `%${lit}%`;
    const match = ident
      ? sql`cr.id = ${ident.value}::uuid`
      : sql`(cr.title ILIKE ${any} ESCAPE '\\' OR cr.requested_outcome ILIKE ${any} ESCAPE '\\')`;
    const tier = ident
      ? sql`0`
      : sql`CASE WHEN lower(cr.title) = lower(${q}) THEN 0
                 WHEN cr.title ILIKE ${`${lit}%`} ESCAPE '\\' THEN 1
                 WHEN cr.title ILIKE ${any} ESCAPE '\\' THEN 2 ELSE 3 END`;
    const inProject =
      projectId === undefined
        ? sql``
        : sql`AND (cr.requester_project_id = ${projectId}::uuid
                   OR cr.provider_project_id = ${projectId}::uuid)`;
    const { rows } = await sql<
      Row & {
        tier: number;
        state: NonNullable<SearchResult['capabilityRequest']>['state'];
        requested_outcome: string;
        provider_project_id: string;
        provider_project_name: string;
        consolidated_into_id: string | null;
      }
    >`
      SELECT cr.id, cr.title, c.id AS company_id, c.name AS company_name,
          rp.id AS project_id, rp.name AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name,
          NULL::uuid AS repository_id, NULL::text AS repository_name, cr.updated_at AS ts,
          cr.state, cr.requested_outcome, pp.id AS provider_project_id,
          pp.name AS provider_project_name, cr.consolidated_into_id, ${tier} AS tier
        FROM capability_requests cr
        JOIN companies c ON c.tenant_id = cr.tenant_id AND c.id = cr.company_id
        JOIN projects rp ON rp.tenant_id = cr.tenant_id AND rp.id = cr.requester_project_id
        JOIN projects pp ON pp.tenant_id = cr.tenant_id AND pp.id = cr.provider_project_id
        WHERE cr.tenant_id = ${tenantId} ${inProject} AND ${match}
        ORDER BY tier, cr.updated_at DESC, cr.id DESC
        LIMIT ${take} OFFSET ${offset}`.execute(trx);
    return rows.map((r) => {
      const outcome = !ident && r.tier === 3;
      return result(
        'capability_request',
        r,
        ident ? 'exact' : outcome ? 'outcome' : (MATCH_TIERS[r.tier] ?? 'contains'),
        ident ? 'id' : null,
        null,
        null,
        null,
        null,
        {
          state: r.state,
          requesterProjectId: r.project_id ?? '',
          requesterProjectName: r.project_name ?? '',
          providerProjectId: r.provider_project_id,
          providerProjectName: r.provider_project_name,
          consolidatedIntoId: r.consolidated_into_id,
          field: ident ? 'id' : outcome ? 'requested_outcome' : 'title',
          excerpt: outcome ? excerpt(r.requested_outcome, q) : null,
        },
      );
    });
  }

  /** A project the caller can see under tenant RLS, or 404 (ADR-0120). */
  /**
   * ADR-0178: the palette's Review questions and answers finder: review questions whose stored
   * question or answer text contains `q`, under the task discussion's own read (the caller's RLS,
   * the same task join), optionally kept to one visible project and one status. Every filter is
   * in the WHERE before the keyset; one result per question; newest first, then id. The cursor is
   * sealed to tenant, reader, text, project and status, so it never continues another search.
   */
  async findReviewQuestions(
    scope: TenantScope,
    input: ReviewQuestionSearchQuery,
  ): Promise<ReviewQuestionSearchPage> {
    const cursorScope = `review-question-search:${JSON.stringify([
      scope.tenantId,
      scope.userId,
      input.q.toLowerCase(),
      input.projectId ?? null,
      input.status ?? null,
    ])}`;
    const after = input.cursor ? this.cursors.decode(cursorScope, input.cursor) : null;
    if (after && (Number.isNaN(Date.parse(after.ts)) || !isUuid(after.id)))
      throw new DomainError('invalid_cursor', 'The pagination cursor is invalid.');
    const rows = await withTenantTx(this.db, scope, async (trx) => {
      await sql`SET LOCAL statement_timeout = '2s'`.execute(trx);
      if (input.projectId !== undefined) await this.visibleProject(trx, input.projectId);
      return reviewQuestionRows(trx, scope.tenantId, input, after, input.limit + 1);
    });
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => reviewQuestionResult(r, input.q)),
      nextCursor:
        rows.length > input.limit && last
          ? this.cursors.encode(cursorScope, { ts: last.ts_key, id: last.id })
          : null,
    };
  }

  private async visibleProject(trx: Trx, projectId: string): Promise<void> {
    const project = await trx
      .selectFrom('projects')
      .select('id')
      .where('id', '=', projectId)
      .executeTakeFirst();
    if (!project) throw new DomainError('not_found', 'The requested resource was not found.');
  }

  /**
   * ADR-0108: one project's requirements by key or statement, for the plan form's picker. The
   * project (404 when the caller cannot see it) and status filters apply in the WHERE, before
   * ranking and paging. An empty `q` lists them newest key first; otherwise `REQ-n` or a bare `n`
   * matches that key and ranks first, then the statement exact → prefix → contains (superseded
   * ones only by key, as in the tenant search). Keyset-paginated on (tier, seq) with a signed
   * cursor bound to tenant, project, status and `q`, so it cannot be replayed under another scope.
   */
  async projectRequirements(
    scope: TenantScope,
    projectId: string,
    input: ProjectRequirementSearchQuery,
  ): Promise<ProjectRequirementSearchPage> {
    const q = input.q;
    const cursorScope = `requirement-search:${JSON.stringify([
      scope.tenantId,
      projectId,
      input.status ?? null,
      q.toLowerCase(),
    ])}`;
    const after = input.cursor ? keysetOf(this.cursors.open(cursorScope, input.cursor)) : null;
    const rows = await withTenantTx(this.db, scope, async (trx) => {
      await sql`SET LOCAL statement_timeout = '2s'`.execute(trx);
      const project = await trx
        .selectFrom('projects')
        .select('id')
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) throw new DomainError('not_found', 'The requested resource was not found.');
      const seq = requirementSeq(q) ?? (/^[1-9][0-9]{0,8}$/.test(q) ? Number(q) : null);
      const lit = likeEscape(q);
      const key = seq === null ? sql`false` : sql`r.seq = ${seq}`;
      const match = q
        ? sql`(${key} OR (r.status <> 'superseded' AND r.statement ILIKE ${`%${lit}%`} ESCAPE '\\'))`
        : input.status
          ? sql`true`
          : sql`r.status <> 'superseded'`;
      const tier = q
        ? sql`CASE WHEN ${key} THEN 0 WHEN lower(r.statement) = lower(${q}) THEN 1
                   WHEN r.statement ILIKE ${`${lit}%`} ESCAPE '\\' THEN 2 ELSE 3 END`
        : sql`0`;
      const page = after
        ? sql`WHERE x.tier > ${after.tier} OR (x.tier = ${after.tier} AND x.seq < ${after.seq})`
        : sql``;
      return (
        await sql<{
          id: string;
          project_id: string;
          seq: number;
          key: string;
          statement: string;
          status: 'draft' | 'agreed' | 'superseded';
          version: number;
          updated_at: Date;
          tier: number;
        }>`
          SELECT * FROM (
            SELECT r.id, r.project_id, r.seq, r.key, r.statement, r.status, r.version,
                r.updated_at, ${tier} AS tier
              FROM requirements r
              WHERE r.tenant_id = ${scope.tenantId}
                ${requirementFilter({ projectId, status: input.status })}
                AND ${match}
          ) x
          ${page}
          ORDER BY x.tier, x.seq DESC
          LIMIT ${input.limit + 1}`.execute(trx)
      ).rows;
    });
    const items = rows.slice(0, input.limit);
    const last = items.at(-1);
    return {
      items: items.map((r) => ({
        id: r.id,
        projectId: r.project_id,
        key: r.key,
        statement: r.statement,
        status: r.status,
        version: r.version,
        match: !q
          ? ('listed' as const)
          : r.tier === 0
            ? ('key' as const)
            : (TITLE_TIERS[r.tier - 1] ?? 'contains'),
        updatedAt: r.updated_at.toISOString(),
      })),
      nextCursor:
        rows.length > input.limit && last
          ? this.cursors.seal(cursorScope, { v: 1, tier: last.tier, seq: last.seq })
          : null,
    };
  }

  /**
   * Approval titles are rendered in code from the stored target (the approval center's own
   * `approvalTitle`, with its fallback for targets it cannot render), so every request of the
   * tenant is read in keyset pages of only the columns the title needs and matched here
   * (ADR-0095). An identifier matches only an approval's id.
   */
  private async approvals(
    trx: Trx,
    tenantId: string,
    q: string,
    ident: Identifier | null,
    take: number,
    offset: number,
  ): Promise<SearchResult[]> {
    if (ident && ident.type !== 'id') return [];
    const page = (after: { at: Date; id: string } | null) => {
      let query = trx
        .selectFrom('approval_requests as r')
        .innerJoin('companies as c', (j) =>
          j.onRef('c.tenant_id', '=', 'r.tenant_id').onRef('c.id', '=', 'r.company_id'),
        )
        .select([
          'r.id',
          'r.action',
          'r.target',
          'r.created_at',
          'r.updated_at',
          'c.id as cid',
          'c.name as cname',
        ])
        .where('r.tenant_id', '=', tenantId);
      if (ident) query = query.where('r.id', '=', ident.value);
      if (after)
        query = query.where(sql<boolean>`(r.created_at, r.id) < (${after.at}, ${after.id}::uuid)`);
      return query
        .orderBy('r.created_at', 'desc')
        .orderBy('r.id', 'desc')
        .limit(APPROVAL_BATCH)
        .execute();
    };
    const out: SearchResult[] = [];
    let after: { at: Date; id: string } | null = null;
    for (;;) {
      const rows = await page(after);
      for (const r of rows) {
        const title = approvalTitle(r.action, r.target);
        const match = ident ? 'exact' : matchTier(title, q);
        if (!match) continue;
        out.push(
          result(
            'approval',
            {
              id: r.id,
              title,
              company_id: r.cid,
              company_name: r.cname,
              project_id: null,
              project_name: null,
              application_id: null,
              application_name: null,
              repository_id: null,
              repository_name: null,
              ts: r.updated_at,
            },
            match,
            ident ? 'id' : null,
          ),
        );
      }
      const last = rows.at(-1);
      if (rows.length < APPROVAL_BATCH || !last) break;
      after = { at: last.created_at, id: last.id };
    }
    return out.sort((a, b) => byRelevance(ranked(a), ranked(b))).slice(offset, offset + take);
  }

  // The cursor is an HMAC-bound offset into one kind's ranked list, tied to the tenant, kind and
  // query text so it cannot be replayed against another search (CursorCodec, SAD §8.3).
  private cursorFor(scope: string, offset: number): string {
    return this.cursors.encode(scope, { ts: 'offset', id: String(offset) });
  }

  private offsetOf(scope: string, cursor: string): number {
    const pos = this.cursors.decode(scope, cursor);
    const n = Number(pos.id);
    if (pos.ts !== 'offset' || !Number.isInteger(n) || n < 0 || n >= MAX_OFFSET)
      throw new DomainError('invalid_cursor', 'The pagination cursor is invalid.');
    return n;
  }
}
