import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { ArtifactSourceRevision } from './artifact-derivatives.js';

/**
 * Cowork 23c (ADR-0238 addendum): the Word lane of artifact production.
 *
 * A `docx` job uses the shared 23a routes (preview, confirm with Idempotency-Key, attempts,
 * outputs, reader receipts) with the `word` extension in place of `spreadsheet`. It delivers one
 * native `.docx` (role `document` or `form`) whose title, sections, headings, paragraphs, tables
 * and (for a form) typed content controls stay editable after save and reopen. Inputs are the
 * criterion's evidence: at most one UTF-8 text/Markdown source (a section may take the paragraphs
 * under one of its headings) and at most one DOCX template (its styles are carried). Macro-bearing,
 * externally linked or active-content templates are refused. Each output states its losses; an
 * independent reader's receipt names the delivered digest, reader, operation, observation and
 * losses. A validated document is offered as task evidence; nothing here accepts the task.
 *
 * Kept apart from `artifact-production.ts` (no import from it) so the shared union can import
 * this module without a cycle.
 */

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Build = z.string().regex(/^[a-z0-9][a-z0-9._@/-]{0,99}$/);
/** Text without control characters or surrounding spaces. */
const Line = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      (s) => s.trim() === s && !/\p{Cc}/u.test(s),
      'No control characters or surrounding spaces.',
    );
const Cell = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !/\p{Cc}/u.test(s), 'No control characters.');
/** A stable identifier, also the output's bookmark (`sec_<id>`) or content-control tag. */
export const WordStableId = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s && s >= '1900';
  }, 'Expected a calendar date.');

export const WORD_PRODUCTION_KINDS = ['document', 'form'] as const;
export const WORD_FIELD_TYPES = ['text', 'multiline', 'date', 'checkbox', 'dropdown'] as const;
/** What a delivered DOCX does not keep of the request or template, stated with the output. */
export const WORD_PRODUCTION_LOSSES = [
  'required_not_enforced',
  'max_length_not_enforced',
  'template_body_replaced',
  'template_headers_footers_dropped',
  'template_theme_dropped',
  'template_page_setup_dropped',
] as const;
/** Validator check identifiers, in the order they run. */
export const WORD_PRODUCTION_CHECKS = [
  'archive_safe',
  'package_types',
  'styles',
  'title',
  'sections',
  'paragraphs',
  'tables',
  'form_controls',
  'editable',
] as const;
/** Why an attempt produced nothing (`failure.reason`). */
export const WORD_PRODUCTION_FAILURES = [
  'macro_bearing',
  'external_link',
  'template_unsupported',
  'unsupported_input',
  'invalid_encoding',
  'missing_section',
  'exceeds_limits',
  'input_changed',
  'timed_out',
  'producer_error',
] as const;
/** The independent-reader operation per kind: a document is edited, a form is filled. */
export const WORD_READER_OPERATIONS = ['edit_reopen', 'fill_form'] as const;
export const WORD_PRODUCTION_LIMITS_MAX = {
  maxInputBytes: 5_242_880,
  maxOutputBytes: 5_242_880,
  timeoutSeconds: 60,
} as const;

export const WordTable = z
  .object({
    columns: z.array(Line(100)).min(1).max(10),
    rows: z.array(z.array(Cell(500))).max(100),
  })
  .strict()
  .superRefine((t, ctx) => {
    t.rows.forEach((r, i) => {
      if (r.length !== t.columns.length)
        ctx.addIssue({ code: 'custom', path: ['rows', i], message: 'One cell per column.' });
    });
  });

export const WordSection = z
  .object({
    id: WordStableId,
    heading: Line(200),
    level: z.number().int().min(1).max(3),
    paragraphs: z.array(Line(4000)).max(50),
    /** A heading of the text source whose paragraphs follow `paragraphs`; null for none. */
    fromSource: Line(200).nullable(),
    table: WordTable.nullable(),
  })
  .strict();

export const WordField = z
  .object({
    id: WordStableId,
    label: Line(200),
    type: z.enum(WORD_FIELD_TYPES),
    /** Checked by the reader receipt; Word does not enforce it (stated as a loss). */
    required: z.boolean(),
    /** `true`/`false` for a checkbox, `YYYY-MM-DD` for a date, one option for a dropdown. */
    default: Cell(500).nullable(),
    options: z.array(Line(100)).min(2).max(20).nullable(),
    maxLength: z.number().int().min(1).max(2000).nullable(),
    sectionId: WordStableId,
  })
  .strict();

