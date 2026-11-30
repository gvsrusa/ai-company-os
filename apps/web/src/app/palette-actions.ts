'use server';

import {
  ApprovalList,
  CompanyPage,
  FileWriteSearchPage,
  ProjectPage,
  ReviewQuestionSearchPage,
  SearchPage,
  type SearchKind,
  type SearchPlanDraft,
  type SearchResult,
  type RunStopCause,
  type RunTestResult,
  type SearchRun,
  type SearchRunStop,
  type SearchRunTest,
  type SearchSignal,
} from '@aicos/contracts';
import { approvalHref, approvalKind } from '@/components/approvals';
import { label as cap, when } from '@/components/chrome';
import { MORE_SECTIONS, SECTIONS } from '@/components/sections';
import { api } from '@/server/api';

export interface PaletteItem {
  label: string;
  /** What kind of place it is, shown next to the label ("Project · Northwind"). */
  hint: string;
  href: string;
  /**
   * ADR-0130: where a task matched when it was not its title ("Acceptance criterion 3: …"), as
   * plain text; untrusted task text, never rendered as markup.
   */
  excerpt?: string;
}

/**
 * Places the command palette can jump to: the workspace pages, every company and its sections,
 * every company's projects and the decisions waiting for this person. Read when the palette
 * opens, from the same API reads the pages use; nothing is cached or invented.
 */
export async function paletteItems(tenantId: string): Promise<PaletteItem[]> {
  const t = encodeURIComponent(tenantId);
  const base = `/t/${tenantId}`;
  const [companies, approvals] = await Promise.all([
    api(CompanyPage, `/v1/tenants/${t}/companies?limit=50`),
    api(ApprovalList, `/v1/tenants/${t}/approvals`, { tenantId }),
  ]);
  const items: PaletteItem[] = [
    { label: 'Home', hint: 'Workspace', href: base },
    { label: 'Approvals', hint: 'Workspace', href: `${base}/approvals` },
    { label: 'Operations', hint: 'Workspace', href: `${base}/operations` },
  ];
  if (approvals.ok)
    for (const a of approvals.data.items.filter((x) => x.canDecide))
      items.push({
        label: a.title,
        hint: `Waiting for you · ${approvalKind(a)}`,
        href: approvalHref(tenantId, a),
      });
  if (!companies.ok) return items;
  // ponytail: one projects read per company (at most 50); add a search endpoint if this is slow.
  const projects = await Promise.all(
    companies.data.items.map((c) =>
      api(ProjectPage, `/v1/companies/${encodeURIComponent(c.id)}/projects?limit=100`, {
        tenantId,
      }),
    ),
  );
  companies.data.items.forEach((c, i) => {
    const home = `${base}/c/${c.id}`;
    items.push({ label: c.name, hint: 'Company', href: home });
    for (const [seg, text] of [...SECTIONS, ...MORE_SECTIONS])
      if (seg)
        items.push({
          label: `${c.name}: ${text}`,
          hint: 'Company section',
          href: `${home}/${seg}`,
        });
    const page = projects[i];
    if (page?.ok)
      for (const p of page.data.items)
        items.push({ label: p.name, hint: `Project · ${c.name}`, href: `${base}/p/${p.id}` });
  });
  return items;
}

/** Where each kind of work record opens (the same pages the rest of the app links to). */
const RECORD_PATH: Record<SearchKind, string> = {
  company: 'c',
  project: 'p',
  objective: 'o',
  task: 'task',
  application: 'a',
  interface: 'i',
  approval: 'approvals',
  deployment: 'd',
  run: 'run',
  // A build opens on its application's page, selected by id (ADR-0095).
  build: 'a',
  // Knowledge opens read-only under its company (ADR-0100); see recordHref.
  knowledge: 'c',
  // A requirement opens on its trace page (ADR-0105).
  requirement: 'r',
  // A pull request opens on its task, at that pull request (ADR-0115); see recordHref.
  pull_request: 'task',
  // A capability request opens on its own detail page (ADR-0134).
  capability_request: 'cr',
  // A plan draft opens on its objective's page, at that exact draft (ADR-0146); see recordHref.
  plan_draft: 'o',
  // ADR-0149: a signal opens on its own page: that occurrence, with its change records.
  signal: 's',
  // ADR-0193: a tracked issue opens on its task's tracker section; see recordHref.
  issue: 'task',
};

