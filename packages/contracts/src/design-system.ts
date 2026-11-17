import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';

/** Human and agent design roles (DES-002). People hold a list; an agent holds one or `none`. */
export const DESIGN_ROLES = ['creative_director', 'product_designer'] as const;
export const DesignRole = z.enum(DESIGN_ROLES);
export const AgentDesignRole = z.enum(['creative_director', 'product_designer', 'none']);

export const MemberDesignRolesUpdate = z
  .object({
    roles: z
      .array(DesignRole)
      .max(DESIGN_ROLES.length)
      .refine((r) => new Set(r).size === r.length, 'roles must be unique'),
  })
  .strict()
  .meta({ id: 'MemberDesignRolesUpdate' });

// ------------------------------------------------------------------ design tokens (DES-005)
/**
 * A subset of the W3C Design Tokens Community Group format: groups of tokens whose `$value`
 * has one of five types. Every value is checked against a strict per-type grammar, because
 * tokens are injected into rendered prototypes as CSS custom properties (ADR-0040): no value
 * can contain characters that end a declaration, a rule or a string (`;`, `{`, `}`, quotes,
 * backslashes, `<`), so nothing can escape the CSS value context.
 */
export const TOKEN_TYPES = ['color', 'dimension', 'fontFamily', 'fontWeight', 'duration'] as const;
export type TokenType = (typeof TOKEN_TYPES)[number];

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const NUM = String.raw`\d{1,3}(?:\.\d{1,4})?`;
const ALPHA = String.raw`(?:\s*,\s*(?:0|1|0?\.\d{1,4}|\d{1,3}%))?`;
const COLOR = [
  /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/,
  new RegExp(String.raw`^rgba?\(\s*${NUM}%?\s*,\s*${NUM}%?\s*,\s*${NUM}%?${ALPHA}\s*\)$`),
  new RegExp(String.raw`^hsla?\(\s*${NUM}(?:deg)?\s*,\s*${NUM}%\s*,\s*${NUM}%${ALPHA}\s*\)$`),
];
const DIMENSION = /^(?:0|-?(?:\d{1,5}(?:\.\d{1,4})?|\.\d{1,4})(?:px|rem|em))$/;
const DURATION = /^\d{1,6}(?:\.\d{1,3})?(?:ms|s)$/;
const FAMILY = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,62}$/;
const GENERIC_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
  'math',
  'emoji',
]);
/** The only characters a generated CSS value may contain (checked again after formatting). */
export const SAFE_CSS_VALUE = /^[A-Za-z0-9#.,%() "_-]{1,600}$/;
export const SAFE_CSS_NAME = /^--[A-Za-z0-9_-]{1,250}$/;

const MAX_TOKENS = 300;
const MAX_DEPTH = 6;

/** `{value, unit}` object form of a dimension or duration (newer DTCG drafts). */
function unitValue(v: unknown, units: readonly string[]): string | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).sort().join(',') !== 'unit,value') return null;
  if (typeof o.value !== 'number' || !Number.isFinite(o.value) || typeof o.unit !== 'string')
    return null;
  if (!units.includes(o.unit) || Math.abs(o.value) >= 100_000) return null;
  const n = String(o.value);
  return /e/i.test(n) ? null : `${n}${o.unit}`;
}

/** The CSS text for one token value, or an error message. */
export function tokenCss(type: TokenType, value: unknown): { css: string } | { error: string } {
  switch (type) {
    case 'color':
      return typeof value === 'string' && COLOR.some((r) => r.test(value))
        ? { css: value }
        : { error: 'color must be #hex, rgb()/rgba() or hsl()/hsla()' };
    case 'dimension': {
      if (typeof value === 'string' && DIMENSION.test(value)) return { css: value };
      const u = unitValue(value, ['px', 'rem', 'em']);
      return u && DIMENSION.test(u)
        ? { css: u }
        : { error: 'dimension must be a number with px, rem or em' };
    }
    case 'duration': {
      if (typeof value === 'string' && DURATION.test(value)) return { css: value };
      const u = unitValue(value, ['ms', 's']);
      return u && DURATION.test(u)
        ? { css: u }
        : { error: 'duration must be a non-negative number with ms or s' };
    }
    case 'fontWeight':
      return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 900
        ? { css: String(value) }
        : { error: 'fontWeight must be an integer from 100 to 900' };
    case 'fontFamily': {
      const list = typeof value === 'string' ? [value] : value;
      if (
        !Array.isArray(list) ||
        list.length < 1 ||
        list.length > 10 ||
        !list.every((f) => typeof f === 'string' && FAMILY.test(f) && f.trim() === f)
      )
        return {
          error:
            'fontFamily must be a family name or a list of up to 10 (letters, digits, spaces, _ and -)',
        };
      return {
        css: (list as string[]).map((f) => (GENERIC_FAMILIES.has(f) ? f : `"${f}"`)).join(', '),
      };
    }
  }
}

