import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  DeploymentCheckCreate,
  DeploymentVerification,
  DeploymentVerificationLink,
  DeploymentVerificationLinkCreate,
  DeploymentVerificationSummary,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  isCheckViolation,
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
  type DeploymentVerificationsTable,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import type { ActorCtx } from '../common/actor-tx.js';
import type { DeploymentRow } from './promotion.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
type CheckRow = Selectable<DeploymentVerificationsTable>;
type Summary = In<typeof DeploymentVerificationSummary>;

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const outOfScope = (detail: string, path: string) =>
  new DomainError('verification_out_of_scope', detail, { errors: [{ path, message: detail }] });
const invalid = (detail: string, path: string) =>
  new DomainError('validation_failed', detail, { errors: [{ path, message: detail }] });
const LIVE = new Set(['succeeded', 'rolled_back']);
const HOUR = 3_600_000;
/** Nearby signals: from a day before the deployment started to a day after it finished. */
const NEARBY_BEFORE = 24 * HOUR;
const NEARBY_AFTER = 24 * HOUR;
const NEARBY_LIMIT = 20;
/** Clock skew tolerated for an observation time (the database allows the same). */
const SKEW_MS = 5 * 60_000;

/** The uncorrected check with the latest observation (ties: the later record) decides. */
function latestUncorrected(checks: CheckRow[]): CheckRow | undefined {
  const corrected = new Set(checks.map((c) => c.corrects_id).filter((x): x is string => !!x));
  return checks
    .filter((c) => !corrected.has(c.id))
    .sort(
      (a, b) =>
        b.observed_at.getTime() - a.observed_at.getTime() ||
        b.created_at.getTime() - a.created_at.getTime(),
    )[0];
}

export function summarize(d: DeploymentRow, checks: CheckRow[]): Summary {
  const none = (reason: string): Summary => ({
    status: 'unknown',
    checkId: null,
    observedAt: null,
    reason,
  });
  if (!LIVE.has(d.status))
    return none(
      d.status === 'failed'
        ? 'The deployment failed, so it never went live to be verified.'
        : 'The deployment has not finished, so there is nothing to verify yet.',
    );
  const latest = latestUncorrected(checks);
  if (!latest)
    return none(
      'No post-release check is recorded. A succeeded deployment is not treated as verified.',
    );
  return {
    status: latest.outcome,
    checkId: latest.id,
    observedAt: latest.observed_at.toISOString(),
    reason:
      latest.outcome === 'verified'
        ? 'The latest post-release check verified this deployment.'
        : 'The latest post-release check failed.',
  };
}

/**
 * Post-release verification of a deployment (ADR-0064): signals and remediation change records
 * linked to the exact deployment meant to fix them, immutable post-release checks (corrections
 * are new rows) and, as context only, unlinked signals near the deployment. A deployment with no
 * recorded check is `unknown`. Linking never changes a signal or change record; incident closure
 * keeps its own evidence rules. Runs under tenant RLS: another tenant's deployment is 404.
 */