/** Where one result opens: its own page, or for a build, that exact build on its application. */
function recordHref(tenantId: string, r: SearchResult): string {
  if (r.kind === 'build' && r.context.applicationId)
    return `/t/${tenantId}/a/${r.context.applicationId}?build=${r.id}#build-${r.id}`;
  if (r.kind === 'knowledge' && r.context.companyId)
    return `/t/${tenantId}/c/${r.context.companyId}/knowledge/${r.id}`;
  if (r.kind === 'plan_draft' && r.planDraft)
    return `/t/${tenantId}/o/${r.planDraft.objectiveId}?draft=${r.id}#plan-h`;
  if (r.kind === 'pull_request' && r.pullRequest)
    return `/t/${tenantId}/task/${r.pullRequest.taskId}#pr-${r.id}`;
  if (r.kind === 'issue' && r.issue)
    return `/t/${tenantId}/task/${r.issue.taskId}?tab=evidence#tracker-h`;
  return `/t/${tenantId}/${RECORD_PATH[r.kind]}/${r.id}`;
}

/** Why an identifier result matched, so two records found by one SHA read apart. */
const MATCHED: Record<NonNullable<SearchResult['identifier']>, string> = {
  id: 'Matches the id',
  revision: 'Matches the commit',
  digest: 'Matches the artifact digest',
  key: 'Matches the key',
  url: 'Matches the pull request URL',
  reference: 'Matches the repository and number',
  number: 'Matches the number',
};

export interface PaletteRecord extends PaletteItem {
  kind: SearchKind;
  id: string;
  /** The group it is listed under, when not its kind's (ADR-0157: "Files written"). */
  group?: string;
  /** ADR-0157: the repository a file write was made in, to keep the finder to it. */
  repository?: { id: string; name: string } | null;
}

export type RecordSearch = { ok: true; items: PaletteRecord[] } | { ok: false; message: string };

const KNOWLEDGE_KIND: Record<NonNullable<SearchResult['knowledge']>['kind'], string> = {
  fact: 'Fact',
  decision: 'Decision',
  summary: 'Summary',
  inference: 'Inference',
};
const KNOWLEDGE_SOURCE: Record<string, string> = {
  human: 'a person',
  document: 'a document',
  repository: 'a repository',
  api_spec: 'an API specification',
  run_output: 'agent run output',
  task_completion: 'an accepted task',
};

/**
 * A knowledge result's kind, company, freshness and source (ADR-0100). Stale and expired items
 * say so in words, not only by position. ADR-0124: a summary of accepted work names the task
 * whose acceptance it records; its page links the acceptance receipt.
 */
