import { z } from 'zod';

/**
 * A person's appearance choices on one device (Cowork slice 24, ADR-0213 Panes tokens). Never
 * sent to the API and never stored in the database: the web app keeps it in the browser's own
 * storage under an opaque per-person key and validates it as untrusted input on every read.
 * Only approved enums: no free-form CSS, colours or URLs, so a stored value can never hide
 * review terms, change tenant identity cues or load external resources.
 */
export const APPEARANCE_SCHEMA_VERSION = 1 as const;

/** `system` follows the operating system's light or dark setting. */
export const AppearanceMode = z.enum(['system', 'light', 'dark']);
/** `compact` tightens list rows on wide, fine-pointer screens; touch targets keep their size. */
export const AppearanceDensity = z.enum(['comfortable', 'compact']);
/** Whether the sidebar starts shown or hidden for this person on this device. */
export const AppearanceRail = z.enum(['expanded', 'collapsed']);

export const AppearanceChoices = z
  .object({
    mode: AppearanceMode,
    density: AppearanceDensity,
    rail: AppearanceRail,
  })
  .strict();

/**
 * The stored record. `schemaVersion` rejects records written by an older or newer shape;
 * `revision` increases on every save so a tab holding an older revision cannot overwrite a newer
 * save made in another tab (it re-reads instead).
 */
export const DeviceAppearancePreference = AppearanceChoices.extend({
  schemaVersion: z.literal(APPEARANCE_SCHEMA_VERSION),
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
}).strict();

export type AppearanceMode = z.infer<typeof AppearanceMode>;
export type AppearanceDensity = z.infer<typeof AppearanceDensity>;
export type AppearanceRail = z.infer<typeof AppearanceRail>;
export type AppearanceChoices = z.infer<typeof AppearanceChoices>;
export type DeviceAppearancePreference = z.infer<typeof DeviceAppearancePreference>;

/** What applies when nothing valid is stored: the system appearance and standard Panes layout. */
export const DEFAULT_APPEARANCE: AppearanceChoices = Object.freeze({
  mode: 'system',
  density: 'comfortable',
  rail: 'expanded',
});