@Injectable()
export class DeploymentVerificationService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  /** Verification summaries of deployments (the Portfolio release cells). */
  async summaries(trx: Trx, deployments: DeploymentRow[]): Promise<Map<string, Summary>> {
    const ids = deployments.map((d) => d.id);
    const rows = ids.length
      ? await trx
          .selectFrom('deployment_verifications')
          .selectAll()
          .where('deployment_id', 'in', ids)
          .execute()
      : [];
    return new Map(
      deployments.map((d) => [
        d.id,
        summarize(
          d,
          rows.filter((r) => r.deployment_id === d.id),
        ),
      ]),
    );
  }

  /** The verification section of a deployment's trace. */
  async view(trx: Trx, d: DeploymentRow): Promise<In<typeof DeploymentVerification>> {
    const [links, checks] = await Promise.all([
      trx
        .selectFrom('deployment_verification_links')
        .selectAll()
        .where('deployment_id', '=', d.id)
        .orderBy('created_at')
        .orderBy('id')
        .execute(),
      trx
        .selectFrom('deployment_verifications')
        .selectAll()
        .where('deployment_id', '=', d.id)
        .execute(),
    ]);
    const signalIds = links.map((l) => l.signal_id).filter((x): x is string => !!x);
    const changeIds = links.map((l) => l.change_record_id).filter((x): x is string => !!x);
    const checkIds = checks.map((c) => c.id);
    const [signals, signalChanges, changes, changeEvidence, cited] = await Promise.all([
      signalIds.length
        ? trx.selectFrom('signals').selectAll().where('id', 'in', signalIds).execute()
        : [],
      signalIds.length
        ? trx
            .selectFrom('change_records')
            .select(['id', 'signal_id', 'summary', 'status'])
            .where('signal_id', 'in', signalIds)
            .orderBy('created_at')
            .execute()
        : [],
      changeIds.length
        ? trx.selectFrom('change_records').selectAll().where('id', 'in', changeIds).execute()
        : [],
      changeIds.length
        ? trx
            .selectFrom('evidence_records')
            .select(['id', 'subject_id'])
            .where('subject_type', '=', 'change_record')
            .where('subject_id', 'in', changeIds)
            .orderBy('observed_at')
            .execute()
        : [],
      checkIds.length
        ? trx
            .selectFrom('deployment_verification_evidence')
            .select(['verification_id', 'evidence_id'])
            .where('verification_id', 'in', checkIds)
            .orderBy('created_at')
            .execute()
        : [],
    ]);
    const signalBy = new Map(signals.map((s) => [s.id, s]));
    const changeBy = new Map(changes.map((c) => [c.id, c]));
    const correctedBy = new Map(
      checks.filter((c) => c.corrects_id).map((c) => [c.corrects_id as string, c.id]),
    );

    const start = (d.started_at ?? d.created_at).getTime();
    const now = Date.now();
    const from = new Date(start - NEARBY_BEFORE);
    const to = new Date(Math.min(now, (d.finished_at?.getTime() ?? now) + NEARBY_AFTER));
    let nearbyQ = trx
      .selectFrom('signals')
      .select(['id', 'kind', 'severity', 'title', 'status', 'environment', 'received_at'])
      .where('application_id', '=', d.application_id)
      .where((eb) => eb.or([eb('environment', '=', d.environment), eb('environment', 'is', null)]))
      .where('received_at', '>=', from)
      .where('received_at', '<=', to);
    if (signalIds.length) nearbyQ = nearbyQ.where('id', 'not in', signalIds);
    const nearby = await nearbyQ
      .orderBy('received_at', 'desc')
      .orderBy('id', 'desc')
      .limit(NEARBY_LIMIT + 1)
      .execute();

    return {
      deploymentId: d.id,
      summary: summarize(d, checks),
      links: links.flatMap((l): In<typeof DeploymentVerificationLink>[] => {
        const base = {
          id: l.id,
          deploymentId: l.deployment_id,
          note: l.note,
          linkedBy: l.linked_by,
          createdAt: l.created_at.toISOString(),
        };
        const s = l.signal_id ? signalBy.get(l.signal_id) : undefined;
        if (s)
          return [
            {
              ...base,
              target: {
                type: 'signal' as const,
                id: s.id,
                kind: s.kind,
                severity: s.severity,
                title: s.title,
                status: s.status,
                environment: s.environment,
                receivedAt: s.received_at.toISOString(),
                closingChangeRecordId: s.closing_change_record_id,
                changeRecords: signalChanges
                  .filter((c) => c.signal_id === s.id)
                  .map((c) => ({ id: c.id, summary: c.summary, status: c.status })),
              },
            },
          ];
        const c = l.change_record_id ? changeBy.get(l.change_record_id) : undefined;
        if (c)
          return [
            {
              ...base,
              target: {
                type: 'change_record' as const,
                id: c.id,
                taskId: c.task_id,
                signalId: c.signal_id,
                summary: c.summary,
                status: c.status,
                evidenceIds: changeEvidence.filter((e) => e.subject_id === c.id).map((e) => e.id),
              },
            },
          ];
        return [];
      }),
      checks: [...checks]
        .sort(
          (a, b) =>
            b.observed_at.getTime() - a.observed_at.getTime() ||
            b.created_at.getTime() - a.created_at.getTime(),
        )
        .map((c) => ({
          id: c.id,
          deploymentId: c.deployment_id,
          checked: c.checked,
          observedAt: c.observed_at.toISOString(),
          outcome: c.outcome,
          evidenceIds: cited.filter((e) => e.verification_id === c.id).map((e) => e.evidence_id),
          evidenceUrls: c.evidence_urls,
          correctsId: c.corrects_id,
          correctedById: correctedBy.get(c.id) ?? null,
          recordedBy: c.recorded_by,
          createdAt: c.created_at.toISOString(),
        })),
      nearbySignals: {
        from: from.toISOString(),
        to: to.toISOString(),
        items: nearby.slice(0, NEARBY_LIMIT).map((s) => ({
          id: s.id,
          kind: s.kind,
          severity: s.severity,
          title: s.title,
          status: s.status,
          environment: s.environment,
          receivedAt: s.received_at.toISOString(),
        })),
        truncated: nearby.length > NEARBY_LIMIT,
      },
    };
  }

  private async deployment(trx: Trx, id: string) {
    const d = await trx
      .selectFrom('deployments')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!d) throw notFound();
    return d;
  }

  get(scope: TenantScope, id: string) {
    return withTenantTx(this.db, scope, async (trx) =>
      this.view(trx, await this.deployment(trx, id)),
    );
  }

  /**
   * Why a signal (or a change record through its signal) cannot be linked to the deployment, or
   * null when it can: it must belong to the deployment's application, and a signal reported from
   * an environment must match the deployment's.
   */
  private scopeProblem(
    d: DeploymentRow,
    s: { application_id: string | null; environment: string | null },
    what: string,
  ): string | null {
    if (!s.application_id)
      return `${what} names no application yet; triage it to an application first.`;
    if (s.application_id !== d.application_id)
      return `${what} belongs to another application than this deployment.`;
    if (s.environment && s.environment !== d.environment)
      return `${what} was reported from ${s.environment}; this deployment is to ${d.environment}.`;
    return null;
  }

  private audit(
    trx: Trx,
    ctx: ActorCtx,
    action: string,
    d: DeploymentRow,
    metadata: Record<string, unknown>,
    event: string,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: 'deployment',
      resourceId: d.id,
      metadata: { applicationId: d.application_id, environment: d.environment, ...metadata },
      event: { type: event, version: d.version, payload: { id: d.id, ...metadata } },
    });
  }

  link(ctx: ActorCtx, id: string, input: In<typeof DeploymentVerificationLinkCreate>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const d = await this.deployment(trx, id);
      if (input.signalId) {
        const s = await trx
          .selectFrom('signals')
          .select(['id', 'company_id', 'application_id', 'environment'])
          .where('id', '=', input.signalId)
          .executeTakeFirst();
        if (!s || s.company_id !== d.company_id)
          throw invalid('signalId is not a signal of this company.', 'signalId');
        const problem = this.scopeProblem(d, s, 'The signal');
        if (problem) throw outOfScope(problem, 'signalId');
      } else if (input.changeRecordId) {
        const c = await trx
          .selectFrom('change_records as r')
          .leftJoin('signals as s', 's.id', 'r.signal_id')
          .select(['r.id', 'r.company_id', 'r.signal_id', 's.application_id', 's.environment'])
          .where('r.id', '=', input.changeRecordId)
          .executeTakeFirst();
        if (!c || c.company_id !== d.company_id)
          throw invalid('changeRecordId is not a change record of this company.', 'changeRecordId');
        if (!c.signal_id)
          throw outOfScope(
            'The change record remediates no signal, so its application is not established.',
            'changeRecordId',
          );
        const problem = this.scopeProblem(d, c, 'The change record’s signal');
        if (problem) throw outOfScope(problem, 'changeRecordId');
      }
      const row = await trx
        .insertInto('deployment_verification_links')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: d.company_id,
          deployment_id: d.id,
          signal_id: input.signalId ?? null,
          change_record_id: input.changeRecordId ?? null,
          note: input.note ?? null,
          linked_by: ctx.scope.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: unknown) => {
          if (isUniqueViolation(e))
            throw new DomainError('conflict', 'That record is already linked to this deployment.');
          if (isCheckViolation(e))
            throw outOfScope(
              'The record does not belong to this deployment’s application and environment.',
              input.signalId ? 'signalId' : 'changeRecordId',
            );
          throw e;
        });
      await this.audit(
        trx,
        ctx,
        'deployment.verification_linked',
        d,
        {
          linkId: row.id,
          signalId: input.signalId ?? null,
          changeRecordId: input.changeRecordId ?? null,
        },
        'DeploymentVerificationLinked',
      );
      return this.view(trx, d);
    });
  }

  check(ctx: ActorCtx, id: string, input: In<typeof DeploymentCheckCreate>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const d = await this.deployment(trx, id);
      if (!LIVE.has(d.status) || !d.finished_at)
        throw new DomainError(
          'conflict',
          `A ${d.status} deployment did not go live; only a deployment that went live is verified.`,
        );
      const observedAt = new Date(input.observedAt);
      if (observedAt < d.finished_at)
        throw invalid(
          `A post-release check is observed after the deployment finished (${d.finished_at.toISOString()}).`,
          'observedAt',
        );
      if (observedAt.getTime() > Date.now() + SKEW_MS)
        throw invalid('observedAt is in the future.', 'observedAt');
      if (input.correctsId) {
        const prior = await trx
          .selectFrom('deployment_verifications')
          .select(['id', 'deployment_id'])
          .where('id', '=', input.correctsId)
          .executeTakeFirst();
        if (!prior || prior.deployment_id !== d.id)
          throw invalid('correctsId is not a check of this deployment.', 'correctsId');
        const already = await trx
          .selectFrom('deployment_verifications')
          .select('id')
          .where('corrects_id', '=', input.correctsId)
          .executeTakeFirst();
        if (already) throw new DomainError('conflict', 'That check was already corrected.');
      }
      const evidenceIds = [...new Set(input.evidenceIds)];
      if (evidenceIds.length) {
        const ev = await trx
          .selectFrom('evidence_records')
          .select(['id', 'company_id', 'subject_type', 'subject_id'])
          .where('id', 'in', evidenceIds)
          .execute();
        const evBy = new Map(ev.map((e) => [e.id, e]));
        const changeIds = ev
          .filter((e) => e.subject_type === 'change_record')
          .map((e) => e.subject_id);
        const [linked, changes, otherLinks] = changeIds.length
          ? await Promise.all([
              trx
                .selectFrom('deployment_verification_links')
                .select('change_record_id')
                .where('deployment_id', '=', d.id)
                .where('change_record_id', 'in', changeIds)
                .execute(),
              trx
                .selectFrom('change_records as r')
                .leftJoin('signals as s', 's.id', 'r.signal_id')
                .select(['r.id', 's.application_id', 's.environment'])
                .where('r.id', 'in', changeIds)
                .execute(),
              trx
                .selectFrom('deployment_verification_links as l')
                .innerJoin('deployments as o', 'o.id', 'l.deployment_id')
                .select(['l.change_record_id', 'o.application_id', 'o.environment'])
                .where('l.change_record_id', 'in', changeIds)
                .where('l.deployment_id', '<>', d.id)
                .execute(),
            ])
          : [[], [], []];
        const linkedSet = new Set(linked.map((l) => l.change_record_id));
        for (const [i, eid] of evidenceIds.entries()) {
          const path = `evidenceIds.${i}`;
          const e = evBy.get(eid);
          if (!e || e.company_id !== d.company_id)
            throw invalid('The evidence record is not evidence of this company.', path);
          if (e.subject_type !== 'change_record')
            throw outOfScope(
              'Only evidence of a change record linked to this deployment can be cited.',
              path,
            );
          if (linkedSet.has(e.subject_id)) continue;
          const c = changes.find((x) => x.id === e.subject_id);
          const problem = c ? this.scopeProblem(d, c, 'The evidence’s change record') : null;
          if (problem) throw outOfScope(problem, path);
          const elsewhere = otherLinks.find((o) => o.change_record_id === e.subject_id);
          if (elsewhere && elsewhere.application_id !== d.application_id)
            throw outOfScope('The evidence is linked to another application’s deployment.', path);
          if (elsewhere && elsewhere.environment !== d.environment)
            throw outOfScope(
              `The evidence’s change record is linked to a ${elsewhere.environment} deployment, not this ${d.environment} one.`,
              path,
            );
          throw outOfScope(
            'The evidence’s change record is not linked to this deployment; link it first.',
            path,
          );
        }
      }
      let row: { id: string };
      try {
        row = await trx
          .insertInto('deployment_verifications')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: d.company_id,
            deployment_id: d.id,
            checked: input.checked,
            observed_at: observedAt,
            outcome: input.outcome,
            evidence_urls: input.evidenceUrls,
            corrects_id: input.correctsId ?? null,
            recorded_by: ctx.scope.userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        if (evidenceIds.length)
          await trx
            .insertInto('deployment_verification_evidence')
            .values(
              evidenceIds.map((evidence_id) => ({
                tenant_id: ctx.scope.tenantId,
                company_id: d.company_id,
                verification_id: row.id,
                evidence_id,
              })),
            )
            .execute();
      } catch (e) {
        if (isUniqueViolation(e))
          throw new DomainError('conflict', 'That check was already corrected.');
        if (isCheckViolation(e))
          throw new DomainError('conflict', 'The deployment does not allow this check.');
        throw e;
      }
      await this.audit(
        trx,
        ctx,
        'deployment.verification_recorded',
        d,
        {
          checkId: row.id,
          outcome: input.outcome,
          correctsId: input.correctsId ?? null,
          evidenceIds,
        },
        'DeploymentVerificationRecorded',
      );
      return this.view(trx, d);
    });
  }
}
