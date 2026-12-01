import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { TaskCoordinatorPerson } from './task-coordinator.js';

/**
 * ADR-0203: the rules monitor. Every rule observes; only the deterministic rule
 * `revoked_mandate_use` may be set to `act`, which pauses the company's admission of new work
 * (ADR-0194) when the rule fires. Resume stays an owner/admin decision.
 */
export const MONITOR_RULES = [
  'revoked_mandate_use',
  'paused_company_effect',
  'quarantined_knowledge_use',
  'repeated_denied_destination',
  'spend_without_evidence',
  'repeated_identical_failure',
] as const;
export const MonitorRuleName = z.enum(MONITOR_RULES);
export const MonitorMode = z.enum(['observe', 'act']);

/** `PUT /v1/companies/{companyId}/monitor-rules/{rule}` (If-Match: the rule's `version`, "0" first). */
export const MonitorRuleUpdate = z
  .object({ mode: MonitorMode })
  .strict()
  .meta({ id: 'MonitorRuleUpdate' });

export const MonitorRule = z
  .object({
    rule: MonitorRuleName,
    kind: z.enum(['deterministic', 'heuristic']),
    actable: z.boolean(),
    description: z.string(),
    mode: MonitorMode,
    version: z.number().int().min(0),
    updatedBy: TaskCoordinatorPerson.nullable(),
    updatedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'MonitorRule' });

export const MonitorObservation = z
  .object({
    id: Uuid,
    rule: MonitorRuleName,
    scope: z.enum(['company', 'run', 'mandate', 'task']),
    runId: Uuid.nullable(),
    taskId: Uuid.nullable(),
    mandateId: Uuid.nullable(),
    subject: z.string().nullable(),
    verdict: z.enum(['violation', 'suspect']),
    mode: MonitorMode,
    action: z.enum(['none', 'paused_company', 'already_paused']),
    admissionGeneration: z.number().int().positive().nullable(),
    signalCount: z.number().int().min(1),
    detail: z.record(z.string(), z.unknown()),
    firstSignalAt: Timestamp,
    lastSignalAt: Timestamp,
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'MonitorObservation' });

/** `GET /v1/companies/{companyId}/monitor`: per-rule mode, the latest 50 observations, signal counts. */
export const CompanyMonitor = z
  .object({
    companyId: Uuid,
    rules: z.array(MonitorRule),
    observations: z.array(MonitorObservation).max(50),
    signalsLast24h: z.array(
      z.object({ kind: z.string(), code: z.string(), count: z.number().int().min(1) }).strict(),
    ),
    changePermitted: z.boolean(),
  })
  .strict()
  .meta({ id: 'CompanyMonitor' });
