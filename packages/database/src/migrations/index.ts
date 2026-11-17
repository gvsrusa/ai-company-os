import type { Migration } from 'kysely/migration';
import * as m0001 from './0001_core.js';
import * as m0002 from './0002_rls.js';

/** Ordered, static registry so migrations ship inside the built package. */
export const migrations: Record<string, Migration> = {
  '0001_core': m0001,
  '0002_rls': m0002,
};
