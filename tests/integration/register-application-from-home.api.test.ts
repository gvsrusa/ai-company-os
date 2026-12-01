import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Application,
  ApplicationPage,
  CodingSetup,
  FirstDeliverableResume,
  InvitationCreated,
  Project,
  ProjectPage,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { setupLink } from '../../apps/web/src/components/setup-actions.js';

/**
 * ADR-0158: Home's "Register an application" names the project the checklist judged, so the
 * registration form opens with that project (read directly, however many projects exist) and
 * returns to its checklist. Opening it creates nothing; a project of another company cannot be
 * substituted; an auditor cannot submit; a teammate's registration meanwhile shows on the
 * refreshed checklist and another application stays possible. Real PostgreSQL and Keycloak.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member, the teammate
let bob: ApiClient; // another tenant
let tenant: string;
let h: Record<string, string>;
let acme: string;
let other: string;
let product: string;
let shop: string;
let shopWeb: string;
let foreignProject: string;
const base = () => `/t/${tenant}`;

const resume = async (who: ApiClient, project: string) =>
  FirstDeliverableResume.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/first-deliverable?project=${project}`)
        .expect(200)
    ).body,
  );
/** Home's link for a project, and the project it names (what the registration page reads). */
const homeLink = async (who: ApiClient, project: string) => {
  const s = (await resume(who, project)).selected;
  if (!s) throw new Error('no project selected');
  const link = setupLink(base(), s.company.id, s.project.id, s.actionStep);
  return { link, step: s.actionStep };
};
const named = (href: string) => new URL(href, 'http://web.test').searchParams.get('project');
const setup = async (who: ApiClient, project: string) =>
  CodingSetup.parse(
    (await who.at(native.publicUrl).get(`/v1/projects/${project}/coding-setup`, h).expect(200))
      .body,
  );
const appStep = async (who: ApiClient, project: string) => {
  const s = (await setup(who, project)).steps.find((x) => x.key === 'application');
  if (!s) throw new Error('no application step');
  return s;
};
const counts = async () =>
  (
    await db.su.query<{ apps: string; audits: string }>(
      `SELECT (SELECT count(*) FROM applications) AS apps, (SELECT count(*) FROM audit_events) AS audits`,
    )
  ).rows[0];
