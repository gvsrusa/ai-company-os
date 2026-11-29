import { sql, type Kysely } from 'kysely';

/**
 * A capability request's decisions are read in created_at order, but several decisions written
 * in one transaction (consolidation, consumer tasks released on delivery) all got the
 * transaction's now(), so their order was whatever the plan returned. The insertion time makes
 * that order the order they were recorded in. Existing rows keep their timestamps.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE capability_decisions ALTER COLUMN created_at SET DEFAULT clock_timestamp();
`.execute(db);
}
