import pg from 'pg';
import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const OUT = '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/astra/r29-E';
const T = '7c9f9d7a-6f22-4647-835f-0471063728ee';
const C = '5c22d874-6746-4ede-90fd-c1dbe875bf75';
const ALICE = '809e046d-1d16-44ac-b873-6d0b0330797d';
const su = new pg.Client({ connectionString: 'postgres://postgres:dev-only-postgres@127.0.0.1:55432/aicos' });
await su.connect();
const ins = await su.query(
  `INSERT INTO objectives (tenant_id, company_id, title, owner_user_id, created_by) VALUES ($1,$2,'Launch the storefront',$3,$3) RETURNING id`,
  [T, C, ALICE],
);
const objectiveId = ins.rows[0].id;
try {
  for (const [w, hgt, dark, name] of [[1440, 900, false, 'light-1440'], [375, 812, true, 'dark-375']]) {
    const { page, close } = await open('alice@alpha.test', { width: w, height: hgt, dark });
    await page.goto(`http://localhost:3000/t/${T}?firstProject=${C}#first-deliverable-h`);
    await page.waitForLoadState('networkidle');
    console.log(name, 'home', JSON.stringify(await shot(page, `${OUT}/home-${name}.png`)));
    await page.getByRole('button', { name: /Create the first project/ }).click();
    await page.getByRole('dialog').waitFor();
    const sel = page.getByLabel('Objective');
    const opts = await sel.locator('option').allTextContents();
    await sel.selectOption(objectiveId);
    console.log(name, 'options', JSON.stringify(opts));
    console.log(name, 'form', JSON.stringify(await shot(page, `${OUT}/home-form-${name}.png`)));
    await close();
  }
  // Company changes page (regression; dev data has no task review questions).
  for (const [w, hgt, dark, name] of [[1440, 900, false, 'light-1440'], [375, 812, true, 'dark-375']]) {
    const { page, close } = await open('alice@alpha.test', { width: w, height: hgt, dark });
    await page.goto(`http://localhost:3000/t/4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4/c/ad44e648-19bf-4822-83b2-1f88e0a228fb/changes?window=30d`);
    await page.waitForLoadState('networkidle');
    console.log(name, 'changes', JSON.stringify(await shot(page, `${OUT}/changes-${name}.png`)));
    await close();
  }
} finally {
  await su.query(`DELETE FROM objectives WHERE id = $1`, [objectiveId]);
  await su.end();
}
