import { readFileSync } from 'node:fs';
import type { ApiClient } from './api.js';

export const ordersV1 = (): Record<string, unknown> =>
  JSON.parse(
    readFileSync(new URL('../fixtures/commerce-orders.v1.openapi.json', import.meta.url), 'utf8'),
  );

export interface Portfolio {
  tenant: string;
  company: string;
  commerceProject: string;
  analyticsProject: string;
  commerceApp: string;
  analyticsApp: string;
  ordersInterface: string;
  ordersV1: string;
}

/** Registers the two-product portfolio used by M2+ tests through the public API. */
export async function seedPortfolio(
  api: ApiClient,
  tenant: string,
  slug = 'acme',
): Promise<Portfolio> {
  const h = { 'X-Tenant-Id': tenant };
  let step = 0;
  const ok = async (r: Promise<{ status: number; body: { id: string } }>, status = 201) => {
    step += 1;
    const res = await r;
    if (res.status !== status)
      throw new Error(`seed step ${step} failed ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.id;
  };
  const company = await ok(api.post(`/v1/tenants/${tenant}/companies`, { slug, name: 'Acme' }));
  const commerceProject = await ok(
    api.post(`/v1/companies/${company}/projects`, { slug: 'commerce', name: 'Commerce' }, h),
  );
  const analyticsProject = await ok(
    api.post(`/v1/companies/${company}/projects`, { slug: 'analytics', name: 'Analytics' }, h),
  );
  const commerceProduct = await ok(
    api.post(`/v1/companies/${company}/products`, { slug: 'commerce', name: 'Commerce' }, h),
  );
  const insightsProduct = await ok(
    api.post(
      `/v1/companies/${company}/products`,
      { slug: 'insights', name: 'Customer Insights' },
      h,
    ),
  );
  const commerceApp = await ok(
    api.post(
      `/v1/companies/${company}/applications`,
      {
        slug: 'commerce-api',
        name: 'Commerce API',
        productId: commerceProduct,
        owningProjectId: commerceProject,
      },
      h,
    ),
  );
  const analyticsApp = await ok(
    api.post(
      `/v1/companies/${company}/applications`,
      {
        slug: 'analytics',
        name: 'Analytics Service',
        productId: insightsProduct,
        owningProjectId: analyticsProject,
      },
      h,
    ),
  );
  const ordersInterface = await ok(
    api.post(
      `/v1/applications/${commerceApp}/interfaces`,
      { slug: 'orders', name: 'Orders API' },
      h,
    ),
  );
  const v1 = await ok(
    api.post(
      `/v1/interfaces/${ordersInterface}/versions`,
      {
        semanticVersion: '1.0.0',
        environments: ['staging'],
        requiredScopes: ['orders.read'],
        contract: ordersV1(),
      },
      h,
    ),
  );
  return {
    tenant,
    company,
    commerceProject,
    analyticsProject,
    commerceApp,
    analyticsApp,
    ordersInterface,
    ordersV1: v1,
  };
}
