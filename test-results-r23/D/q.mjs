import { createRequire } from 'node:module';
const req = createRequire('/Users/gvsrusa/PWA/ai-company-os/package.json');
const pg = req('pg');
const db = new pg.Client('postgres://postgres:dev-only-postgres@127.0.0.1:55432/aicos');
await db.connect();
for (const q of process.argv.slice(2)) console.log(JSON.stringify((await db.query(q)).rows));
await db.end();
