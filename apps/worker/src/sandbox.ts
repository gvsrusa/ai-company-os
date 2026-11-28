import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { TEST_RUNNER_SPECS, type TestRunner } from '@aicos/domain';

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
export const SANDBOX_IMAGE = TEST_RUNNER_SPECS.node_test.image;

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
  /** A pinned image of the test runner catalog (ADR-0074); default the Node.js image. */
  image?: string;
  /** Extra environment (never secrets): the runner catalog's fixed variables only. */
  env?: Readonly<Record<string, string>>;
}

const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const PINNED = /^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/;

const MAX_OUTPUT = 200_000;

/** Only digest-pinned images run (a tag alone could change under the sandbox). */
function image(i: string | undefined): string {
  const v = i ?? SANDBOX_IMAGE;
  if (!PINNED.test(v)) throw new Error('the sandbox image must be pinned by digest');
  return v;
}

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
    ...Object.entries(o.env ?? {}).flatMap(([k, v]) => {
      if (!ENV_NAME.test(k) || /[\0\n]/.test(v)) throw new Error(`invalid sandbox variable ${k}`);
      return ['--env', `${k}=${v}`];
    }),
    '-v',
    `${o.workspaceDir}:/workspace:rw`,
    '-w',
    '/workspace',
    image(o.image),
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

/**
 * Runs a test profile's runner (ADR-0074): its fixed command in its pinned image, with its
 * fixed environment, within the profile's timeout. Same on the platform and on a pool.
 */
export function runTestRunner(
  workspaceDir: string,
  profile: { runner: TestRunner; timeoutSeconds: number },
): Promise<SandboxResult> {
  const spec = TEST_RUNNER_SPECS[profile.runner];
  return runInSandbox({
    workspaceDir,
    argv: [...spec.argv],
    image: spec.image,
    env: spec.env,
    timeoutMs: profile.timeoutSeconds * 1000,
  });
}
