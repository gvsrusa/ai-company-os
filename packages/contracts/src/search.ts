import { z } from 'zod';
import { RUN_OUTCOMES, RUN_STATES, TEST_OUTCOMES } from '@aicos/domain';
import { Timestamp, Uuid } from './common.js';
import { KnowledgeFreshness, KnowledgeKind, KnowledgeProvenance } from './knowledge.js';
import { ChecksStatus } from './engineering.js';
import { CapabilityState } from './reuse.js';
import { PlanDraftStatus } from './planning.js';
import { Severity, SignalKind, SignalStatus } from './signals.js';

/**
 * Work-record kinds the tenant search covers (ADR-0052). `run` and `build` are found only by an
 * exact identifier (run id; build id, full commit SHA or artifact digest), never by title text
 * (ADR-0095). `knowledge` finds current and stale company knowledge by title or full text, under
 * the knowledge store's classification rules (ADR-0100). `requirement` finds a project requirement
 * by its exact key (`REQ-n`, in every project of the tenant), its id, or its statement text; only
 * an exact key or id finds a superseded one (ADR-0105). `pull_request` finds a tracked pull
 * request only by a reference to it: its GitHub URL, `owner/repo#n`, a bare `#n` (every visible
 * match) or its record id, from stored records only (ADR-0115). `capability_request` finds a
 * cross-team capability request by its id, its title or its requested outcome text, in every
 * state, consolidated ones included (ADR-0134). ADR-0140: within one project (`projectId`), a
 * `run` is also found by its task title, as pinned in its brief or, for older runs, as current.
 * ADR-0146: `plan_draft` finds a plan draft by its objective's title (as snapshotted or current),
 * one of its proposed tasks' titles or its exact id; by title text only with `kind=plan_draft`, so
 * the mixed search keeps its results (an exact draft id is found there too). Tenant-wide run
 * lookup by title or state alone is the separate run finder (`RunSearchQuery`). ADR-0149:
 * `signal` finds one occurrence of an operational signal by its exact id in any search, and by
 * its reported title only with `kind=signal`; the signal finder (`SignalSearchQuery`) adds
 * company, status and severity filters.
 */
export const SEARCH_KINDS = [
  'company',
  'project',
  'objective',
  'task',
  'application',
  'interface',
  'approval',
  'deployment',
  'run',
  'build',
  'knowledge',
  'requirement',
  'pull_request',
  'capability_request',
  // ADR-0146: a plan draft, by its objective's title, a proposed task's title or its exact id.
  'plan_draft',
  // ADR-0149: one signal occurrence, by its exact id or (kind=signal) its reported title.
  'signal',
  // ADR-0193: a GitHub issue a task is linked to, by its issue URL, `owner/repo#n`, `#n` or the
  // tracker link's id, from the stored link only; it opens on its task's tracker section.
  'issue',
] as const;
export const SearchKind = z.enum(SEARCH_KINDS).meta({ id: 'SearchKind' });
export type SearchKind = z.infer<typeof SearchKind>;

/**
 * ADR-0120: the kinds `projectId` can keep to one project. ADR-0124: `knowledge` too, meaning
 * knowledge scoped directly to that project (such as accepted-work summaries); company- and
 * application-wide knowledge stays in the tenant-wide search.
 */
export const PROJECT_SCOPED_KINDS = [
  'task',
  'requirement',
  'pull_request',
  'knowledge',
  // ADR-0134: a request whose requester or provider project is that project.
  'capability_request',
  // ADR-0140: a run recorded in that project, found by its task title (pinned brief or current).
  'run',
  // ADR-0193: a tracked issue whose linked task is in that project.
  'issue',
] as const satisfies readonly SearchKind[];

/** Largest page the search returns; with no `kind`, each kind is capped lower (ADR-0052). */
export const SEARCH_LIMIT_MAX = 25;

