import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import {
  ArtifactProduction,
  ArtifactProductionInput,
  ArtifactProductionLimits,
  ArtifactProductionRequest,
} from './artifact-production.js';

/**
 * Cowork 23e (ADR-0238 addendum): Markdown, PDF and explicitly qualified editable conversions,
 * on the shared artifact-production job (format `conversion`).
 *
 * Each source → target pair is its own profile with its own availability. Only the pairs marked
 * `available` run; anything else is refused (409 `artifact_production_route_unqualified`) rather
 * than approximated. The preview states every loss per element, and which requested preservations
 * those losses break; the job records the losses actually made, the validator's measured
 * fidelity and independent-reader receipts bound to the delivered digest. A passed validation
 * offers the output as task evidence; it never accepts the task.
 */

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Build = z.string().regex(/^[a-z0-9][a-z0-9._@/-]{0,99}$/);

export const MARKDOWN_MIME = 'text/markdown; charset=utf-8';
export const PDF_MIME = 'application/pdf';

export const CONVERSION_PROFILES = ['markdown_to_pdf', 'pdf_to_markdown', 'markdown_to_docx'] as const;
export type ConversionProfileName = (typeof CONVERSION_PROFILES)[number];

/**
 * The catalog of profiles as qualified on this platform. `available` runs network-denied in the
 * API; `unavailable` is refused with its reason (nothing runs anywhere instead).
 */
export const CONVERSION_PROFILE_CATALOG: Record<
  ConversionProfileName,
  {
    label: string;
    sourceMime: string;
    targetRole: 'pdf' | 'markdown' | 'document';
    status: 'available' | 'unavailable';
    note: string;
  }
> = {
  markdown_to_pdf: {
    label: 'Markdown → PDF',
    sourceMime: MARKDOWN_MIME,
    targetRole: 'pdf',
    status: 'available',
    note: 'Laid out in the standard PDF faces. Images are not fetched; characters outside Windows-1252 have no glyph. Both are stated as losses.',
  },
  pdf_to_markdown: {
    label: 'PDF → Markdown (text-bearing)',
    sourceMime: PDF_MIME,
    targetRole: 'markdown',
    status: 'available',
    note: 'Text in content order, headings from the outline, link targets per page. Layout, tables and images are lost. Scanned PDFs need OCR, which is not qualified.',
  },
  markdown_to_docx: {
    label: 'Markdown → editable DOCX',
    sourceMime: MARKDOWN_MIME,
    targetRole: 'document',
    status: 'unavailable',
    note: 'Needs the Word writer (23c) and its own independent edit/reopen qualification.',
  },
};

/** Validator check identifiers, in the order they run. */
export const CONVERSION_CHECKS = [
  'input_safe',
  'output_opens',
  'no_active_content',
  'bounds',
  'text_order',
  'headings',
  'links',
  'tables',
  'images',
] as const;

/** Why a conversion produced nothing (`failure.reason`, or `errors[0].message` on a 409). */
export const CONVERSION_FAILURES = [
  'unsupported_input',
  'invalid_encoding',
  'encrypted_input',
  'active_content',
  'image_only_pdf',
  'exceeds_limits',
  'input_changed',
  'timed_out',
  'producer_error',
] as const;

/** Kinds of stated loss, per element. */
export const CONVERSION_LOSS_KINDS = [
  'missing_glyph',
  'image_not_embedded',
  'raw_html_dropped',
  'link_not_annotated',
  'layout_not_preserved',
  'page_breaks_dropped',
  'table_structure_not_detected',
  'heading_level_approximate',
  'link_position_approximate',
  'image_dropped',
  'text_loss',
] as const;

export const ConversionLoss = z
  .object({
    kind: z.enum(CONVERSION_LOSS_KINDS),
    /** e.g. `paragraph 4`, `table 1`, `page 2` or `document`. */
    element: z.string().min(1).max(100),
    detail: z.string(),
  })
  .strict();

/** The conversion extension of a production request. */
export const ConversionSpec = z
  .object({
    profile: z.enum(CONVERSION_PROFILES),
    sourceMime: z.enum([MARKDOWN_MIME, PDF_MIME]),
    /** `utf-8` for a Markdown source; null for a PDF. */
    encoding: z.literal('utf-8').nullable(),
    /** The PDF title; null uses the first heading. */
    title: z
      .string()
      .min(1)
      .max(200)
      .refine((s) => s.trim() === s, 'No surrounding spaces.')
      .nullable(),
    bounds: z
      .object({
        maxPages: z.number().int().min(1).max(200),
        maxElements: z.number().int().min(1).max(5000),
      })
      .strict(),
    /** What the criterion needs kept. A requested preservation that is lost fails validation. */
    preserve: z
      .object({
        textOrder: z.boolean(),
        headings: z.boolean(),
        links: z.boolean(),
        tables: z.boolean(),
        images: z.boolean(),
      })
      .strict(),
    /** Most source characters (per mille) the output may miss while keeping text order. */
    tolerance: z.object({ maxTextLossPermille: z.number().int().min(0).max(1000) }).strict(),
  })
  .strict()
  .superRefine((s, ctx) => {
    const want = CONVERSION_PROFILE_CATALOG[s.profile].sourceMime;
    if (s.sourceMime !== want)
      ctx.addIssue({ code: 'custom', path: ['sourceMime'], message: `This profile reads ${want}.` });
    if ((s.encoding === 'utf-8') !== (want === MARKDOWN_MIME))
      ctx.addIssue({
        code: 'custom',
        path: ['encoding'],
        message: 'utf-8 for Markdown sources, null for PDF.',
      });
  });

/** Preview body with a `conversion` extension instead of `spreadsheet`. */
export const ConversionProductionRequest = ArtifactProductionRequest.omit({ spreadsheet: true })
  .extend({ conversion: ConversionSpec })
  .strict();

