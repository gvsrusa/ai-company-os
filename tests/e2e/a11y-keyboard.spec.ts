import { atApp, apiOrigin as API } from './origins.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, test, type Browser, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { OIDC } from '../support/env.js';

/**
 * NFR-006: accessibility of the pages added by the PRD-completion tasks (1–14) and keyboard-only
 * use of the main flows. Data is arranged through the public API with real Keycloak tokens
 * (test-only direct-grant client); every check runs in the real browser against the real stack.
 *
 * - Every page: no serious/critical axe violations (WCAG 2.2 AA tags), a page title naming the
 *   page, one main landmark, one h1, no skipped heading level, every nav landmark named, every
 *   field labelled, and no horizontal scrolling at a 320 px viewport (reflow). All violations (any impact) and the
 *   landmark/heading inventory are written to test-results/a11y-inventory.json, which
 *   docs/design/a11y-audit.md records.
 * - Keyboard only: the skip link is the first stop and visible when focused, and it moves
 *   sequential focus into main; every stop shows a visible focus indicator; the primary actions of
 *   the main flows (add a requirement, create a task, decide an approval) are reached and
 *   completed with Tab, typing and Enter alone.
 */
const run = Date.now().toString(36);
const inventory: Record<string, unknown> = {};

async function token(user: string) {
  const r = await fetch(OIDC.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: OIDC.testClientId,
      username: user,
      password: OIDC.password,
      scope: 'openid',
    }),
  });
  return ((await r.json()) as { access_token: string }).access_token;
}
const caller = (tok: string, tenant?: string) => async (path: string, body?: unknown) => {
  const r = await fetch(`${API}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${tok}`,
      'content-type': 'application/json',
      ...(tenant ? { 'x-tenant-id': tenant } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await r.json()) as { id: string; code: string; status: string };
  if (r.status >= 300) throw new Error(`${path} → ${r.status} ${JSON.stringify(json)}`);
  return json;
};

async function login(browser: Browser, user: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/');
  await page.fill('#username', user);
  await page.fill('#password', OIDC.password);
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
  return { context, page };
}

/** Axe (WCAG 2.2 AA tags) plus a landmark and heading inspection, recorded in the inventory. */
async function audit(page: Page, where: string) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const structure = await page.evaluate(() => {
    const name = (el: Element) =>
      el.getAttribute('aria-label') ??
      (el.getAttribute('aria-labelledby')
        ? document.getElementById(el.getAttribute('aria-labelledby')!)?.textContent?.trim()
        : null) ??
      null;
    const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')]
      .filter((h) => (h as HTMLElement).offsetParent !== null || h.tagName === 'H1')
      .map((h) => ({ level: Number(h.tagName[1]), text: h.textContent?.trim().slice(0, 80) }));
    const skipped: string[] = [];
    headings.forEach((h, i) => {
      const prev = headings[i - 1];
      if (prev && h.level > prev.level + 1)
        skipped.push(`h${prev.level} → h${h.level} "${h.text}"`);
    });
    return {
      title: document.title,
      lang: document.documentElement.lang,
      main: document.querySelectorAll('main').length,
      banner: document.querySelectorAll('body > header, header.topbar').length,
      navs: [...document.querySelectorAll('nav')].map((n) => name(n)),
      regions: [...document.querySelectorAll('section[aria-labelledby], section[aria-label]')]
        .map((s) => name(s))
        .filter(Boolean),
      h1: headings.filter((h) => h.level === 1).map((h) => h.text),
      skipped,
      unlabelledFields: [
        ...document.querySelectorAll('input:not([type=hidden]), select, textarea'),
      ].filter(
        (f) =>
          !f.getAttribute('aria-label') &&
          !f.getAttribute('aria-labelledby') &&
          !(f.id && document.querySelector(`label[for="${CSS.escape(f.id)}"]`)) &&
          !f.closest('label'),
      ).length,
    };
  });
  inventory[where] = {
    url: (new URL(page.url()).pathname + new URL(page.url()).search).replace(
      /[0-9a-f-]{36}/g,
      ':id',
    ),
    ...structure,
    violations: r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length })),
  };
  expect(
    r.violations
      .filter((v) => v.impact === 'critical' || v.impact === 'serious')
      .map((v) => `${where}: ${v.id} (${v.nodes.length}) ${v.help}`),
  ).toEqual([]);
  expect(structure.title, `${where}: page title names the page`).toMatch(/^.+ · AI Company OS$/);
  expect(structure.lang).toBe('en');
  expect(structure.main, `${where}: one main landmark`).toBe(1);
  expect(structure.h1, `${where}: one h1`).toHaveLength(1);
  expect(structure.skipped, `${where}: heading levels`).toEqual([]);
  expect(structure.navs.every(Boolean), `${where}: named navigation landmarks`).toBe(true);
  expect(structure.unlabelledFields, `${where}: labelled form fields`).toBe(0);
}

