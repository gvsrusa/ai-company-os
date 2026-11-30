import { createRequire } from 'node:module';
const req = createRequire('/Users/gvsrusa/PWA/ai-company-os/package.json');
const pg = req('pg');
const c = new pg.Client({ connectionString: 'postgres://postgres:dev-only-postgres@127.0.0.1:55432/aicos' });
await c.connect();
const r = await c.query(process.argv[2]);
console.table(r.rows);
await c.end();
