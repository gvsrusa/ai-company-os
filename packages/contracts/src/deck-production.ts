import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import {
  ARTIFACT_PRODUCTION_LOCATIONS,
  ARTIFACT_PRODUCTION_STATES,
  ArtifactProduction,
  ArtifactProductionInput,
} from './artifact-production.js';

/**
 * Cowork 23d (ADR-0238 addendum): editable presentation decks on the shared 23a production job.
 *
 * A deck request is the 23a request with a `deck` member in place of `spreadsheet`: ordered slides
 * of editable text, named shapes and native charts, optional pinned images, and requested Morph
 * transitions. The job's format is `pptx` and its output role `deck`. Every feature is qualified
 * on its own (`DECK_FEATURES`): the deck and pitch order are validated and edit/reopen-checked;
 * Morph is written and structurally validated, but its playback counts only from a reader receipt
 * naming a Morph-capable reader (none runs on the platform); 3D is unsupported and refused (409
 * `artifact_production_route_unqualified`) before anything is queued.
 */

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Build = z.string().regex(/^[a-z0-9][a-z0-9._@/-]{0,99}$/);
const Decimal = z.string().regex(/^-?\d{1,15}(\.\d{1,6})?$/);
const Key = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
/** Text a slide carries as typed: no control characters. */
const Text = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((s) => !/\p{Cc}/u.test(s), 'Control characters are not allowed.');

export const DECK_PROFILES = ['presentation', 'pitch', 'morph', 'morph_3d'] as const;
/** The slide keys a pitch deck covers, in this order (other slides may sit between them). */
export const DECK_PITCH_SECTIONS = [
  'problem',
  'solution',
  'market',
  'business-model',
  'team',
  'ask',
] as const;
export const DECK_SHAPE_KINDS = ['rect', 'ellipse', 'round_rect'] as const;
export const DECK_CHART_KINDS = ['column', 'bar', 'pie'] as const;
export const DECK_FEATURES = ['editable_deck', 'pitch_order', 'morph', 'model3d'] as const;
/** `structure_only`: written and checked in the file; playback not observed on the platform. */
export const DECK_AVAILABILITY = ['qualified', 'structure_only', 'unsupported'] as const;
/** Validator check identifiers, in the order they run (only those that apply are listed). */
export const DECK_CHECKS = [
  'archive_safe',
  'package',
  'slide_order',
  'slide_text',
  'editable_objects',
  'charts',
  'media',
  'source_links',
  'pitch_order',
  'transitions',
] as const;
export const DECK_READER_OPERATIONS = ['edit_reopen', 'open_render'] as const;
export const DECK_PRODUCTION_LIMITS_MAX = {
  maxInputBytes: 5_242_880,
  maxOutputBytes: 5_242_880,
  timeoutSeconds: 60,
} as const;

export const DeckShape = z
  .object({
    key: Key.refine((k) => k !== 'title' && k !== 'body', 'Reserved key.'),
    kind: z.enum(DECK_SHAPE_KINDS),
    text: Text(0, 200),
    /** Position and size in percent of the slide's width and height. */
    x: z.number().int().min(0).max(99),
    y: z.number().int().min(0).max(99),
    w: z.number().int().min(1).max(100),
    h: z.number().int().min(1).max(100),
  })
  .strict()
  .refine((s) => s.x + s.w <= 100 && s.y + s.h <= 100, {
    message: 'The shape must lie on the slide.',
    path: ['w'],
  });

export const DeckChart = z
  .object({
    kind: z.enum(DECK_CHART_KINDS),
    title: Text(1, 100),
    categories: z.array(Text(1, 100)).min(1).max(20),
    values: z.array(Decimal).min(1).max(20),
  })
  .strict()
  .refine((c) => c.values.length === c.categories.length, {
    message: 'Give one value per category.',
    path: ['values'],
  });

/** A pinned input placed on a slide (`input` indexes the request's `inputs`). */
export const DeckMedia = z
  .object({ input: z.number().int().min(0).max(3), alt: Text(1, 200) })
  .strict();

