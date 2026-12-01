import { z } from 'zod';
import { RUN_STATES } from '@aicos/domain';
import { Timestamp, Uuid } from './common.js';
import { Classification } from './catalog.js';
import { KnowledgeKind, KnowledgeStatus } from './knowledge.js';
import { TaskCoordinatorPerson } from './task-coordinator.js';

/**
 * ADR-0199: `POST /v1/knowledge/{knowledgeId}/quarantine`. An owner or admin quarantines one
 * knowledge item version (If-Match on the version's `version`). The version and every version
 * derived from it are withheld from fresh retrieval, and a run that received any of them is
 * refused its next model call, tool call or publication. Nothing is deleted.
 */
export const KnowledgeQuarantineCreate = z
  .object({ reason: z.string().trim().min(1).max(1000) })
  .strict()
  .meta({ id: 'KnowledgeQuarantineCreate' });

export const KnowledgeQuarantineRecord = z
  .object({
    id: Uuid,
    reason: z.string(),
    quarantinedBy: TaskCoordinatorPerson,
    quarantinedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'KnowledgeQuarantineRecord' });

const VersionRef = z
  .object({
    id: Uuid,
    title: z.string(),
    kind: KnowledgeKind,
    status: KnowledgeStatus,
    withheld: z.boolean(),
  })
  .strict();

/**
 * ADR-0199: `GET /v1/knowledge/{knowledgeId}/quarantine`. The version's quarantine (if any),
 * the versions it was derived from, the versions derived from it and the runs that received it
 * or a derivative. Scoped by the reader's current access: versions the reader cannot read are
 * neither listed nor counted. `withheld`: this version or one it derives from is quarantined.
 */
export const KnowledgeQuarantineView = z
  .object({
    knowledgeId: Uuid,
    companyId: Uuid,
    title: z.string(),
    kind: KnowledgeKind,
    version: z.number().int().positive(),
    withheld: z.boolean(),
    quarantine: KnowledgeQuarantineRecord.nullable(),
    sources: z.array(VersionRef),
    derived: z.array(
      z
        .object({
          id: Uuid,
          title: z.string(),
          kind: KnowledgeKind,
          classification: Classification,
          status: KnowledgeStatus,
          depth: z.number().int().positive(),
        })
        .strict(),
    ),
    exposedRuns: z
      .array(
        z
          .object({
            runId: Uuid,
            taskId: Uuid.nullable(),
            taskTitle: z.string().nullable(),
            agentName: z.string(),
            state: z.enum(RUN_STATES),
            stoppedByQuarantine: z.boolean(),
            receivedItemIds: z.array(Uuid),
            lastReceivedAt: Timestamp,
          })
          .strict(),
      )
      .max(100),
    exposedRunTotal: z.number().int().min(0),
    quarantinePermitted: z.boolean(),
  })
  .strict()
  .meta({ id: 'KnowledgeQuarantineView' });

/** ADR-0199: `GET /v1/companies/{companyId}/knowledge-quarantines`, newest first (up to 50). */
export const KnowledgeQuarantineList = z
  .object({
    companyId: Uuid,
    items: z
      .array(
        z
          .object({
            id: Uuid,
            knowledgeId: Uuid,
            title: z.string(),
            kind: KnowledgeKind,
            reason: z.string(),
            quarantinedBy: TaskCoordinatorPerson,
            quarantinedAt: Timestamp,
          })
          .strict(),
      )
      .max(50),
  })
  .strict()
  .meta({ id: 'KnowledgeQuarantineList' });

/**
 * ADR-0199: `POST /v1/agent-runs/{runId}/reflection-proposals`. A person proposes a summary of a
 * finished run. It cites exactly the knowledge versions the run received and stays out of shared
 * knowledge until someone promotes it. No model writes proposals.
 */
export const ReflectionProposalCreate = z
  .object({
    title: z.string().trim().min(1).max(300),
    body: z.string().trim().min(1).max(20000),
    classification: Classification.optional(),
  })
  .strict()
  .meta({ id: 'ReflectionProposalCreate' });

/**
 * ADR-0199: `POST /v1/reflection-proposals/{proposalId}/decision` (If-Match on `version`).
 * Promotion re-checks that no cited version is quarantined or derived from quarantined
 * knowledge (`knowledge_quarantined`), then records a summary item derived from the citations.
 */
export const ReflectionProposalDecision = z
  .object({
    decision: z.enum(['promote', 'reject']),
    reason: z.string().trim().min(1).max(1000).optional(),
  })
  .strict()
  .meta({ id: 'ReflectionProposalDecision' });

export const ReflectionProposal = z
  .object({
    id: Uuid,
    companyId: Uuid,
    runId: Uuid,
    title: z.string(),
    body: z.string(),
    classification: Classification,
    state: z.enum(['proposed', 'promoted', 'rejected']),
    version: z.number().int().positive(),
    createdBy: TaskCoordinatorPerson,
    createdAt: Timestamp,
    decidedBy: TaskCoordinatorPerson.nullable(),
    decidedAt: Timestamp.nullable(),
    decisionReason: z.string().nullable(),
    promotedItemId: Uuid.nullable(),
    citations: z.array(
      z
        .object({
          knowledgeId: Uuid,
          title: z.string(),
          kind: KnowledgeKind,
          status: KnowledgeStatus,
          withheld: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'ReflectionProposal' });

/** ADR-0199: `GET /v1/companies/{companyId}/reflection-proposals`, newest first (up to 50). */
export const ReflectionProposalList = z
  .object({ companyId: Uuid, items: z.array(ReflectionProposal).max(50) })
  .strict()
  .meta({ id: 'ReflectionProposalList' });
