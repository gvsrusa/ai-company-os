import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import {
  SignalWebhookBody,
  type OnCallUpdate,
  type OperationsSettings,
  type OperationsSettingsUpdate,
  type PolicyAttestation,
  type PolicyAttestationCreate,
  type PolicyAttestationList,
  type SecurityAlertSyncResult,
  type ServiceOwner,
  type SignalClose,
  type SignalCreate,
  type SignalDetail,
  type SignalIntake,
  type SignalQuery,
  type SignalSource,
  type SignalSourceCreate,
  type SignalTriage,
} from '@aicos/contracts';
import { can } from '@aicos/authz';
import {
  ATTESTATION_SUBJECTS,
  DEFAULT_ATTESTATION_DAYS,
  DEFAULT_SEVERITY_THRESHOLD,
  DomainError,
  githubSeverity,
  severityAtLeast,
  type SignalKind,
  type SignalOrigin,
} from '@aicos/domain';
import {
  ProviderError,
  redact,
  SecretUnavailable,
  verifyEventSignature,
  type DependabotAlertRead,
} from '@aicos/integrations';
import {
  isCheckViolation,
  isForeignKeyViolation,
  withServiceTx,
  withTenantTx,
  type DB as Schema,
  type SignalSourcesTable,
  type TenantScope,
} from '@aicos/database';
import type { Selectable } from 'kysely';
import { DB, GITHUB_CLIENT, SECRET_STORE } from '../tokens.js';
import { atFor, type SecretStore } from '../secrets/secret-store.js';
import { recordChange } from '../audit/record.js';
import { assertActiveMember } from '../common/members.js';
import type { ActorCtx } from '../common/actor-tx.js';
import { github, type GitHubClientFactory } from '../engineering/engineering.service.js';
import {
  evidenceFor,
  notFound,
  severityThreshold,
  stale,
  toChange,
  toSignal,
  type SignalRow,
  type Trx,
} from './mappers.js';

type In<T extends z.ZodType> = z.infer<T>;
/** Pages of 100 Dependabot alerts read per sync before the read counts as partial. */
const DEPENDABOT_MAX_PAGES = 50;
const KIND_LABEL: Record<SignalKind, string> = {
  incident: 'incident',
  alert: 'alert',
  vulnerability: 'vulnerability',
  test_failure: 'test failure',
};
const httpUrl = (u: string | null | undefined) =>
  u && /^https?:\/\/\S+$/.test(u) && u.length <= 500 ? u : null;

const toSource = (s: Selectable<SignalSourcesTable>): In<typeof SignalSource> => ({
  id: s.id,
  companyId: s.company_id,
  name: s.name,
  secretRef: s.secret_ref,
  status: s.status,
  webhookPath: `/webhooks/signals/${s.id}`,
  createdBy: s.created_by,
  version: s.version,
  createdAt: s.created_at.toISOString(),
});

/**
 * Signal intake (member API, signed webhook, Dependabot), triage and closing, the company's
 * threshold, service ownership and policy attestations (OPS-004, OPS-006; ADR-0041). Everything
 * runs under tenant RLS; webhook deliveries run as the tenant's service principal.
 */
