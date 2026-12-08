import { z } from 'zod';
import { DeckProduction } from './deck-production.js';
import { Timestamp, Uuid } from './common.js';
import { ConversionProduction } from './conversion-production.js';
import {
  ARTIFACT_PRODUCTION_LOCATIONS,
  ARTIFACT_PRODUCTION_STATES,
  ArtifactProduction,
  ArtifactProductionInput,
} from './artifact-production.js';
import { WordProduction } from './word-production.js';

/**
 * Cowork 23b (ADR-0238 addendum): the image extension of the shared production job.
 *
 * The request is the shared 23a request with `image` in place of `spreadsheet`. Four operations
 * are specified. Only `process` (crop, resize and re-encode up to four pinned PNG/JPEG images on
 * the platform, network-denied, no model call) has a qualified producer and an independent
 * validator. `generate`, `edit` and `recognize` need a model route that takes or returns image
 * bytes; none is qualified in this build, so they are listed as unavailable by
 * `GET …/artifact-productions/image-operations` and a request for one is refused (409
 * `artifact_production_route_unqualified`) after its reviewed values resolve, with nothing
 * reserved, sent or charged. Their request fields (instruction, masks, route, per-input consent,
 * per-image and batch maximum) are specified so a later qualified route keeps the same shape.
 *
 * Every produced item is an identified output (role `image`, key `item-N`) with its source
 * digest, lineage, stated losses, its own validation and its own independent-reader receipts.
 * A batch is all-or-nothing: if one item cannot be produced, nothing is kept and the failure
 * names the item. Validated images are offered as task evidence; producing them accepts nothing,
 * and as `production_image` artifacts they never count as product screenshots.
 */

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Build = z.string().regex(/^[a-z0-9][a-z0-9._@/-]{0,99}$/);
const Side = z.number().int().min(1).max(8192);

export const IMAGE_OPERATIONS = ['process', 'generate', 'edit', 'recognize'] as const;
export const IMAGE_OUTPUT_FORMATS = ['png', 'jpeg'] as const;
export const IMAGE_FITS = ['exact', 'inside'] as const;
export const IMAGE_PRODUCTION_LIMITS_MAX = {
  maxInputBytes: 5_242_880,
  maxPixels: 16_777_216,
  maxOutputBytes: 5_242_880,
  timeoutSeconds: 60,
} as const;
/** What an output can lose against its source, stated with every output. */
export const IMAGE_LOSSES = [
  'exif_removed',
  'color_profile_removed',
  'bit_depth_reduced',
  'alpha_dropped',
  'resampled',
  'lossy_compression',
] as const;
/** Validator check identifiers, in the order they run. */
export const IMAGE_CHECKS = [
  'source_digest',
  'decoded_independently',
  'format',
  'dimensions',
  'pixels',
  'metadata_removed',
  'output_bytes',
] as const;
/** Why an attempt kept nothing (`failure.reason`). */
export const IMAGE_PRODUCTION_FAILURES = [
  'unsupported_input',
  'invalid_image',
  'invalid_crop',
  'exceeds_limits',
  'input_changed',
  'task_closed',
  'timed_out',
  'producer_error',
] as const;
/** Codes for an operation with no qualified route (`operations[].code`, problem `(reason)`). */
export const IMAGE_UNAVAILABLE_CODES = [
  'image_generation_unavailable',
  'image_edit_unavailable',
  'image_recognition_unavailable',
] as const;

export const ImageProductionLimits = z
  .object({
    maxInputBytes: z.number().int().min(1).max(IMAGE_PRODUCTION_LIMITS_MAX.maxInputBytes),
    maxPixels: z.number().int().min(1).max(IMAGE_PRODUCTION_LIMITS_MAX.maxPixels),
    maxOutputBytes: z.number().int().min(1024).max(IMAGE_PRODUCTION_LIMITS_MAX.maxOutputBytes),
    timeoutSeconds: z.number().int().min(1).max(IMAGE_PRODUCTION_LIMITS_MAX.timeoutSeconds),
  })
  .strict();

const Dims = z.object({ width: Side, height: Side }).strict();

/**
 * The image extension. `process` takes `process` and `output`; the model operations take an
 * instruction, a route, consent for every input and a spend bound (micros) per image and for the
 * whole batch, with masks for `edit` and a size and count for `generate`. `expected` is the size
 * the person expects each output to have; the validator compares it.
 */
