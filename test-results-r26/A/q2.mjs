import pg from 'pg';
const c = new pg.Client({ connectionString: process.env.SU_URL });
await c.connect();
const r = await c.query(`SELECT t.tenant_id, t.id, t.state, t.version, (SELECT count(*) FROM agent_runs a WHERE a.task_id=t.id AND a.state IN ('queued','running')) AS live FROM tasks t WHERE t.repository_id IS NOT NULL AND t.tenant_id IN ('8075e7fe-fe9e-4373-a2ea-91e9fa2d0ff6','4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4','3fe53c59-8d75-44af-802d-664608943b0b') ORDER BY t.updated_at DESC NULLS LAST LIMIT 8`).catch(e=>({rows:[String(e)]}));
console.log(r.rows);
const run = await c.query(`SELECT task_id FROM agent_runs WHERE id='ef634cff-4b2e-4270-acc1-0e3df55cc7eb'`);
console.log(run.rows);
await c.end();