export const DeckSlide = z
  .object({
    key: Key,
    title: Text(1, 200),
    bullets: z.array(Text(1, 500)).max(12),
    shapes: z.array(DeckShape).max(8),
    chart: DeckChart.nullable(),
    image: DeckMedia.nullable(),
    /** Part of the contract so a request for it is refused explicitly (3D is unsupported). */
    model3d: DeckMedia.nullable(),
    /** `morph` from the previous slide; it needs a shape with the same key on both. */
    transition: z.literal('morph').nullable(),
    /** The input this slide is drawn from; its digest is recorded in the deck. */
    source: z.number().int().min(0).max(3).nullable(),
  })
  .strict();

export const DeckSpec = z
  .object({
    profile: z.enum(DECK_PROFILES),
    title: Text(1, 200),
    slides: z.array(DeckSlide).min(1).max(30),
  })
  .strict()
  .superRefine((d, ctx) => {
    const keys = d.slides.map((s) => s.key);
    if (new Set(keys).size !== keys.length)
      ctx.addIssue({ code: 'custom', path: ['slides'], message: 'Each slide key appears once.' });
    const morph = d.profile === 'morph' || d.profile === 'morph_3d';
    d.slides.forEach((s, i) => {
      if (s.chart && s.image)
        ctx.addIssue({
          code: 'custom',
          path: ['slides', i, 'chart'],
          message: 'A slide holds a chart or an image, not both.',
        });
      if (s.chart?.kind === 'pie' && s.chart.values.some((v) => v.startsWith('-')))
        ctx.addIssue({
          code: 'custom',
          path: ['slides', i, 'chart', 'values'],
          message: "A pie chart's values are not negative.",
        });
      if (s.transition !== 'morph') return;
      if (!morph)
        ctx.addIssue({
          code: 'custom',
          path: ['slides', i, 'transition'],
          message: 'Choose the Morph profile to request a Morph transition.',
        });
      const prev = new Set((d.slides[i - 1]?.shapes ?? []).map((x) => x.key));
      if (!s.shapes.some((x) => prev.has(x.key)))
        ctx.addIssue({
          code: 'custom',
          path: ['slides', i, 'transition'],
          message: 'Morph needs a shape with the same key on this slide and the previous one.',
        });
    });
    if (morph && !d.slides.some((s) => s.transition === 'morph'))
      ctx.addIssue({
        code: 'custom',
        path: ['profile'],
        message: 'The Morph profile needs a slide with a Morph transition.',
      });
    if (d.profile === 'pitch') {
      let at = 0;
      for (const k of keys) if (k === DECK_PITCH_SECTIONS[at]) at++;
      if (at < DECK_PITCH_SECTIONS.length)
        ctx.addIssue({
          code: 'custom',
          path: ['slides'],
          message: `A pitch deck has slides keyed ${DECK_PITCH_SECTIONS.join(', ')} in this order.`,
        });
    }
  });

export const DeckProductionLimits = z
  .object({
    maxInputBytes: z.number().int().min(1).max(DECK_PRODUCTION_LIMITS_MAX.maxInputBytes),
    maxOutputBytes: z.number().int().min(1024).max(DECK_PRODUCTION_LIMITS_MAX.maxOutputBytes),
    timeoutSeconds: z.number().int().min(1).max(DECK_PRODUCTION_LIMITS_MAX.timeoutSeconds),
  })
  .strict();

/** Preview body (POST …/artifact-productions/preview) for a deck. */
export const DeckProductionRequest = z
  .object({
    criterion: z
      .object({
        position: z.number().int().min(0).max(99),
        criterion: z.string().min(1).max(2000),
        taskVersion: z.number().int().positive(),
      })
      .strict(),
    /** Pinned inputs: images placed on slides and the sources slides are drawn from. */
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
    limits: DeckProductionLimits.partial().strict().nullable(),
    deck: DeckSpec,
  })
  .strict();

