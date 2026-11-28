import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { ImpactCheckStaleReason, ImpactVersionResult } from './engineering.js';

/**
 * Contract evidence before a protected pull request merge (ADR-0063): an opt-in repository
 * policy, the evidence state of a pull request (or of a merge approval bound to a check), and
 * an audited exception for one non-clean impact check.
 */

/** A repository's merge policy. Version 0 (no stored policy) means every option is off. */
export const RepositoryMergePolicy = z
  .object({
    repositoryId: Uuid,
    /** A pull_request.merge approval binds a fresh impact check, re-checked at decision and execution. */
    requireContractEvidence: z.boolean(),
    /** Interfaces whose registered contract source is in this repository (at most 25 are checked). */
    registeredContracts: z.number().int().min(0),
    version: z.number().int().min(0),
    updatedBy: Uuid.nullable(),
    updatedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'RepositoryMergePolicy' });

export const RepositoryMergePolicyUpdate = z
  .object({ requireContractEvidence: z.boolean() })
  .strict()
  .meta({ id: 'RepositoryMergePolicyUpdate' });

/** Record an exception for one exact impact check whose result is not clean. */
export const ContractEvidenceExceptionCreate = z
  .object({ reason: z.string().trim().min(1).max(2000) })
  .strict()
  .meta({ id: 'ContractEvidenceExceptionCreate' });

export const ContractEvidenceException = z
  .object({
    id: Uuid,
    pullRequestId: Uuid,
    checkId: Uuid,
    /** The head and worst outcome of the check, as the check recorded them. */
    headSha: z.string(),
    compatibility: z.enum(['potentially_breaking', 'breaking', 'unknown']),
    reason: z.string(),
    recordedBy: Uuid,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ContractEvidenceException' });

/**
 * not_required: the repository's policy is off. missing: no impact check (or, for an approval,
 * none was bound). stale: the head, interfaces, baselines or registered consumers changed since
 * the check. clean: the check is complete and compatible (or there is nothing to check).
 * exception_required: the check is breaking, potentially breaking or unknown and no exception
 * was recorded for it. excepted: an exception was recorded for that exact check.
 */
export const ContractEvidenceState = z.enum([
  'not_required',
  'missing',
  'stale',
  'clean',
  'exception_required',
  'excepted',
]);

export const ContractEvidence = z
  .object({
    pullRequestId: Uuid,
    repositoryId: Uuid,
    /** The repository requires contract evidence for merge. */
    required: z.boolean(),
    state: ContractEvidenceState,
    /** The check the state describes: the latest one, or the one an approval is bound to. */
    check: z
      .object({
        id: Uuid,
        headSha: z.string(),
        status: z.enum(['complete', 'partial', 'no_interfaces']),
        compatibility: z
          .enum(['compatible', 'potentially_breaking', 'breaking', 'unknown'])
          .nullable(),
        createdAt: Timestamp,
        /**
         * Per-version results the check recorded and the binding digest covers (ADR-0066);
         * null on a check recorded before them, which is stale for a protected merge.
         */
        versions: z
          .array(ImpactVersionResult.extend({ interfaceName: z.string() }).strict())
          .nullable(),
      })
      .strict()
      .nullable(),
    staleReasons: z.array(ImpactCheckStaleReason),
    exception: ContractEvidenceException.nullable(),
    /** The caller may record an exception now (owner or admin, fresh non-clean check, none yet). */
    canRecordException: z.boolean(),
  })
  .strict()
  .meta({ id: 'ContractEvidence' });
