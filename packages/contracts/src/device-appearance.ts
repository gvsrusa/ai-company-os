import { z } from 'zod';

/**
 * A person's appearance choices on one device (Cowork slices 24 and 24b, ADR-0213 Panes tokens).
 * Never sent to the API and never stored in the database: the web app keeps it in the browser's
 * own storage under an opaque per-person key and validates it as untrusted input on every read.
 * Only approved enums: no free-form CSS, colours, sizes, fonts or URLs, so a stored value can
 * never hide review terms, change tenant identity cues or load external resources.
 */
export const APPEARANCE_SCHEMA_VERSION = 2 as const;
/** Slice 24's record: still read (strictly) so an existing person's choices are upgraded. */
export const APPEARANCE_SCHEMA_VERSION_V1 = 1 as const;

/** `system` follows the operating system's light or dark setting. */
export const AppearanceMode = z.enum(['system', 'light', 'dark']);
/** `compact` tightens list rows on wide, fine-pointer screens; touch targets keep their size. */
export const AppearanceDensity = z.enum(['comfortable', 'compact']);
/** Whether the sidebar starts shown or hidden for this person on this device. */
export const AppearanceRail = z.enum(['expanded', 'collapsed']);

/**
 * Slice 24b discrete type choices (mockup ZZ). Each maps to one approved relative CSS token in
 * apps/web/src/app/globals.css; Geist serves interface and chat text, Geist Mono code and ids.
 */
export const APPEARANCE_ZOOMS = [90, 100, 110, 120, 130, 140, 150] as const;
export const APP_TEXT_SIZES = [13, 14, 15, 16] as const;
export const CHAT_TEXT_SIZES = [14, 15, 16, 18] as const;
export const MONO_TEXT_SIZES = [12, 12.5, 13, 14] as const;

/** Page zoom in percent of the browser's own text size; browser zoom still applies on top. */
export const AppearanceZoom = z.literal(APPEARANCE_ZOOMS);
/** Interface text in CSS px at 100% zoom. */
export const AppTextSize = z.literal(APP_TEXT_SIZES);
/** Conversation message text in CSS px at 100% zoom. */
export const ChatTextSize = z.literal(CHAT_TEXT_SIZES);
/** Code and identifier text (Geist Mono) in CSS px at 100% zoom. */
export const MonoTextSize = z.literal(MONO_TEXT_SIZES);

/** Colour mode, density and sidebar: the slice 24 editor's choices. */
export const LayoutChoices = z
  .object({
    mode: AppearanceMode,
    density: AppearanceDensity,
    rail: AppearanceRail,
  })
  .strict();

/** Zoom and the three text sizes: the slice 24b editor's choices. */
export const TypographyChoices = z
  .object({
    zoom: AppearanceZoom,
    appText: AppTextSize,
    chatText: ChatTextSize,
    monoText: MonoTextSize,
  })
  .strict();

export const AppearanceChoices = LayoutChoices.extend(TypographyChoices.shape).strict();

const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

/** Slice 24's stored record, accepted only to upgrade it. */
export const DeviceAppearancePreferenceV1 = LayoutChoices.extend({
  schemaVersion: z.literal(APPEARANCE_SCHEMA_VERSION_V1),
  revision,
}).strict();

/**
 * The stored record. `schemaVersion` rejects records written by another shape; `revision`
 * increases on every save so a tab holding an older revision cannot overwrite a newer save made
 * in another tab or by the other appearance editor (it re-reads instead).
 */
export const DeviceAppearancePreferenceV2 = AppearanceChoices.extend({
  schemaVersion: z.literal(APPEARANCE_SCHEMA_VERSION),
  revision,
}).strict();

/** The current record shape. */
export const DeviceAppearancePreference = DeviceAppearancePreferenceV2;

export type AppearanceMode = z.infer<typeof AppearanceMode>;
export type AppearanceDensity = z.infer<typeof AppearanceDensity>;
export type AppearanceRail = z.infer<typeof AppearanceRail>;
export type AppearanceZoom = z.infer<typeof AppearanceZoom>;
export type AppTextSize = z.infer<typeof AppTextSize>;
export type ChatTextSize = z.infer<typeof ChatTextSize>;
export type MonoTextSize = z.infer<typeof MonoTextSize>;
export type LayoutChoices = z.infer<typeof LayoutChoices>;
export type TypographyChoices = z.infer<typeof TypographyChoices>;
export type AppearanceChoices = z.infer<typeof AppearanceChoices>;
export type DeviceAppearancePreferenceV1 = z.infer<typeof DeviceAppearancePreferenceV1>;
export type DeviceAppearancePreferenceV2 = z.infer<typeof DeviceAppearancePreferenceV2>;
export type DeviceAppearancePreference = DeviceAppearancePreferenceV2;

export const LAYOUT_KEYS = [
  'mode',
  'density',
  'rail',
] as const satisfies readonly (keyof LayoutChoices)[];
export const TYPOGRAPHY_KEYS = [
  'zoom',
  'appText',
  'chatText',
  'monoText',
] as const satisfies readonly (keyof TypographyChoices)[];

export const DEFAULT_LAYOUT: LayoutChoices = Object.freeze({
  mode: 'system',
  density: 'comfortable',
  rail: 'expanded',
});

export const DEFAULT_TYPOGRAPHY: TypographyChoices = Object.freeze({
  zoom: 100,
  appText: 14,
  chatText: 15,
  monoText: 12.5,
});

/** What applies when nothing valid is stored: the system appearance and standard Panes type. */
export const DEFAULT_APPEARANCE: AppearanceChoices = Object.freeze({
  ...DEFAULT_LAYOUT,
  ...DEFAULT_TYPOGRAPHY,
});
