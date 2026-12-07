import { describe, expect, it } from 'vitest';
import {
  COWORK_INTENT_MAX,
  CoworkPlanningIntent,
  PlanDraftCreate,
  PlanDraftPinnedBasis,
  PlanDraftPreview,
  PlanDraftPreviewBasis,
  PlanDraftSummary,
} from './planning.js';

/** ADR-0217: the Cowork composer's intent and the preview basis it is drafted against. */
const id = '0b6f2a4e-6f6b-4c8a-9d0e-2f1a3b4c5d6e';
const basis = {
  objectiveVersion: 2,
  projectVersion: 3,
  agentVersion: 1,
  policyVersion: 0,
  execution: 'platform' as const,
  workerPoolId: null,
  routes: ['ollama:qwen3:4b'],
  limits: { maxTotalTokens: 60000, maxCostMicros: 1000000, maxDurationSeconds: 600 },
  token: 'payload.signature',
};

describe('CoworkPlanningIntent', () => {
  it('trims the prompt and bounds it to 1–4000 characters', () => {
    expect(CoworkPlanningIntent.parse({ prompt: '  Ship order history \n' })).toEqual({
      prompt: 'Ship order history',
    });
    expect(CoworkPlanningIntent.safeParse({ prompt: '   ' }).success).toBe(false);
    expect(CoworkPlanningIntent.safeParse({ prompt: 'x'.repeat(COWORK_INTENT_MAX) }).success).toBe(
      true,
    );
    expect(
      CoworkPlanningIntent.safeParse({ prompt: 'x'.repeat(COWORK_INTENT_MAX + 1) }).success,
    ).toBe(false);
    expect(CoworkPlanningIntent.safeParse({ prompt: 'ok', folder: '/tmp' }).success).toBe(false);
  });
});

describe('PlanDraftCreate', () => {
  const legacy = { projectId: id, agentId: id };

  it('keeps the objective-page payloads valid', () => {
    expect(PlanDraftCreate.safeParse(legacy).success).toBe(true);
    expect(PlanDraftCreate.safeParse({ ...legacy, requirementIds: [id] }).success).toBe(true);
  });

  it('accepts a Cowork intent with its basis, and keeps requirement limits', () => {
    expect(
      PlanDraftCreate.safeParse({ ...legacy, intent: { prompt: 'Plan it' }, basis }).success,
    ).toBe(true);
    expect(
      PlanDraftCreate.safeParse({
        ...legacy,
        intent: { prompt: 'Plan it' },
        basis,
        requirementIds: Array.from({ length: 51 }, () => id),
      }).success,
    ).toBe(false);
  });

  it('leaves a missing basis to the API (428), but never a basis without intent', () => {
    expect(PlanDraftCreate.safeParse({ ...legacy, intent: { prompt: 'Plan it' } }).success).toBe(
      true,
    );
    const r = PlanDraftCreate.safeParse({ ...legacy, basis });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual(['basis']);
  });

  it('is strict: no folder or model overrides', () => {
    expect(
      PlanDraftCreate.safeParse({
        ...legacy,
        intent: { prompt: 'Plan it' },
        basis,
        modelRoute: 'x',
      }).success,
    ).toBe(false);
  });
});

describe('PlanDraftPreviewBasis', () => {
  it('represents the default execution policy as version 0', () => {
    expect(PlanDraftPreviewBasis.safeParse(basis).success).toBe(true);
    expect(PlanDraftPreviewBasis.safeParse({ ...basis, policyVersion: -1 }).success).toBe(false);
    expect(PlanDraftPreviewBasis.safeParse({ ...basis, objectiveVersion: 0 }).success).toBe(false);
  });

  it('needs at least one route and the signature; is strict', () => {
    expect(PlanDraftPreviewBasis.safeParse({ ...basis, routes: [] }).success).toBe(false);
    const unsigned: Partial<typeof basis> = { ...basis };
    delete unsigned.token;
    expect(PlanDraftPreviewBasis.safeParse(unsigned).success).toBe(false);
    expect(PlanDraftPinnedBasis.safeParse(unsigned).success).toBe(true);
    expect(PlanDraftPinnedBasis.safeParse(basis).success).toBe(false);
  });
});

describe('PlanDraftPreview and the draft projections', () => {
  const preview = {
    objectiveId: id,
    objectiveVersion: 2,
    projectId: id,
    agentId: id,
    agentVersion: 1,
    execution: 'platform',
    workerPool: null,
    routes: [{ route: 'ollama:qwen3:4b', state: 'usable', note: null }],
    eligible: true,
    blocking: null,
  };

  it('decodes an earlier preview shape with the new fields absent', () => {
    const p = PlanDraftPreview.parse(preview);
    expect(p.basis).toBeNull();
    expect(p.policyVersion).toBeNull();
  });

  it('carries the basis, ceilings and project spend of an eligible verdict', () => {
    const p = PlanDraftPreview.parse({
      ...preview,
      projectVersion: 3,
      policyVersion: 0,
      limits: basis.limits,
      projectSpend: { month: '2026-12', limitMicros: 25_000_000, remainingMicros: 25_000_000 },
      basis,
    });
    expect(p.basis?.policyVersion).toBe(0);
  });

  it('a legacy draft summary has no intent and no basis', () => {
    const summary = {
      id,
      companyId: id,
      objectiveId: id,
      objectiveVersion: 1,
      projectId: id,
      projectName: 'Commerce',
      agentId: id,
      agentVersion: 1,
      plannerName: 'Ada',
      status: 'ready',
      planningRunId: id,
      modelRoutes: ['ollama:qwen3:4b'],
      modelRoute: null,
      limits: basis.limits,
      usage: { promptTokens: 0, completionTokens: 0, costMicros: 0 },
      usageMeasured: true,
      failureReason: null,
      dispatchDeadline: null,
      dispatch: null,
      cancellation: null,
      createdBy: id,
      version: 1,
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
      generatedAt: null,
      appliedAt: null,
      appliedBy: null,
      retryOf: null,
      replacedBy: null,
      taskCount: 0,
    };
    const s = PlanDraftSummary.parse(summary);
    expect(s.coworkIntent).toBeNull();
    expect(s.previewBasis).toBeNull();
    const pinned: Partial<typeof basis> = { ...basis };
    delete pinned.token;
    expect(
      PlanDraftSummary.parse({
        ...summary,
        coworkIntent: { prompt: 'Plan it' },
        previewBasis: pinned,
      }).coworkIntent,
    ).toEqual({ prompt: 'Plan it' });
  });
});