/** The focused element and whether it shows a visible focus indicator. */
async function focused(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return null;
    const s = getComputedStyle(el);
    const outline = s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2;
    const ring = s.boxShadow !== 'none';
    const r = el.getBoundingClientRect();
    const label =
      el.getAttribute('aria-label') ??
      (el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent : null) ??
      el.textContent ??
      '';
    return {
      tag: el.tagName.toLowerCase(),
      name: label.trim().replace(/\s+/g, ' ').slice(0, 80),
      inMain: !!el.closest('main'),
      visibleFocus: outline || ring,
      onScreen: r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0,
    };
  });
}

/** Presses Tab until the focused element matches; every stop on the way must show focus. */
async function tabTo(page: Page, match: (f: { tag: string; name: string }) => boolean, max = 250) {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    // Focus is in flight while a dialog opens and while its focus trap wraps round.
    await page.waitForFunction(
      () => !document.activeElement?.hasAttribute('data-base-ui-focus-guard'),
    );
    const f = await focused(page);
    if (!f) continue;
    expect(f.visibleFocus, `focus indicator on ${f.tag} "${f.name}"`).toBe(true);
    if (match(f)) return { ...f, stops: i + 1 };
  }
  throw new Error('target not reached by keyboard');
}

/** On a fresh load of the current page: Tab, Enter on the skip link, Tab lands inside main. */
async function skipLinkWorks(page: Page, where: string) {
  await page.goto(page.url().replace(/#.*$/, ''));
  await page.keyboard.press('Tab');
  const first = await focused(page);
  expect(first?.name, `${where}: skip link is the first tab stop`).toBe('Skip to content');
  expect(first?.onScreen, `${where}: skip link visible when focused`).toBe(true);
  const box = await page.getByRole('link', { name: 'Skip to content' }).boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#main$/);
  await page.keyboard.press('Tab');
  const next = await focused(page);
  expect(next?.inMain, `${where}: focus continues inside main after the skip link`).toBe(true);
}

test.afterAll(() => {
  mkdirSync('test-results', { recursive: true });
  let prior: Record<string, unknown> = {};
  try {
    prior = JSON.parse(readFileSync('test-results/a11y-inventory.json', 'utf8'));
  } catch {
    /* first run */
  }
  writeFileSync(
    'test-results/a11y-inventory.json',
    JSON.stringify({ ...prior, ...inventory }, null, 2),
  );
});

test('NFR-006: pages added by the PRD-completion tasks pass axe and the structure checks', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  // ---- Arrange through the API.
  const alice = await token('alice@alpha.test');
  const tenant = (await caller(alice)('/v1/tenants', { slug: `a11y-${run}`, name: `A11y ${run}` }))
    .id;
  const a = caller(alice, tenant);
  const company = (
    await caller(alice)(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  const project = (
    await a(`/v1/companies/${company}/projects`, { slug: 'commerce', name: 'Commerce' })
  ).id;
  const product = (await a(`/v1/companies/${company}/products`, { slug: 'shop', name: 'Shop' })).id;
  const app = (
    await a(`/v1/companies/${company}/applications`, {
      slug: 'commerce-api',
      name: 'Commerce API',
      productId: product,
      owningProjectId: project,
    })
  ).id;
  const repo = (
    await a(`/v1/applications/${app}/repositories`, { url: 'https://github.com/acme/orders' })
  ).id;
  const revision = 'a'.repeat(40);
  const digest = `sha256:${'b'.repeat(64)}`;
  await a(`/v1/applications/${app}/builds`, {
    repositoryId: repo,
    revision,
    status: 'succeeded',
    startedAt: '2026-11-17T10:00:00Z',
    finishedAt: '2026-11-17T10:05:00Z',
    artifacts: [{ name: 'ghcr.io/acme/orders', digest, kind: 'container' }],
  });
  const deployment = (
    await a(`/v1/applications/${app}/deployments`, {
      environment: 'production',
      revision,
      artifactDigest: digest,
    })
  ).id;
  const approval = (
    await a(`/v1/companies/${company}/approval-requests`, {
      action: 'deployment.promote',
      target: { deploymentId: deployment },
      reason: 'Release 1.0 is verified in staging.',
    })
  ).id;
  const objective = (await a(`/v1/companies/${company}/objectives`, { title: 'Grow exports' })).id;
  const requirement = (
    await a(`/v1/projects/${project}/requirements`, { statement: 'Orders can be exported' })
  ).id;
  const designSystem = (await a(`/v1/companies/${company}/design-systems`, { name: 'Acme UI' })).id;
  const iface = (
    await a(`/v1/applications/${app}/interfaces`, { slug: 'orders', name: 'Orders API' })
  ).id;
  const contract = JSON.parse(
    readFileSync(new URL('../fixtures/commerce-orders.v1.openapi.json', import.meta.url), 'utf8'),
  );
  await a(`/v1/interfaces/${iface}/versions`, {
    semanticVersion: '1.0.0',
    environments: ['staging'],
    requiredScopes: [],
    contract,
  });
  const proposal = (
    await a(`/v1/interfaces/${iface}/change-proposals`, { semanticVersion: '1.1.0', contract })
  ).id;
  await a(`/v1/companies/${company}/signals`, {
    kind: 'incident',
    severity: 'high',
    title: 'Checkout errors',
    details: 'Spike of 500s.',
  });

  // ---- Visit every page in the browser.
  const { context, page } = await login(browser, 'alice@alpha.test');
  const t = `/t/${tenant}`;
  const pages: [string, string, RegExp | string][] = [
    ['company dashboard', `${t}/c/${company}`, 'Acme'],
    ['project dashboard', `${t}/p/${project}`, 'Commerce'],
    ['requirement trace', `${t}/r/${requirement}`, /Orders can be exported/],
    ['objective', `${t}/o/${objective}`, 'Grow exports'],
    ['design systems', `${t}/c/${company}/design-systems`, 'Design systems'],
    ['design system', `${t}/ds/${designSystem}`, 'Acme UI'],
    ['change proposal', `${t}/cp/${proposal}`, /1\.1\.0/],
    ['deployment (release trace)', `${t}/d/${deployment}`, /production/i],
    ['approval center', `${t}/approvals`, 'Approvals'],
    ['approval detail', `${t}/approvals/${approval}`, /Promote/],
    ['catalog', `${t}/c/${company}/catalog`, 'Find an API'],
    ['capability requests', `${t}/c/${company}/requests`, 'Cross-team requests'],
    ['incidents', `${t}/c/${company}/incidents`, /Incidents/],
    ['operations', `${t}/operations`, /Operations/],
    ['application', `${t}/a/${app}`, 'Commerce API'],
    ['interface', `${t}/i/${iface}`, 'Orders API'],
    // Content that used to sit on these pages now lives on their tabs (`?tab=`).
    ['project dashboard (plan)', `${t}/p/${project}?tab=plan`, 'Commerce'],
    ['project dashboard (design)', `${t}/p/${project}?tab=design`, 'Commerce'],
    ['project dashboard (activity)', `${t}/p/${project}?tab=activity`, 'Commerce'],
    ['incidents (ownership)', `${t}/c/${company}/incidents?tab=ownership`, /Incidents/],
    ['incidents (attestations)', `${t}/c/${company}/incidents?tab=attestations`, /Incidents/],
    ['incidents (settings)', `${t}/c/${company}/incidents?tab=settings`, /Incidents/],
    ['operations (usage)', `${t}/operations?tab=usage`, /Operations/],
    ['operations (audit)', `${t}/operations?tab=audit`, /Operations/],
    ['application (dependencies)', `${t}/a/${app}?tab=dependencies`, 'Commerce API'],
    ['application (repositories)', `${t}/a/${app}?tab=repositories`, 'Commerce API'],
    ['application (releases)', `${t}/a/${app}?tab=releases`, 'Commerce API'],
    ['application (data)', `${t}/a/${app}?tab=data`, 'Commerce API'],
    ['application (access)', `${t}/a/${app}?tab=access`, 'Commerce API'],
    ['interface (lifecycle)', `${t}/i/${iface}?tab=lifecycle`, 'Orders API'],
    ['interface (proposals)', `${t}/i/${iface}?tab=proposals`, 'Orders API'],
  ];
  for (const [where, url, h1] of pages) {
    await page.goto(url);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(h1);
    await audit(page, where);
  }
  // Reflow (WCAG 1.4.10): no horizontal page scroll at a 320 px viewport. Wide data tables
  // scroll inside their own container, which the criterion allows.
  await page.setViewportSize({ width: 320, height: 800 });
  const reflow: Record<string, number> = {};
  for (const [where, url] of pages) {
    await page.goto(url);
    reflow[where] = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
  }
  inventory['reflow at 320px (overflow px)'] = reflow;
  expect(Object.entries(reflow).filter(([, px]) => px > 0)).toEqual([]);
  await page.setViewportSize({ width: 1280, height: 720 });
  // Signed-out page (no session needed).
  await page.goto('/signed-out');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await audit(page, 'signed out');
  await context.close();
});

test('NFR-006: keyboard only — skip link, visible focus, and the main flows', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const alice = await token('alice@alpha.test');
  const carol = await token('carol@alpha.test');
  const tenant = (await caller(alice)('/v1/tenants', { slug: `kbd-${run}`, name: `Kbd ${run}` }))
    .id;
  const inv = (await caller(alice)(`/v1/tenants/${tenant}/invitations`, {
    role: 'admin',
  })) as unknown as { code: string };
  await caller(carol)('/v1/invitations/redeem', { code: inv.code });
  const a = caller(alice, tenant);
  const c = caller(carol, tenant);
  const company = (
    await caller(alice)(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  const project = (
    await a(`/v1/companies/${company}/projects`, { slug: 'commerce', name: 'Commerce' })
  ).id;
  const product = (await a(`/v1/companies/${company}/products`, { slug: 'shop', name: 'Shop' })).id;
  const app = (
    await a(`/v1/companies/${company}/applications`, {
      slug: 'commerce-api',
      name: 'Commerce API',
      productId: product,
      owningProjectId: project,
    })
  ).id;
  const repo = (
    await a(`/v1/applications/${app}/repositories`, { url: 'https://github.com/acme/orders' })
  ).id;
  const revision = 'c'.repeat(40);
  const digest = `sha256:${'d'.repeat(64)}`;
  await a(`/v1/applications/${app}/builds`, {
    repositoryId: repo,
    revision,
    status: 'succeeded',
    startedAt: '2026-11-17T10:00:00Z',
    finishedAt: '2026-11-17T10:05:00Z',
    artifacts: [{ name: 'ghcr.io/acme/orders', digest, kind: 'container' }],
  });
  const deployment = (
    await a(`/v1/applications/${app}/deployments`, {
      environment: 'production',
      revision,
      artifactDigest: digest,
    })
  ).id;
  // Carol asks; Alice (another person, owner) decides with the keyboard alone.
  const approval = (
    await c(`/v1/companies/${company}/approval-requests`, {
      action: 'deployment.promote',
      target: { deploymentId: deployment },
      reason: 'Release 2.0 is verified in staging.',
    })
  ).id;

  const { context, page } = await login(browser, 'alice@alpha.test');
  const t = `/t/${tenant}`;
  const kbd: Record<string, unknown> = {};

  // ---- Project: skip link, then add a requirement and create a task without a pointer.
  await page.goto(`${t}/p/${project}`);
  await skipLinkWorks(page, 'project');
  await page.goto(`${t}/p/${project}`);
  // Requirements live on the "Plan" tab; the form is a dialog behind the "New requirement"
  // button (docs/design/enterprise-ui.md).
  const plan = await tabTo(page, (f) => f.tag === 'a' && f.name.startsWith('Plan'));
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\?tab=plan$/);
  const summary = await tabTo(page, (f) => f.tag === 'button' && f.name === 'New requirement');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'New requirement' })).toBeVisible();
  await tabTo(page, (f) => f.name.startsWith('Requirement statement'));
  await page.keyboard.type(`Exports are keyboard friendly ${run}`);
  await tabTo(page, (f) => f.name.startsWith('Rationale'));
  await page.keyboard.type('Keyboard-only users export orders.');
  const add = await tabTo(page, (f) => f.tag === 'button' && f.name === 'Add requirement');
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('cell', { name: `Exports are keyboard friendly ${run}` }),
  ).toBeVisible();
  kbd['add requirement'] = {
    planStops: plan.stops,
    summaryStops: summary.stops,
    submitStops: add.stops,
  };

  // The task form is a drawer behind the "Create the first task" button (no tasks yet).
  await page.goto(`${t}/p/${project}`);
  const newTask = await tabTo(
    page,
    (f) => f.tag === 'button' && f.name === 'Create the first task',
  );
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Create the first task' })).toBeVisible();
  const title = await tabTo(page, (f) => f.tag === 'input' && f.name.startsWith('Title'));
  await page.keyboard.type(`Keyboard task ${run}`);
  await tabTo(page, (f) => f.name.startsWith('Acceptance criteria'));
  await page.keyboard.type('Works without a mouse.');
  const create = await tabTo(page, (f) => f.tag === 'button' && f.name === 'Create task');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1 })).toContainText(`Keyboard task ${run}`);
  kbd['create task'] = {
    openStops: newTask.stops,
    titleStops: title.stops,
    submitStops: create.stops,
  };
  await skipLinkWorks(page, 'task');

  // ---- Approval center → detail → decide, keyboard only.
  await page.goto(`${t}/approvals`);
  await skipLinkWorks(page, 'approvals');
  await page.goto(`${t}/approvals`);
  const open = await tabTo(page, (f) => f.tag === 'a' && /^Promote /.test(f.name));
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/approvals/${approval}$`));
  // After a client-side navigation focus stays on the activated link's position; a fresh load
  // starts at the top (see docs/design/a11y-audit.md, finding K2).
  await skipLinkWorks(page, 'approval detail');
  await page.goto(page.url().replace(/#.*$/, ''));
  const decision = await tabTo(page, (f) => f.tag === 'select' && f.name === 'Decision');
  await expect(page.getByLabel('Decision', { exact: true })).toHaveValue('approve');
  await tabTo(page, (f) => f.tag === 'textarea' && f.name.startsWith('Reason'));
  await page.keyboard.type('Verified in staging; approved from the keyboard.');
  const record = await tabTo(page, (f) => f.tag === 'button' && f.name === 'Record decision');
  await page.keyboard.press('Enter');
  await expect(page.getByText(/Approved so far: 1\./)).toBeVisible();
  await page.reload();
  await expect(page.getByText('Approved', { exact: true }).first()).toBeVisible();
  kbd['decide approval'] = {
    linkStops: open.stops,
    decisionStops: decision.stops,
    submitStops: record.stops,
  };
  inventory['keyboard'] = kbd;
  await context.close();
});
