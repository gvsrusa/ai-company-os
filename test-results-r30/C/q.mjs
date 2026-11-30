import { createRequire } from 'node:module';
const req = createRequire('/Users/gvsrusa/PWA/ai-company-os/package.json');
const pg = req('pg');
const c = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
await c.connect();
const r = await c.query(process.argv[2], process.argv.slice(3));
console.log(JSON.stringify(r.rows, null, 1));
await c.end();