export const SearchQuery = z
  .object({
    /**
     * Text to find in names and titles, or one exact identifier: a record id, a full 40-character
     * commit SHA or an artifact digest (`sha256:<64 hex>`), case-insensitive (ADR-0095). A pull
     * request reference (`https://github.com/o/r/pull/n`, `o/r#n`, `#n`) is looked up among
     * tracked pull requests, never fetched (ADR-0115). ADR-0154: with `kind=pull_request`, other
     * text matches the stored title of the task each tracked pull request delivers. ADR-0193: an
     * issue URL (`https://github.com/o/r/issues/n`) is looked up among tracked issues only;
     * `o/r#n` and `#n` find tracked issues and pull requests, each result saying which it is.
     */
    q: z.string().trim().min(2).max(200),
    /** Restrict to one kind; required for paging with `cursor`. */
    kind: SearchKind.optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(SEARCH_LIMIT_MAX).default(20),
    /**
     * ADR-0108, ADR-0120, ADR-0124: keep to one project. Applies to `kind=task`, `requirement`,
     * `pull_request` or `knowledge` (knowledge scoped directly to the project), and (ADR-0134)
     * `capability_request` (its requester or provider project), and (ADR-0140) `run` (its
     * recorded project; runs are found by task title only in a project); with no `kind`,
     * only those kinds are searched (PROJECT_SCOPED_KINDS).
     * Resolved under the caller's tenant (404 when not visible) and applied before ranking,
     * per-kind caps and paging; bound to the cursor.
     */
    projectId: Uuid.optional(),
    /** ADR-0108: with `kind=requirement` only, keep to one lifecycle status (bound to the cursor). */
    status: z.enum(['draft', 'agreed', 'superseded']).optional(),
    /**
     * ADR-0140: with `kind=run` and `projectId` only, keep to runs in this recorded state.
     * Applied before ranking and paging; bound to the cursor.
     */
    runState: z.enum(RUN_STATES).optional(),
  })
  .strict()
  .meta({ id: 'SearchQuery' });
export type SearchQuery = z.infer<typeof SearchQuery>;

/** Where a result lives: enough names to tell two records apart and ids to link to it. */
export const SearchContext = z
  .object({
    companyId: Uuid.nullable(),
    companyName: z.string().nullable(),
    projectId: Uuid.nullable(),
    projectName: z.string().nullable(),
    applicationId: Uuid.nullable(),
    applicationName: z.string().nullable(),
    /** The repository of a build (ADR-0095): two builds of one commit can differ only here. */
    repositoryId: Uuid.nullable(),
    repositoryName: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'SearchContext' });

/**
 * Which exact identifier a result was found by (ADR-0095); null for a title match. `key`: a
 * requirement's project-local key (`REQ-n`, ADR-0105). ADR-0115, pull requests: `url` (its GitHub
 * URL), `reference` (`owner/repo#n`), `number` (a bare `#n`, which several repositories can share).
 */
export const SearchIdentifier = z
  .enum(['id', 'revision', 'digest', 'key', 'url', 'reference', 'number'])
  .meta({ id: 'SearchIdentifier' });
export type SearchIdentifier = z.infer<typeof SearchIdentifier>;

/**
 * What a knowledge result is and how far to trust it (ADR-0100): its kind, where it came from and
 * how fresh it is. Only current and stale items are ever returned; a stale one must be labelled.
 */
export const SearchKnowledge = z
  .object({
    kind: KnowledgeKind,
    provenance: KnowledgeProvenance,
    freshness: KnowledgeFreshness,
    /**
     * ADR-0124: for a summary of accepted work, the acceptance decision it records: the task
     * (whose page shows the acceptance receipt) and, when recorded, the exact acceptance
     * transition. Null for every other item.
     */
    acceptance: z
      .object({ taskId: Uuid, taskTitle: z.string(), transitionId: Uuid.nullable() })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'SearchKnowledge' });
