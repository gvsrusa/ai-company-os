import { describe, expect, it } from 'vitest';
import {
  ImageProductionConfirm,
  ImageProductionRequest,
  ImageProductionSpec,
  ImageReaderReceiptCreate,
  ProductionJobList,
} from './index.js';

const id = () => crypto.randomUUID();
const digest = `sha256:${'a'.repeat(64)}`;

const processSpec = {
  operation: 'process',
  instruction: null,
  masks: [],
  process: { crop: { x: 0, y: 0, width: 32, height: 24 }, resize: null },
  output: { format: 'png', quality: null },
  generate: null,
  model: null,
  consent: [],
  spend: null,
  expected: { width: 32, height: 24 },
};
const request = {
  criterion: { position: 0, criterion: 'Logo is cropped', taskVersion: 3 },
  inputs: [{ evidenceId: id() }, { evidenceId: id() }],
  agentId: id(),
  skillKey: null,
  location: 'platform_network_denied',
  limits: null,
  image: processSpec,
};
const editSpec = {
  operation: 'edit',
  instruction: 'Remove the background',
  masks: [{ input: 0, mask: 1 }],
  process: null,
  output: { format: 'png', quality: null },
  generate: null,
  model: { routeId: id() },
  consent: [
    { input: 0, consentSha256: digest },
    { input: 1, consentSha256: digest },
  ],
  spend: { perImageMaxMicros: 40_000, batchMaxMicros: 80_000 },
  expected: null,
};

describe('image production contracts (23b, ADR-0238 addendum)', () => {
  it('accepts a processing batch and refuses unknown fields and duplicate inputs', () => {
    expect(ImageProductionRequest.safeParse(request).success).toBe(true);
    expect(ImageProductionRequest.safeParse({ ...request, tenantId: id() }).success).toBe(false);
    const same = id();
    expect(
      ImageProductionRequest.safeParse({
        ...request,
        inputs: [{ evidenceId: same }, { evidenceId: same }],
      }).success,
    ).toBe(false);
    expect(
      ImageProductionRequest.safeParse({ ...request, inputs: Array(5).fill({ evidenceId: id() }) })
        .success,
    ).toBe(false);
  });

  it('keeps each operation to its own fields', () => {
    const bad = (over: Record<string, unknown>) =>
      ImageProductionSpec.safeParse({ ...processSpec, ...over }).success;
    expect(bad({ instruction: 'make it blue' })).toBe(false);
    expect(bad({ spend: { perImageMaxMicros: 1, batchMaxMicros: 1 } })).toBe(false);
    expect(bad({ consent: [{ input: 0, consentSha256: digest }] })).toBe(false);
    expect(bad({ output: { format: 'jpeg', quality: null } })).toBe(false);
    expect(bad({ output: { format: 'png', quality: 80 } })).toBe(false);
    expect(bad({ output: { format: 'webp', quality: null } })).toBe(false);
    expect(bad({ output: { format: 'jpeg', quality: 85 } })).toBe(true);
    expect(bad({ process: { crop: null, resize: { width: 0, height: 10, fit: 'inside' } } })).toBe(
      false,
    );
  });

  it('requires consent for every input and a spend bound for model operations', () => {
    const edit = { ...request, image: editSpec };
    expect(ImageProductionRequest.safeParse(edit).success).toBe(true);
    expect(
      ImageProductionRequest.safeParse({ ...edit, image: { ...editSpec, consent: [] } }).success,
    ).toBe(false);
    expect(
      ImageProductionRequest.safeParse({
        ...edit,
        image: { ...editSpec, spend: { perImageMaxMicros: 50, batchMaxMicros: 10 } },
      }).success,
    ).toBe(false);
    expect(
      ImageProductionRequest.safeParse({
        ...edit,
        image: { ...editSpec, masks: [{ input: 0, mask: 0 }] },
      }).success,
    ).toBe(false);
    expect(
      ImageProductionSpec.safeParse({
        ...editSpec,
        operation: 'recognize',
        masks: [],
        output: null,
      }).success,
    ).toBe(true);
  });

  it('confirms with the preview digest only', () => {
    expect(ImageProductionConfirm.safeParse({ ...request, previewSha256: digest }).success).toBe(
      true,
    );
    expect(ImageProductionConfirm.safeParse(request).success).toBe(false);
    expect(ImageProductionRequest.safeParse({ ...request, previewSha256: digest }).success).toBe(
      false,
    );
  });

  it('records an open/render observation bound to one output', () => {
    const body = {
      outputId: id(),
      outputSha256: digest,
      reader: { name: 'Preview', version: '11.0' },
      operation: 'open_render',
      observed: { format: 'png', width: 32, height: 24 },
      losses: [],
    };
    expect(ImageReaderReceiptCreate.safeParse(body).success).toBe(true);
    expect(ImageReaderReceiptCreate.safeParse({ ...body, operation: 'edit_reopen' }).success).toBe(
      false,
    );
    expect(ImageReaderReceiptCreate.safeParse({ ...body, recalculated: {} }).success).toBe(false);
  });

  it('lists jobs of any format', () => {
    expect(ProductionJobList.safeParse({ items: [] }).success).toBe(true);
    expect(ProductionJobList.safeParse({ items: [{ format: 'image' }] }).success).toBe(false);
  });
});
