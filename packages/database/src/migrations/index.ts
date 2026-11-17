import type { Migration } from 'kysely/migration';
import * as m0001 from './0001_core.js';
import * as m0002 from './0002_rls.js';
import * as m0003 from './0003_catalog.js';
import * as m0004 from './0004_runtime.js';
import * as m0005 from './0005_engineering.js';

/** Ordered, static registry so migrations ship inside the built package. */
export const migrations: Record<string, Migration> = {
  '0001_core': m0001,
  '0002_rls': m0002,
  '0003_catalog': m0003,
  '0004_runtime': m0004,
  '0005_engineering': m0005,
};
