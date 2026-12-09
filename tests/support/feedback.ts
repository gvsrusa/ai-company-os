import { randomUUID } from 'node:crypto';
import {
  FeedbackOverview,
  FeedbackPreview,
  FeedbackReport,
  InvitationCreated,
  type FeedbackReportCreate,
} from '@aicos/contracts';
import { startRustApi, type RustTestApi } from './native-api.js';
import { createTestDatabase, type TestDatabase } from './db.js';
import { createTenant, type ApiClient } from './api.js';
import { startSupportIntake, type SupportIntakeStandIn } from './support-intake-stand-in.js';

/** Stand-in credentials only (resolved through operator-shared env: references). */
export const INTAKE_TOKEN = 'test-only-intake-bearer-0123456789';
export const INTAKE_ACCEPT_KEY = 'test-only-acceptance-key-9876543210';

export const feedbackEnv = () => ({
  SHARED_SECRET_REFS: 'env:SUPPORT_STANDIN_TOKEN,env:SUPPORT_STANDIN_ACCEPT',
  SUPPORT_STANDIN_TOKEN: INTAKE_TOKEN,
  SUPPORT_STANDIN_ACCEPT: INTAKE_ACCEPT_KEY,
});

/** A 1×1 PNG. */
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * Cowork 27 test world (ADR-0239): alice owns tenant A with company `company` (whose support
 * destination is the local stand-in) and `bare` (no destination); dave is a member, carol an
 * auditor, bob a member of A who also owns tenant B with company `foreign`.
 */
export interface FeedbackWorld {
  db: TestDatabase;
  api: RustTestApi;
  intake: SupportIntakeStandIn;
  alice: ApiClient;
  bob: ApiClient;
  carol: ApiClient;
  dave: ApiClient;
  tenant: string;
  tenantB: string;
  h: Record<string, string>;
  hB: Record<string, string>;
  company: string;
  bare: string;
  foreign: string;
  ids: Record<string, string>;
  q: <T extends Record<string, unknown>>(text: string, values?: unknown[]) => Promise<T[]>;
  configure: (
    who: ApiClient,
    intakeUrl: string,
    expectedRevision: number,
    company?: string,
  ) => Promise<FeedbackOverview>;
  draft: (
    who: ApiClient,
    body?: Partial<FeedbackReportCreate>,
    company?: string,
  ) => Promise<FeedbackReport>;
  preview: (who: ApiClient, r: FeedbackReport) => Promise<FeedbackPreview>;
  /** Preview, then submit with a fresh key; returns the raw response. */
  submit: (
    who: ApiClient,
    r: FeedbackReport,
    p: FeedbackPreview,
    key?: string,
  ) => ReturnType<ApiClient['post']>;
  close: () => Promise<void>;
}

export async function feedbackWorld(slug: string): Promise<FeedbackWorld> {
  const db = await createTestDatabase();
  const intake = await startSupportIntake(INTAKE_TOKEN, INTAKE_ACCEPT_KEY);
  const api = await startRustApi(db, {
    taskQueue: `${slug}-idle-${randomUUID()}`,
    env: feedbackEnv(),
  });
  const alice = await api.as('alice@alpha.test');
  const bob = await api.as('bob@beta.test');
  const carol = await api.as('carol@alpha.test');
  const dave = await api.as('dave@alpha.test');
  const tenant = await createTenant(alice, slug);
  const tenantB = await createTenant(bob, `${slug}-b`);
  const h = { 'X-Tenant-Id': tenant };
  const hB = { 'X-Tenant-Id': tenantB };
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
    [bob, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  const ids: Record<string, string> = {};
  for (const [name, who] of Object.entries({ alice, bob, carol, dave }))
    ids[name] = (await who.get('/v1/me').expect(200)).body.id as string;
  const company = async (who: ApiClient, t: string, s: string) =>
    (await who.post(`/v1/tenants/${t}/companies`, { slug: s, name: `Co ${s}` }).expect(201)).body
      .id as string;
  const companyA = await company(alice, tenant, 'acme');
  const bare = await company(alice, tenant, 'bare');
  const foreign = await company(bob, tenantB, 'beta');
  const configure: FeedbackWorld['configure'] = async (who, intakeUrl, expectedRevision, c) =>
    FeedbackOverview.parse(
      (
        await who
          .put(
            `/v1/companies/${c ?? companyA}/feedback/destination`,
            {
              label: 'Acme support',
              intakeUrl,
              tokenRef: 'env:SUPPORT_STANDIN_TOKEN',
              acceptanceKeyRef: 'env:SUPPORT_STANDIN_ACCEPT',
              expectedRevision,
            },
            c === foreign ? hB : h,
          )
          .expect(200)
      ).body,
    );
  await configure(alice, intake.url, 0);
  const draft: FeedbackWorld['draft'] = async (who, body = {}, c = companyA) =>
    FeedbackReport.parse(
      (
        await who
          .post(
            `/v1/companies/${c}/feedback/reports`,
            { module: 'cowork', description: 'The composer lost my draft.', ...body },
            c === foreign ? hB : h,
          )
          .expect(201)
      ).body,
    );
  const preview: FeedbackWorld['preview'] = async (who, r) =>
    FeedbackPreview.parse(
      (
        await who
          .post(`/v1/feedback/reports/${r.id}/preview`, { expectedRevision: r.revision }, h)
          .expect(200)
      ).body,
    );
  const submit: FeedbackWorld['submit'] = (who, r, p, key = `fb-${randomUUID()}`) =>
    who.post(
      `/v1/feedback/reports/${r.id}/submit`,
      {
        expectedRevision: r.revision,
        payloadDigest: p.payloadDigest,
        destinationRevision: p.destination?.revision ?? 1,
      },
      { ...h, 'Idempotency-Key': key },
    );
  return {
    db,
    api,
    intake,
    alice,
    bob,
    carol,
    dave,
    tenant,
    tenantB,
    h,
    hB,
    company: companyA,
    bare,
    foreign,
    ids,
    q: async (text, values = []) => (await db.su.query(text, values)).rows,
    configure,
    draft,
    preview,
    submit,
    close: async () => {
      await api.close();
      await intake.close();
      await db.drop();
    },
  };
}