export const ImageProductionSpec = z
  .object({
    operation: z.enum(IMAGE_OPERATIONS),
    instruction: z.string().trim().min(1).max(4000).nullable(),
    /** `edit`: which pinned input masks which (indexes into `inputs`). */
    masks: z
      .array(
        z
          .object({ input: z.number().int().min(0).max(3), mask: z.number().int().min(0).max(3) })
          .strict(),
      )
      .max(2),
    process: z
      .object({
        crop: z
          .object({
            x: z.number().int().min(0).max(8191),
            y: z.number().int().min(0).max(8191),
            width: Side,
            height: Side,
          })
          .strict()
          .nullable(),
        resize: z
          .object({ width: Side, height: Side, fit: z.enum(IMAGE_FITS) })
          .strict()
          .nullable(),
      })
      .strict()
      .nullable(),
    output: z
      .object({
        format: z.enum(IMAGE_OUTPUT_FORMATS),
        /** JPEG only (50–100); null for PNG. */
        quality: z.number().int().min(50).max(100).nullable(),
      })
      .strict()
      .nullable(),
    generate: z
      .object({ width: Side, height: Side, count: z.number().int().min(1).max(4) })
      .strict()
      .nullable(),
    model: z.object({ routeId: Uuid }).strict().nullable(),
    /** One consent per input sent to a model: the digest of the destination the person reviewed. */
    consent: z
      .array(z.object({ input: z.number().int().min(0).max(3), consentSha256: Sha256 }).strict())
      .max(4),
    spend: z
      .object({
        perImageMaxMicros: z.number().int().min(1),
        batchMaxMicros: z.number().int().min(1).max(100_000_000),
      })
      .strict()
      .nullable(),
    expected: Dims.nullable(),
  })
  .strict()
  .superRefine((s, ctx) => {
    const bad = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: path.split('.'), message });
    const model = s.operation !== 'process';
    if (model !== (s.instruction !== null))
      bad('instruction', model ? 'Describe the request.' : 'Processing takes no instruction.');
    if ((s.operation === 'process') !== (s.process !== null))
      bad('process', 'Only processing takes crop and resize steps.');
    if ((s.operation === 'recognize') !== (s.output === null))
      bad('output', s.operation === 'recognize' ? 'Recognition returns text.' : 'Choose a format.');
    if (s.output && (s.output.format === 'jpeg') !== (s.output.quality !== null))
      bad('output.quality', 'JPEG takes a quality; PNG takes none.');
    if ((s.operation === 'generate') !== (s.generate !== null))
      bad('generate', 'Only generation takes a size and count.');
    if (s.operation !== 'edit' && s.masks.length > 0) bad('masks', 'Only edits take masks.');
    if (model !== (s.model !== null)) bad('model', 'Only model operations name a route.');
    if (model !== (s.spend !== null)) bad('spend', 'Only model operations are charged.');
    if (!model && s.consent.length > 0)
      bad('consent', 'Processing sends nothing off the platform.');
    if (s.spend && s.spend.batchMaxMicros < s.spend.perImageMaxMicros)
      bad('spend.batchMaxMicros', 'The batch maximum covers at least one image.');
    if (s.operation === 'recognize' && s.expected) bad('expected', 'Recognition returns text.');
  });

const ImageRequestFields = z
  .object({
    criterion: z
      .object({
        position: z.number().int().min(0).max(99),
        criterion: z.string().min(1).max(2000),
        taskVersion: z.number().int().positive(),
      })
      .strict(),
    /** Pinned input images, each the criterion's evidence; one output per input. */
    inputs: z
      .array(z.object({ evidenceId: Uuid }).strict())
      .min(1)
      .max(4),
    agentId: Uuid,
    skillKey: z
      .string()
      .regex(/^[a-z][a-z0-9-]{1,62}$/)
      .nullable(),
    location: z.enum(ARTIFACT_PRODUCTION_LOCATIONS),
    limits: ImageProductionLimits.partial().strict().nullable(),
    image: ImageProductionSpec,
  })
  .strict();

function requestRules(r: z.infer<typeof ImageRequestFields>, ctx: z.RefinementCtx) {
  const ids = r.inputs.map((i) => i.evidenceId.toLowerCase());
  if (new Set(ids).size !== ids.length)
    ctx.addIssue({ code: 'custom', path: ['inputs'], message: 'Each input appears once.' });
  const n = r.inputs.length;
  if (r.image.masks.some((m) => m.input >= n || m.mask >= n || m.input === m.mask))
    ctx.addIssue({ code: 'custom', path: ['image', 'masks'], message: 'Name two pinned inputs.' });
  const consented = new Set(r.image.consent.map((c) => c.input));
  if (
    r.image.operation !== 'process' &&
    (consented.size !== n || r.image.consent.length !== n || [...consented].some((i) => i >= n))
  )
    ctx.addIssue({
      code: 'custom',
      path: ['image', 'consent'],
      message: 'Give consent once for every input sent to the model.',
    });
}

