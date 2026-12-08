import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import {
  ArtifactDerivativePageSummary,
  ArtifactDerivativeQuery,
  ArtifactSourceRevision,
  CriterionSourceContext,
  DERIVATIVE_FIDELITY_LOSS,
  DERIVATIVE_REASONS,
  DERIVATIVE_STATES,
} from './artifact-derivatives.js';
import { CoworkSession, SessionMessage } from './cowork-sessions.js';
import { DISCLOSURE_EXCERPT_MAX, DisclosureDestination } from './session-lineage.js';

/**
 * Cowork 22e (ADR-0233 addendum): qualified viewer profiles of an exact evidence revision, and a
 * reviewed HTML excerpt attached to one conversation.
 *
 * Each profile is its own renderer build and profile key under
 * `/v1/tasks/{task_id}/artifact-derivatives/profiles/{profile}`, read with the same criterion
 * selection as the inert derivative (`ArtifactDerivativeQuery`). The API parses the source in
 * process and stores a bounded **inert model** per block: a MathML element tree from a fixed
 * whitelist, a laid-out diagram, or timing runs. Nothing in a model is markup, script, style or a
 * URL; the browser draws it with fixed elements and escaped text. A block the profile cannot read
 * is kept as its source with the reason (`state: 'fallback'`).
 */

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);

export const WORKBENCH_VIEWER_PROFILES = [
  'math-v1',
  'mermaid-v1',
  'wavedrom-v1',
  'html-excerpt-v1',
] as const;
export const WorkbenchViewerProfile = z.enum(WORKBENCH_VIEWER_PROFILES);
export type WorkbenchViewerProfile = z.infer<typeof WorkbenchViewerProfile>;

/** Why a viewer derivative, or one of its blocks, is shown as source. */
export const VIEWER_REASONS = [
  ...DERIVATIVE_REASONS,
  'not_viewer_source',
  'no_viewer_content',
  'not_html',
  'invalid_syntax',
  'invalid_wavejson',
  'unsupported_command',
  'unsupported_syntax',
  'command_not_qualified',
  'diagram_type_not_qualified',
] as const;
export const ViewerReason = z.enum(VIEWER_REASONS);

/** What a model leaves out of its source, or what the HTML reader removed. */
export const VIEWER_FIDELITY_LOSS = [
  ...DERIVATIVE_FIDELITY_LOSS,
  'styles_ignored',
  'interactions_removed',
  'subgraphs_flattened',
  'frames_flattened',
  'activations_ignored',
  'labels_truncated',
  'edges_ignored',
  'phase_ignored',
  'styles_removed',
  'forms_removed',
  'hidden_removed',
  'media_removed',
  'comments_removed',
  'event_handlers_removed',
  'links_inert',
] as const;
export const ViewerFidelityLoss = z.enum(VIEWER_FIDELITY_LOSS);

