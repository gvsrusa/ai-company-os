import pg from 'pg';
const c = new pg.Client({ connectionString: process.env.SU_URL });
await c.connect();
const u = await c.query(`SELECT user_id FROM memberships WHERE tenant_id='4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4' AND role='owner'`);
console.log(u.rows);
const runs = await c.query(`SELECT r.tenant_id, r.id, r.state FROM agent_runs r JOIN memberships m ON m.tenant_id = r.tenant_id AND m.user_id = $1 AND m.state='active' WHERE 'workspace_write' = ANY(r.effective_tools) ORDER BY r.created_at DESC LIMIT 3`, [u.rows[0].user_id]);
console.log(runs.rows);
await c.end();