/** What the registration page reads: the company, the named project, products and owned apps. */
const openForm = async (who: ApiClient, company: string, project: string) => {
  await who.get(`/v1/companies/${company}`, h).expect(200);
  const p = Project.parse((await who.get(`/v1/projects/${project}`, h).expect(200)).body);
  await who.get(`/v1/companies/${company}/products?limit=100`, h).expect(200);
  const owned = ApplicationPage.parse(
    (
      await who
        .get(`/v1/companies/${company}/applications?project=${project}&limit=100`, h)
        .expect(200)
    ).body,
  );
  return { project: p, owned };
};
const register = (who: ApiClient, project: string, slug: string, status = 201) =>
  who
    .post(
      `/v1/companies/${acme}/applications`,
      { slug, name: slug, productId: product, owningProjectId: project },
      h,
    )
    .expect(status);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'register-from-home');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  h = { 'X-Tenant-Id': tenant };
  await createTenant(bob, 'register-from-home-other');
  acme = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' }).expect(201)
  ).body.id as string;
  other = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' })
      .expect(201)
  ).body.id as string;
  product = (
    await alice
      .post(`/v1/companies/${acme}/products`, { slug: 'shop', name: 'Shop' }, h)
      .expect(201)
  ).body.id as string;
  // Two similarly named projects: the link must keep the one the checklist judged.
  shop = (
    await alice
      .post(`/v1/companies/${acme}/projects`, { slug: 'shop', name: 'Shop' }, h)
      .expect(201)
  ).body.id as string;
  shopWeb = (
    await alice
      .post(`/v1/companies/${acme}/projects`, { slug: 'shop-web', name: 'Shop web' }, h)
      .expect(201)
  ).body.id as string;
  foreignProject = (
    await alice
      .post(`/v1/companies/${other}/projects`, { slug: 'shop-web', name: 'Shop web' }, h)
      .expect(201)
  ).body.id as string;
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('Register an application from Home (ADR-0158)', () => {
  it('opens the form for the intended project and creates nothing by opening it', async () => {
    const before = await counts();
    const { link, step } = await homeLink(alice, shopWeb);
    expect(step).toMatchObject({
      key: 'application',
      state: 'todo',
      nextAction: {
        kind: 'register_application',
        permitted: true,
        target: { type: 'project', id: shopWeb },
      },
    });
    expect(link).toEqual({
      kind: 'act',
      href: `${base()}/c/${acme}/portfolio/register?project=${shopWeb}`,
      label: 'Register an application',
    });
    const form = await openForm(alice, acme, named(link.href) ?? '');
    expect(form.project).toMatchObject({ id: shopWeb, name: 'Shop web', companyId: acme });
    expect(form.owned.items).toEqual([]);
    expect(await counts()).toEqual(before);
  });

  it('registers for that project only; its checklist moves on and the other stays to do', async () => {
    const a = Application.parse((await register(alice, shopWeb, 'shop-web-app')).body);
    expect(a.owningProjectId).toBe(shopWeb);
    expect(await appStep(alice, shopWeb)).toMatchObject({
      state: 'done',
      subject: { type: 'application', id: a.id },
    });
    expect((await appStep(alice, shop)).state).toBe('todo');
    // The next step for Home is now the repository on that application.
    expect((await homeLink(alice, shopWeb)).step?.key).toBe('repository_registered');
    const owned = ApplicationPage.parse(
      (await alice.get(`/v1/companies/${acme}/applications?project=${shopWeb}`, h).expect(200))
        .body,
    );
    expect(owned.items.map((x) => x.id)).toEqual([a.id]);
  });

  it('names a project beyond the first 100 and registers for it', async () => {
    for (let i = 0; i < 100; i++)
      await alice
        .post(
          `/v1/companies/${acme}/projects`,
          { slug: `filler-${String(i).padStart(3, '0')}`, name: `Filler ${i}` },
          h,
        )
        .expect(201);
    const late = Project.parse(
      (
        await alice
          .post(`/v1/companies/${acme}/projects`, { slug: 'late-shop', name: 'Late shop' }, h)
          .expect(201)
      ).body,
    );
    const picker = ProjectPage.parse(
      (await alice.get(`/v1/companies/${acme}/projects?limit=100`, h).expect(200)).body,
    );
    expect(picker.items.map((p) => p.id)).not.toContain(late.id);
    const { link } = await homeLink(alice, late.id);
    expect(link.kind).toBe('act');
    expect(named(link.href)).toBe(late.id);
    const form = await openForm(alice, acme, late.id);
    expect(form.project.name).toBe('Late shop');
    const a = Application.parse((await register(alice, late.id, 'late-shop-app')).body);
    expect(await appStep(alice, late.id)).toMatchObject({
      state: 'done',
      subject: { type: 'application', id: a.id },
    });
  });

  it('refuses a project of another company or tenant', async () => {
    const before = await counts();
    // The other company's project, under this company's URL: refused, nothing registered.
    const r = await register(alice, foreignProject, 'foreign-app', 404);
    expect(r.body.code).toBe('not_found');
    // The page's own reads: the project is another company's, and owns nothing here.
    const p = Project.parse(
      (await alice.get(`/v1/projects/${foreignProject}`, h).expect(200)).body,
    );
    expect(p.companyId).not.toBe(acme);
    const owned = ApplicationPage.parse(
      (
        await alice
          .get(`/v1/companies/${acme}/applications?project=${foreignProject}`, h)
          .expect(200)
      ).body,
    );
    expect(owned.items).toEqual([]);
    // Another tenant can neither read the project nor list or register on the company.
    await bob.get(`/v1/projects/${shopWeb}`, h).expect(404);
    await bob.get(`/v1/companies/${acme}/applications?project=${shopWeb}`, h).expect(404);
    await bob
      .post(
        `/v1/companies/${acme}/applications`,
        { slug: 'x', name: 'x', productId: product, owningProjectId: shopWeb },
        h,
      )
      .expect(404);
    expect(await counts()).toEqual(before);
  });

  it('an auditor is told who may register and cannot submit', async () => {
    const { link } = await homeLink(carol, shop);
    expect(link).toMatchObject({ kind: 'other', href: `${base()}/p/${shop}?tab=tasks#setup-h` });
    if (link.kind === 'other') expect(link.who).toMatch(/ can: register an application/);
    const before = await counts();
    await register(carol, shop, 'auditor-app', 403);
    expect(await counts()).toEqual(before);
  });

  it('a teammate registering meanwhile shows on the refreshed checklist; another stays possible', async () => {
    // Alice opens the form for Shop; Dave registers one for it before she submits.
    const { link } = await homeLink(alice, shop);
    expect(named(link.href)).toBe(shop);
    expect((await openForm(alice, acme, shop)).owned.items).toEqual([]);
    const theirs = Application.parse((await register(dave, shop, 'shop-by-dave')).body);
    // Returning to the checklist (or reopening the form) shows Dave's application.
    const step = await appStep(alice, shop);
    expect(step).toMatchObject({ state: 'done', subject: { type: 'application', id: theirs.id } });
    expect(step.evidence).toContain('shop-by-dave');
    expect((await openForm(alice, acme, shop)).owned.items.map((a) => a.id)).toEqual([theirs.id]);
    // Several applications per project are legitimate: hers is registered too.
    const mine = Application.parse((await register(alice, shop, 'shop-by-alice')).body);
    expect((await appStep(alice, shop)).evidence).toContain('shop-by-alice');
    const owned = ApplicationPage.parse(
      (await alice.get(`/v1/companies/${acme}/applications?project=${shop}`, h).expect(200)).body,
    );
    expect(owned.items.map((a) => a.id)).toEqual([theirs.id, mine.id]);
  });

  it('a project-filtered page cursor does not continue another filter', async () => {
    const first = ApplicationPage.parse(
      (await alice.get(`/v1/companies/${acme}/applications?project=${shop}&limit=1`, h).expect(200))
        .body,
    );
    expect(first.nextCursor).not.toBeNull();
    await alice
      .get(
        `/v1/companies/${acme}/applications?project=${shopWeb}&cursor=${encodeURIComponent(first.nextCursor ?? '')}`,
        h,
      )
      .expect(400);
    const next = ApplicationPage.parse(
      (
        await alice
          .get(
            `/v1/companies/${acme}/applications?project=${shop}&limit=1&cursor=${encodeURIComponent(first.nextCursor ?? '')}`,
            h,
          )
          .expect(200)
      ).body,
    );
    expect(next.items).toHaveLength(1);
    expect(next.items[0]?.name).toBe('shop-by-alice');
  });
});
