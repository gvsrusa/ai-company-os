import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { DomainError } from '@aicos/domain';
import type { AppRequest } from '../common/request-context.js';
import { ReleasesController } from './releases.controller.js';

/**
 * Build-token branches (ADR-0038 decision 4) never act without the tenant's service principal:
 * a caller the tenant guard did not resolve is refused before anything else runs.
 */
describe('ReleasesController build-token branch', () => {
  const unresolved = {
    correlationId: 'c',
    header: () => undefined,
    path: '/x',
    build: {
      tenantId: '00000000-0000-4000-8000-000000000001',
      applicationId: '00000000-0000-4000-8000-000000000002',
      credentialId: '00000000-0000-4000-8000-000000000003',
      clientId: 'app-client',
      environment: 'staging',
      scopes: ['builds.write', 'deployments.report'],
      principalId: '',
    },
  } as unknown as AppRequest;
  const untouched = new Proxy(
    {},
    {
      get: () => {
        throw new Error('must not be reached');
      },
    },
  );
  const controller = new ReleasesController(
    untouched as never,
    untouched as never,
    untouched as never,
    untouched as never,
  );
  const refused = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => (e instanceof DomainError ? e.code : String(e)),
    );

  it('refuses to record a build with an empty service principal', async () => {
    expect(
      await refused(
        controller.recordBuild(unresolved, {} as never, unresolved.build!.applicationId, {
          repositoryId: '00000000-0000-4000-8000-000000000004',
          commitSha: 'a'.repeat(40),
          status: 'succeeded',
          source: 'api',
        }),
      ),
    ).toBe('unauthenticated');
  });

  it('refuses to report a deployment with an empty service principal', async () => {
    const req = { ...unresolved, header: () => '"1"' } as unknown as AppRequest;
    expect(
      await refused(
        controller.report(req, {} as never, '00000000-0000-4000-8000-000000000005', {
          outcome: 'failed',
        }),
      ),
    ).toBe('unauthenticated');
  });
});