/** The Word extension: a document, or a form with typed fields. */
export const WordSpec = z
  .object({
    kind: z.enum(WORD_PRODUCTION_KINDS),
    title: Line(200),
    sections: z.array(WordSection).min(1).max(30),
    fields: z.array(WordField).max(50),
  })
  .strict()
  .superRefine((w, ctx) => {
    const ids = [...w.sections.map((s) => s.id), ...w.fields.map((f) => f.id)];
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({
        code: 'custom',
        path: ['fields'],
        message: 'Each section and field id appears once.',
      });
    if (w.kind === 'form' && w.fields.length === 0)
      ctx.addIssue({ code: 'custom', path: ['fields'], message: 'A form has at least one field.' });
    if (w.kind === 'document' && w.fields.length > 0)
      ctx.addIssue({
        code: 'custom',
        path: ['fields'],
        message: 'A document has no form fields; choose a form.',
      });
    const sections = new Set(w.sections.map((s) => s.id));
    w.fields.forEach((f, i) => {
      const at = (k: string) => ['fields', i, k];
      if (!sections.has(f.sectionId))
        ctx.addIssue({ code: 'custom', path: at('sectionId'), message: 'Name a section.' });
      if ((f.type === 'dropdown') !== (f.options !== null))
        ctx.addIssue({
          code: 'custom',
          path: at('options'),
          message: 'Only a dropdown has options, and it needs them.',
        });
      if (f.options && new Set(f.options).size !== f.options.length)
        ctx.addIssue({ code: 'custom', path: at('options'), message: 'Each option appears once.' });
      if (f.maxLength !== null && f.type !== 'text' && f.type !== 'multiline')
        ctx.addIssue({
          code: 'custom',
          path: at('maxLength'),
          message: 'Only text fields have a maximum length.',
        });
      if (f.default !== null) {
        const d = f.default;
        const ok =
          f.type === 'checkbox'
            ? d === 'true' || d === 'false'
            : f.type === 'date'
              ? IsoDate.safeParse(d).success
              : f.type === 'dropdown'
                ? (f.options ?? []).includes(d)
                : (f.type !== 'text' || !d.includes('\n')) &&
                  (f.maxLength === null || [...d].length <= f.maxLength);
        if (!ok)
          ctx.addIssue({
            code: 'custom',
            path: at('default'),
            message: "The default does not meet the field's type and constraints.",
          });
      }
    });
  });

export const WordProductionLimits = z
  .object({
    maxInputBytes: z.number().int().min(1).max(WORD_PRODUCTION_LIMITS_MAX.maxInputBytes),
    maxOutputBytes: z.number().int().min(1024).max(WORD_PRODUCTION_LIMITS_MAX.maxOutputBytes),
    timeoutSeconds: z.number().int().min(1).max(WORD_PRODUCTION_LIMITS_MAX.timeoutSeconds),
  })
  .strict();

const CriterionRef = z
  .object({
    position: z.number().int().min(0).max(99),
    criterion: z.string().min(1).max(2000),
    taskVersion: z.number().int().positive(),
  })
  .strict();

/** Preview body (POST …/artifact-productions/preview) for a Word document or form. */
export const WordProductionRequest = z
  .object({
    criterion: CriterionRef,
    /** A text source, a DOCX template, or one of each (each the criterion's evidence). */
    inputs: z
      .array(z.object({ evidenceId: Uuid }).strict())
      .min(1)
      .max(2)
      .refine((a) => new Set(a.map((i) => i.evidenceId)).size === a.length, 'Each input once.'),
    agentId: Uuid,
    skillKey: z
      .string()
      .regex(/^[a-z][a-z0-9-]{1,62}$/)
      .nullable(),
    /** `private_worker` is part of the contract and refused (409 route_unqualified). */
    location: z.enum(['platform_network_denied', 'private_worker']),
    limits: WordProductionLimits.partial().strict().nullable(),
    word: WordSpec,
  })
  .strict();