export type SearchKnowledge = z.infer<typeof SearchKnowledge>;

/**
 * What a requirement result is (ADR-0105): its project-local key, which two projects can share
 * (the context names the project), and its lifecycle. A superseded one must be labelled.
 */
export const SearchRequirement = z
  .object({
    key: z.string().regex(/^REQ-[1-9][0-9]*$/),
    status: z.enum(['draft', 'agreed', 'superseded']),
  })
  .strict()
  .meta({ id: 'SearchRequirement' });
export type SearchRequirement = z.infer<typeof SearchRequirement>;

/**
 * What a pull request result is (ADR-0115): the repository and number that name it, its task (the
 * work record it opens on) and its state as last read from GitHub. Search never reads GitHub, so
 * `observedAt` says how old the state is and `needsRefresh` that GitHub reported a change since.
 */
export const SearchPullRequest = z
  .object({
    repository: z.string(),
    number: z.number().int().positive(),
    url: z.string(),
    state: z.enum(['open', 'closed', 'merged']),
    checksStatus: ChecksStatus,
    observedAt: Timestamp,
    needsRefresh: z.boolean(),
    taskId: Uuid,
    taskTitle: z.string(),
    /**
     * ADR-0154: what found it. `reference` = its id, URL, `owner/repo#n` or `#n`; `task_title` =
     * (kind=pull_request only) the stored title of the task it delivers, which `match` ranks.
     */
    matchedOn: z.enum(['reference', 'task_title']),
  })
  .strict()
  .meta({ id: 'SearchPullRequest' });
export type SearchPullRequest = z.infer<typeof SearchPullRequest>;

/**
 * ADR-0193: what a tracked issue result is: the stored tracker link of one task to one GitHub
 * issue (repository and number name it; two repositories can share a number), the task as it is
 * titled now (a renamed task shows its new title), and the link's sync state as last recorded.
 * Search never reads GitHub and never syncs: `lastSyncedAt` says how old the state is, and
 * `openConflictId` names a conflict still waiting to be resolved (null once resolved or never).
 */
export const SearchIssue = z
  .object({
    repository: z.string(),
    number: z.number().int().positive(),
    url: z.string(),
    taskId: Uuid,
    taskTitle: z.string(),
    syncStatus: z.enum(['in_sync', 'pushed', 'pulled', 'conflict', 'failed']).nullable(),
    lastSyncedAt: Timestamp.nullable(),
    needsSync: z.boolean(),
    openConflictId: Uuid.nullable(),
  })
  .strict()
  .meta({ id: 'SearchIssue' });
export type SearchIssue = z.infer<typeof SearchIssue>;

/**
 * ADR-0130: where a task result matched when it was not its title: one of its current acceptance
 * criteria (`criterion`, 1-based, the first that matches) or its current description. `excerpt` is
 * that criterion, or a short window of the description around the match, as plain text: it is
 * untrusted task text, shown as text and never as markup. A historical acceptance receipt is its
 * own record and is not searched here.
 */
export const SearchTaskMatch = z
  .object({
    field: z.enum(['acceptance_criterion', 'description']),
    criterion: z.number().int().positive().nullable(),
    excerpt: z.string(),
  })
  .strict()
  .meta({ id: 'SearchTaskMatch' });
export type SearchTaskMatch = z.infer<typeof SearchTaskMatch>;

/**
 * ADR-0134: what a capability request result is: its state and the two projects it joins (the
 * requester's, whose context the result carries, and the provider's), and the request it is
 * consolidated into, if any (the request keeps its own identity and page). `field` says where it
 * matched; for the requested outcome, `excerpt` is a short window of it as plain text (untrusted
 * text, shown as text and never as markup), otherwise null.
 */
