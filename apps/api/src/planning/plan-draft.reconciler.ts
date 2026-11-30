import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import { WorkflowNotFoundError, type Client } from '@temporalio/client';
import { withServiceTx, type DB as Schema } from '@aicos/database';
import { DB, LOGGER, TEMPORAL } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { planWorkflowId } from './planning.service.js';

export interface PlanReconcilePass {
  claimed: number;
  /** Drafts failed with a reason (workflow confirmed missing or ended). */
  failed: number;
  /** Temporal unavailable or the workflow still running: left as is, retried after the lease. */
  inconclusive: number;
  /** Finished meanwhile (late completion) or the claim was taken over: nothing changed. */
  skipped: number;
}

const execute = promisify(execFile);
const manifest = fileURLToPath(new URL('../../../../Cargo.toml', import.meta.url));

/** Execute one leased batch, using the same database and workflow namespace as the API. */
export async function runNativePlanReconcile(
  databaseUrl: string,
  temporalAddress: string,
  temporalNamespace: string,
  log?: Logger,
): Promise<PlanReconcilePass> {
  const binary = process.env.AICOS_PLAN_RECONCILER_BIN;
  const { stdout, stderr } = await execute(
    binary || 'cargo',
    binary
      ? []
      : [
          'run',
          '--locked',
          '--quiet',
          '--manifest-path',
          manifest,
          '--bin',
          'aicos-reconcile-plans',
        ],
    {
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        TEMPORAL_ADDRESS: temporalAddress,
        TEMPORAL_NAMESPACE: temporalNamespace,
      },
    },
  );
  if (stderr.trim()) log?.warn({ detail: stderr.trim() }, 'plan draft reconciliation diagnostics');
  return JSON.parse(stdout) as PlanReconcilePass;
}

const BATCH = 20;
/** An inconclusive draft is looked at again once its lease lapses. */
const LEASE_SECONDS = 120;
/** Workflow statuses that can no longer record a result. */
const ENDED = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'TERMINATED', 'TIMED_OUT']);

type Verdict = { reason: string; measured: boolean; workflowStatus: string };

/**
 * Stranded plan drafts (ADR-0062). A draft is handed to the worker by setting it generating and
 * then starting its deterministic workflow; a crash between the two, or a workflow that ended
 * without writing a result, would leave it generating forever. This loop leases drafts still
 * generating past their dispatch deadline (auth.claim_stranded_plan_drafts, FOR UPDATE SKIP
 * LOCKED, safe in every API process), looks up the workflow and, only while the draft is still
 * generating, fails it with the reason:
 *
 * - workflow not found: it never started, so no model call was made (usage measured as zero);
 * - workflow ended: the run may have called the model, so its usage is unknown.
 *
 * Temporal unavailable, or the workflow still running, is inconclusive: the draft is left alone
 * and looked at again later. The reconciler never starts or retries a workflow, so it can never
 * repeat a billable model call. Each draft is processed as its tenant's service principal.
 */
@Injectable()
export class PlanDraftReconciler {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(TEMPORAL) private readonly temporal: Pick<Client, 'workflow'>,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  private async verdict(planningRunId: string): Promise<Verdict | null> {
    try {
      const d = await this.temporal.workflow.getHandle(planWorkflowId(planningRunId)).describe();
      const status = d.status.name;
      if (!ENDED.has(status)) return null;
      return {
        workflowStatus: status,
        measured: false,
        reason: `The planning run ended (${status.toLowerCase().replace('_', ' ')}) without recording a result, so no tasks were proposed. It may have called the model, so its usage is unknown. Draft again.`,
      };
    } catch (e) {
      if (e instanceof WorkflowNotFoundError)
        return {
          workflowStatus: 'NOT_FOUND',
          measured: true,
          reason:
            'The planning run was never started by the execution service, so nothing was generated and no model was called. Draft again.',
        };
      this.log.warn({ err: e, planningRunId }, 'plan draft reconciliation inconclusive');
      return null;
    }
  }

  private async reconcile(c: {
    tenant_id: string;
    draft_id: string;
    claim_token: string;
  }): Promise<'failed' | 'inconclusive' | 'skipped'> {
    const d = await withServiceTx(this.db, c.tenant_id, (trx) =>
      trx
        .selectFrom('plan_drafts')
        .select(['id', 'objective_id', 'planning_run_id', 'status'])
        .where('id', '=', c.draft_id)
        .where('reconcile_claim_token', '=', c.claim_token)
        .executeTakeFirst(),
    );
    if (d?.status !== 'generating') return 'skipped';
    const v = await this.verdict(d.planning_run_id);
    if (!v) return 'inconclusive';
    return withServiceTx(this.db, c.tenant_id, async (trx, scope) => {
      // Conditional: a result the worker recorded meanwhile (ready or failed) always stands.
      const r = await trx
        .updateTable('plan_drafts')
        .set({
          status: 'failed',
          failure_reason: v.reason,
          usage_measured: v.measured,
          updated_by: scope.userId,
        })
        .where('id', '=', d.id)
        .where('reconcile_claim_token', '=', c.claim_token)
        .where('planning_run_id', '=', d.planning_run_id)
        .where('status', '=', 'generating')
        .executeTakeFirst();
      if (Number(r.numUpdatedRows) === 0) return 'skipped';
      await recordChange(trx, {
        tenantId: c.tenant_id,
        actorId: scope.userId,
        actorType: 'service',
        correlationId: randomUUID(),
        action: 'plan_draft.failed',
        resourceType: 'plan_draft',
        resourceId: d.id,
        metadata: { workflowStatus: v.workflowStatus, usageMeasured: v.measured, stranded: true },
        event: {
          type: 'PlanDraftFailed',
          version: 1,
          payload: { draftId: d.id, objectiveId: d.objective_id },
        },
      });
      return 'failed';
    });
  }

  /** One pass: claim stranded drafts and reconcile each one. */
  async runOnce(): Promise<PlanReconcilePass> {
    const pass: PlanReconcilePass = { claimed: 0, failed: 0, inconclusive: 0, skipped: 0 };
    const claims = await sql<{ tenant_id: string; draft_id: string; claim_token: string }>`
      SELECT * FROM auth.claim_stranded_plan_drafts(${BATCH}::integer, ${LEASE_SECONDS}::integer)`.execute(
      this.db,
    );
    for (const c of claims.rows) {
      pass.claimed += 1;
      try {
        pass[await this.reconcile(c)] += 1;
      } catch (e) {
        // The lease lapses and the draft is claimed again by a later pass.
        pass.inconclusive += 1;
        this.log.error(
          { err: e, draftId: c.draft_id, tenantId: c.tenant_id },
          'plan draft not reconciled',
        );
      }
    }
    return pass;
  }

  start(intervalMs: number, runPass = () => this.runOnce()): { stop(): Promise<void> } {
    let stopped = false;
    let wake: (() => void) | null = null;
    const loop = (async () => {
      while (!stopped) {
        let full = false;
        try {
          const p = await runPass();
          full = p.claimed >= BATCH;
          if (p.claimed) this.log.info(p, 'plan draft reconciler pass');
        } catch (e) {
          this.log.error({ err: e }, 'plan draft reconciler pass failed');
        }
        if (!full && !stopped)
          await new Promise<void>((r) => {
            wake = r;
            setTimeout(r, intervalMs);
          });
      }
    })();
    return {
      async stop() {
        stopped = true;
        wake?.();
        await loop;
      },
    };
  }
}