export const ConversionProductionConfirm = ConversionProductionRequest.extend({
  previewSha256: Sha256,
}).strict();

const Employee = z.object({ id: Uuid, name: z.string() }).strict();
const Skill = z.object({ key: z.string(), versionId: Uuid.nullable() }).strict();
const Criterion = z.object({ position: z.number().int(), text: z.string() }).strict();
const TargetRole = z.enum(['pdf', 'markdown', 'document']);
const Acceptance = z.object({ operation: z.enum(['compare_pages', 'edit_reopen']) }).strict();

export const ConversionProductionPreview = z
  .object({
    taskId: Uuid,
    taskTitle: z.string(),
    taskVersion: z.number().int().positive(),
    criterion: Criterion,
    format: z.literal('conversion'),
    inputs: z.array(
      ArtifactProductionInput.extend({
        detected: z
          .object({
            mime: z.enum([MARKDOWN_MIME, PDF_MIME]),
            pages: z.number().int().nonnegative().nullable(),
            elements: z.number().int().nonnegative(),
            headings: z.number().int().nonnegative(),
            links: z.number().int().nonnegative(),
            tables: z.number().int().nonnegative().nullable(),
            images: z.number().int().nonnegative(),
          })
          .strict(),
      }).strict(),
    ),
    employee: Employee,
    skill: Skill.nullable(),
    location: z.literal('platform_network_denied'),
    producer: z.object({ build: Build, writer: z.string() }).strict(),
    validator: z.object({ build: Build }).strict(),
    limits: ArtifactProductionLimits,
    conversion: ConversionSpec,
    target: z
      .object({
        role: TargetRole,
        mime: z.string(),
        pages: z.number().int().positive().nullable(),
      })
      .strict(),
    acceptance: Acceptance,
    expectedLosses: z.array(ConversionLoss),
    /** Requested preservations the expected losses break: validation will fail for each. */
    conflicts: z.array(z.string()),
    checks: z.array(z.object({ id: z.enum(CONVERSION_CHECKS), label: z.string() }).strict()),
    previewSha256: Sha256,
  })
  .strict();

export const ConversionReaderReceipt = z
  .object({
    id: Uuid,
    reader: z.string(),
    readerVersion: z.string(),
    operation: z.enum(['compare_pages', 'edit_reopen']),
    outputSha256: Sha256,
    outcome: z.enum(['passed', 'failed']),
    mismatches: z.array(z.string()),
    observation: z.record(z.string(), z.unknown()),
    losses: z.array(ConversionLoss),
    recordedBy: Uuid,
    recordedAt: Timestamp,
  })
  .strict();

/** A conversion job (format `conversion`). */
export const ConversionProduction = ArtifactProduction.omit({
  format: true,
  spreadsheet: true,
  outputs: true,
  summary: true,
  validation: true,
  readerReceipts: true,
  failure: true,
})
  .extend({
    format: z.literal('conversion'),
    conversion: ConversionSpec,
    acceptance: Acceptance,
    failure: z
      .object({ reason: z.enum(CONVERSION_FAILURES), detail: z.string().nullable() })
      .strict()
      .nullable(),
    outputs: z.array(
      z
        .object({
          id: Uuid,
          role: TargetRole,
          key: z.string().nullable(),
          sha256: Sha256,
          bytes: z.number().int().positive(),
          mime: z.string(),
          producerBuild: Build,
          /** The losses this output actually made, per element. */
          losses: z.array(ConversionLoss),
          summary: z.record(z.string(), z.unknown()),
          attempt: z.number().int().positive(),
          createdAt: Timestamp,
        })
        .strict(),
    ),
    validation: z
      .object({
        validatorBuild: Build,
        outcome: z.enum(['passed', 'failed']),
        checks: z.array(
          z
            .object({
              id: z.enum(CONVERSION_CHECKS),
              outcome: z.enum(['passed', 'failed']),
              detail: z.string(),
            })
            .strict(),
        ),
        /** Measured fidelity: source words matched in order, text loss ‰, headings, links. */
        expected: z.record(z.string(), z.unknown()).nullable(),
        outputSha256: Sha256,
        createdAt: Timestamp,
      })
      .strict()
      .nullable(),
    readerReceipts: z.array(ConversionReaderReceipt),
  })
  .strict();

/** Any production job, discriminated by `format`. */
export const AnyArtifactProduction = z.union([ArtifactProduction, ConversionProduction]);
export const AnyArtifactProductionList = z
  .object({ items: z.array(AnyArtifactProduction) })
  .strict();

/** Body of POST …/reader-receipts for a conversion output. */
export const ConversionReaderReceiptCreate = z.discriminatedUnion('operation', [
  z
    .object({
      outputSha256: Sha256,
      reader: z
        .object({ name: z.string().min(1).max(100), version: z.string().min(1).max(100) })
        .strict(),
      /** A PDF output: the page count and text an independent renderer showed. */
      operation: z.literal('compare_pages'),
      observation: z
        .object({ pages: z.number().int().min(0).max(1000), text: z.string().max(400_000) })
        .strict(),
    })
    .strict(),
  z
    .object({
      outputSha256: Sha256,
      reader: z
        .object({ name: z.string().min(1).max(100), version: z.string().min(1).max(100) })
        .strict(),
      /** A Markdown output: one edit, saved, then what reopening showed. */
      operation: z.literal('edit_reopen'),
      observation: z
        .object({
          find: z.string().min(1).max(200),
          replace: z.string().max(200),
          reopenedText: z.string().max(400_000),
          headings: z.array(z.string().max(500)).max(500),
        })
        .strict(),
    })
    .strict(),
]);
