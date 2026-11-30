import pg from 'pg';
const c = new pg.Client({ connectionString: 'postgres://postgres:dev-only-postgres@127.0.0.1:55432/aicos' });
await c.connect();

const r = await c.query(process.argv[2]);
console.log(JSON.stringify(r.rows, null, 1));
await c.end();