export interface FlatToken {
  /** CSS custom property name, e.g. `--color-brand-primary`. */
  name: string;
  path: string;
  type: TokenType;
  css: string;
}

/**
 * Validates a token tree and flattens it into CSS custom properties. Throws nothing: returns
 * every problem with its JSON path so the API can answer 400 with all of them at once.
 */
export function flattenDesignTokens(tree: unknown): {
  tokens: FlatToken[];
  errors: { path: string; message: string }[];
} {
  const tokens: FlatToken[] = [];
  const errors: { path: string; message: string }[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown, path: string[], inherited: TokenType | undefined) => {
    const at = path.length ? `tokens.${path.join('.')}` : 'tokens';
    if (typeof node !== 'object' || node === null || Array.isArray(node)) {
      errors.push({ path: at, message: 'must be an object (a group or a token)' });
      return;
    }
    if (path.length > MAX_DEPTH) {
      errors.push({ path: at, message: `groups nest at most ${MAX_DEPTH} levels` });
      return;
    }
    const o = node as Record<string, unknown>;
    for (const k of Object.keys(o))
      if (k.startsWith('$') && !['$type', '$value', '$description'].includes(k))
        errors.push({ path: `${at}.${k}`, message: 'unsupported property' });
    if (
      o.$description !== undefined &&
      (typeof o.$description !== 'string' || o.$description.length > 500)
    )
      errors.push({
        path: `${at}.$description`,
        message: 'must be a string of at most 500 characters',
      });
    let type = inherited;
    if (o.$type !== undefined) {
      if (typeof o.$type !== 'string' || !(TOKEN_TYPES as readonly string[]).includes(o.$type)) {
        errors.push({ path: `${at}.$type`, message: `must be one of ${TOKEN_TYPES.join(', ')}` });
        return;
      }
      type = o.$type as TokenType;
    }
    if ('$value' in o) {
      const children = Object.keys(o).filter((k) => !k.startsWith('$'));
      if (children.length) errors.push({ path: at, message: 'a token cannot contain groups' });
      if (!path.length) {
        errors.push({ path: at, message: 'the root must be a group' });
        return;
      }
      if (!type) {
        errors.push({ path: `${at}.$type`, message: 'a token needs a $type (here or on a group)' });
        return;
      }
      if (typeof o.$value === 'string' && o.$value.startsWith('{')) {
        errors.push({ path: `${at}.$value`, message: 'token aliases are not supported' });
        return;
      }
      const r = tokenCss(type, o.$value);
      if ('error' in r) {
        errors.push({ path: `${at}.$value`, message: r.error });
        return;
      }
      const name = `--${path.join('-')}`;
      if (seen.has(name)) {
        errors.push({ path: at, message: `duplicates the CSS property name ${name}` });
        return;
      }
      if (!SAFE_CSS_NAME.test(name) || !SAFE_CSS_VALUE.test(r.css)) {
        errors.push({ path: at, message: 'name or value is too long' });
        return;
      }
      seen.add(name);
      if (tokens.length >= MAX_TOKENS) {
        errors.push({ path: at, message: `at most ${MAX_TOKENS} tokens` });
        return;
      }
      tokens.push({ name, path: path.join('.'), type, css: r.css });
      return;
    }
    for (const [k, v] of Object.entries(o)) {
      if (k.startsWith('$')) continue;
      if (!NAME.test(k)) {
        errors.push({
          path: `${at}.${k}`,
          message: 'names are 1-48 letters, digits, _ or -, starting with a letter or digit',
        });
        continue;
      }
      walk(v, [...path, k], type);
    }
  };
  walk(tree, [], undefined);
  if (!errors.length && !tokens.length)
    errors.push({ path: 'tokens', message: 'define at least one token' });
  return { tokens, errors };
}

export const DesignTokens = z
  .record(z.string(), z.unknown())
  .superRefine((tree, ctx) => {
    for (const e of flattenDesignTokens(tree).errors)
      ctx.addIssue({ code: 'custom', message: `${e.path}: ${e.message}` });
  })
  .meta({
    id: 'DesignTokens',
    description:
      'W3C design tokens subset: groups and tokens with $type color, dimension, fontFamily, fontWeight or duration.',
  });

export const DesignComponent = z
  .object({
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9 _-]{0,79}$/),
    html: z.string().min(1).max(20_000),
    css: z.string().max(20_000),
  })
  .strict()
  .meta({ id: 'DesignComponent' });