/** Confirm body (POST …/artifact-productions, Idempotency-Key). */
export const WordProductionConfirm = WordProductionRequest.extend({
  previewSha256: Sha256,
}).strict();

export const WordProductionInput = z
  .object({
    evidenceId: Uuid,
    source: ArtifactSourceRevision,
    bytes: z.number().int().nonnegative(),
  })
  .strict();

const Employee = z.object({ id: Uuid, name: z.string() }).strict();
const Skill = z.object({ key: z.string(), versionId: Uuid.nullable() }).strict();

/** Everything the person reviews before "Produce", digested into `previewSha256`. */
export const WordProductionPreview = z
  .object({
    taskId: Uuid,
    taskTitle: z.string(),
    taskVersion: z.number().int().positive(),
    criterion: z.object({ position: z.number().int(), text: z.string() }).strict(),
    format: z.literal('docx'),
    inputs: z.array(
      WordProductionInput.extend({
        role: z.enum(['source', 'template']),
        /** A source's headings (what `fromSource` may name). */
        headings: z.array(z.string()),
        /** Template parts carried into the output. */
        carried: z.array(z.enum(['styles', 'numbering'])),
      }).strict(),
    ),
    employee: Employee,
    skill: Skill.nullable(),
    location: z.literal('platform_network_denied'),
    producer: z.object({ build: Build, writer: z.string() }).strict(),
    validator: z.object({ build: Build }).strict(),
    limits: WordProductionLimits,
    word: WordSpec,
    document: z
      .object({
        role: z.enum(WORD_PRODUCTION_KINDS),
        title: z.string(),
        sections: z.array(
          z
            .object({
              id: WordStableId,
              heading: z.string(),
              level: z.number().int(),
              paragraphs: z.number().int().nonnegative(),
              sourceParagraphs: z.number().int().nonnegative().nullable(),
              table: z
                .object({ columns: z.number().int(), rows: z.number().int() })
                .strict()
                .nullable(),
            })
            .strict(),
        ),
        fields: z.array(
          z
            .object({
              id: WordStableId,
              label: z.string(),
              type: z.enum(WORD_FIELD_TYPES),
              required: z.boolean(),
              sectionId: WordStableId,
            })
            .strict(),
        ),
      })
      .strict(),
    losses: z.array(z.enum(WORD_PRODUCTION_LOSSES)),
    checks: z.array(z.object({ id: z.enum(WORD_PRODUCTION_CHECKS), label: z.string() }).strict()),
    previewSha256: Sha256,
  })
  .strict();

export const WordProductionCheck = z
  .object({
    id: z.enum(WORD_PRODUCTION_CHECKS),
    outcome: z.enum(['passed', 'failed']),
    detail: z.string(),
  })
  .strict();

/** The validator's independently expected values (from the request and pinned bytes only). */
export const WordProductionExpected = z
  .object({
    title: z.string(),
    headings: z.array(z.string()),
    sections: z.array(
      z
        .object({
          id: WordStableId,
          paragraphs: z.number().int().nonnegative(),
          table: z
            .object({ columns: z.number().int(), rows: z.number().int() })
            .strict()
            .nullable(),
        })
        .strict(),
    ),
    fields: z.array(WordStableId),
    templateStylesSha256: Sha256.nullable(),
  })
  .strict();

