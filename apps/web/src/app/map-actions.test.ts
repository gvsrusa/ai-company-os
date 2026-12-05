import { beforeEach, describe, expect, it, vi } from 'vitest';

// The API is a fake server below; redirect() throws like Next's does.
const calls: {
  method: string;
  path: string;
  key: string | undefined;
  ifMatch: number | undefined;
}[] = [];
let handler: (method: string, path: string, opts: Record<string, unknown>) => unknown;
vi.mock('../server/api', () => ({
  api: vi.fn(async (_s: unknown, path: string, opts: Record<string, unknown> = {}) => {
    const method = (opts.method as string) ?? 'GET';
    calls.push({
      method,
      path,
      key: opts.idempotencyKey as string | undefined,
      ifMatch: opts.ifMatch as number | undefined,
    });
    return handler(method, path, opts);
  }),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

const { giveTaskAction } = await import('./map-actions');

const tenant = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const project = '11111111-1111-4111-8111-111111111111';
const agent = '0b3458fd-f972-435a-b84a-9a83876b2bc1';
const prefix = `/t/${tenant}/map?node=`;
const problem = (status: number, code: string, detail: string) => ({
  ok: false,
  status,
  problem: { type: 'about:blank', title: code, status, code, detail, correlationId: tenant },
});
const ok = (data: unknown) => ({ ok: true, status: 200, data });

const form = (key: string, title = 'Write the release notes') => {
  const fd = new FormData();
  fd.set('idempotencyKey', key);
  fd.set('title', title);
  fd.set('description', '');
  fd.set('acceptanceCriteria', 'Lists every change');
  return fd;
};
const submit = (fd: FormData) =>
  giveTaskAction(tenant, project, agent, 'Ada', prefix, {}, fd).then(
    (state) => ({ state, redirect: null as string | null }),
    (e: Error) => ({ state: null, redirect: e.message.replace(/^REDIRECT /, '') }),
  );

/** One task per idempotency key, as the API keeps them; transitions and runs as configured. */
function server(opts: { failTransitionOnce?: boolean; failStartOnce?: boolean }) {
  const tasks = new Map<string, { id: string; state: string; version: number; runs: unknown[] }>();
  let failTransition = opts.failTransitionOnce ?? false;
  let failStart = opts.failStartOnce ?? false;
  handler = (method, path, o) => {
    if (path.endsWith('/spend-limit')) return problem(403, 'forbidden', 'members may not read');
    if (method === 'POST' && path.endsWith(`/projects/${project}/tasks`)) {
      const key = o.idempotencyKey as string;
      if (!tasks.has(key))
        tasks.set(key, {
          id: `2222222${tasks.size}-2222-4222-8222-222222222222`,
          state: 'proposed',
          version: 1,
          runs: [],
        });
      return ok({ id: tasks.get(key)!.id, title: 'Write the release notes' });
    }
    const t = [...tasks.values()].find((x) => path.includes(x.id))!;
    if (method === 'GET') return ok({ task: { state: t.state, version: t.version }, runs: t.runs });
    if (path.endsWith('/transitions')) {
      if (failTransition) {
        failTransition = false;
        t.version += 1; // someone else changed it: the If-Match goes stale
        return problem(412, 'precondition_failed', 'The task changed.');
      }
      if (o.ifMatch !== t.version) return problem(412, 'precondition_failed', 'stale');
      t.state = 'ready';
      t.version += 1;
      return ok({});
    }
    if (path.endsWith('/runs')) {
      if (failStart) {
        failStart = false;
        return problem(503, 'admission_unavailable', 'The run queue is not available.');
      }
      t.runs.push({ agentId: agent });
      t.state = 'running';
      return ok({ id: 'run' });
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return tasks;
}

describe('giveTaskAction', () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it('keeps the key after a failed step, and the retry continues the same task', async () => {
    const tasks = server({ failTransitionOnce: true });
    const first = await submit(form('give-key-0001'));
    expect(first.redirect).toBeNull();
    expect(first.state?.error).toMatch(/^The task was created and is still proposed/);
    expect(first.state?.nextKey).toBe('give-key-0001');
    const id = [...tasks.values()][0]!.id;
    expect(first.state?.fix?.href).toBe(`${prefix}task:${id}`);

    const second = await submit(form(first.state!.nextKey!));
    expect(second.redirect).toBe(`${prefix}task:${id}`);
    expect(tasks.size).toBe(1);
    // The retry read the current version (2) instead of reusing the stale one.
    expect(calls.filter((c) => c.path.endsWith('/transitions')).map((c) => c.ifMatch)).toEqual([
      1, 2,
    ]);
    expect(calls.filter((c) => c.path.endsWith('/runs')).map((c) => c.key)).toEqual([
      'give-key-0001:start',
    ]);
  });

  it('a failed run start keeps the ready task; the retry starts it once', async () => {
    const tasks = server({ failStartOnce: true });
    const first = await submit(form('give-key-0002'));
    expect(first.state?.error).toMatch(/is ready, but Ada's run did not start/);
    const second = await submit(form(first.state!.nextKey!));
    expect(second.redirect).toMatch(/task:/);
    expect(tasks.size).toBe(1);
    // Ready already: no second transition.
    expect(calls.filter((c) => c.path.endsWith('/transitions'))).toHaveLength(1);
    // A third submit (double click) finds the run and starts nothing.
    const third = await submit(form('give-key-0002'));
    expect(third.redirect).toMatch(/task:/);
    expect(calls.filter((c) => c.path.endsWith('/runs'))).toHaveLength(2);
  });

  it('shows plain field messages and calls nothing for an invalid form', async () => {
    server({});
    const r = await submit(form('give-key-0003', '   '));
    expect(r.state?.fieldErrors?.title).toBe('This field is required.');
    const long = await submit(form('give-key-0004', 'x'.repeat(301)));
    expect(long.state?.fieldErrors?.title).toBe('Use at most 300 characters.');
    expect(calls).toHaveLength(0);
  });

  it('refuses before creating when the monthly limit is used up and the model costs money', async () => {
    server({});
    const inner = handler;
    handler = (method, path, o) => {
      if (path.endsWith('/spend-limit'))
        return ok({
          companyId: '33333333-3333-4333-8333-333333333333',
          enforcedThisMonth: true,
          availableMicros: 0,
          limitMicros: 5_000_000,
        });
      if (path.startsWith('/v1/agents/'))
        return ok({ modelRoutes: ['openai-compatible:acme:gpt'] });
      if (path.endsWith('/execution-policy'))
        return ok({ allowedModelRoutes: ['openai-compatible:acme:gpt'] });
      if (path.endsWith('/model-endpoints'))
        return ok({
          items: [{ alias: 'acme', pricePer1kPromptMicros: 100, pricePer1kCompletionMicros: 0 }],
        });
      return inner(method, path, o);
    };
    const r = await submit(form('give-key-0005'));
    expect(r.state?.error).toMatch(/^No task was created: this project's monthly spend limit/);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });
});
