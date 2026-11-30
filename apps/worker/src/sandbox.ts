import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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
  /**
   * ADR-0155: the job's authority. Aborted before the start, nothing is spawned; aborted while
   * the container starts or runs, it is killed and removed and the run rejects with
   * SandboxAborted (a stopped run has no test result).
   */
  signal?: AbortSignal;
}

/** The sandbox was stopped because its job lost its authority (ADR-0155). */
export class SandboxAborted extends Error {
  constructor(
    /** The container name, removed before this is thrown. */
    readonly container: string | null,
  ) {
    super('the sandbox was stopped: the job lost its lease');
    this.name = 'SandboxAborted';
  }
}

const manifest = fileURLToPath(new URL('../../../Cargo.toml', import.meta.url));
type Reply = ({ status: 'completed' } & SandboxResult) | { status: 'aborted'; container: string };

/** The Rust supervisor owns Docker and watches this pipe for loss of job authority. */
export async function runInSandbox(options: SandboxOptions): Promise<SandboxResult> {
  const { signal, ...request } = options;
  if (signal?.aborted) throw new SandboxAborted(null);
  const input = JSON.stringify({ ...request, image: options.image ?? SANDBOX_IMAGE });
  const binary = process.env.AICOS_SANDBOX_BIN;
  const args = binary
    ? []
    : ['run', '--quiet', '--locked', '--manifest-path', manifest, '--bin', 'aicos-sandbox'];
  return new Promise((resolve, reject) => {
    const child = execFile(
      binary ?? 'cargo',
      args,
      {
        encoding: 'utf8',
        maxBuffer: 6 * 1024 * 1024,
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
      },
      (error, stdout, stderr) => {
        signal?.removeEventListener('abort', abort);
        if (error) return reject(new Error(stderr.trim() || error.message));
        try {
          const reply = JSON.parse(stdout) as Reply;
          if (reply.status === 'aborted') return reject(new SandboxAborted(reply.container));
          const { exitCode, stdout: output, stderr: errors, timedOut, durationMs } = reply;
          resolve({ exitCode, stdout: output, stderr: errors, timedOut, durationMs });
        } catch (cause) {
          reject(cause);
        }
      },
    );
    const abort = () => {
      child.stdin?.end();
    };
    // The native process may exit before consuming a write (e.g. an invalid request).
    // execFile supplies its error and stderr after closing its output streams.
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.stdin?.write(input + '\n');
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/**
 * Runs a test profile's runner (ADR-0074): its fixed command in its pinned image, with its
 * fixed environment, within the profile's timeout. Same on the platform and on a pool.
 */
export function runTestRunner(
  workspaceDir: string,
  profile: { runner: TestRunner; timeoutSeconds: number },
  signal?: AbortSignal,
): Promise<SandboxResult> {
  const spec = TEST_RUNNER_SPECS[profile.runner];
  return runInSandbox({
    workspaceDir,
    argv: [...spec.argv],
    image: spec.image,
    env: spec.env,
    timeoutMs: profile.timeoutSeconds * 1000,
    ...(signal ? { signal } : {}),
  });
}
