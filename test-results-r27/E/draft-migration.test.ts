import { expect, it } from 'vitest';
import { createTestDatabase } from '../../tests/support/db.js';

it('0161 applies on a fresh database with every registered migration', async () => {
  const db = await createTestDatabase();
  try {
    const r = await db.su.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'task_review_questions' AND column_name LIKE 'return%'`,
    );
    expect(r.rows.map((x) => x.column_name).sort()).toEqual(['return_reason', 'returned_at']);
  } finally {
    await db.drop();
  }
}, 180_000);
