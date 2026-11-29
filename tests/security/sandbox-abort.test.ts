import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runInSandbox, SandboxAborted } from '../../apps/worker/src/sandbox.js';

/**
 * ADR-0155: a sandbox run carries its job's authority. A job that loses its lease while its
 * container starts or runs has the container killed and removed (real Docker); a job that lost
 * it before the start spawns nothing.
 */
const dockerUp = (() => {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** Every container (running or not) with exactly this name. */
const containers = (name: string) =>
  execFileSync('docker', ['ps', '-a', '--filter', `name=^/${name}$`, '--format', '{{.Names}}'], {
    encoding: 'utf8',
  }).trim();

describe.skipIf(!dockerUp)('sandbox stop on lost authority (ADR-0155)', () => {
  let ws: string;
  beforeAll(async () => {
    ws = await mkdtemp(path.join(tmpdir(), 'aicos-sbx-abort-'));
    await writeFile(path.join(ws, 'slow.js'), 'setInterval(() => {}, 1000);');
  });
  const slow = (signal: AbortSignal) =>
    runInSandbox({ workspaceDir: ws, argv: ['node', 'slow.js'], timeoutMs: 60_000, signal });

  it('aborted while the test runs: the container is killed and removed, no result', async () => {
    const ac = new AbortController();
    const started = Date.now();
    const run = slow(ac.signal);
    // Let the container start and the test begin running.
    await new Promise((r) => setTimeout(r, 2_500));
    ac.abort(new Error('lease expired'));
    const e = await run.then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(SandboxAborted);
    const name = (e as SandboxAborted).container;
    expect(name).toMatch(/^aicos-sbx-/);
    expect(containers(name ?? '')).toBe('');
    // Stopped well before its own 60 s limit.
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 60_000);

  it('aborted during container startup: the container never keeps running', async () => {
    const ac = new AbortController();
    const run = slow(ac.signal);
    // Immediately after spawning the client, before the daemon has created or started it.
    setTimeout(() => ac.abort(new Error('lease expired')), 20);
    const e = await run.then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(SandboxAborted);
    const name = (e as SandboxAborted).container ?? '';
    expect(containers(name)).toBe('');
    // Still gone a moment later (no late start from a create already in flight).
    await new Promise((r) => setTimeout(r, 1_500));
    expect(containers(name)).toBe('');
  }, 60_000);

  it('aborted before the start: nothing is spawned', async () => {
    const ac = new AbortController();
    ac.abort(new Error('lease expired'));
    const e = await slow(ac.signal).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(SandboxAborted);
    expect((e as SandboxAborted).container).toBeNull();
  });
});
