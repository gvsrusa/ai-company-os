import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * ADR-0247 (Cowork 19d): which Cowork events reach one of a person's own browsers. Each class is
 * its own per-device choice, off until the person turns it on (an existing browser gains none on
 * upgrade). A muted, missed or failed push never changes the turn, decision or occurrence: it
 * stays usable in the app. The lock-screen text is generic and the click opens an authenticated
 * delivery link that rechecks the exact source before anything is shown.
 */
export const CoworkNotificationClass = z.enum([
  /** A Cowork turn the person started reached its end (completed, failed or cancelled). */
  'turn_complete',
  /** An open question from an AI employee on a live turn the person may decide. */
  'needs_input',
  /** An open tool (invocation) permission request on a live turn the person may decide. */
  'tool_permission',
  /** A routine occurrence the person sponsors (or ran now) fired, was skipped, denied or expired. */
  'routine_event',
]);
export type CoworkNotificationClass = z.infer<typeof CoworkNotificationClass>;

/**
 * The outcome of the last owner-triggered device test, apart from the classes and from
 * delivery history. `accepted` is the push service taking it, not proof the browser showed it.
 */
export const DeviceTestOutcome = z.enum([
  'accepted',
  'rejected',
  'rate_limited',
  /** The request failed or was not answered: it may or may not have arrived. */
  'network_uncertain',
  /** The server has no push sender (no VAPID keys); nothing was sent. */
  'not_configured',
  /** The browser is paused; nothing was sent. */
  'device_paused',
]);

export const DeviceTestResult = z
  .object({
    outcome: DeviceTestOutcome,
    at: Timestamp,
    /** The push service's HTTP status, when one answered. */
    httpStatus: z.number().int().min(100).max(599).nullable(),
  })
  .strict()
  .meta({ id: 'DeviceTestResult' });

/**
 * One browser's Cowork choices as its owner sees them. `revision` is 0 until the person saves a
 * choice (every class off). Server sender availability, the device pause and the last test are
 * reported separately; the browser's own notification permission is read on the device itself
 * and never stored.
 */
export const CoworkNotificationPreferences = z
  .object({
    subscriptionId: Uuid,
    turnComplete: z.boolean(),
    needsInput: z.boolean(),
    toolPermission: z.boolean(),
    routineEvent: z.boolean(),
    revision: z.number().int().min(0),
    /** Whether this deployment can send browser pushes at all (VAPID keys configured). */
    senderAvailable: z.boolean(),
    /** The end of a pause still in effect; null when the browser is not paused. */
    pausedUntil: Timestamp.nullable(),
    lastTest: DeviceTestResult.nullable(),
  })
  .strict()
  .meta({ id: 'CoworkNotificationPreferences' });

/** Replace the four choices, if they are still at `expectedRevision` (else 412). */
export const CoworkNotificationPreferencesUpdate = z
  .object({
    expectedRevision: z.number().int().min(0),
    turnComplete: z.boolean(),
    needsInput: z.boolean(),
    toolPermission: z.boolean(),
    routineEvent: z.boolean(),
  })
  .strict()
  .meta({ id: 'CoworkNotificationPreferencesUpdate' });

/** The owner-triggered device test takes no input (one per browser per minute). */
export const DeviceTestRequest = z.object({}).strict().meta({ id: 'DeviceTestRequest' });

/** The wire name of each class's choice. */
export const COWORK_CLASS_FIELD = {
  turn_complete: 'turnComplete',
  needs_input: 'needsInput',
  tool_permission: 'toolPermission',
  routine_event: 'routineEvent',
} as const satisfies Record<CoworkNotificationClass, string>;