export const SearchCapabilityRequest = z
  .object({
    state: CapabilityState,
    requesterProjectId: Uuid,
    requesterProjectName: z.string(),
    providerProjectId: Uuid,
    providerProjectName: z.string(),
    consolidatedIntoId: Uuid.nullable(),
    field: z.enum(['id', 'title', 'requested_outcome']),
    excerpt: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'SearchCapabilityRequest' });
export type SearchCapabilityRequest = z.infer<typeof SearchCapabilityRequest>;

/**
 * ADR-0162: why a failed run stopped, as its terminal event encodes it structurally:
 * `incompleteAnswer` (ADR-0097), `repeatedRefusal` (ADR-0137), `tokenLimit` (ADR-0102),
 * `jobTooLarge` (ADR-0137), or `unavailable` (a failure whose terminal event records none of
 * them, such as one with only a free-text reason).
 */
export const RUN_STOP_CAUSES = [
  'incompleteAnswer',
  'repeatedRefusal',
  'tokenLimit',
  'jobTooLarge',
  // ADR-0183: a run stopped for reading the same workspace page again (ADR-0169, ADR-0177).
  'repeatedRead',
  // ADR-0184: a run that had to change the repository and whose final files changed nothing
  // (ADR-0179), and one whose final tests withheld its publication (ADR-0169), each with the
  // deciding event recorded on its terminal event.
  'repositoryChangeMissing',
  'publicationWithheld',
  'unavailable',
] as const;
export type RunStopCause = (typeof RUN_STOP_CAUSES)[number];
/** Most refused calls a finder result cites. */
export const RUN_STOP_CITED_MAX = 10;

/** Where a cited event sits in the inspector (mirrors RunEventPlace). */
const SearchEventPlace = z
  .object({
    seq: z.number().int().min(0),
    position: z.number().int().min(1),
    pageAfter: z.number().int().min(-1),
  })
  .strict();

/**
 * ADR-0162: a failed run's recorded cause with the terminal event that records it and, for a
 * repeated refusal, the refused calls it cites (resolved in that run; `place` null for a cited
 * sequence the run never recorded).
 */