/** A profile's derivative: the 22b manifest with the viewer's identity and resource bounds. */
export const WorkbenchViewerDerivative = z
  .object({
    state: z.enum(DERIVATIVE_STATES),
    reason: ViewerReason.nullable(),
    context: CriterionSourceContext,
    source: ArtifactSourceRevision.nullable(),
    derivativeId: Uuid.nullable(),
    renderer: z.object({ build: z.string(), profile: z.string() }).strict().nullable(),
    format: z.string().nullable(),
    jobState: z.enum(['queued', 'leased', 'completed', 'failed']).nullable(),
    outputSha256: Sha256.nullable(),
    pages: z.array(ArtifactDerivativePageSummary).max(200),
    truncated: z.boolean(),
    fidelityLoss: z.array(ViewerFidelityLoss).max(10),
    pinned: z.boolean(),
    createdAt: Timestamp.nullable(),
    completedAt: Timestamp.nullable(),
    expiresAt: Timestamp.nullable(),
    viewer: z
      .object({
        profile: WorkbenchViewerProfile,
        build: z.string().min(1).max(100),
        /** The bounds the build enforces (characters, nodes, lanes, blocks…). */
        bounds: z.record(z.string(), z.number().int().nonnegative()),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'WorkbenchViewerDerivative' });
export type WorkbenchViewerDerivative = z.infer<typeof WorkbenchViewerDerivative>;

// ------------------------------------------------------------------------------------- math
/** The only MathML elements and attributes a math model may name (the API's whitelist). */
export const MATH_TAGS = [
  'math',
  'mrow',
  'mi',
  'mn',
  'mo',
  'mtext',
  'mspace',
  'msup',
  'msub',
  'msubsup',
  'munder',
  'mover',
  'munderover',
  'mfrac',
  'msqrt',
  'mroot',
  'mtable',
  'mtr',
  'mtd',
] as const;
export const MATH_ATTRIBUTES = [
  'display',
  'mathvariant',
  'stretchy',
  'width',
  'linethickness',
  'accent',
  'columnalign',
] as const;

export type MathNode = {
  t: (typeof MATH_TAGS)[number];
  a?: Partial<Record<(typeof MATH_ATTRIBUTES)[number], string>> | undefined;
  c?: string | undefined;
  k?: MathNode[] | undefined;
};
export const MathNode: z.ZodType<MathNode> = z
  .object({
    t: z.enum(MATH_TAGS),
    a: z
      .partialRecord(z.enum(MATH_ATTRIBUTES), z.string().regex(/^[A-Za-z0-9.-]{1,20}$/))
      .optional(),
    c: z.string().max(4000).optional(),
    get k() {
      return z.array(MathNode).max(2000).optional();
    },
  })
  .strict();

export const MathModel = z
  .object({ kind: z.literal('math'), display: z.literal('block'), tree: MathNode })
  .strict();

// ---------------------------------------------------------------------------------- mermaid
const Px = z.number().int().min(-10_000).max(100_000);
const Point = z.tuple([Px, Px]);

export const FlowchartModel = z
  .object({
    kind: z.literal('flowchart'),
    direction: z.enum(['TD', 'BT', 'LR', 'RL']),
    width: Px,
    height: Px,
    nodes: z
      .array(
        z
          .object({
            id: z.string().max(120),
            label: z.string().max(1000),
            shape: z.enum(['rect', 'round', 'stadium', 'diamond', 'circle']),
            x: Px,
            y: Px,
            w: Px,
            h: Px,
          })
          .strict(),
      )
      .max(100),
    edges: z
      .array(
        z
          .object({
            from: z.string().max(120),
            to: z.string().max(120),
            label: z.string().max(1000).nullable(),
            style: z.enum(['solid', 'dotted', 'thick']),
            arrow: z.boolean(),
            points: z.array(Point).min(2).max(8),
            labelAt: Point.nullable(),
          })
          .strict(),
      )
      .max(200),
  })
  .strict();

export const SequenceModel = z
  .object({
    kind: z.literal('sequence'),
    width: Px,
    height: Px,
    lifelineTop: Px,
    lifelineBottom: Px,
    participants: z
      .array(
        z
          .object({
            id: z.string().max(120),
            label: z.string().max(1000),
            x: Px,
            w: Px,
            center: Px,
            y: Px,
            h: Px,
          })
          .strict(),
      )
      .max(30),
    messages: z
      .array(
        z
          .object({
            from: z.string().max(120),
            to: z.string().max(120),
            text: z.string().max(1000),
            style: z.enum(['solid', 'dotted']),
            head: z.enum(['filled', 'open', 'cross', 'none']),
            x1: Px,
            x2: Px,
            y: Px,
            self: z.boolean(),
          })
          .strict(),
      )
      .max(200),
    notes: z
      .array(z.object({ text: z.string().max(1000), x: Px, y: Px, w: Px, h: Px }).strict())
      .max(200),
  })
  .strict();

// --------------------------------------------------------------------------------- wavedrom
export const TimingModel = z
  .object({
    kind: z.literal('timing'),
    cycles: z.number().int().min(0).max(256),
    hscale: z.number().int().min(1).max(4),
    head: z.string().max(200).nullable(),
    foot: z.string().max(200).nullable(),
    lanes: z
      .array(
        z
          .object({
            name: z.string().max(64),
            /** The enclosing group names, outermost first. */
            group: z.array(z.string().max(64)).max(16),
            runs: z
              .array(
                z
                  .object({
                    start: z.number().int().min(0),
                    len: z.number().int().min(1),
                    state: z.string().length(1),
                    label: z.string().max(64).nullable(),
                    gaps: z.array(z.number().int().min(0)).optional(),
                  })
                  .strict(),
              )
              .max(256),
            spacer: z.boolean(),
          })
          .strict(),
      )
      .max(64),
  })
  .strict();

export const ViewerModel = z.discriminatedUnion('kind', [
  MathModel,
  FlowchartModel,
  SequenceModel,
  TimingModel,
]);
export type ViewerModel = z.infer<typeof ViewerModel>;

/** One block of a viewer source: its model, or its source with the reason it is not drawn. */
export const ViewerBlock = z
  .object({
    viewer: z.enum(['math', 'mermaid', 'wavedrom']),
    block: z.number().int().min(0).max(19),
    origin: z.object({ kind: z.enum(['file', 'block']), line: z.number().int().min(1) }).strict(),
    source: z.string().max(262_144),
    state: z.enum(['rendered', 'fallback']),
    reason: ViewerReason.nullable(),
    detail: z.string().max(400).nullable(),
    model: ViewerModel.nullable(),
    /** A text alternative of the drawn model. */
    alt: z.string().max(4000).nullable(),
    fidelityLoss: z.array(ViewerFidelityLoss),
  })
  .strict()
  .refine((b) => (b.state === 'rendered') === (b.model !== null && b.alt !== null), {
    message: 'A rendered block has a model and a text alternative; a fallback has neither.',
  })
  .meta({ id: 'ViewerBlock' });
export type ViewerBlock = z.infer<typeof ViewerBlock>;

// ------------------------------------------------------------------------------ HTML blocks
export const HTML_EXCERPT_BLOCKS_MAX = 2000;
export const HTML_EXCERPT_BLOCK_CHARS = 2000;
export const HTML_EXCERPT_PAGE_BLOCKS = 200;
export const HTML_EXCERPT_RANGE_BLOCKS = 50;

/** One page of the visible text of authorized HTML, numbered for selection. Never markup. */
export const HtmlBlocksPage = z
  .object({
    first: z.number().int().min(0),
    total: z.number().int().min(1).max(HTML_EXCERPT_BLOCKS_MAX),
    blocks: z
      .array(
        z
          .object({
            index: z
              .number()
              .int()
              .min(0)
              .max(HTML_EXCERPT_BLOCKS_MAX - 1),
            tag: z.string().regex(/^[a-z0-9]{1,12}$/),
            text: z.string().max(HTML_EXCERPT_BLOCK_CHARS),
            truncated: z.boolean(),
          })
          .strict(),
      )
      .max(HTML_EXCERPT_PAGE_BLOCKS),
  })
  .strict()
  .meta({ id: 'HtmlBlocksPage' });
export type HtmlBlocksPage = z.infer<typeof HtmlBlocksPage>;

export const WorkbenchViewerPage = z
  .object({
    derivativeId: Uuid,
    profile: WorkbenchViewerProfile,
    page: z.number().int().min(0).max(199),
    sha256: Sha256,
    truncated: z.boolean(),
    block: ViewerBlock.nullable(),
    html: HtmlBlocksPage.nullable(),
  })
  .strict()
  .refine((p) => (p.profile === 'html-excerpt-v1') === (p.html !== null && p.block === null), {
    message: 'An HTML excerpt page carries blocks of text; a viewer page carries one block.',
  })
  .meta({ id: 'WorkbenchViewerPage' });
export type WorkbenchViewerPage = z.infer<typeof WorkbenchViewerPage>;

// ---------------------------------------------------------------------------- HTML excerpt
/** Inclusive block indexes, at most `HTML_EXCERPT_RANGE_BLOCKS` of them. */
export const HtmlExcerptRange = z
  .object({
    start: z
      .number()
      .int()
      .min(0)
      .max(HTML_EXCERPT_BLOCKS_MAX - 1),
    end: z
      .number()
      .int()
      .min(0)
      .max(HTML_EXCERPT_BLOCKS_MAX - 1),
  })
  .strict()
  .refine((r) => r.end >= r.start && r.end - r.start < HTML_EXCERPT_RANGE_BLOCKS, {
    message: `Select from 1 to ${HTML_EXCERPT_RANGE_BLOCKS} blocks`,
    path: ['end'],
  });

/** Query: the criterion selection (`ArtifactDerivativeQuery`). The client sends no text. */
export const HtmlExcerptPreviewRequest = z
  .object({ range: HtmlExcerptRange, destination: DisclosureDestination })
  .strict()
  .meta({ id: 'HtmlExcerptPreviewRequest' });
export type HtmlExcerptPreviewRequest = z.infer<typeof HtmlExcerptPreviewRequest>;

export const HtmlExcerptPreview = z
  .object({
    context: CriterionSourceContext,
    /** The exact revision the text was cut from (re-read and hashed for this preview). */
    source: ArtifactSourceRevision,
    renderer: z.object({ build: z.string(), profile: z.literal('html-excerpt-v1') }).strict(),
    range: HtmlExcerptRange,
    /** Exactly the text that would be attached: visible text only, controls removed. */
    excerpt: z.string().min(1).max(DISCLOSURE_EXCERPT_MAX),
    excerptDigest: Sha256,
    /** What the reader removed from the document (forms with their values, scripts…). */
    removed: z.array(ViewerFidelityLoss),
    destination: z
      .object({
        kind: z.literal('session'),
        sessionId: Uuid,
        title: z.string(),
        projectName: z.string(),
        recipientRevision: z.number().int().min(0),
        recipients: z.array(
          z.object({ userId: Uuid, role: z.enum(['owner', 'manager', 'participant']) }).strict(),
        ),
      })
      .strict(),
    hop: z.literal(1),
    expiresAt: Timestamp,
    disclosureDigest: Sha256,
  })
  .strict()
  .meta({ id: 'HtmlExcerptPreview' });
export type HtmlExcerptPreview = z.infer<typeof HtmlExcerptPreview>;

/** The criterion selection as an object (the same fields and rules as the query string). */
export const HtmlExcerptSelection = ArtifactDerivativeQuery;

export const HtmlExcerptAttach = z
  .object({
    /** Chosen by the client per review and kept across retries: one message per review. */
    clientRequestId: Uuid,
    taskId: Uuid,
    selection: z
      .object({
        position: z.number().int().min(0).max(99),
        criterion: z.string().min(1).max(2000),
        taskVersion: z.number().int().min(1).max(2_147_483_647).optional(),
        transitionId: Uuid.optional(),
        evidenceId: Uuid.optional(),
      })
      .strict(),
    range: HtmlExcerptRange,
    recipientRevision: z.number().int().min(0),
    expiresAt: Timestamp,
    disclosureDigest: Sha256,
  })
  .strict()
  .meta({ id: 'HtmlExcerptAttach' });
export type HtmlExcerptAttach = z.infer<typeof HtmlExcerptAttach>;

/** The attached message (the caller's own, referencing the task) and the conversation. */
export const HtmlExcerptAttached = z
  .object({ message: SessionMessage, session: CoworkSession, replayed: z.boolean() })
  .strict()
  .meta({ id: 'HtmlExcerptAttached' });
export type HtmlExcerptAttached = z.infer<typeof HtmlExcerptAttached>;
