import type { z } from 'zod';
import type { DeviceTestResult, PushLastDelivery } from '@aicos/contracts';

/**
 * Notification kinds and delivery states in plain language, shared by the opt-in control, the
 * device list and a device's recent deliveries (ADR-0142, ADR-0150). Not a client module, so
 * server pages read the values themselves.
 */
export type Kind =
  | 'approval'
  | 'task_review'
  | 'failed_run'
  | 'blocked_task'
  | 'verification_due'
  | 'staging_invalidated'
  | 'migration_ready'
  | 'plan_ready'
  | 'plan_failed'
  | 'rework_requested'
  | 'capability_question'
  | 'run_outcome_unknown'
  | 'tracker_conflict'
  | 'review_question'
  | 'review_answer'
  | 'review_returned'
  | 'knowledge_reopened';
/** `optIn`: never chosen for you; a new subscription starts without it (ADR-0134). */
export const KINDS: { value: Kind; label: string; optIn?: true }[] = [
  { value: 'approval', label: 'Approvals' },
  { value: 'task_review', label: 'Reviews' },
  { value: 'failed_run', label: 'Failed runs and handoffs' },
  { value: 'blocked_task', label: 'Blocked tasks' },
  { value: 'verification_due', label: 'Production checks' },
  // ADR-0096: each its own opt-in; an existing subscription does not gain them.
  { value: 'staging_invalidated', label: 'Staging evidence changes' },
  { value: 'migration_ready', label: 'Migrations to close' },
  // ADR-0101: its own opt-in too; opens the exact draft and its review controls.
  { value: 'plan_ready', label: 'Plans ready for review' },
  // ADR-0103: separate from ready plans; the reason stays on the authenticated page.
  { value: 'plan_failed', label: 'Plans that failed to generate' },
  // ADR-0117: opens the task's run preview; nothing starts until you choose.
  { value: 'rework_requested', label: 'Requested rework to start' },
  // ADR-0125: opens the request's answer form; the question itself stays on the page.
  { value: 'capability_question', label: 'Provider questions to answer or recover' },
  // ADR-0134: owners only, off unless chosen; opens the run's outcome panel, nothing else.
  { value: 'run_outcome_unknown', label: 'Run outcomes still unknown (owners)', optIn: true },
  // ADR-0163: owners and admins, off unless chosen; opens that conflict's side-by-side form.
  {
    value: 'tracker_conflict',
    label: 'Issue sync conflicts to resolve (owners and admins)',
    optIn: true,
  },
  // ADR-0168: off unless chosen; each opens the exact question, whose text stays on the page.
  { value: 'review_question', label: 'Review questions for you', optIn: true },
  { value: 'review_answer', label: 'Answers to your review questions', optIn: true },
  // ADR-0183: off unless chosen; opens the returned question and its "Ask someone else" control.
  { value: 'review_returned', label: 'Review questions returned to you', optIn: true },
  // ADR-0186: off unless chosen; opens the corrected version's undecided accepted work.
  {
    value: 'knowledge_reopened',
    label: 'Accepted work you reviewed, reopened by a knowledge correction',
    optIn: true,
  },
];

/**
 * ADR-0247: the four Cowork classes, each chosen per browser on that browser's page (off until
 * chosen). `field` is the class's name in the preferences contract.
 */
export const COWORK_CLASSES = [
  {
    value: 'turn_complete',
    field: 'turnComplete',
    label: 'Turn complete',
    help: 'A Cowork turn you started finishes, fails or is stopped.',
  },
  {
    value: 'needs_input',
    field: 'needsInput',
    label: 'Needs your input',
    help: 'An AI employee asked a question on a turn you may decide.',
  },
  {
    value: 'tool_permission',
    field: 'toolPermission',
    label: 'Tool permission',
    help: 'A tool waits for your allow or deny on a turn you may decide.',
  },
  {
    value: 'routine_event',
    field: 'routineEvent',
    label: 'Routine occurrence',
    help: 'A routine you sponsor or ran now fires, is skipped, is denied or expires.',
  },
] as const;

export const KIND_LABELS: Record<string, string> = Object.fromEntries([
  ...KINDS.map((k) => [k.value, k.label]),
  ...COWORK_CLASSES.map((c) => [c.value, `Cowork: ${c.label.toLowerCase()}`]),
]);

/** ADR-0247: the last device test's outcome in plain language. */
export const DEVICE_TEST_TEXT: Record<z.infer<typeof DeviceTestResult>['outcome'], string> = {
  accepted:
    'Test accepted by the push service. Whether the browser showed it depends on the browser and device.',
  rejected: 'Test refused by the push service.',
  rate_limited: 'The push service asked to try later; the test was not delivered.',
  network_uncertain:
    'The connection to the push service failed; the test may or may not have arrived.',
  not_configured: 'Not sent: browser notifications are not set up on this deployment.',
  device_paused: 'Not sent: this browser is paused.',
};

type Last = z.infer<typeof PushLastDelivery>;
/** ADR-0142: a short word for each state, and the badge tone it takes (outcomes only coloured). */
export const DELIVERY_STATE: Record<Last['state'], { status: string; text: string }> = {
  accepted: { status: 'accepted', text: 'Accepted by push service' },
  waiting: { status: 'queued', text: 'Waiting to send' },
  retry_scheduled: { status: 'pending', text: 'Retry scheduled' },
  retries_exhausted: { status: 'failed', text: 'Not delivered' },
  rejected: { status: 'failed', text: 'Refused by push service' },
  network_uncertain: { status: 'unknown', text: 'Not confirmed' },
  skipped_work_moved: { status: 'skipped', text: 'Skipped: the work moved' },
  skipped_already_alerted: { status: 'skipped', text: 'Skipped: already alerted' },
  skipped_kind_off: { status: 'skipped', text: 'Skipped: kind turned off' },
  skipped_already_seen: { status: 'skipped', text: 'Already seen' },
  skipped_expired: { status: 'skipped', text: 'Skipped: too old to send' },
  skipped_not_member: { status: 'skipped', text: 'Skipped: not an active member' },
  // ADR-0193: told apart from a failed send.
  skipped_device_paused: { status: 'skipped', text: 'Skipped: device paused' },
  skipped_not_configured: { status: 'skipped', text: 'Skipped: push not set up' },
  skipped: { status: 'skipped', text: 'Skipped' },
};

/**
 * ADR-0193 "Pause until…": the lengths offered, each turned into one absolute end when the
 * person confirms (the server stores that instant, never a length).
 */
export const PAUSE_LENGTHS: { value: string; label: string; minutes: number }[] = [
  { value: '30m', label: '30 minutes', minutes: 30 },
  { value: '1h', label: '1 hour', minutes: 60 },
  { value: '2h', label: '2 hours', minutes: 120 },
  { value: '4h', label: '4 hours', minutes: 240 },
  { value: '8h', label: '8 hours', minutes: 480 },
  { value: '1d', label: '1 day', minutes: 1440 },
  { value: '3d', label: '3 days', minutes: 4320 },
  { value: '7d', label: '7 days', minutes: 10080 },
];