export const SearchRunStop = z
  .object({
    cause: z.enum(RUN_STOP_CAUSES),
    /** The terminal event; null for a failed run that recorded none. */
    terminal: SearchEventPlace.nullable(),
    refusal: z
      .object({
        tool: z.string().nullable(),
        code: z.string().nullable(),
        cited: z.array(
          z.object({ seq: z.number().int(), place: SearchEventPlace.nullable() }).strict(),
        ),
      })
      .strict()
      .nullable(),
    /**
     * ADR-0183: for a repeated workspace read, the path it read and the cited reads (resolved in
     * that run; `place` null for a cited sequence the run never recorded); null otherwise.
     */
    read: z
      .object({
        path: z.string().nullable(),
        cited: z.array(
          z.object({ seq: z.number().int(), place: SearchEventPlace.nullable() }).strict(),
        ),
      })
      .strict()
      .nullable(),
    /**
     * ADR-0184: for `repositoryChangeMissing` and `publicationWithheld` only: the deciding event
     * (this run's own REPOSITORY_CHANGE_MISSING or PUBLICATION_WITHHELD), with the recorded base
     * commit and changed-path count of an empty change, or the withheld final test result and
     * the revision it tested (each null when not recorded in that shape).
     */
    publication: z
      .object({
        decided: z.object({ seq: z.number().int(), place: SearchEventPlace.nullable() }).strict(),
        baseSha: z.string().nullable(),
        paths: z.number().int().min(0).nullable(),
        testResult: z.enum(TEST_OUTCOMES).nullable(),
        revision: z.string().nullable(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .meta({ id: 'SearchRunStop' });
export type SearchRunStop = z.infer<typeof SearchRunStop>;

/**
 * ADR-0168: a run's final pre-publication test result: the structured outcome of its latest
 * recorded pre-publication verification (by event sequence; a repaired run's passing re-check
 * replaces its failed first check), or `none` when the run recorded no such verification.
 * Ordinary `run_tests` calls during the run are not verifications and never count. Independent of
 * the run's state: a run that published a draft after a failed verification still reads `failed`.
 */
export const RUN_TEST_RESULTS = [...TEST_OUTCOMES, 'none'] as const;
export type RunTestResult = (typeof RUN_TEST_RESULTS)[number];

/** ADR-0168: the final test result with the exact report event and the revision it tested. */
export const SearchRunTest = z
  .object({
    result: z.enum(RUN_TEST_RESULTS),
    /** The verification event in the inspector; null when none was recorded. */
    report: SearchEventPlace.nullable(),
    /** The tested workspace revision as recorded; null when none was recorded. */
    revision: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'SearchRunTest' });
export type SearchRunTest = z.infer<typeof SearchRunTest>;

/**
 * ADR-0140: what a run result is, so separate attempts at one task read apart: its recorded
 * state and outcome, the employee, when it was queued, started and ended, and its task. The
 * result's title names the task as the run pinned it (`titleSource: 'brief'`), or, for a run
 * queued before briefs were pinned, as the task is titled now (`'task'`); `taskTitle` is always
 * the current title, so a renamed task shows both. Only titles and structured state are
 * searched; prompts, tool arguments and workspace contents are not.
 */
export const SearchRun = z
  .object({
    state: z.enum(RUN_STATES),
    outcome: z.enum(RUN_OUTCOMES).nullable(),
    taskId: Uuid,
    taskTitle: z.string(),
    titleSource: z.enum(['brief', 'task']),
    agentId: Uuid,
    agentName: z.string(),
    queuedAt: Timestamp,
    startedAt: Timestamp.nullable(),
    endedAt: Timestamp.nullable(),
    /** ADR-0162: run finder only: why a failed run stopped, from its terminal event. */
    stoppedBecause: SearchRunStop.optional(),
    /** ADR-0168: run finder only: the run's final pre-publication test result. */
    finalTest: SearchRunTest.optional(),
  })
  .strict()
  .meta({ id: 'SearchRun' });
export type SearchRun = z.infer<typeof SearchRun>;

/**
 * ADR-0146: what a plan draft result is, so two drafts of one objective (a failed attempt and its
 * retry) read apart: its objective (where it opens), state, planner and when it was created, the
 * failed draft it generates again and the draft that replaced it. `field` says where it matched;
 * for a proposed task, `taskTitle` is the first matching one (model-proposed, untrusted text,
 * shown as text only). The result's context names the draft's project as it is now.
 */
export const SearchPlanDraft = z
  .object({
    objectiveId: Uuid,
    objectiveTitle: z.string(),
    status: PlanDraftStatus,
    plannerName: z.string(),
    createdAt: Timestamp,
    retryOf: Uuid.nullable(),
    replacedBy: Uuid.nullable(),
    taskCount: z.number().int().min(0),
    field: z.enum(['id', 'objective', 'task']),
    taskTitle: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'SearchPlanDraft' });
export type SearchPlanDraft = z.infer<typeof SearchPlanDraft>;

/**
 * ADR-0149: what a signal result is, so two occurrences with one title read apart: its kind,
 * severity and status, when it was received and closed, its remediation task, how many change
 * records it has, the closed occurrence it recurs (`previousSignalId`) and the later occurrence
 * recorded as its recurrence (`recurredAsId`). Each occurrence is its own record and page. The
 * title is reporter-supplied untrusted text, shown as text only. An unassigned signal has no
 * application in its context and is never attributed to one.
 */
export const SearchSignal = z
  .object({
    kind: SignalKind,
    severity: Severity,
    status: SignalStatus,
    receivedAt: Timestamp,
    closedAt: Timestamp.nullable(),
    taskId: Uuid.nullable(),
    changeRecordCount: z.number().int().min(0),
    previousSignalId: Uuid.nullable(),
    recurredAsId: Uuid.nullable(),
  })
  .strict()
  .meta({ id: 'SearchSignal' });
export type SearchSignal = z.infer<typeof SearchSignal>;

export const SearchResult = z
  .object({
    kind: SearchKind,
    /** The record's id; each kind's page is addressed by it. */
    id: Uuid,
    title: z.string(),
    /**
     * `exact` = the whole title or an identifier, `prefix` = title starts with q, `contains` =
     * anywhere in the title. ADR-0130, tasks only: `criterion` = one of its acceptance criteria,
     * `description` = its description; these rank after every title match. ADR-0134, capability
     * requests only: `outcome` = its requested outcome text, after every title match.
     */
    match: z.enum([
      'exact',
      'prefix',
      'contains',
      'criterion',
      'description',
      'outcome',
      // ADR-0146: the run finder listed it by its recorded state alone (no text was given).
      // ADR-0149: likewise the signal finder, by its filters alone.
      'state',
    ]),
    /** Set when q was this record's id, commit SHA or artifact digest; these rank first. */
    identifier: SearchIdentifier.nullable(),
    context: SearchContext,
    /** Set for a `knowledge` result only; null for every other kind. */
    knowledge: SearchKnowledge.nullable(),
    /** Set for a `requirement` result only (its title is the statement); null otherwise. */
    requirement: SearchRequirement.nullable(),
    /** Set for a `pull_request` result only (ADR-0115); null otherwise. */
    pullRequest: SearchPullRequest.nullable(),
    /** ADR-0130: set for a task found by a criterion or its description; null otherwise. */
    taskMatch: SearchTaskMatch.nullable(),
    /** ADR-0134: set for a `capability_request` result only; null otherwise. */
    capabilityRequest: SearchCapabilityRequest.nullable(),
    /** ADR-0140: set for a `run` result only; null otherwise. */
    run: SearchRun.nullable(),
    /** ADR-0146: set for a `plan_draft` result only; null otherwise. */
    planDraft: SearchPlanDraft.nullable(),
    /** ADR-0149: set for a `signal` result only; null otherwise. */
    signal: SearchSignal.nullable(),
    /** ADR-0193: set for an `issue` result only; null otherwise. */
    issue: SearchIssue.nullable(),
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'SearchResult' });
export type SearchResult = z.infer<typeof SearchResult>;

export const SearchPage = z
  .object({ items: z.array(SearchResult), nextCursor: z.string().nullable() })
  .strict()
  .meta({ id: 'SearchPage' });
export type SearchPage = z.infer<typeof SearchPage>;

// ------------------------------------------------------------------ run finder (ADR-0146)
/** Largest page of the run finder. */
export const RUN_SEARCH_LIMIT_MAX = 25;

/**
 * ADR-0146: the explicit run finder ("Runs" in the palette): agent runs across every project of
 * the tenant, by task title (the title the run pinned in its brief, or the current title; two or
 * more characters), by recorded state, or both; text or a state is required. `projectId` keeps to
 * the run's recorded project (404 when not visible). Every filter applies before ranking and
 * paging; results order by title tier (none for a state-only search), then most recent activity,
 * then id. The keyset cursor is bound to tenant, reader, text, state and project.
 * ADR-0162: `cause` keeps to failed runs whose terminal event records that cause (or none:
 * `unavailable`); it also stands alone, and binds the cursor too.
 * ADR-0168: `testResult` keeps to runs whose final pre-publication test result is that one
 * (`none`: no recorded verification), in any run state; it also stands alone and binds the cursor.
 */
export const RunSearchQuery = z
  .object({
    q: z.string().trim().max(200).default(''),
    state: z.enum(RUN_STATES).optional(),
    cause: z.enum(RUN_STOP_CAUSES).optional(),
    testResult: z.enum(RUN_TEST_RESULTS).optional(),
    projectId: Uuid.optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(RUN_SEARCH_LIMIT_MAX).default(20),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.q.length === 1)
      ctx.addIssue({ code: 'custom', path: ['q'], message: 'needs at least two characters' });
    else if (
      v.q.length === 0 &&
      v.state === undefined &&
      v.cause === undefined &&
      v.testResult === undefined
    )
      ctx.addIssue({
        code: 'custom',
        path: ['q'],
        message: 'give text, a state, a cause or a test result',
      });
  })
  .meta({ id: 'RunSearchQuery' });
export type RunSearchQuery = z.infer<typeof RunSearchQuery>;

// ------------------------------------------------------------------ signal finder (ADR-0149)
/** Largest page of the signal finder. */
export const SIGNAL_SEARCH_LIMIT_MAX = 25;

/**
 * ADR-0149: the explicit signal finder ("Signals" in the palette): signal occurrences in every
 * company of the tenant by exact id or reported title (two or more characters; LIKE
 * metacharacters literal), kept to one company (404 when not visible), status and/or severity.
 * Text or a filter is required. Every filter applies before ranking and paging; results order by
 * title tier, then received time (newest first), then id. The keyset cursor is bound to tenant,
 * reader, text and every filter.
 */
export const SignalSearchQuery = z
  .object({
    q: z.string().trim().max(200).default(''),
    companyId: Uuid.optional(),
    status: SignalStatus.optional(),
    severity: Severity.optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(SIGNAL_SEARCH_LIMIT_MAX).default(20),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.q.length === 1)
      ctx.addIssue({ code: 'custom', path: ['q'], message: 'needs at least two characters' });
    else if (
      v.q.length === 0 &&
      v.companyId === undefined &&
      v.status === undefined &&
      v.severity === undefined
    )
      ctx.addIssue({ code: 'custom', path: ['q'], message: 'give text or a filter' });
  })
  .meta({ id: 'SignalSearchQuery' });
export type SignalSearchQuery = z.infer<typeof SignalSearchQuery>;

// ------------------------------------------------------------------ project requirement picker
/** Largest page of the project requirement search (ADR-0108). */
export const REQUIREMENT_SEARCH_LIMIT_MAX = 50;

/**
 * ADR-0108: one project's requirements by key or statement, for pickers such as the plan form.
 * `q` empty lists them newest key first; `REQ-n` (or `n`) matches that key exactly and ranks
 * first, then the statement (exact → prefix → contains). `status` keeps to one lifecycle status;
 * without it a superseded requirement is found only by its exact key. Project and status filters
 * apply before ranking and paging; the cursor is bound to tenant, project, status and `q`.
 */
export const ProjectRequirementSearchQuery = z
  .object({
    q: z.string().trim().max(200).default(''),
    status: z.enum(['draft', 'agreed', 'superseded']).optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(REQUIREMENT_SEARCH_LIMIT_MAX).default(20),
  })
  .strict()
  .meta({ id: 'ProjectRequirementSearchQuery' });
export type ProjectRequirementSearchQuery = z.infer<typeof ProjectRequirementSearchQuery>;

export const ProjectRequirementMatch = z
  .object({
    id: Uuid,
    projectId: Uuid,
    key: z.string().regex(/^REQ-[1-9][0-9]*$/),
    statement: z.string(),
    status: z.enum(['draft', 'agreed', 'superseded']),
    version: z.number().int().positive(),
    /** `key`: q was this key; `listed`: q was empty; else how the statement matched. */
    match: z.enum(['key', 'exact', 'prefix', 'contains', 'listed']),
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ProjectRequirementMatch' });

export const ProjectRequirementSearchPage = z
  .object({ items: z.array(ProjectRequirementMatch), nextCursor: z.string().nullable() })
  .strict()
  .meta({ id: 'ProjectRequirementSearchPage' });
export type ProjectRequirementSearchPage = z.infer<typeof ProjectRequirementSearchPage>;