/** Preview body (POST …/artifact-productions/preview) for an image job. */
export const ImageProductionRequest = ImageRequestFields.superRefine(requestRules);

/** Confirm body (POST …/artifact-productions, Idempotency-Key): the request and its digest. */
export const ImageProductionConfirm = ImageRequestFields.extend({ previewSha256: Sha256 })
  .strict()
  .superRefine(requestRules);

const Employee = z.object({ id: Uuid, name: z.string() }).strict();
const Skill = z.object({ key: z.string(), versionId: Uuid.nullable() }).strict();
const Producer = z.object({ build: Build, library: z.string() }).strict();
const Validator = z.object({ build: Build, decoder: z.string() }).strict();
const Format = z.enum(IMAGE_OUTPUT_FORMATS);

/** Everything the person reviews before "Produce images", digested into `previewSha256`. */
export const ImageProductionPreview = z
  .object({
    taskId: Uuid,
    taskTitle: z.string(),
    taskVersion: z.number().int().positive(),
    criterion: z.object({ position: z.number().int(), text: z.string() }).strict(),
    format: z.literal('image'),
    operation: z.literal('process'),
    inputs: z.array(
      ArtifactProductionInput.extend({
        image: z.object({ format: Format, width: Side, height: Side }).strict(),
      }).strict(),
    ),
    employee: Employee,
    skill: Skill.nullable(),
    location: z.literal('platform_network_denied'),
    producer: Producer,
    validator: Validator,
    limits: ImageProductionLimits,
    image: ImageProductionSpec,
    /** Per input, the output it becomes and what it loses. */
    items: z.array(
      z
        .object({
          input: z.number().int().min(0),
          output: z
            .object({
              format: Format,
              mime: z.enum(['image/png', 'image/jpeg']),
              width: Side,
              height: Side,
            })
            .strict(),
          losses: z.array(z.enum(IMAGE_LOSSES)),
        })
        .strict(),
    ),
    destination: z
      .object({ location: z.literal('platform_network_denied'), detail: z.string() })
      .strict(),
    /** The maximum charge: zero, because processing calls no model. */
    charge: z
      .object({
        route: z.null(),
        estimateMicros: z.literal(0),
        perImageMaxMicros: z.literal(0),
        batchMaxMicros: z.literal(0),
        detail: z.string(),
      })
      .strict(),
    checks: z.array(z.object({ id: z.enum(IMAGE_CHECKS), label: z.string() }).strict()),
    steps: z.array(z.string()),
    previewSha256: Sha256,
  })
  .strict();

/** GET …/artifact-productions/image-operations: which operations have a qualified route. */
export const ImageProductionOperations = z
  .object({
    operations: z.array(
      z
        .object({
          operation: z.enum(IMAGE_OPERATIONS),
          state: z.enum(['available', 'unavailable']),
          code: z.enum(IMAGE_UNAVAILABLE_CODES).nullable(),
          reason: z.string().nullable(),
          location: z.literal('platform_network_denied').nullable(),
          producer: Producer.nullable(),
          validator: Validator.nullable(),
          maxChargeMicros: z.number().int().nonnegative().nullable(),
        })
        .strict(),
    ),
  })
  .strict();

export const ImageProductionCheck = z
  .object({
    id: z.enum(IMAGE_CHECKS),
    outcome: z.enum(['passed', 'failed']),
    detail: z.string(),
  })
  .strict();

export const ImageReaderReceipt = z
  .object({
    id: Uuid,
    reader: z.string(),
    readerVersion: z.string(),
    outputSha256: Sha256,
    operation: z.literal('open_render'),
    outcome: z.enum(['passed', 'failed']),
    mismatches: z.array(z.string()),
    observed: z.object({ format: Format, width: Side, height: Side }).strict(),
    losses: z.array(z.string()),
    recordedBy: Uuid,
    recordedAt: Timestamp,
  })
  .strict();

const NoCharge = z.object({ micros: z.literal(0), route: z.null() }).strict();

