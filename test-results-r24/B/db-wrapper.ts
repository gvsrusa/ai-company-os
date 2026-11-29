// Stream B private: tests migrate up to R24B_MIGRATE_TO while a later stream's migration is broken.
import * as real from '../../tests/support/db.ts';
export * from '../../tests/support/db.ts';
export const createTestDatabase = (migrate?: string) =>
  real.createTestDatabase(migrate ?? process.env.R24B_MIGRATE_TO ?? 'latest');
