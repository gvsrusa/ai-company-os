import { createRequire } from 'node:module';
const req = createRequire('/Users/gvsrusa/PWA/ai-company-os/packages/database/package.json');
const pg = req('pg');
const c = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
await c.connect();
await c.query("SET app.bypass = 'on'").catch(()=>{});
for (const sql of process.argv.slice(2)) console.log(JSON.stringify((await c.query(sql)).rows, null, 0));
await c.end();