export const DeckProductionConfirm = DeckProductionRequest.extend({
  previewSha256: Sha256,
}).strict();

const Employee = z.object({ id: Uuid, name: z.string() }).strict();
const Skill = z.object({ key: z.string(), versionId: Uuid.nullable() }).strict();

export const DeckFeature = z
  .object({
    feature: z.enum(DECK_FEATURES),
    requested: z.boolean(),
    availability: z.enum(DECK_AVAILABILITY),
    detail: z.string(),
  })
  .strict();

export const DeckProductionPreview = z
  .object({
    taskId: Uuid,
    taskTitle: z.string(),
    taskVersion: z.number().int().positive(),
    criterion: z.object({ position: z.number().int(), text: z.string() }).strict(),
    format: z.literal('pptx'),
    profile: z.enum(DECK_PROFILES),
    inputs: z.array(
      ArtifactProductionInput.extend({
        image: z
          .object({
            format: z.enum(['png', 'jpeg']),
            width: z.number().int().positive(),
            height: z.number().int().positive(),
          })
          .strict()
          .nullable(),
      }).strict(),
    ),
    employee: Employee,
    skill: Skill.nullable(),
    location: z.literal('platform_network_denied'),
    producer: z.object({ build: Build, writer: z.string() }).strict(),
    validator: z.object({ build: Build }).strict(),
    limits: DeckProductionLimits,
    deck: DeckSpec,
    /** The slide outline the person reviews before producing. */
    outline: z.array(
      z
        .object({
          position: z.number().int().positive(),
          key: z.string(),
          title: z.string(),
          bullets: z.number().int().nonnegative(),
          shapes: z.array(z.string()),
          chart: z.enum(DECK_CHART_KINDS).nullable(),
          image: z.boolean(),
          transition: z.literal('morph').nullable(),
          source: z.number().int().nullable(),
        })
        .strict(),
    ),
    features: z.array(DeckFeature),
    checks: z.array(z.object({ id: z.enum(DECK_CHECKS), label: z.string() }).strict()),
    previewSha256: Sha256,
  })
  .strict();

const ReaderRef = z.object({ name: z.string(), version: z.string() }).strict();

