import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CodingSetup, Repository } from '@aicos/contracts';
import {
  ProviderError,
  tenantSecretPrefix,
  type GitHubRepositoryService,
} from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { githubTransport } from '../support/github-transport.js';
import { gitRoot, type GitRoot } from '../support/git.js';
import { repositoryRowHref, setupLink } from '../../apps/web/src/components/setup-actions.js';

/**
 * ADR-0163: first-run repository verification follows the repository's own provider. The
 * checklist's "Verify the repository" (Home's link) opens the exact repository row; a local git
 * repository is verified there with zero connections and no connection id, a GitHub one only
 * through an active GitHub connection of its own company, rechecked at submission, with the
 * provider's observation deciding the status. Reading the checklist (Home) changes nothing.
 * Real PostgreSQL with RLS, Keycloak tokens and real git repositories on disk; GitHub is a
 * scripted stand-in for its repository read.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let repos: GitRoot;
let alice: ApiClient; // owner
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
/** Repositories the GitHub stand-in knows (owner/name); anything else is a 404. */
const onGitHub = new Set<string>();
let githubReads = 0;

const github = (() =>
  ({
    provider: 'github',
    getRepository: async (owner: string, name: string) => {
      githubReads += 1;
      if (!onGitHub.has(`${owner}/${name}`)) throw new ProviderError('Not Found', 404, false);
      return {
        providerRepoId: '4242',
        owner,
        name,
        defaultBranch: 'main',
        visibility: 'private' as const,
        headSha: 'a'.repeat(40),
      };
    },
  }) as unknown as GitHubRepositoryService) satisfies (token: string) => GitHubRepositoryService;

const setup = async (project: string) =>
  CodingSetup.parse(
    (await alice.at(native.publicUrl).get(`/v1/projects/${project}/coding-setup`, h).expect(200))
      .body,
  );
const repoRow = async (id: string) =>
  (
    await db.su.query<{
      verification_status: string;
      observed_at: Date | null;
      connection_id: string | null;
    }>(`SELECT verification_status, observed_at, connection_id FROM repositories WHERE id = $1`, [
      id,
    ])
  ).rows[0];