export const ImageProductionItem = z
  .object({
    input: z.number().int().min(0),
    sourceSha256: Sha256,
    /** `pending` until the batch finishes; `not_produced` when the batch kept nothing. */
    state: z.enum(['pending', 'validated', 'validation_failed', 'not_produced']),
    output: z
      .object({
        id: Uuid,
        role: z.literal('image'),
        ordinal: z.number().int().min(0),
        key: z.string().nullable(),
        sha256: Sha256,
        bytes: z.number().int().positive(),
        mime: z.enum(['image/png', 'image/jpeg']),
        producerBuild: Build,
        losses: z.array(z.enum(IMAGE_LOSSES)),
        width: Side,
        height: Side,
        /** Derivative lineage: the exact source and the steps applied to it. */
        lineage: z
          .object({
            sourceSha256: Sha256,
            operation: z.enum(IMAGE_OPERATIONS),
            steps: z.array(z.string()),
          })
          .strict(),
        attempt: z.number().int().positive(),
        createdAt: Timestamp,
      })
      .strict()
      .nullable(),
    validation: z
      .object({
        validatorBuild: Build,
        outcome: z.enum(['passed', 'failed']),
        checks: z.array(ImageProductionCheck),
        expected: z
          .object({ width: Side, height: Side, format: Format, sourceSha256: Sha256 })
          .strict()
          .nullable(),
        outputSha256: Sha256,
        createdAt: Timestamp,
      })
      .strict()
      .nullable(),
    readerReceipts: z.array(ImageReaderReceipt),
    /** A passed reader receipt exists for this item's delivered digest. */
    independentlyAccepted: z.boolean(),
    /** The task evidence offering this image for citation; null unless the batch validated. */
    evidenceId: Uuid.nullable(),
    charge: NoCharge,
  })
  .strict();

export const ImageProduction = z
  .object({
    id: Uuid,
    taskId: Uuid,
    taskVersion: z.number().int().positive(),
    criterion: z.object({ position: z.number().int(), text: z.string() }).strict(),
    format: z.literal('image'),
    operation: z.enum(IMAGE_OPERATIONS),
    employee: Employee,
    skill: Skill.nullable(),
    location: z.enum(ARTIFACT_PRODUCTION_LOCATIONS),
    producer: Producer,
    validator: Validator,
    limits: ImageProductionLimits,
    image: ImageProductionSpec,
    previewSha256: Sha256,
    state: z.enum(ARTIFACT_PRODUCTION_STATES),
    attempt: z.number().int().nonnegative(),
    failure: z
      .object({ reason: z.enum(IMAGE_PRODUCTION_FAILURES), detail: z.string().nullable() })
      .strict()
      .nullable(),
    inputs: z.array(ArtifactProductionInput),
    attempts: z.array(
      z
        .object({
          attempt: z.number().int().positive(),
          leasedAt: Timestamp,
          leaseExpiresAt: Timestamp,
          inputsRehashed: z.boolean(),
          outcome: z.enum(['completed', 'failed', 'lost', 'superseded']).nullable(),
          finishedAt: Timestamp.nullable(),
        })
        .strict(),
    ),
    items: z.array(ImageProductionItem),
    /** Spend for the whole batch, including outstanding holds: zero without a model call. */
    charge: z
      .object({ micros: z.literal(0), heldMicros: z.literal(0), detail: z.string() })
      .strict(),
    /** Every item has a passed reader receipt for its delivered digest. */
    independentlyAccepted: z.boolean(),
    createdAt: Timestamp,
    completedAt: Timestamp.nullable(),
  })
  .strict();

/** Body of POST …/reader-receipts for one image: what an independent image reader showed. */
export const ImageReaderReceiptCreate = z
  .object({
    outputId: Uuid,
    outputSha256: Sha256,
    reader: z
      .object({ name: z.string().min(1).max(100), version: z.string().min(1).max(100) })
      .strict(),
    operation: z.literal('open_render'),
    observed: z.object({ format: Format, width: Side, height: Side }).strict(),
    /** What the reader noticed was lost (free text, stated by the person). */
    losses: z.array(z.string().min(1).max(200)).max(20),
  })
  .strict();

/** A production job of any format (the shared list and job routes return either). */
export const ProductionJob = z.union([
  ArtifactProduction,
  ImageProduction,
  WordProduction,
  DeckProduction,
  ConversionProduction,
]);
export const ProductionJobList = z.object({ items: z.array(ProductionJob) }).strict();
