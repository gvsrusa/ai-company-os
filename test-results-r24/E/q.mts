import pg from 'pg';
import { pgUrl } from '../../tests/support/env.js';
const c = new pg.Client({ connectionString: pgUrl('postgres', 'aicos') });
await c.connect();
const r = await c.query(process.argv[2] ?? '');
console.log(JSON.stringify(r.rows, null, 1));
await c.end();
