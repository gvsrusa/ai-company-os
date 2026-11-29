import { expect, it } from 'vitest';
import { createTestDatabase } from '../../tests/support/db.js';

// 0157 is registered: a fresh database migrated to latest has its column, guard and index.
// (Before it was saved, the draft's up() was applied on top of a fresh latest database.)
it('0157 applies on a fresh database (all current migrations)', async () => {
  const db = await createTestDatabase();
  try {
    const col = await db.su.query(
      `SELECT column_default FROM information_schema.columns WHERE table_name = 'task_run_intents' AND column_name = 'publish_only_if_green'`,
    );
    expect(col.rows).toEqual([{ column_default: 'false' }]);
    const idx = await db.su.query(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'task_run_intents_pending_expiry'`,
    );
    expect(idx.rows).toHaveLength(1);
    const f = await db.su.query(
      `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'task_run_intents'`,
    );
    expect(f.rows[0]?.relforcerowsecurity).toBe(true);
  } finally {
    await db.drop();
  }
}, 180_000);