/** What an independent reader showed after opening, editing (or filling), saving and reopening. */
export const WordReaderObservation = z
  .object({
    opened: z
      .object({
        headings: z.array(z.string().max(200)).max(100),
        fieldIds: z.array(z.string().max(200)).max(100),
        tables: z.number().int().nonnegative(),
      })
      .strict(),
    edit: z
      .object({
        paragraph: z
          .object({
            sectionId: z.string().max(64),
            index: z.number().int().nonnegative(),
            text: z.string().max(4000),
          })
          .strict(),
        /** Required when the document has a table: a data cell (row 0 is the first data row). */
        tableCell: z
          .object({
            sectionId: z.string().max(64),
            row: z.number().int().nonnegative(),
            column: z.number().int().nonnegative(),
            text: z.string().max(500),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    /** Field id → value filled (`true`/`false` for a checkbox); empty for a document. */
    fill: z.record(z.string().max(64), z.string().max(2000)),
    afterReopen: z
      .object({
        headings: z.array(z.string().max(200)).max(100),
        fieldIds: z.array(z.string().max(200)).max(100),
        tables: z.number().int().nonnegative(),
        paragraph: z.string().max(4000),
        tableCell: z.string().max(500).nullable(),
        fields: z.record(z.string().max(64), z.string().max(2000)),
      })
      .strict(),
  })
  .strict();

export const WordReaderReceipt = z
  .object({
    id: Uuid,
    reader: z.string(),
    readerVersion: z.string(),
    outputSha256: Sha256,
    outcome: z.enum(['passed', 'failed']),
    mismatches: z.array(z.string()),
    operation: z.enum(WORD_READER_OPERATIONS),
    observation: WordReaderObservation,
    losses: z.array(z.string()),
    recordedBy: Uuid,
    recordedAt: Timestamp,
  })
  .strict();

/** Body of POST …/reader-receipts for a Word output. */
export const WordReaderReceiptCreate = z
  .object({
    outputSha256: Sha256,
    reader: z
      .object({ name: z.string().min(1).max(100), version: z.string().min(1).max(100) })
      .strict(),
    operation: z.enum(WORD_READER_OPERATIONS),
    observation: WordReaderObservation,
    /** What the reader did not keep (e.g. a control shown as plain text), in its own words. */
    losses: z.array(z.string().min(1).max(200)).max(20),
  })
  .strict();

export const WORD_PRODUCTION_STATES = [
  'queued',
  'producing',
  'worker_lost',
  'validated',
  'validation_failed',
  'production_failed',
] as const;

export const WordProduction = z
  .object({
    id: Uuid,
    taskId: Uuid,
    taskVersion: z.number().int().positive(),
    criterion: z.object({ position: z.number().int(), text: z.string() }).strict(),
    format: z.literal('docx'),
    employee: Employee,
    skill: Skill.nullable(),
    location: z.enum(['platform_network_denied', 'private_worker']),
    producer: z.object({ build: Build, writer: z.string() }).strict(),
    validator: z.object({ build: Build }).strict(),
    limits: WordProductionLimits,
    word: WordSpec,
    previewSha256: Sha256,
    state: z.enum(WORD_PRODUCTION_STATES),
    attempt: z.number().int().nonnegative(),
    failure: z
      .object({ reason: z.enum(WORD_PRODUCTION_FAILURES), detail: z.string().nullable() })
      .strict()
      .nullable(),
    inputs: z.array(WordProductionInput),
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
          id: Uuid,
          role: z.enum(WORD_PRODUCTION_KINDS),
          ordinal: z.number().int().nonnegative(),
          sha256: Sha256,
          bytes: z.number().int().positive(),
          mime: z.literal(
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          ),
          producerBuild: Build,
          losses: z.array(z.enum(WORD_PRODUCTION_LOSSES)),
          attempt: z.number().int().positive(),
          createdAt: Timestamp,
        })
        .strict(),
    ),
    /** The delivered document's structure and field inventory; null until produced. */
    inventory: z
      .object({
        role: z.enum(WORD_PRODUCTION_KINDS),
        sections: z.number().int(),
        paragraphs: z.number().int(),
        tables: z.number().int(),
        fields: z.array(
          z
            .object({
              id: WordStableId,
              label: z.string(),
              type: z.enum(WORD_FIELD_TYPES),
              required: z.boolean(),
              sectionId: WordStableId,
            })
            .strict(),
        ),
      })
      .strict()
      .nullable(),
    validation: z
      .object({
        validatorBuild: Build,
        outcome: z.enum(['passed', 'failed']),
        checks: z.array(WordProductionCheck),
        expected: WordProductionExpected.nullable(),
        outputSha256: Sha256,
        createdAt: Timestamp,
      })
      .strict()
      .nullable(),
    readerReceipts: z.array(WordReaderReceipt),
    /** A passed reader receipt exists for the delivered document's digest. */
    independentlyAccepted: z.boolean(),
    /** The task evidence offering the validated document for citation; null until validated. */
    evidenceId: Uuid.nullable(),
    createdAt: Timestamp,
    completedAt: Timestamp.nullable(),
  })
  .strict();
