import { mkdtemp, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runInSandbox } from '../../apps/worker/src/sandbox.js';

/** SEC-004 / SAD §15.2 "Supply-chain compromise": host and network are unreachable from the sandbox. */
const dockerUp = (() => {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!dockerUp)('execution sandbox isolation', () => {
  let ws: string;
  beforeAll(async () => {
    ws = await mkdtemp(path.join(tmpdir(), 'aicos-sbx-test-'));
    await writeFile(path.join(ws, 'probe.js'), 'console.log("ok")');
  });
  const node = (code: string, timeoutMs = 30_000) =>
    runInSandbox({ workspaceDir: ws, argv: ['node', '-e', code], timeoutMs });

  it('runs workspace code as a non-root user', async () => {
    const r = await runInSandbox({
      workspaceDir: ws,
      argv: ['sh', '-c', 'id -u && node probe.js'],
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim().split('\n')).toEqual(['1000', 'ok']);
  });
  it('has no network', async () => {
    const r = await node(
      "fetch('https://example.com').then(()=>process.exit(0),()=>process.exit(3))",
    );
    expect(r.exitCode).toBe(3);
  });
  it('cannot reach the cloud metadata address', async () => {
    const r = await node(
      "fetch('http://169.254.169.254/').then(()=>process.exit(0),()=>process.exit(3))",
    );
    expect(r.exitCode).toBe(3);
  });
  it('cannot see host files or the Docker socket', async () => {
    const r = await runInSandbox({
      workspaceDir: ws,
      argv: [
        'sh',
        '-c',
        'test -e /var/run/docker.sock && echo SOCK; test -d /Users && echo USERS; ls /workspace',
      ],
    });
    expect(r.stdout).not.toMatch(/SOCK|USERS/);
    expect(r.stdout).toContain('probe.js');
  });
  it('has a read-only root filesystem', async () => {
    const r = await runInSandbox({ workspaceDir: ws, argv: ['sh', '-c', 'echo x > /etc/evil'] });
    expect(r.exitCode).not.toBe(0);
  });
  it('kills runaway processes at the time limit', async () => {
    const r = await node('setInterval(()=>{}, 1000)', 3000);
    expect(r.timedOut).toBe(true);
    expect(r.durationMs).toBeLessThan(20_000);
  });
  it('enforces the memory limit', async () => {
    const r = await node('const a=[]; for(;;) a.push(Buffer.alloc(16*1024*1024, 1));', 30_000);
    expect(r.exitCode).not.toBe(0);
  });
  it('receives no host environment variables', async () => {
    process.env.AICOS_HOST_SECRET_PROBE = 'leak-me';
    const r = await runInSandbox({ workspaceDir: ws, argv: ['sh', '-c', 'env'] });
    expect(r.stdout).not.toContain('leak-me');
    delete process.env.AICOS_HOST_SECRET_PROBE;
  });
});
