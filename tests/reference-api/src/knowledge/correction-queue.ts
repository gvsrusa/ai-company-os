/**
 * ADR-0181: corrected knowledge versions with undecided accepted work (one SQL statement under the
 * reader's RLS). ADR-0186 moved the statement to `@aicos/database` (knowledge-corrections.ts) so
 * the outbox relay's push planner reads exactly the same rows; this module keeps the API's import.
 */
export { undecidedCorrections, type UndecidedCorrection } from '@aicos/database';
