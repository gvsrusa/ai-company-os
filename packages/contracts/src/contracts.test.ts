import { describe, expect, it } from 'vitest';
import { CompanyCreate, CompanyUpdate, ProjectCreate, TenantCreate } from './index.js';

describe('request DTOs are strict (never trust body for authority)', () => {
  it('rejects tenantId / companyId smuggled in project body', () => {
    const r = ProjectCreate.safeParse({ slug: 'abc', name: 'A', tenantId: crypto.randomUUID() });
    expect(r.success).toBe(false);
    const r2 = ProjectCreate.safeParse({ slug: 'abc', name: 'A', companyId: crypto.randomUUID() });
    expect(r2.success).toBe(false);
  });
  it('rejects tenant_id in company body', () => {
    expect(CompanyCreate.safeParse({ slug: 'abc', name: 'A', tenant_id: 'x' }).success).toBe(false);
  });
  it('applies defaults', () => {
    expect(CompanyCreate.parse({ slug: 'abc', name: ' Acme ' })).toEqual({
      slug: 'abc',
      name: 'Acme',
      status: 'active',
    });
    expect(ProjectCreate.parse({ slug: 'abc', name: 'P' }).description).toBe('');
  });
  it('rejects blank names and bad slugs', () => {
    expect(TenantCreate.safeParse({ slug: 'abc', name: '   ' }).success).toBe(false);
    expect(TenantCreate.safeParse({ slug: 'AB', name: 'x' }).success).toBe(false);
  });
  it('requires at least one field on company update', () => {
    expect(CompanyUpdate.safeParse({}).success).toBe(false);
    expect(CompanyUpdate.safeParse({ status: 'paused' }).success).toBe(true);
    expect(CompanyUpdate.safeParse({ status: 'deleted' }).success).toBe(false);
  });
});