export const SemVer = z
  .string()
  .regex(/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/, 'must be MAJOR.MINOR.PATCH');

export const DesignSystemCreate = z
  .object({ name: z.string().trim().min(1).max(200) })
  .strict()
  .meta({ id: 'DesignSystemCreate' });
export const DesignSystem = z
  .object({
    id: Uuid,
    companyId: Uuid,
    name: z.string(),
    latestVersion: SemVer.nullable(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DesignSystem' });
export const DesignSystemList = z
  .object({ items: z.array(DesignSystem) })
  .strict()
  .meta({ id: 'DesignSystemList' });

export const DesignSystemVersionCreate = z
  .object({
    version: SemVer,
    tokens: DesignTokens,
    components: z
      .array(DesignComponent)
      .max(50)
      .default([])
      .refine(
        (c) => new Set(c.map((x) => x.name)).size === c.length,
        'component names must be unique',
      ),
  })
  .strict()
  .meta({ id: 'DesignSystemVersionCreate' });
export const DesignSystemVersion = z
  .object({
    id: Uuid,
    designSystemId: Uuid,
    version: SemVer,
    tokens: z.record(z.string(), z.unknown()),
    components: z.array(DesignComponent),
    /** sha256 over the canonical JSON of tokens and components. */
    digest: z.string(),
    publishedBy: Uuid,
    createdAt: Timestamp,
    /** Projects that currently use this version (DES-005 reuse). */
    adoptedBy: z.array(z.object({ projectId: Uuid, projectName: z.string() }).strict()),
  })
  .strict()
  .meta({ id: 'DesignSystemVersion' });
export const DesignSystemDetail = z
  .object({ designSystem: DesignSystem, versions: z.array(DesignSystemVersion) })
  .strict()
  .meta({ id: 'DesignSystemDetail' });

export const ProjectDesignSystem = z
  .object({
    projectId: Uuid,
    /** False when the project has not adopted a design system (version 0). */
    configured: z.boolean(),
    designSystemId: Uuid.nullable(),
    designSystemName: z.string().nullable(),
    designSystemVersionId: Uuid.nullable(),
    semver: SemVer.nullable(),
    adoptedBy: Uuid.nullable(),
    adoptedAt: Timestamp.nullable(),
    version: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'ProjectDesignSystem' });
export const ProjectDesignSystemUpdate = z
  .object({ designSystemVersionId: Uuid })
  .strict()
  .meta({ id: 'ProjectDesignSystemUpdate' });

// ------------------------------------------------------------------ implemented-UI review
export const IMPL_REVIEW_STATUSES = [
  'passed',
  're_review_required',
  'deviation_approved',
  'deviation_rejected',
  'render_failed',
] as const;
export const DesignImplReviewCreate = z
  .object({
    pullRequestId: Uuid,
    /** The implemented page as served (static HTML with inline CSS). */
    html: z.string().min(20).max(200_000),
  })
  .strict()
  .meta({ id: 'DesignImplReviewCreate' });
export const DesignImplReviewDecision = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    notes: z.string().trim().min(1).max(5000),
  })
  .strict()
  .meta({ id: 'DesignImplReviewDecision' });
export const DesignImplRender = z
  .object({
    viewport: z.enum(['desktop', 'narrow']),
    width: z.number().int(),
    height: z.number().int(),
    screenshotArtifactId: Uuid,
    conceptScreenshotArtifactId: Uuid,
    deviation: z.number(),
    differingPixels: z.number().int(),
    totalPixels: z.number().int(),
    a11yCritical: z.number().int(),
    a11ySerious: z.number().int(),
    /** Critical or serious axe rule ids not present on the approved concept at this viewport. */
    newBlocking: z.array(z.string()),
  })
  .strict()
  .meta({ id: 'DesignImplRender' });
export const DesignImplReview = z
  .object({
    id: Uuid,
    briefId: Uuid,
    conceptId: Uuid,
    pullRequestId: Uuid,
    /** Pull request head the implementation was reviewed at. */
    headSha: z.string().nullable(),
    htmlArtifactId: Uuid,
    status: z.enum(IMPL_REVIEW_STATUSES),
    /** Highest per-viewport deviation; null when rendering failed. */
    deviationScore: z.number().nullable(),
    threshold: z.number(),
    newBlockingA11y: z.number().int().nullable(),
    failureReason: z.string().nullable(),
    designSystemVersionId: Uuid.nullable(),
    requestedBy: Uuid,
    decidedBy: Uuid.nullable(),
    decisionNotes: z.string().nullable(),
    decidedAt: Timestamp.nullable(),
    renders: z.array(DesignImplRender),
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DesignImplReview' });
