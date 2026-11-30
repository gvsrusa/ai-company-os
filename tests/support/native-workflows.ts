import { spawn } from 'node:child_process';
import { once } from 'node:events';

/** Start the Rust workflow poller before exercising API dispatch on a test's isolated queue. */
export async function startNativeWorkflows(
  taskQueue: string,
  address = process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
  namespace = 'aicos',
): Promise<() => Promise<void>> {
  const binary = process.env.AICOS_WORKFLOW_WORKER_BIN;
  const child = spawn(
    binary || 'cargo',
    binary
      ? [taskQueue]
      : ['run', '--locked', '--quiet', '--bin', 'aicos-workflow-worker', '--', taskQueue],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, TEMPORAL_ADDRESS: address, TEMPORAL_NAMESPACE: namespace },
    },
  );
  await once(child, 'spawn');
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const ended = once(child, 'exit');
    child.kill('SIGTERM');
    await ended;
  };
  let output = '';
  for await (const chunk of child.stdout) {
    output += String(chunk);
    if (output.includes('workflow worker ready')) return stop;
  }
  throw Error('Rust workflow worker exited during initialization');
}