function knowledgeContext(r: SearchResult, k: NonNullable<SearchResult['knowledge']>): string {
  const f = k.freshness;
  const age = f.ageDays === 0 ? 'captured today' : `captured ${f.ageDays}d ago`;
  return [
    KNOWLEDGE_KIND[k.kind],
    r.context.companyName,
    r.context.applicationName ?? r.context.projectName,
    f.status === 'stale' ? 'Stale: re-check its source' : null,
    f.isExpired ? 'Expired' : null,
    k.acceptance
      ? `from the acceptance of “${clip(k.acceptance.taskTitle, 60)}”, ${age}`
      : `from ${KNOWLEDGE_SOURCE[k.provenance.sourceType] ?? k.provenance.sourceType}, ${age}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

const REQUIREMENT_STATUS: Record<NonNullable<SearchResult['requirement']>['status'], string> = {
  draft: 'Draft',
  agreed: 'Agreed',
  superseded: 'Superseded: kept for history',
};

/**
 * A requirement's company, project and lifecycle (ADR-0105): two projects' `REQ-12` read apart,
 * and a superseded one says so in words.
 */
function requirementContext(r: SearchResult, q: NonNullable<SearchResult['requirement']>): string {
  return [
    r.context.companyName,
    r.context.projectName,
    REQUIREMENT_STATUS[q.status],
    r.identifier === 'key' ? MATCHED.key : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

const PR_STATE: Record<NonNullable<SearchResult['pullRequest']>['state'], string> = {
  open: 'Open',
  closed: 'Closed',
  merged: 'Merged',
};

/** How long ago GitHub was last read, in words. */
function readAgo(at: string): string {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(at).getTime()) / 60_000));
  if (minutes < 1) return 'read just now';
  if (minutes < 60) return `read ${minutes} min ago`;
  if (minutes < 48 * 60) return `read ${Math.floor(minutes / 60)} h ago`;
  return `read ${Math.floor(minutes / (24 * 60))}d ago`;
}

/**
 * A pull request's company, project and last observed state (ADR-0115): search never reads
 * GitHub, so the state carries its age, and a change GitHub reported since is said in words.
 * Two repositories' `#42` read apart by the repository in the label and the project here.
 */
function pullRequestContext(r: SearchResult, pr: NonNullable<SearchResult['pullRequest']>): string {
  return [
    // ADR-0193: `owner/repo#n` and `#n` can name an issue too; each match says which it is.
    'Pull request',
    r.context.companyName,
    r.context.projectName,
    `${PR_STATE[pr.state]}, ${readAgo(pr.observedAt)}`,
    pr.needsRefresh ? 'GitHub reported a change since' : null,
    r.identifier && r.identifier !== 'id' ? MATCHED[r.identifier] : null,
    // ADR-0154: found by the stored title of the task it delivers, not by a reference.
    pr.matchedOn === 'task_title' ? 'Matched task title' : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** ADR-0193: the tracker link's last recorded sync, in the task page's words. */
const SYNC_STATUS: Record<NonNullable<NonNullable<SearchResult['issue']>['syncStatus']>, string> = {
  in_sync: 'In sync',
  pushed: 'Pushed to GitHub',
  pulled: 'Pulled from GitHub',
  conflict: 'Conflict',
  failed: 'Last sync failed',
};

/**
 * ADR-0193: a tracked issue's company, project and stored sync state. Search never reads or
 * syncs GitHub, so the state carries its age; an open conflict is said in words.
 */
function issueContext(r: SearchResult, i: NonNullable<SearchResult['issue']>): string {
  return [
    'Issue',
    r.context.companyName,
    r.context.projectName,
    i.syncStatus && i.lastSyncedAt
      ? `${SYNC_STATUS[i.syncStatus]}, synced ${readAgo(i.lastSyncedAt).replace(/^read /, '')}`
      : 'Never synced',
    i.needsSync ? 'Changed since the last sync' : null,
    i.openConflictId ? 'Open conflict to resolve' : null,
    r.identifier === 'url'
      ? 'Matches the issue URL'
      : r.identifier && r.identifier !== 'id'
        ? MATCHED[r.identifier]
        : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Long statements are cut at a word so the palette row stays one line of reading. */
function clip(text: string, max = 120): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 60 ? cut.lastIndexOf(' ') : max).trimEnd()}…`;
}

/** ADR-0130: the matching criterion (by its number) or description excerpt, labelled. */
function taskMatchText(m: NonNullable<SearchResult['taskMatch']>): string {
  const field =
    m.field === 'acceptance_criterion'
      ? `Acceptance criterion${m.criterion ? ` ${m.criterion}` : ''}`
      : 'Description';
  return `${field}: ${m.excerpt}`;
}

/**
 * ADR-0134: a capability request's state and both projects (requester → provider), and that it
 * was consolidated into another request (its page links the primary).
 */
function capabilityContext(
  r: SearchResult,
  c: NonNullable<SearchResult['capabilityRequest']>,
): string {
  return [
    r.context.companyName,
    `${c.requesterProjectName} → ${c.providerProjectName}`,
    // The request page's own wording for its state.
    cap(c.state.replace(/_/g, ' ')),
    c.consolidatedIntoId ? 'Consolidated into another request' : null,
    r.identifier === 'id' ? MATCHED.id : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

const RUN_STATE: Record<SearchRun['state'], string> = {
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

/**
 * ADR-0140: a run's project, employee, recorded state and time, so two attempts at one task read
 * apart, and where its title came from: the brief it pinned (with the task's current title when
 * the task was renamed since) or, for a run from before briefs were pinned, the current title.
 */
function runContext(r: SearchResult, run: SearchRun, withCompany = false): string {
  const at = run.endedAt
    ? `ended ${when(run.endedAt)}`
    : run.startedAt
      ? `started ${when(run.startedAt)}`
      : `queued ${when(run.queuedAt)}`;
  return [
    // ADR-0146: across projects, the company tells identically named projects apart.
    withCompany ? r.context.companyName : null,
    r.context.projectName,
    run.agentName,
    `${RUN_STATE[run.state]}, ${at}`,
    run.titleSource === 'task'
      ? 'No pinned brief: current task title'
      : r.title !== `Run of ${run.taskTitle}`
        ? `Task now “${clip(run.taskTitle, 60)}”`
        : null,
    r.identifier === 'id' ? MATCHED.id : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The plan section's own words for a draft's state (ADR-0146). */
const DRAFT_STATUS: Record<SearchPlanDraft['status'], string> = {
  draft: 'Not started',
  generating: 'Generating',
  ready: 'Ready',
  failed: 'Failed',
  applied: 'Applied',
  cancelled: 'Cancelled',
};

/**
 * ADR-0146: a plan draft's project, state, planner and date, so a failed attempt and its retry
 * read apart: a retry says it generates an earlier draft again, a replaced draft says so.
 */
function planDraftContext(r: SearchResult, d: SearchPlanDraft): string {
  return [
    r.context.companyName,
    r.context.projectName,
    `${DRAFT_STATUS[d.status]}, drafted ${when(d.createdAt)}`,
    d.plannerName,
    d.retryOf ? 'Retry of a failed draft' : null,
    d.replacedBy ? 'Replaced by a retry' : null,
    r.title !== `Plan: ${d.objectiveTitle}`
      ? `Objective now “${clip(d.objectiveTitle, 60)}”`
      : null,
    r.identifier === 'id' ? MATCHED.id : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

const SIGNAL_KIND: Record<SearchSignal['kind'], string> = {
  incident: 'Incident',
  alert: 'Alert',
  vulnerability: 'Vulnerability',
  test_failure: 'Test failure',
};

/**
 * ADR-0149: one signal occurrence's company, application (or that it is unassigned, never
 * attributed), kind, severity, status and received time, its remediation task and change
 * records, and its recurrence links, so two occurrences with one title read apart.
 */
function signalContext(r: SearchResult, g: SearchSignal): string {
  return [
    r.context.companyName,
    r.context.applicationName ?? 'Unassigned',
    `${SIGNAL_KIND[g.kind]}, ${g.severity}`,
    g.status === 'closed' && g.closedAt
      ? `Closed ${when(g.closedAt)}`
      : `Open, received ${when(g.receivedAt)}`,
    g.status === 'closed' ? `received ${when(g.receivedAt)}` : null,
    g.taskId ? 'Remediation task' : null,
    g.changeRecordCount
      ? `${g.changeRecordCount} change record${g.changeRecordCount === 1 ? '' : 's'}`
      : null,
    g.previousSignalId ? 'Recurrence of a closed signal' : null,
    g.recurredAsId ? 'Recurred later' : null,
    // Occurrences received in the same minute still read apart.
    r.identifier === 'id' ? MATCHED.id : `Signal ${r.id.slice(0, 8)}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

function contextOf(r: SearchResult): string {
  if (r.signal) return signalContext(r, r.signal);
  if (r.planDraft) return planDraftContext(r, r.planDraft);
  if (r.run) return runContext(r, r.run);
  if (r.capabilityRequest) return capabilityContext(r, r.capabilityRequest);
  if (r.knowledge) return knowledgeContext(r, r.knowledge);
  if (r.requirement) return requirementContext(r, r.requirement);
  if (r.pullRequest) return pullRequestContext(r, r.pullRequest);
  if (r.issue) return issueContext(r, r.issue);
  const c = r.context;
  // Deployment and build titles already name their application; their repository tells two
  // builds of one commit apart (ADR-0095).
  const parts =
    r.kind === 'company'
      ? []
      : [
          c.companyName,
          r.kind === 'project' || r.kind === 'deployment' || r.kind === 'build'
            ? null
            : (c.applicationName ?? c.projectName),
          r.kind === 'build' || r.kind === 'deployment' ? c.repositoryName : null,
          r.identifier && r.identifier !== 'id' ? MATCHED[r.identifier] : null,
        ];
  return parts.filter((x) => x && x !== r.title).join(' · ');
}

/**
 * Work records matching `q` (or with exactly that id) that this person may open, from the tenant
 * search endpoint (ADR-0052). The palette calls this as the person types. With `projectId`, only
 * that project's tasks, requirements, pull requests (ADR-0120) and knowledge scoped to it, such
 * as accepted-work summaries (ADR-0124), capability requests it asked for or provides
 * (ADR-0134), and runs recorded in it, by task title (ADR-0140), optionally in one state.
 */
export async function searchRecords(
  tenantId: string,
  q: string,
  projectId?: string,
  runState?: SearchRun['state'],
): Promise<RecordSearch> {
  const text = q.trim();
  if (text.length < 2 || text.length > 200) return { ok: true, items: [] };
  const params = new URLSearchParams({ q: text, limit: '25' });
  if (projectId) params.set('projectId', projectId);
  // ADR-0140: a run state keeps a project search to that project's runs in that state.
  if (projectId && runState && runState in RUN_STATE) {
    params.set('kind', 'run');
    params.set('runState', runState);
  }
  const r = await api(SearchPage, `/v1/tenants/${encodeURIComponent(tenantId)}/search?${params}`);
  if (!r.ok) return { ok: false, message: r.problem.detail };
  return { ok: true, items: r.data.items.map((i) => toRecord(tenantId, i)) };
}

function toRecord(tenantId: string, i: SearchResult, wide = false): PaletteRecord {
  return {
    kind: i.kind,
    id: i.id,
    label: i.requirement
      ? `${i.requirement.key}: ${clip(i.title)}`
      : i.pullRequest
        ? `${i.title}: ${clip(i.pullRequest.taskTitle)}`
        : i.issue
          ? `${i.title}: ${clip(i.issue.taskTitle)}`
          : i.title,
    hint: i.run && wide ? runContext(i, i.run, true) : contextOf(i),
    href: recordHref(tenantId, i),
    ...(i.taskMatch ? { excerpt: taskMatchText(i.taskMatch) } : {}),
    ...(i.capabilityRequest?.excerpt
      ? { excerpt: `Requested outcome: ${i.capabilityRequest.excerpt}` }
      : {}),
    ...(i.planDraft?.taskTitle ? { excerpt: `Proposed task: ${clip(i.planDraft.taskTitle)}` } : {}),
  };
}

/** ADR-0162: the "Stopped because" words for each recorded cause. */
const STOP_CAUSE: Record<RunStopCause, string> = {
  incompleteAnswer: 'incomplete model answer',
  repeatedRefusal: 'repeated tool refusal',
  tokenLimit: 'token limit reached',
  jobTooLarge: 'step too large for the private worker',
  repeatedRead: 'repeated workspace read',
  // ADR-0184
  repositoryChangeMissing: 'required repository change missing',
  publicationWithheld: 'final tests withheld publication',
  unavailable: 'cause unavailable',
};

/** The inspector link of a cited event (its page, then the event). */
const eventHref = (tenantId: string, runId: string, place: { seq: number; pageAfter: number }) =>
  `/t/${tenantId}/run/${runId}${place.pageAfter < 0 ? '' : `?after=${place.pageAfter}`}#event-${place.seq}`;

/** ADR-0162: a failed run's recorded cause, naming the terminal event and any cited calls. */
function stopText(stop: SearchRunStop): string {
  const head = `Stopped because: ${STOP_CAUSE[stop.cause]}`;
  const at = stop.terminal ? ` (event ${stop.terminal.seq})` : ' (no terminal event recorded)';
  const events = (cited: { seq: number; place: unknown }[]) =>
    cited.map((c) => (c.place ? `${c.seq}` : `${c.seq} (not recorded)`)).join(', ');
  // ADR-0183: the page it kept reading (untrusted path, shown as text) and the cited reads.
  if (stop.read) {
    const reads = stop.read.cited.length
      ? ` · repeated reads: events ${events(stop.read.cited)}`
      : '';
    return `${head}${stop.read.path ? ` of ${stop.read.path}` : ''}${at}${reads}`;
  }
  // ADR-0184: the deciding event, with the empty change's base and path count, or the withheld
  // final test result and the revision it tested (recorded values, shown as text).
  const pub = stop.publication;
  if (pub) {
    const decided = ` · decided at event ${events([pub.decided])}`;
    const facts =
      stop.cause === 'repositoryChangeMissing'
        ? [
            pub.baseSha ? `base ${pub.baseSha.slice(0, 12)}` : null,
            pub.paths === null
              ? null
              : `${pub.paths.toLocaleString('en')} changed ${pub.paths === 1 ? 'path' : 'paths'} recorded`,
          ]
        : [
            pub.testResult ? `final test result: ${TEST_RESULT[pub.testResult]}` : null,
            pub.revision ? `tested revision ${pub.revision.slice(0, 12)}` : null,
          ];
    const more = facts.filter(Boolean).join(' · ');
    return `${head}${at}${decided}${more ? ` · ${more}` : ''}`;
  }
  if (!stop.refusal) return `${head}${at}`;
  const what = [stop.refusal.tool, stop.refusal.code].filter(Boolean).join(', ');
  const cited = stop.refusal.cited;
  return `${head}${what ? ` of ${what}` : ''}${at}${cited.length ? ` · refused calls: events ${events(cited)}` : ''}`;
}

/** ADR-0168: the "Final test result" words for each recorded outcome, and no verification. */
const TEST_RESULT: Record<RunTestResult, string> = {
  passed: 'passed',
  failed: 'failed',
  no_tests: 'no tests found',
  all_skipped: 'all tests skipped',
  missing_dependencies: 'missing dependencies',
  timed_out: 'timed out',
  unreadable_report: 'unreadable report',
  unsupported_runner: 'runner not offered',
  none: 'no recorded verification',
};

/** ADR-0168: a run's final pre-publication test result, naming its report and tested revision. */
function testText(t: SearchRunTest): string {
  const head = `Final test result: ${TEST_RESULT[t.result]}`;
  if (t.result === 'none') return head;
  const at = t.report ? ` (event ${t.report.seq})` : '';
  return `${head}${at}${t.revision ? ` · tested revision ${t.revision.slice(0, 12)}` : ''}`;
}

export type RunFinderPage =
  { ok: true; items: PaletteRecord[]; nextCursor: string | null } | { ok: false; message: string };

/**
 * ADR-0146: the palette's Runs mode: runs in every project of the tenant by task title (two or
 * more characters), recorded state or both, optionally kept to one project; each row names its
 * company, project, employee, time and state. `cursor` continues the same search.
 */
export async function findRuns(
  tenantId: string,
  input: {
    q: string;
    state?: SearchRun['state'];
    cause?: RunStopCause;
    testResult?: RunTestResult;
    projectId?: string;
    cursor?: string;
  },
): Promise<RunFinderPage> {
  const text = input.q.trim();
  const state = input.state && input.state in RUN_STATE ? input.state : undefined;
  const cause = input.cause && input.cause in STOP_CAUSE ? input.cause : undefined;
  const testResult =
    input.testResult && input.testResult in TEST_RESULT ? input.testResult : undefined;
  if (
    text.length > 200 ||
    text.length === 1 ||
    (text.length === 0 && !state && !cause && !testResult)
  )
    return { ok: true, items: [], nextCursor: null };
  const params = new URLSearchParams({ limit: '25' });
  if (text) params.set('q', text);
  if (state) params.set('state', state);
  if (cause) params.set('cause', cause);
  if (testResult) params.set('testResult', testResult);
  if (input.projectId) params.set('projectId', input.projectId);
  if (input.cursor) params.set('cursor', input.cursor);
  const r = await api(
    SearchPage,
    `/v1/tenants/${encodeURIComponent(tenantId)}/run-search?${params}`,
  );
  if (!r.ok) return { ok: false, message: r.problem.detail };
  return {
    ok: true,
    items: r.data.items.map((i) => {
      const rec = toRecord(tenantId, i, true);
      const stop = i.run?.stoppedBecause;
      const test = i.run?.finalTest;
      // ADR-0168: searching by final test result opens that exact report in the inspector and
      // names the revision it tested.
      if (testResult && test) {
        return {
          ...rec,
          ...(test.report ? { href: eventHref(tenantId, i.id, test.report) } : {}),
          excerpt: [testText(test), ...(stop ? [stopText(stop)] : [])].join(' · '),
        };
      }
      // ADR-0162: a failed run opens at the terminal event that records why it stopped; a
      // repeated refusal opens at "Why it stopped", which links each cited call and that event
      // (ADR-0183: so does a repeated workspace read, for its cited reads).
      // ADR-0184: an empty change or a withheld publication opens at the deciding event.
      return stop
        ? {
            ...rec,
            ...(stop.publication?.decided.place
              ? { href: eventHref(tenantId, i.id, stop.publication.decided.place) }
              : (stop.refusal ?? stop.read)?.cited.some((c) => c.place)
                ? { href: `/t/${tenantId}/run/${i.id}#output-h` }
                : stop.terminal
                  ? { href: eventHref(tenantId, i.id, stop.terminal) }
                  : {}),
            excerpt: stopText(stop),
          }
        : rec;
    }),
    nextCursor: r.data.nextCursor,
  };
}

/**
 * ADR-0146: the palette's Plan drafts mode: drafts by their objective's title, a proposed task's
 * title or an exact draft id; each opens that exact draft on its objective's page.
 */
export async function searchPlanDrafts(tenantId: string, q: string): Promise<RecordSearch> {
  const text = q.trim();
  if (text.length < 2 || text.length > 200) return { ok: true, items: [] };
  const params = new URLSearchParams({ q: text, kind: 'plan_draft', limit: '25' });
  const r = await api(SearchPage, `/v1/tenants/${encodeURIComponent(tenantId)}/search?${params}`);
  if (!r.ok) return { ok: false, message: r.problem.detail };
  return { ok: true, items: r.data.items.map((i) => toRecord(tenantId, i)) };
}

/**
 * ADR-0154: the palette's Pull requests mode: tracked pull requests by a reference (URL,
 * `owner/repo#n`, `#n`, id) or by the stored title of the task each delivers, optionally kept to
 * one project. Each row names repository, number, task title, recorded state and when it was
 * read; nothing is fetched from GitHub. `cursor` continues the same search.
 */
export async function findPullRequests(
  tenantId: string,
  input: { q: string; projectId?: string; cursor?: string },
): Promise<RunFinderPage> {
  const text = input.q.trim();
  if (text.length < 2 || text.length > 200) return { ok: true, items: [], nextCursor: null };
  const params = new URLSearchParams({ q: text, kind: 'pull_request', limit: '25' });
  if (input.projectId) params.set('projectId', input.projectId);
  if (input.cursor) params.set('cursor', input.cursor);
  const r = await api(SearchPage, `/v1/tenants/${encodeURIComponent(tenantId)}/search?${params}`);
  if (!r.ok) return { ok: false, message: r.problem.detail };
  return {
    ok: true,
    items: r.data.items.map((i) => toRecord(tenantId, i)),
    nextCursor: r.data.nextCursor,
  };
}

export type SignalFinderPage = RunFinderPage;

/**
 * ADR-0149: the palette's Signals mode: signal occurrences in every company by exact id or
 * reported title (two or more characters), kept to a company, status and/or severity; each row
 * opens that occurrence. `cursor` continues the same search. Titles are reporter-supplied text,
 * shown as text only.
 */
export async function findSignals(
  tenantId: string,
  input: {
    q: string;
    companyId?: string;
    status?: SearchSignal['status'];
    severity?: SearchSignal['severity'];
    cursor?: string;
  },
): Promise<SignalFinderPage> {
  const text = input.q.trim();
  const filtered = Boolean(input.companyId || input.status || input.severity);
  if (text.length > 200 || text.length === 1 || (text.length === 0 && !filtered))
    return { ok: true, items: [], nextCursor: null };
  const params = new URLSearchParams({ limit: '25' });
  if (text) params.set('q', text);
  if (input.companyId) params.set('companyId', input.companyId);
  if (input.status) params.set('status', input.status);
  if (input.severity) params.set('severity', input.severity);
  if (input.cursor) params.set('cursor', input.cursor);
  const r = await api(
    SearchPage,
    `/v1/tenants/${encodeURIComponent(tenantId)}/signal-search?${params}`,
  );
  if (!r.ok) return { ok: false, message: r.problem.detail };
  return {
    ok: true,
    items: r.data.items.map((i) => toRecord(tenantId, i)),
    nextCursor: r.data.nextCursor,
  };
}

const FILE_MATCH: Record<FileWriteSearchPage['items'][number]['match'], string> = {
  path: 'Exact path',
  basename: 'File name',
  suffix: 'Path ends with this',
};

/**
 * ADR-0157: the palette's Files written mode: runs that committed a write of a path (exact path,
 * then file name, then path ending), one row per run and path, optionally kept to one project or
 * repository. ADR-0173: deletions are operations too; `last` keeps paths the run left present
 * (`written`) or absent (`deleted`), and each row opens the run's latest operation on the path. Each row names the run's task, repository, project, recorded state and how many
 * writes it made, and opens the inspector at the latest matching write. `cursor` continues the
 * same search. Paths are recorded agent input: shown as text only.
 */
export async function findFileWrites(
  tenantId: string,
  input: {
    q: string;
    projectId?: string;
    repositoryId?: string;
    last?: 'written' | 'deleted';
    cursor?: string;
  },
): Promise<RunFinderPage> {
  const text = input.q.trim();
  if (text.length < 2 || text.length > 1024) return { ok: true, items: [], nextCursor: null };
  const params = new URLSearchParams({ q: text, limit: '25' });
  if (input.repositoryId) params.set('repositoryId', input.repositoryId);
  else if (input.projectId) params.set('projectId', input.projectId);
  if (input.last === 'written' || input.last === 'deleted') params.set('last', input.last);
  if (input.cursor) params.set('cursor', input.cursor);
  const r = await api(
    FileWriteSearchPage,
    `/v1/tenants/${encodeURIComponent(tenantId)}/file-search?${params}`,
  );
  if (!r.ok) return { ok: false, message: r.problem.detail };
  return {
    ok: true,
    items: r.data.items.map((i) => {
      const { place } = i.latest;
      // ADR-0173: the run's successful operations on the path, and what it left.
      const ops = [
        ...(i.writes ? [i.writes === 1 ? '1 write' : `${i.writes} writes`] : []),
        ...(i.deletes ? [i.deletes === 1 ? '1 delete' : `${i.deletes} deletes`] : []),
      ].join(', ');

      return {
        kind: 'run',
        id: `${i.runId}:${i.latest.seq}`,
        group: 'Files written',
        label: i.path,
        hint: [
          `Run of ${clip(i.taskTitle, 60)}`,
          i.repository?.name ?? 'No repository recorded',
          `${i.companyName} · ${i.projectName}`,
          i.outcome && i.outcome !== i.state
            ? `${RUN_STATE[i.state]} (${i.outcome.replace(/_/g, ' ')})`
            : RUN_STATE[i.state],
          `${ops}, ${i.present ? 'latest' : 'deleted last at'} event ${place.position} ${when(i.latest.recordedAt)}`,
          FILE_MATCH[i.match],
        ].join(' · '),
        href: `/t/${tenantId}/run/${i.runId}${place.pageAfter < 0 ? '' : `?after=${place.pageAfter}`}#event-${place.seq}`,
        repository: i.repository,
      };
    }),
    nextCursor: r.data.nextCursor,
  };
}

type QuestionResult = ReviewQuestionSearchPage['items'][number];

/** ADR-0178: how a found question stands, in the task page's own words, with its date. */
function questionStatus(i: QuestionResult): string {
  if (i.status === 'answered') return `Answered ${when(i.answeredAt ?? i.askedAt)}`;
  if (i.status === 'open')
    return `${i.returned ? 'Returned to reviewer' : 'Waiting for an answer'}, asked ${when(i.askedAt)}`;
  const at = i.endedAt ? ` ${when(i.endedAt)}` : '';
  if (i.status === 'withdrawn')
    return i.replacedByQuestionId ? `Asked again of someone else${at}` : `Withdrawn${at}`;
  return i.endReason === 'reviewer_changed'
    ? `Review changed hands before an answer${at}`
    : `Review ended before an answer${at}`;
}

const QUESTION_MATCH: Record<QuestionResult['matched'], string> = {
  question: 'Question',
  answer: 'Answer',
  both: 'Question and answer',
};

/**
 * ADR-0178: the palette's Review questions and answers mode: stored question and answer text (two
 * or more characters, matched literally) under the task discussion's own read, optionally kept to
 * one project and one status. Each row names the task, its company and project, how the question
 * stands and when, and which review episode it belongs to (an earlier review says so; a question
 * asked again, or asked in place of another, says so too), and opens that exact question on the
 * task page: the History tab for an earlier review. Opening one marks nothing seen. Question and
 * answer text are untrusted, shown as text only. `cursor` continues the same search.
 */
export async function findReviewQuestions(
  tenantId: string,
  input: { q: string; projectId?: string; status?: QuestionResult['status']; cursor?: string },
): Promise<RunFinderPage> {
  const text = input.q.trim();
  if (text.length < 2 || text.length > 200) return { ok: true, items: [], nextCursor: null };
  const params = new URLSearchParams({ q: text, limit: '25' });
  if (input.projectId) params.set('projectId', input.projectId);
  if (input.status) params.set('status', input.status);
  if (input.cursor) params.set('cursor', input.cursor);
  const r = await api(
    ReviewQuestionSearchPage,
    `/v1/tenants/${encodeURIComponent(tenantId)}/review-question-search?${params}`,
  );
  if (!r.ok) return { ok: false, message: r.problem.detail };
  return {
    ok: true,
    items: r.data.items.map((i) => ({
      kind: 'task',
      id: i.questionId,
      group: 'Review questions and answers',
      label: i.taskTitle,
      hint: [
        `${i.companyName} · ${i.projectName}`,
        questionStatus(i),
        i.current
          ? `Current review, since ${when(i.reviewStartedAt)}`
          : `Earlier review, from ${when(i.reviewStartedAt)}`,
        i.replacesQuestionId ? 'Asked in place of an earlier question' : null,
        i.returned && i.status !== 'open' ? 'Returned to reviewer' : null,
      ]
        .filter(Boolean)
        .join(' · '),
      excerpt: `${QUESTION_MATCH[i.matched]}: ${i.excerpt}`,
      href: `/t/${tenantId}/task/${i.taskId}${i.current ? '' : '?tab=history'}#review-question-${i.questionId}`,
    })),
    nextCursor: r.data.nextCursor,
  };
}