/** One feature's qualification for the delivered deck: validator check and reader evidence. */
export const DeckQualification = z
  .object({
    feature: z.enum(DECK_FEATURES),
    requested: z.boolean(),
    availability: z.enum(DECK_AVAILABILITY),
    validator: z.enum(['passed', 'failed']).nullable(),
    reader: z
      .object({
        status: z.enum(['not_run', 'observed', 'failed']),
        reader: ReaderRef.nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();

export const DeckEditReopenObservation = z
  .object({
    /** Slide keys in the order the reader listed them on first open. */
    slideOrder: z.array(z.string().max(500)).max(60),
    /** The object edited: `title` or a shape key, on the named slide. */
    edit: z
      .object({
        slide: z.string().max(500),
        object: z.string().max(500),
        text: z.string().min(1).max(500),
      })
      .strict(),
    afterReopen: z
      .object({
        slideOrder: z.array(z.string().max(500)).max(60),
        /** `slide/object` → text the reopened deck shows (`object` is `title` or a shape key). */
        texts: z.record(z.string().max(500), z.string().max(500)),
        /** Slide key → `morph`, `fade` or `none`, as the reopened deck carries it. */
        transitions: z.record(z.string().max(500), z.string().max(500)),
      })
      .strict(),
  })
  .strict();

export const DeckOpenRenderObservation = z
  .object({
    presentationMode: z.boolean(),
    /** Morph slide key → whether the reader showed the Morph animation into it. */
    morphPlayed: z.record(z.string().max(500), z.boolean()),
  })
  .strict();

/** Body of POST …/reader-receipts for a deck job. */
export const DeckReaderReceiptCreate = z.discriminatedUnion('operation', [
  z
    .object({
      outputSha256: Sha256,
      reader: z
        .object({ name: z.string().min(1).max(100), version: z.string().min(1).max(100) })
        .strict(),
      operation: z.literal('edit_reopen'),
      observation: DeckEditReopenObservation,
      losses: z.array(z.string().min(1).max(200)).max(20),
    })
    .strict(),
  z
    .object({
      outputSha256: Sha256,
      reader: z
        .object({ name: z.string().min(1).max(100), version: z.string().min(1).max(100) })
        .strict(),
      operation: z.literal('open_render'),
      observation: DeckOpenRenderObservation,
      losses: z.array(z.string().min(1).max(200)).max(20),
    })
    .strict(),
]);

export const DeckReaderReceipt = z
  .object({
    id: Uuid,
    reader: z.string(),
    readerVersion: z.string(),
    outputSha256: Sha256,
    operation: z.enum(DECK_READER_OPERATIONS),
    outcome: z.enum(['passed', 'failed']),
    mismatches: z.array(z.string()),
    observation: z.record(z.string(), z.unknown()),
    losses: z.array(z.string()),
    recordedBy: Uuid,
    recordedAt: Timestamp,
  })
  .strict();

export const DeckProduction = z
  .object({
    id: Uuid,
    taskId: Uuid,
    taskVersion: z.number().int().positive(),
    criterion: z.object({ position: z.number().int(), text: z.string() }).strict(),
    format: z.literal('pptx'),
    profile: z.enum(DECK_PROFILES),
    employee: Employee,
    skill: Skill.nullable(),
    location: z.enum(ARTIFACT_PRODUCTION_LOCATIONS),
    producer: z.object({ build: Build, writer: z.string() }).strict(),
    validator: z.object({ build: Build }).strict(),
    limits: DeckProductionLimits,
    deck: DeckSpec,
    previewSha256: Sha256,
    state: z.enum(ARTIFACT_PRODUCTION_STATES),
    attempt: z.number().int().nonnegative(),
    failure: z
      .object({
        reason: z.enum([
          'unsupported_input',
          'exceeds_limits',
          'input_changed',
          'timed_out',
          'producer_error',
        ]),
        detail: z.string().nullable(),
      })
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
    outputs: z.array(
      z
        .object({
          role: z.literal('deck'),
          sha256: Sha256,
          bytes: z.number().int().positive(),
          mime: z.literal(
            'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          ),
          producerBuild: Build,
          losses: z.array(z.unknown()),
          attempt: z.number().int().positive(),
          outputKey: z.string().nullable(),
          createdAt: Timestamp,
        })
        .strict(),
    ),
    /** The delivered deck's inventory, as the producer wrote it. */
    summary: z
      .object({
        slides: z.number().int(),
        objects: z.number().int(),
        charts: z.number().int(),
        images: z.number().int(),
        transitions: z.number().int(),
      })
      .strict()
      .nullable(),
    validation: z
      .object({
        validatorBuild: Build,
        outcome: z.enum(['passed', 'failed']),
        checks: z.array(
          z
            .object({
              id: z.enum(DECK_CHECKS),
              outcome: z.enum(['passed', 'failed']),
              detail: z.string(),
            })
            .strict(),
        ),
        /** What the deck must hold, from the spec and the pinned inputs only. */
        expected: z.record(z.string(), z.unknown()).nullable(),
        outputSha256: Sha256,
        createdAt: Timestamp,
      })
      .strict()
      .nullable(),
    readerReceipts: z.array(DeckReaderReceipt),
    qualification: z.array(DeckQualification),
    /**
     * A passed edit/reopen receipt exists for the delivered digest and, when Morph was requested,
     * a passed playback receipt from a reader too.
     */
    independentlyAccepted: z.boolean(),
    evidenceId: Uuid.nullable(),
    createdAt: Timestamp,
    completedAt: Timestamp.nullable(),
  })
  .strict();

/** A task's productions of every format this contract knows (the list route returns them all). */
export const AnyArtifactProduction = z.union([ArtifactProduction, DeckProduction]);
export const AnyArtifactProductionList = z
  .object({ items: z.array(AnyArtifactProduction) })
  .strict();
