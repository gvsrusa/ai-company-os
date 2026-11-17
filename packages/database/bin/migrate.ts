import { migrateToLatest } from '../src/migrator.js';

const url = process.env.DATABASE_OWNER_URL;
if (!url) {
  console.error('DATABASE_OWNER_URL is required (migration role, never the runtime role).');
  process.exit(1);
}
const result = await migrateToLatest(url);
for (const r of result.results ?? []) console.log(`${r.status}: ${r.migrationName}`);
if (!result.results?.length) console.log('No pending migrations.');
