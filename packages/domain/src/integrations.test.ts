import { describe, expect, it } from 'vitest';
import {
  allowLocalGitRepositories,
  allowLoopbackIntegrationTargets,
  deliveryBackoffMs,
  parseIntegrationToolId,
  pathAllowed,
  readOnlyStatementProblem,
  toolIdFromModelName,
  toolModelName,
} from './integrations.js';

describe('integration tool ids', () => {
  it('parses http and mcp ids and nothing else', () => {
    expect(parseIntegrationToolId('http:orders')).toEqual({ kind: 'http', alias: 'orders' });
    expect(parseIntegrationToolId('mcp:docs:search.v2')).toEqual({
      kind: 'mcp',
      alias: 'docs',
      tool: 'search.v2',
    });
    for (const bad of [
      'catalog_search',
      'http:Orders',
      'mcp:docs',
      'mcp:docs:a:b',
      'http:o',
      'ftp:x1',
    ])
      expect(parseIntegrationToolId(bad)).toBeNull();
  });
  it('maps ids to model-safe names and back against the granted list', () => {
    const granted = ['task_details', 'http:orders', 'mcp:docs:search.v2', 'mcp:docs:get_page'];
    for (const id of granted) {
      expect(toolModelName(id)).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
      expect(toolIdFromModelName(toolModelName(id), granted)).toBe(id);
    }
    expect(toolIdFromModelName('mcp__docs__other', granted)).toBe('mcp__docs__other');
  });
});

describe('allowed path globs', () => {
  const globs = ['/v1/orders/*', '/v1/items/**', '/health'];
  it.each([
    ['/v1/orders/1', true],
    ['/v1/orders/', false],
    ['/v1/orders/1/2', false],
    ['/v1/items', true],
    ['/v1/items/a/b/c', true],
    ['/health', true],
    ['/health/x', false],
    ['/v1/items/../../admin', false],
    ['/v1/orders/%2E%2E', false],
    ['/v1/orders/a%2Fb', false],
    ['/v1/orders/1?x=1', false],
    ['v1/orders/1', false],
    ['/v1/orders/x\\..\\..\\admin', false],
    ['/v1/orders/.\t./admin', false],
    ['/v1/orders/a\nb', false],
    ['/v1/orders/%5C', false],
    ['/v1/orders/%5c', false],
    ['/v1/orders/a b', false],
    ['/v1/orders/%252e', false],
    ['/v1/orders/%01', false],
    // Servlet path parameters: `..;` is resolved as `..` by Tomcat, Jetty and Spring.
    ['/v1/items/..;/..;/admin', false],
    ['/v1/orders/..;', false],
    ['/v1/orders/.;', false],
    ['/v1/items/x/..%3b/', false],
    ['/v1/items/x/..%3B/', false],
    ['/v1/items/a;x=1', false],
    // Escapes: only %XX, and no bytes >= 0x80 (overlong UTF-8, fullwidth dots).
    ['/v1/orders/%u002e', false],
    ['/v1/orders/%2', false],
    ['/v1/orders/%zz', false],
    ['/v1/items/%c0%ae%c0%ae/admin', false],
    ['/v1/items/%ef%bc%8e%ef%bc%8e', false],
    ['/v1/orders/%41', true],
    // Empty segments: only a trailing slash is admitted.
    ['/v1/items//admin', false],
    ['/v1/items/a//b', false],
    ['//v1/items/a', false],
    ['/v1//items', false],
    ['/v1/items/a/', true],
  ])('%s → %s', (p, ok) => expect(pathAllowed(p, globs)).toBe(ok));
});

describe('read-only statement allow-list', () => {
  it.each([
    ['SELECT 1', null],
    ['  with x as (select 1) select * from x', null],
    ['select 1; drop table t', 'only a single statement without semicolons is allowed'],
    ['DELETE FROM t', 'only statements starting with SELECT or WITH are allowed'],
    ['/* c */ SELECT 1', 'only statements starting with SELECT or WITH are allowed'],
    ['', 'the query is empty'],
  ])('%s', (q, problem) => expect(readOnlyStatementProblem(q)).toBe(problem));
});

describe('ALLOW_LOOPBACK_INTEGRATION_TARGETS', () => {
  it('defaults on only in development and test', () => {
    expect(allowLoopbackIntegrationTargets({ NODE_ENV: 'test' })).toBe(true);
    expect(allowLoopbackIntegrationTargets({ NODE_ENV: 'development' })).toBe(true);
    expect(allowLoopbackIntegrationTargets({})).toBe(false);
    expect(allowLoopbackIntegrationTargets({ NODE_ENV: 'production' })).toBe(false);
    expect(
      allowLoopbackIntegrationTargets({
        NODE_ENV: 'production',
        ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
      }),
    ).toBe(true);
    expect(() =>
      allowLoopbackIntegrationTargets({ ALLOW_LOOPBACK_INTEGRATION_TARGETS: '1' }),
    ).toThrow();
  });
});

describe('delivery backoff', () => {
  it('doubles and caps', () => {
    expect([1, 2, 3, 4].map((n) => deliveryBackoffMs(n))).toEqual([5000, 10000, 20000, 40000]);
    expect(deliveryBackoffMs(30)).toBe(3_600_000);
  });
});

describe('local git repositories flag (ADR-0037)', () => {
  it('defaults on only in development and test, off when unset or production', () => {
    expect(allowLocalGitRepositories({ NODE_ENV: 'test' })).toBe(true);
    expect(allowLocalGitRepositories({ NODE_ENV: 'development' })).toBe(true);
    expect(allowLocalGitRepositories({})).toBe(false);
    expect(allowLocalGitRepositories({ NODE_ENV: 'production' })).toBe(false);
    expect(
      allowLocalGitRepositories({ NODE_ENV: 'production', ALLOW_LOCAL_GIT_REPOSITORIES: 'true' }),
    ).toBe(true);
    expect(
      allowLocalGitRepositories({ NODE_ENV: 'test', ALLOW_LOCAL_GIT_REPOSITORIES: 'false' }),
    ).toBe(false);
    expect(() => allowLocalGitRepositories({ ALLOW_LOCAL_GIT_REPOSITORIES: 'yes' })).toThrow();
  });
});
