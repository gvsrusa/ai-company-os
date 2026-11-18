import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

/**
 * Hardened, ephemeral execution sandbox (SAD §11.1, SEC-004) built on Docker:
 * no network, read-only root filesystem, non-root user, all Linux capabilities dropped,
 * no-new-privileges, CPU/memory/PID limits, wall-clock timeout with forced kill, and the
 * workspace as the only writable bind mount. No host paths, Docker socket or credentials are
 * mounted; the environment is empty apart from HOME/PATH.
 *
 * ponytail: a container is not a complete hostile-code boundary on shared infrastructure
 * (ADR-011); move to gVisor/Firecracker microVMs before running untrusted tenants' code at scale.
 */
export const SANDBOX_IMAGE =
  'node:22-trixie-slim@sha256:68c76cfad89921b927eae28ba21407475e29d0ce450afcdbe70c1532db042b64';

export interface SandboxResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface SandboxOptions {
  workspaceDir: string;
  argv: string[];
  timeoutMs?: number;
  memoryMb?: number;
  cpus?: number;
}

const MAX_OUTPUT = 200_000;

export function dockerArgs(name: string, o: SandboxOptions): string[] {
  return [
    'run',
    '--rm',
    '--name',
    name,
    '--network',
    'none',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,size=64m',
    '--user',
    '1000:1000',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '128',
    '--memory',
    `${o.memoryMb ?? 512}m`,
    '--memory-swap',
    `${o.memoryMb ?? 512}m`,
    '--cpus',
    String(o.cpus ?? 1),
    '--env',
    'HOME=/tmp',
    '--env',
    'NODE_OPTIONS=',
    '-v',
    `${o.workspaceDir}:/workspace:rw`,
    '-w',
    '/workspace',
    SANDBOX_IMAGE,
    ...o.argv,
  ];
}

export async function runInSandbox(o: SandboxOptions): Promise<SandboxResult> {
  const name = `aicos-sbx-${randomUUID().slice(0, 12)}`;
  const started = Date.now();
  const timeoutMs = o.timeoutMs ?? 60_000;
  return new Promise((resolve, reject) => {
    const child = spawn('docker', dockerArgs(name, o), {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += d.toString('utf8');
    });
    const timer = setTimeout(() => {
      timedOut = true;
      spawn('docker', ['kill', name], { stdio: 'ignore' });
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout: stdout.slice(0, MAX_OUTPUT),
        stderr: stderr.slice(0, MAX_OUTPUT),
        timedOut,
        durationMs: Date.now() - started,
      });
    });
  });
}
