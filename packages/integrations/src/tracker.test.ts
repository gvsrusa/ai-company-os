import { describe, expect, it } from 'vitest';
import { GitHubIssuesTracker, GitHubRepositoryService } from './github.js';

/** The GitHub Issues adapter's request and response mapping (INT-006), over a fetch stand-in. */
const issue = (over: Record<string, unknown> = {}) => ({
  number: 7,
  html_url: 'https://github.com/acme/orders/issues/7',
  title: 'Add refunds',
  body: null,
  state: 'open',
  labels: [{ name: 'bug' }, 'aicos:source:human'],
  updated_at: '2026-11-17T10:00:00Z',
  ...over,
});
function tracker(reply: (url: string, init: RequestInit) => [number, unknown]) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: init.method ?? 'GET',
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const [status, body] = reply(url, init);
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return {
    calls,
    t: new GitHubIssuesTracker(new GitHubRepositoryService('tok', fetchImpl, 'https://gh.test')),
  };
}

describe('GitHubIssuesTracker', () => {
  it('reads an issue: null body is empty, labels by name, updated_at as ISO', async () => {
    const { t, calls } = tracker(() => [200, issue()]);
    expect(await t.getItem({ owner: 'acme', name: 'orders' }, 7)).toEqual({
      number: 7,
      url: 'https://github.com/acme/orders/issues/7',
      title: 'Add refunds',
      body: '',
      state: 'open',
      labels: ['bug', 'aicos:source:human'],
      updatedAt: '2026-11-17T10:00:00.000Z',
    });
    expect(calls[0]).toMatchObject({
      url: 'https://gh.test/repos/acme/orders/issues/7',
      method: 'GET',
    });
  });

  it('refuses a pull request number and an unexpected shape', async () => {
    await expect(
      tracker(() => [200, issue({ pull_request: { url: 'x' } })]).t.getItem(
        { owner: 'acme', name: 'orders' },
        7,
      ),
    ).rejects.toMatchObject({ status: 422, transient: false });
    await expect(
      tracker(() => [200, issue({ state: 'weird' })]).t.getItem(
        { owner: 'acme', name: 'orders' },
        7,
      ),
    ).rejects.toMatchObject({ status: 502 });
  });

  it('closes with a state reason and replaces labels; open sends no reason', async () => {
    const { t, calls } = tracker(() => [200, issue({ state: 'closed' })]);
    await t.updateItem({ owner: 'acme', name: 'orders' }, 7, {
      title: 'T',
      body: 'B',
      state: 'closed',
      stateReason: 'not_planned',
      labels: ['bug', 'aicos:source:blueprint'],
    });
    await t.updateItem({ owner: 'acme', name: 'orders' }, 7, {
      title: 'T',
      body: 'B',
      state: 'open',
      stateReason: null,
      labels: [],
    });
    expect(calls[0]).toMatchObject({
      method: 'PATCH',
      body: {
        title: 'T',
        body: 'B',
        state: 'closed',
        state_reason: 'not_planned',
        labels: ['bug', 'aicos:source:blueprint'],
      },
    });
    expect(calls[1]!.body).not.toHaveProperty('state_reason');
  });

  it('validates names and numbers before calling GitHub; maps failures', async () => {
    const { t, calls } = tracker(() => [503, { message: 'down' }]);
    await expect(t.getItem({ owner: '../x', name: 'orders' }, 1)).rejects.toMatchObject({
      status: 400,
    });
    await expect(t.getItem({ owner: 'acme', name: 'orders' }, 0)).rejects.toMatchObject({
      status: 400,
    });
    expect(calls).toHaveLength(0);
    await expect(
      t.createItem({ owner: 'acme', name: 'orders' }, { title: 'x', body: '', labels: [] }),
    ).rejects.toMatchObject({
      status: 503,
      transient: true,
    });
  });
});
