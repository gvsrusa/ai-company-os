import { execFileSync } from 'node:child_process';
import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const OUT = '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/astra/r26-C';
const T = '42522b5f-f718-45ad-aa96-4284008536c3';
const sql = (q) =>
  execFileSync('docker', ['exec', 'aicos-postgres-1', 'psql', '-q', '-U', 'postgres', '-d', 'aicos', '-Atc', q]).toString().trim();
const ids = sql(`INSERT INTO companies (tenant_id, slug, name) VALUES ('${T}','r26c-north','Northwind Studio'),('${T}','r26c-acme','Acme Robotics') RETURNING id`).split('\n');
const results = {};
try {
  for (const [name, opts] of [
    ['1440-light', { width: 1440, height: 900, dark: false }],
    ['375-dark', { width: 375, height: 800, dark: true }],
  ]) {
    const { page, close } = await open('alice@alpha.test', opts);
    try {
      await page.goto(`http://localhost:3000/t/${T}`);
      await page.waitForSelector('#first-deliverable-h');
      results[`home-${name}`] = await shot(page, `${OUT}/home-offer-${name}.png`);
      await page.getByRole('button', { name: /Create the first project in Acme Robotics/ }).click();
      await page.getByRole('dialog').waitFor();
      results[`dialog-${name}`] = await shot(page, `${OUT}/dialog-${name}.png`);
      await page.keyboard.press('Escape');
      await page.selectOption('#first-project-company', ids[0]);
      await page.getByRole('button', { name: 'Show company' }).click();
      await page.waitForURL(/firstProject=/);
      results[`chosen-${name}`] = await shot(page, `${OUT}/home-chosen-${name}.png`);
    } finally {
      await close();
    }
  }
  // A teammate's project in Northwind: asking for it names that project instead.
  sql(`INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ('${T}','${ids[0]}','r26c-site','Website relaunch')`);
  for (const [name, opts] of [
    ['1440-light', { width: 1440, height: 900, dark: false }],
    ['375-dark', { width: 375, height: 800, dark: true }],
  ]) {
    const { page, close } = await open('alice@alpha.test', opts);
    try {
      await page.goto(`http://localhost:3000/t/${T}?firstProject=${ids[0]}#first-deliverable-h`);
      await page.waitForSelector('#first-deliverable-h');
      results[`created-${name}`] = await shot(page, `${OUT}/home-created-${name}.png`);
    } finally {
      await close();
    }
  }
} finally {
  sql(`DELETE FROM projects WHERE company_id IN ('${ids.join("','")}')`);
  sql(`DELETE FROM companies WHERE id IN ('${ids.join("','")}')`);
}
console.log(JSON.stringify(results, null, 1));
