import pg from 'pg';
const c = new pg.Client({ connectionString: process.env.SU_URL });
await c.connect();
const r = await c.query(process.argv[2]);
console.log(JSON.stringify(r.rows, null, 0));
await c.end();