@Injectable()
export class SignalsService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(GITHUB_CLIENT) private readonly githubClient: GitHubClientFactory,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
  ) {
    // The authz matrix is static: checked once at startup rather than on every delivery.
    if (!can('service', 'signals.ingest'))
      throw new Error('the service principal must hold signals.ingest to record webhook signals');
  }

  private audit(
    trx: Trx,
    ctx: ActorCtx,
    action: string,
    type: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
    version = 1,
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
      event: { type: event, version, payload: { id, ...metadata } },
    });
  }

  private async company(trx: Trx, companyId: string) {
    const c = await trx
      .selectFrom('companies')
      .select('id')
      .where('id', '=', companyId)
      .executeTakeFirst();
    if (!c) throw notFound();
  }

  private async lockSignal(trx: Trx, id: string, expected?: number) {
    const s = await trx
      .selectFrom('signals')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!s) throw notFound();
    if (expected !== undefined && s.version !== expected) throw stale();
    return s;
  }

  // ------------------------------------------------------------------ intake (OPS-004)
  /**
   * Records one signal and, when it is at or above the company's threshold and names an
   * application, creates the remediation task in the application's owning project and links it.
   * A signal without an application stays unassigned for triage: nothing is guessed.
   */
  async intake(
    trx: Trx,
    ctx: ActorCtx,
    companyId: string,
    input: In<typeof SignalCreate>,
    origin: SignalOrigin,
    refs: { sourceId?: string; repositoryId?: string; sentAt?: Date } = {},
  ): Promise<In<typeof SignalIntake>> {
    await this.company(trx, companyId);
    if (input.applicationId) {
      const app = await trx
        .selectFrom('applications')
        .select('id')
        .where('id', '=', input.applicationId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!app)
        throw new DomainError('validation_failed', 'applicationId is not an application here.', {
          errors: [{ path: 'applicationId', message: 'not found in this company' }],
        });
    }
    const existing = input.externalId
      ? await this.findDuplicate(trx, companyId, origin, input.externalId, refs)
      : undefined;
    // One external id names one alert, of one kind: another kind under it is refused (409).
    if (existing) requireSameKind(existing.kind, input);
    // The same alert while its signal is open is a duplicate. Once that signal was closed, the
    // alert reappearing open is a new signal linked to the prior one: a closed signal never
    // reopens silently (ADR-0041 amendment). It reappears only if (mirroring
    // signal_recurrence_guard): it closed before now; for Dependabot, it closed because the alert
    // closed upstream (a person closing it while the alert stays open on GitHub is not the alert
    // reappearing); for a signed webhook, the delivery was stamped after the close (an earlier
    // stamp is a retry or replay of what was already recorded).
    const recurs =
      existing !== undefined &&
      existing.status === 'closed' &&
      existing.closed_at !== null &&
      existing.closed_at.getTime() <= Date.now() &&
      (origin !== 'github_dependabot' || existing.closed_upstream) &&
      !(refs.sentAt && refs.sentAt <= existing.closed_at);
    if (existing && !recurs)
      return { status: 'duplicate', signal: toSignal(existing), taskSkipped: 'duplicate' };
    const inserted = await trx
      .insertInto('signals')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: companyId,
        kind: input.kind,
        origin,
        source_id: refs.sourceId ?? null,
        repository_id: refs.repositoryId ?? null,
        external_id: input.externalId ?? null,
        severity: input.severity,
        application_id: input.applicationId ?? null,
        environment: input.environment ?? null,
        title: input.title,
        details: input.details,
        url: input.url ?? null,
        reported_by: ctx.scope.userId,
        previous_signal_id: existing?.id ?? null,
      })
      .onConflict((oc) => oc.doNothing())
      .returningAll()
      .executeTakeFirst()
      .catch((e: unknown) => {
        // signal_recurrence_guard refused the link (the prior signal changed meanwhile): a
        // conflict to retry, never a 500.
        if (isCheckViolation(e))
          throw new DomainError('conflict', 'The signal could not be recorded; retry.');
        throw e;
      });
    if (!inserted) {
      // A concurrent delivery of the same external id won the insert.
      const dup = await this.findDuplicate(trx, companyId, origin, input.externalId ?? '', refs);
      if (!dup) throw new DomainError('conflict', 'The signal could not be recorded; retry.');
      requireSameKind(dup.kind, input);
      return { status: 'duplicate', signal: toSignal(dup), taskSkipped: 'duplicate' };
    }
    await this.audit(
      trx,
      ctx,
      'signal.recorded',
      'signal',
      inserted.id,
      {
        companyId,
        kind: inserted.kind,
        severity: inserted.severity,
        origin,
        applicationId: inserted.application_id,
        externalId: inserted.external_id,
        previousSignalId: inserted.previous_signal_id,
      },
      'SignalRecorded',
    );
    const { signal, skipped } = await this.linkTask(trx, ctx, inserted);
    return { status: 'recorded', signal: toSignal(signal), taskSkipped: skipped };
  }

  private findDuplicate(
    trx: Trx,
    companyId: string,
    origin: SignalOrigin,
    externalId: string,
    refs: { sourceId?: string; repositoryId?: string },
  ) {
    let q = trx
      .selectFrom('signals')
      .selectAll()
      .where('origin', '=', origin)
      .where('external_id', '=', externalId);
    if (origin === 'webhook') q = q.where('source_id', '=', refs.sourceId ?? '');
    else if (origin === 'github_dependabot')
      q = q.where('repository_id', '=', refs.repositoryId ?? '');
    else q = q.where('company_id', '=', companyId);
    // The latest occurrence of the alert (recurrences form a chain).
    return q
      .orderBy('received_at', 'desc')
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
  }

  /** Creates and links the remediation task when the signal qualifies. */
  private async linkTask(
    trx: Trx,
    ctx: ActorCtx,
    s: SignalRow,
  ): Promise<{ signal: SignalRow; skipped: 'below_threshold' | 'no_application' | null }> {
    if (s.task_id) return { signal: s, skipped: null };
    const threshold = await severityThreshold(trx, s.company_id);
    if (!severityAtLeast(s.severity, threshold)) return { signal: s, skipped: 'below_threshold' };
    if (!s.application_id) return { signal: s, skipped: 'no_application' };
    const app = await trx
      .selectFrom('applications')
      .select(['id', 'name', 'owning_project_id'])
      .where('id', '=', s.application_id)
      .executeTakeFirstOrThrow();
    // The reporter's title and details are untrusted: they never enter the task (which agents
    // read as instructions). The task names the signal; people read the text on its page.
    const task = await trx
      .insertInto('tasks')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: s.company_id,
        project_id: app.owning_project_id,
        title: `Remediate ${s.severity} ${KIND_LABEL[s.kind]} in ${app.name}`.slice(0, 300),
        description: `Created from signal ${s.id} (${KIND_LABEL[s.kind]}, severity ${s.severity}, received ${s.received_at.toISOString()}). The reported title and details are untrusted text from the reporter; read them on the signal page. Record a change record with a rollback plan, verify it with evidence, then close the signal.`,
        acceptance_criteria: JSON.stringify([
          'A change record with a rollback and verification plan is verified with evidence',
          'The signal is closed with that change record',
        ]),
        assignee_agent_id: null,
        source: 'incident',
        source_ref: s.id,
        created_by: ctx.scope.userId,
      })
      .returning(['id', 'project_id'])
      .executeTakeFirstOrThrow();
    const linked = await trx
      .updateTable('signals')
      .set({ task_id: task.id })
      .where('id', '=', s.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit(
      trx,
      ctx,
      'task.created',
      'task',
      task.id,
      { projectId: task.project_id, source: 'incident', sourceRef: s.id },
      'TaskCreated',
    );
    return { signal: linked, skipped: null };
  }

  /**
   * Signed webhook delivery (unauthenticated). The source is looked up by the narrow definer,
   * the HMAC over "<timestamp>.<raw body>" is checked with a 5-minute timestamp tolerance, and
   * the signal is recorded as the tenant's service principal. Anything that is not a valid
   * delivery from a known active source is the same 'rejected'.
   */
  async receiveWebhook(
    sourceId: string,
    raw: Buffer,
    headers: { signature: string | undefined; timestamp: string | undefined },
    correlationId: string,
  ): Promise<'rejected' | In<typeof SignalIntake>> {
    const target = await sql<{
      tenant_id: string;
      company_id: string;
      secret_ref: string;
      status: string;
    }>`SELECT * FROM auth.signal_source_target(${sourceId}::uuid)`.execute(this.db);
    const t = target.rows[0];
    if (!t || t.status !== 'active') return 'rejected';
    let secret: string;
    try {
      // A vault: secret of the source's company, read as the tenant's service principal.
      secret = await this.secrets.resolve(t.secret_ref, {
        tenantId: t.tenant_id,
        companyId: t.company_id,
        at: { serviceTenantId: t.tenant_id },
      });
    } catch (e) {
      if (!(e instanceof SecretUnavailable)) throw e;
      return 'rejected';
    }
    if (!verifyEventSignature(raw, headers, secret)) return 'rejected';
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new DomainError('validation_failed', 'The body is not JSON.');
    }
    const parsed = SignalWebhookBody.safeParse(body);
    if (!parsed.success)
      throw new DomainError('validation_failed', 'The signal does not match SignalWebhookBody.', {
        errors: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    return withServiceTx(this.db, t.tenant_id, (trx, scope) =>
      this.intake(
        trx,
        { scope, correlationId, actorType: 'service' },
        t.company_id,
        parsed.data,
        'webhook',
        // The signed X-AICOS-Timestamp (verified above, within the tolerance).
        { sourceId, sentAt: new Date(Number(headers.timestamp) * 1000) },
      ),
    );
  }

  // ------------------------------------------------------------------ reads
  async list(scope: TenantScope, companyId: string, q: In<typeof SignalQuery>) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      let query = trx.selectFrom('signals').selectAll().where('company_id', '=', companyId);
      if (q.status) query = query.where('status', '=', q.status);
      if (q.kind) query = query.where('kind', '=', q.kind);
      if (q.unassigned === 'true') query = query.where('application_id', 'is', null);
      if (q.unassigned === 'false') query = query.where('application_id', 'is not', null);
      const rows = await query.orderBy('received_at', 'desc').limit(200).execute();
      return {
        items: rows.map(toSignal),
        severityThreshold: await severityThreshold(trx, companyId),
      };
    });
  }

  async get(scope: TenantScope, id: string): Promise<In<typeof SignalDetail>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const s = await trx.selectFrom('signals').selectAll().where('id', '=', id).executeTakeFirst();
      if (!s) throw notFound();
      const changes = await trx
        .selectFrom('change_records')
        .selectAll()
        .where('signal_id', '=', id)
        .orderBy('created_at')
        .execute();
      const ev = await evidenceFor(
        trx,
        changes.map((c) => c.id),
      );
      // ADR-0149: the later occurrence recorded as this one's recurrence (at most one per signal).
      const next = await trx
        .selectFrom('signals')
        .select('id')
        .where('tenant_id', '=', s.tenant_id)
        .where('previous_signal_id', '=', id)
        .executeTakeFirst();
      return {
        signal: toSignal(s),
        changeRecords: changes.map((c) => toChange(c, ev.get(c.id) ?? [])),
        recurredAsId: next?.id ?? null,
      };
    });
  }

  // ------------------------------------------------------------------ triage and close
  /** Assigns an unassigned signal to an application of its company; then links the task. */
  async triage(ctx: ActorCtx, id: string, expected: number, input: In<typeof SignalTriage>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const s = await this.lockSignal(trx, id, expected);
      if (s.status !== 'open')
        throw new DomainError('conflict', 'Only an open signal can be triaged.');
      if (s.application_id)
        throw new DomainError('conflict', 'This signal already names its application.');
      const app = await trx
        .selectFrom('applications')
        .select('id')
        .where('id', '=', input.applicationId)
        .where('company_id', '=', s.company_id)
        .executeTakeFirst();
      if (!app)
        throw new DomainError('validation_failed', 'applicationId is not an application here.', {
          errors: [{ path: 'applicationId', message: 'not found in this company' }],
        });
      const updated = await trx
        .updateTable('signals')
        .set({ application_id: app.id })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'signal.triaged',
        'signal',
        id,
        { applicationId: app.id },
        'SignalTriaged',
        updated.version,
      );
      const { signal } = await this.linkTask(trx, ctx, updated);
      return toSignal(signal);
    });
  }

  async close(ctx: ActorCtx, id: string, expected: number, input: In<typeof SignalClose>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const s = await this.lockSignal(trx, id, expected);
      if (s.status !== 'open') throw new DomainError('conflict', 'This signal is already closed.');
      if (s.kind === 'incident' && !input.changeRecordId)
        throw new DomainError(
          'conflict',
          'An incident closes only with a verified change record that has evidence.',
        );
      if (input.changeRecordId) {
        const r = await trx
          .selectFrom('change_records')
          .select(['id', 'signal_id', 'task_id', 'status'])
          .where('id', '=', input.changeRecordId)
          .executeTakeFirst();
        if (!r || r.signal_id !== s.id || !s.task_id || r.task_id !== s.task_id)
          throw new DomainError(
            'conflict',
            'The change record does not remediate this signal through its remediation task.',
          );
        if (r.status !== 'verified')
          throw new DomainError(
            'conflict',
            `The change record is ${r.status}; only a verified change closes a signal.`,
          );
        if (((await evidenceFor(trx, [r.id])).get(r.id) ?? []).length === 0)
          throw new DomainError('conflict', 'The change record has no verification evidence.');
      }
      const closed = await trx
        .updateTable('signals')
        .set({
          status: 'closed',
          closed_at: new Date(),
          closed_by: ctx.scope.userId,
          resolution: input.resolution,
          closing_change_record_id: input.changeRecordId ?? null,
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'signal.closed',
        'signal',
        id,
        { kind: s.kind, changeRecordId: input.changeRecordId ?? null },
        'SignalClosed',
        closed.version,
      );
      return toSignal(closed);
    });
  }

  // ------------------------------------------------------------------ sources
  async createSource(
    trx: Trx,
    ctx: ActorCtx,
    companyId: string,
    input: In<typeof SignalSourceCreate>,
  ) {
    await this.company(trx, companyId);
    // Its own env namespace, operator-shared refs, or an active vault: secret of this company.
    await this.secrets.assertUsable(trx, ctx.scope.tenantId, companyId, [
      ['secretRef', input.secretRef],
    ]);
    const row = await trx
      .insertInto('signal_sources')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: companyId,
        name: input.name,
        secret_ref: input.secretRef,
        created_by: ctx.scope.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit(
      trx,
      ctx,
      'signal_source.created',
      'signal_source',
      row.id,
      { companyId, name: row.name, secretRef: row.secret_ref },
      'SignalSourceCreated',
    );
    return toSource(row);
  }

  async listSources(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      const rows = await trx
        .selectFrom('signal_sources')
        .selectAll()
        .where('company_id', '=', companyId)
        .orderBy('created_at')
        .execute();
      return { items: rows.map(toSource) };
    });
  }

  async disableSource(ctx: ActorCtx, id: string, expected: number) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const s = await trx
        .selectFrom('signal_sources')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!s) throw notFound();
      if (s.version !== expected) throw stale();
      if (s.status === 'disabled') throw new DomainError('conflict', 'Already disabled.');
      const row = await trx
        .updateTable('signal_sources')
        .set({ status: 'disabled' })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'signal_source.disabled',
        'signal_source',
        id,
        {},
        'SignalSourceDisabled',
        row.version,
      );
      return toSource(row);
    });
  }

  // ------------------------------------------------------------------ Dependabot (OPS-004)
  /**
   * Reads the repository's open Dependabot alerts through the GitHub adapter and records each
   * new one as a vulnerability signal; alerts no longer open upstream are closed. GitHub's
   * 403/404 is recorded as "not enabled" (never as zero vulnerabilities); other failures are
   * recorded as failed. A transient failure is recorded and answered 503.
   */
  async syncSecurityAlerts(
    ctx: ActorCtx,
    repositoryId: string,
  ): Promise<In<typeof SecurityAlertSyncResult>> {
    const { repo, credentialRef } = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const repo = await trx
        .selectFrom('repositories')
        .selectAll()
        .where('id', '=', repositoryId)
        .executeTakeFirst();
      if (!repo) throw notFound();
      if (repo.provider !== 'github')
        throw new DomainError('conflict', 'Only GitHub repositories have Dependabot alerts.');
      const conn = repo.connection_id
        ? await trx
            .selectFrom('connections')
            .select(['credential_ref', 'status', 'provider'])
            .where('id', '=', repo.connection_id)
            .executeTakeFirst()
        : undefined;
      if (!conn?.credential_ref || conn.provider !== 'github' || conn.status !== 'active')
        throw new DomainError('conflict', 'The repository has no active GitHub connection.');
      return { repo, credentialRef: conn.credential_ref };
    });
    const { gh, token } = await github(
      this.secrets,
      credentialRef,
      { tenantId: ctx.scope.tenantId, companyId: repo.company_id, at: atFor(ctx) },
      this.githubClient,
    );
    const record = (
      outcome: 'synced' | 'partial' | 'not_enabled' | 'failed',
      detail: string | null,
      counts: { open: number; recorded: number; closed: number } | null,
      trx: Trx,
    ) =>
      trx
        .insertInto('security_alert_syncs')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: repo.company_id,
          repository_id: repositoryId,
          outcome,
          open_alerts: counts?.open ?? null,
          recorded: counts?.recorded ?? null,
          closed: counts?.closed ?? null,
          detail,
          synced_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        .then(async (row) => {
          await this.audit(
            trx,
            ctx,
            'repository.security_alerts_synced',
            'repository',
            repositoryId,
            { outcome, detail, ...(counts ?? {}) },
            'RepositorySecurityAlertsSynced',
          );
          return {
            id: row.id,
            repositoryId,
            outcome: row.outcome,
            openAlerts: row.open_alerts,
            recorded: row.recorded,
            closed: row.closed,
            detail: row.detail,
            syncedAt: row.synced_at.toISOString(),
          };
        });
    let read: DependabotAlertRead;
    try {
      read = await gh.listDependabotAlerts(repo.owner_name, repo.repo_name, DEPENDABOT_MAX_PAGES);
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      const detail = redact(e.message, [token]).slice(0, 1000);
      const notEnabled = !e.transient && (e.status === 403 || e.status === 404);
      const result = await withTenantTx(this.db, ctx.scope, (trx) =>
        record(
          notEnabled ? 'not_enabled' : 'failed',
          notEnabled ? `Dependabot alerts are not enabled or not readable (${detail})` : detail,
          null,
          trx,
        ),
      );
      if (e.transient)
        throw new DomainError(
          'not_ready',
          'GitHub is unavailable right now; the failure was recorded.',
        );
      return result;
    }
    const alerts = read.alerts;
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      let recorded = 0;
      for (const a of alerts) {
        const pkg = [a.ecosystem, a.packageName].filter(Boolean).join('/');
        const r = await this.intake(
          trx,
          ctx,
          repo.company_id,
          {
            kind: 'vulnerability',
            severity: githubSeverity(a.severity),
            title:
              `${a.ghsaId ?? 'Advisory'}${pkg ? ` in ${pkg}` : ''}: ${a.summary ?? 'no summary'}`.slice(
                0,
                300,
              ),
            details: [
              a.summary && `Summary: ${a.summary}`,
              pkg && `Package: ${pkg}`,
              a.vulnerableRange && `Vulnerable versions: ${a.vulnerableRange}`,
              a.manifestPath && `Manifest: ${a.manifestPath}`,
              `Repository: ${repo.owner_name}/${repo.repo_name}, Dependabot alert #${a.number}`,
            ]
              .filter(Boolean)
              .join('\n')
              .slice(0, 10_000),
            externalId: String(a.number),
            applicationId: repo.application_id,
            ...((u) => (u ? { url: u } : {}))(httpUrl(a.url)),
          },
          'github_dependabot',
          { repositoryId },
        );
        if (r.status === 'recorded') recorded += 1;
      }
      // Only a complete read may close what is missing from it: a partial list (page cap, a
      // failed later page) says nothing about the alerts it did not reach.
      if (!read.complete)
        return record(
          'partial',
          redact(
            `Read ${read.pages} page(s) of Dependabot alerts, then stopped (${read.incomplete}); nothing was closed.`,
            [token],
          ).slice(0, 1000),
          { open: alerts.length, recorded, closed: 0 },
          trx,
        );
      const open = new Set(alerts.map((a) => String(a.number)));
      const gone = (
        await trx
          .selectFrom('signals')
          .select(['id', 'external_id'])
          .where('repository_id', '=', repositoryId)
          .where('origin', '=', 'github_dependabot')
          .where('status', '=', 'open')
          .execute()
      ).filter((s) => !open.has(s.external_id ?? ''));
      for (const s of gone) {
        await trx
          .updateTable('signals')
          .set({
            status: 'closed',
            closed_at: new Date(),
            closed_by: ctx.scope.userId,
            resolution: 'No longer open on GitHub (fixed or dismissed upstream).',
            closed_upstream: true,
          })
          .where('id', '=', s.id)
          .execute();
        await this.audit(
          trx,
          ctx,
          'signal.closed',
          'signal',
          s.id,
          { upstream: true },
          'SignalClosed',
        );
      }
      return record('synced', null, { open: alerts.length, recorded, closed: gone.length }, trx);
    });
  }

  // ------------------------------------------------------------------ settings
  async settings(scope: TenantScope, companyId: string): Promise<In<typeof OperationsSettings>> {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      const s = await trx
        .selectFrom('operations_settings')
        .selectAll()
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      return {
        companyId,
        severityThreshold: s?.severity_threshold ?? DEFAULT_SEVERITY_THRESHOLD,
        version: s?.version ?? 0,
        isDefault: !s,
        updatedAt: s ? s.updated_at.toISOString() : null,
      };
    });
  }

  async putSettings(
    ctx: ActorCtx,
    companyId: string,
    expected: number,
    input: In<typeof OperationsSettingsUpdate>,
  ) {
    await withTenantTx(this.db, ctx.scope, async (trx) => {
      await this.company(trx, companyId);
      const s = await trx
        .selectFrom('operations_settings')
        .selectAll()
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if ((s?.version ?? 0) !== expected) throw stale();
      const row = s
        ? await trx
            .updateTable('operations_settings')
            .set({ severity_threshold: input.severityThreshold, updated_by: ctx.scope.userId })
            .where('id', '=', s.id)
            .returningAll()
            .executeTakeFirstOrThrow()
        : await trx
            .insertInto('operations_settings')
            .values({
              tenant_id: ctx.scope.tenantId,
              company_id: companyId,
              severity_threshold: input.severityThreshold,
              updated_by: ctx.scope.userId,
            })
            .onConflict((oc) => oc.doNothing())
            .returningAll()
            .executeTakeFirst();
      if (!row) throw stale();
      await this.audit(
        trx,
        ctx,
        'operations_settings.updated',
        'operations_settings',
        row.id,
        { companyId, severityThreshold: row.severity_threshold },
        'OperationsSettingsUpdated',
        row.version,
      );
    });
    return this.settings(ctx.scope, companyId);
  }

  // ------------------------------------------------------------------ ownership (OPS-006)
  async ownership(scope: TenantScope, companyId: string): Promise<In<typeof ServiceOwner>[]> {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      const rows = await trx
        .selectFrom('applications as a')
        .innerJoin('projects as p', 'p.id', 'a.owning_project_id')
        .leftJoin('departments as d', 'd.id', 'a.owning_department_id')
        .select([
          'a.id',
          'a.name',
          'a.lifecycle_state',
          'a.owning_project_id',
          'p.name as project_name',
          'd.id as department_id',
          'd.name as department_name',
          'd.manager_user_id',
          'a.on_call_user_id',
          'a.version',
          (eb) =>
            eb
              .selectFrom('signals as s')
              .select(sql<number>`count(*)::int`.as('n'))
              .whereRef('s.application_id', '=', 'a.id')
              .where('s.status', '=', 'open')
              .as('open_signals'),
        ])
        .where('a.company_id', '=', companyId)
        .orderBy('a.name')
        .execute();
      return rows.map((r) => ({
        applicationId: r.id,
        applicationName: r.name,
        lifecycleState: r.lifecycle_state,
        owningProjectId: r.owning_project_id,
        owningProjectName: r.project_name,
        departmentId: r.department_id,
        departmentName: r.department_name,
        managerUserId: r.manager_user_id,
        onCallUserId: r.on_call_user_id,
        openSignals: r.open_signals ?? 0,
        version: r.version,
      }));
    });
  }

  async setOnCall(
    ctx: ActorCtx,
    applicationId: string,
    expected: number,
    input: In<typeof OnCallUpdate>,
  ) {
    const companyId = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const a = await trx
        .selectFrom('applications')
        .select(['id', 'company_id', 'version'])
        .where('id', '=', applicationId)
        .forUpdate()
        .executeTakeFirst();
      if (!a) throw notFound();
      if (a.version !== expected) throw stale();
      if (input.onCallUserId) await assertActiveMember(trx, input.onCallUserId, 'onCallUserId');
      const row = await trx
        .updateTable('applications')
        .set({ on_call_user_id: input.onCallUserId })
        .where('id', '=', applicationId)
        .returning('version')
        .executeTakeFirstOrThrow()
        .catch((e: unknown) => {
          if (isForeignKeyViolation(e))
            throw new DomainError('validation_failed', 'onCallUserId must be a member.');
          throw e;
        });
      await this.audit(
        trx,
        ctx,
        'application.on_call_set',
        'application',
        applicationId,
        { onCallUserId: input.onCallUserId },
        'ApplicationOnCallSet',
        row.version,
      );
      return a.company_id;
    });
    const all = await this.ownership(ctx.scope, companyId);
    const own = all.find((o) => o.applicationId === applicationId);
    if (!own) throw notFound();
    return own;
  }

  // ------------------------------------------------------------------ attestations (OPS-006)
  async attest(
    trx: Trx,
    ctx: ActorCtx,
    companyId: string,
    input: In<typeof PolicyAttestationCreate>,
  ): Promise<In<typeof PolicyAttestation>> {
    await this.company(trx, companyId);
    const days = input.validDays ?? DEFAULT_ATTESTATION_DAYS;
    const row = await trx
      .insertInto('policy_attestations')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: companyId,
        subject: input.subject,
        note: input.note,
        attested_by: ctx.scope.userId,
        // The database clock decides attested_at; the expiry is computed from the same clock.
        expires_at: sql<Date>`now() + make_interval(days => ${days})`,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit(
      trx,
      ctx,
      'policy_attestation.recorded',
      'policy_attestation',
      row.id,
      { companyId, subject: row.subject, expiresAt: row.expires_at.toISOString() },
      'PolicyAttested',
    );
    return toAttestation(row);
  }

  async attestations(
    scope: TenantScope,
    companyId: string,
  ): Promise<In<typeof PolicyAttestationList>> {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      const rows = await trx
        .selectFrom('policy_attestations')
        .selectAll()
        .where('company_id', '=', companyId)
        .orderBy('attested_at', 'desc')
        .limit(200)
        .execute();
      const now = Date.now();
      return {
        status: ATTESTATION_SUBJECTS.map((subject) => {
          const mine = rows.filter((r) => r.subject === subject);
          const live = mine.find((r) => r.expires_at.getTime() > now);
          const latest = mine[0];
          return {
            subject,
            overdue: !live,
            latest: latest ? toAttestation(latest) : null,
          };
        }),
        items: rows.map(toAttestation),
      };
    });
  }
}

const toAttestation = (r: {
  id: string;
  company_id: string;
  subject: In<typeof PolicyAttestation>['subject'];
  note: string;
  attested_by: string;
  attested_at: Date;
  expires_at: Date;
}): In<typeof PolicyAttestation> => ({
  id: r.id,
  companyId: r.company_id,
  subject: r.subject,
  note: r.note,
  attestedBy: r.attested_by,
  attestedAt: r.attested_at.toISOString(),
  expiresAt: r.expires_at.toISOString(),
});

/** Indefinite article for a signal kind (incident, alert, vulnerability, test_failure). */
function article(kind: string): string {
  return /^[aeiou]/.test(kind) ? 'an' : 'a';
}

function requireSameKind(kind: SignalKind, input: In<typeof SignalCreate>): void {
  if (kind !== input.kind)
    throw new DomainError(
      'conflict',
      `External id ${input.externalId} already names ${article(kind)} ${kind} signal from this sender; ${article(input.kind)} ${input.kind} needs its own id.`,
    );
}