async function companyWith(slug: string) {
  return (await alice.post(`/v1/tenants/${tenant}/companies`, { slug, name: slug }).expect(201))
    .body.id as string;
}
/** A project owning one application. */
async function project(company: string, slug: string) {
  const id = (
    await alice.post(`/v1/companies/${company}/projects`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const product = (
    await alice.post(`/v1/companies/${company}/products`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const app = (
    await alice
      .post(
        `/v1/companies/${company}/applications`,
        { slug, name: `${slug} web`, productId: product, owningProjectId: id },
        h,
      )
      .expect(201)
  ).body.id as string;
  return { id, app };
}
const register = async (app: string, url: string) =>
  Repository.parse(
    (await alice.post(`/v1/applications/${app}/repositories`, { url }, h).expect(201)).body,
  );
async function connection(
  company: string,
  provider: 'github' | 'http',
  status: 'active' | 'revoked' = 'active',
) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO connections (tenant_id, company_id, provider, display_name, alias, credential_ref, status, created_by, account_login, last_verified_at, revoked_at, revoked_by)
       VALUES ($1,$2,$3,$3,CASE WHEN $3 = 'github' THEN NULL ELSE 'svc' END,$4,$5,$6,'acme-bot',now(),
               CASE WHEN $5 = 'revoked' THEN now() END, CASE WHEN $5 = 'revoked' THEN $6::uuid END) RETURNING id`,
      [tenant, company, provider, `env:${ids.ghVar}`, status, ids.alice],
    )
  ).rows[0]!.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  repos = gitRoot();
  repos.create('acme', 'shop', { 'README.md': '# shop\n' });
  repos.create('acme', 'admin', { 'README.md': '# admin\n' });
  api = await startApi(db, { env: { LOCAL_GIT_ROOT: repos.root }, github });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'verify-provider');
  h = { 'X-Tenant-Id': tenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.ghVar = `${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ids.ghVar] = 'test-only-token';
  transport = await githubTransport((req, res) => {
    const m = /^\/repos\/([^/]+)\/([^/]+)(\/git\/ref\/heads\/main)?$/.exec(req.url ?? '');
    githubReads++;
    if (req.headers.authorization !== 'Bearer test-only-token') {
      res.writeHead(401).end();
      return;
    }
    if (!m || !onGitHub.has(`${m[1]}/${m[2]}`)) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify(
        m[3]
          ? { object: { sha: 'a'.repeat(40) } }
          : { id: 4242, name: m[2], owner: { login: m[1] }, default_branch: 'main', private: true },
      ),
    );
  });
  native = await startNative(db.runtimeUrl, {
    ...transport.env,
    LOCAL_GIT_ROOT: repos.root,
    ALLOW_LOCAL_GIT_REPOSITORIES: 'true',
  });
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  ids.company = await companyWith('acme');
  ids.foreign = await companyWith('other');
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await api?.close();
  await db?.drop();
  repos?.remove();
  if (ids.ghVar) Reflect.deleteProperty(process.env, ids.ghVar);
});

describe('local git: Home → the exact repository row → verified with zero connections', () => {
  it('opens the row, verifies without a connection, and changes only the selected repository', async () => {
    const pr = await project(ids.company ?? '', 'local-shop');
    const shop = await register(pr.app, repos.url('acme', 'shop'));
    const admin = await register(pr.app, repos.url('acme', 'admin'));
    const conns = await alice.get(`/v1/companies/${ids.company}/connections`, h).expect(200);
    expect(conns.body.items).toEqual([]);

    // Home reads the checklist; reading it (twice) changes nothing.
    const s = await setup(pr.id);
    await setup(pr.id);
    const step = s.steps.find((x) => x.key === 'repository_verified');
    expect(step).toMatchObject({ state: 'todo' });
    const target = step?.nextAction?.target;
    expect(step?.nextAction).toMatchObject({
      kind: 'verify_repository',
      label: 'Verify local repository',
      permitted: true,
      target: { type: 'repository', applicationId: pr.app },
    });
    // The GitHub step does not apply to a local repository.
    expect(s.steps.find((x) => x.key === 'github_connection')?.state).toBe('not_applicable');
    for (const r of [shop, admin])
      expect(await repoRow(r.id)).toMatchObject({
        verification_status: 'unverified',
        observed_at: null,
      });

    // Home's link opens that exact row of the application's Repositories tab.
    const base = `/t/${tenant}`;
    const link = setupLink(base, ids.company ?? '', pr.id, step ?? null);
    expect(link).toEqual({
      kind: 'act',
      href: repositoryRowHref(base, pr.app, target?.id ?? ''),
      label: 'Verify local repository',
    });
    expect(link.href).toBe(
      `${base}/a/${pr.app}?tab=repositories&repo=${target?.id}#repo-${target?.id}`,
    );

    // The row's action sends no connection: verified by reading the real repository.
    const chosen = target?.id === shop.id ? shop : admin;
    const other = chosen.id === shop.id ? admin : shop;
    const before = githubReads;
    const v = Repository.parse(
      (await rustAlice.post(`/v1/repositories/${chosen.id}/verify`, {}, h).expect(200)).body,
    );
    expect(v).toMatchObject({
      verificationStatus: 'verified',
      provider: 'local_git',
      defaultBranch: 'main',
    });
    expect(githubReads).toBe(before);
    // Only the selected row changed.
    expect(await repoRow(chosen.id)).toMatchObject({
      verification_status: 'verified',
      connection_id: null,
    });
    expect(await repoRow(other.id)).toMatchObject({
      verification_status: 'unverified',
      observed_at: null,
    });
    expect((await setup(pr.id)).steps.find((x) => x.key === 'repository_verified')?.state).toBe(
      'done',
    );
    // A connection id is refused for a local repository; another tenant cannot verify it.
    await rustAlice
      .post(`/v1/repositories/${other.id}/verify`, { connectionId: ids.company }, h)
      .expect(400);
    await client(native.publicUrl, 'bob@beta.test')
      .post(`/v1/repositories/${other.id}/verify`, {}, { 'X-Tenant-Id': tenant })
      .expect(404);
    expect(await repoRow(other.id)).toMatchObject({ verification_status: 'unverified' });
  });
});

describe('GitHub: only an active GitHub connection of the same company, rechecked at submit', () => {
  it('refuses a non-GitHub, a disabled and a foreign-company connection; the provider decides the status', async () => {
    const pr = await project(ids.company ?? '', 'gh-shop');
    const repo = await register(pr.app, 'https://github.com/acme/storefront');
    const gone = await register(pr.app, 'https://github.com/acme/vanished');
    onGitHub.add('acme/storefront');
    const step = (await setup(pr.id)).steps.find((x) => x.key === 'repository_verified');
    expect(step?.nextAction).toMatchObject({
      kind: 'verify_repository',
      label: 'Verify the repository',
    });

    // An active connection that is not GitHub.
    const http = await connection(ids.company ?? '', 'http');
    const r1 = await rustAlice
      .post(`/v1/repositories/${repo.id}/verify`, { connectionId: http }, h)
      .expect(409);
    expect(r1.body.detail).toMatch(/GitHub connection/);
    // Active when the page rendered, disabled before the form was submitted.
    const gh = await connection(ids.company ?? '', 'github');
    await db.su.query(
      `UPDATE connections SET status = 'revoked', revoked_at = now(), revoked_by = $2 WHERE id = $1`,
      [gh, ids.alice],
    );
    const r2 = await rustAlice
      .post(`/v1/repositories/${repo.id}/verify`, { connectionId: gh }, h)
      .expect(409);
    expect(r2.body.detail).toMatch(/Verify the connection/);
    // Another company's active GitHub connection is not found for this repository.
    const foreign = await connection(ids.foreign ?? '', 'github');
    await rustAlice
      .post(`/v1/repositories/${repo.id}/verify`, { connectionId: foreign }, h)
      .expect(404);
    // A GitHub repository needs a connection.
    await rustAlice.post(`/v1/repositories/${repo.id}/verify`, {}, h).expect(400);
    expect(await repoRow(repo.id)).toMatchObject({
      verification_status: 'unverified',
      observed_at: null,
      connection_id: null,
    });

    // An eligible connection: the provider's answer decides.
    const ok = await connection(ids.company ?? '', 'github');
    const v = Repository.parse(
      (
        await rustAlice
          .post(`/v1/repositories/${repo.id}/verify`, { connectionId: ok }, h)
          .expect(200)
      ).body,
    );
    expect(v).toMatchObject({ verificationStatus: 'verified', defaultBranch: 'main' });
    expect(await repoRow(repo.id)).toMatchObject({ connection_id: ok });
    // Unreachable at the provider: recorded as unreachable, not assumed verified.
    const u = Repository.parse(
      (
        await rustAlice
          .post(`/v1/repositories/${gone.id}/verify`, { connectionId: ok }, h)
          .expect(200)
      ).body,
    );
    expect(u.verificationStatus).toBe('unreachable');
    expect(await repoRow(gone.id)).toMatchObject({ verification_status: 'unreachable' });
    expect(await repoRow(repo.id)).toMatchObject({ verification_status: 'verified' });
  });
});
